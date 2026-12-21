# Run model and trust boundary

1 run of 1 agent has up to 4 jobs: `prepare`, `collect`, `agent` and `publish`. Only `agent` runs PR code, and it holds no GitHub token. The 3 other jobs are trusted. They read from GitHub and write to it, but they never run PR code.

Back to the [documentation index](../index.md).

## The jobs

`prepare` runs in `.github/workflows/run-agent.yml`. The 3 other jobs run in `.github/workflows/execute.yml`, which `run-agent.yml` calls.

| Job | Trust | What it does | Time limit |
|---|---|---|---|
| `prepare` | trusted | Reads the event, checks the run rules and the budget, and writes the first `context.json`. | 10 minutes |
| `collect` | trusted | Reads the current PR inside the concurrency group and adds its output to `context.json`. It runs only when the handler of the run has a collect step. The Steward ends the run here when it finds no work. | 12 minutes |
| `agent` | untrusted | Runs OpenCode on the PR code and writes `result.json`. | 40 minutes (`agent.ts` stops itself after 25 minutes) |
| `publish` | trusted | Checks `result.json`, then writes to GitHub, Supabase and Langfuse. It also runs after a cancel, to record the cost. | 10 minutes |

The Reviewer, the Steward and the Approvals agent each have a collect step. A run without one, for example `@pr-agents ping`, goes from `prepare` straight to `agent`.

## What each job can read and write

The diagram shows the GitHub permissions, the secrets and the data of each job. The `agent` job is inside the dashed trust boundary. It has no GitHub token, and its only secret is the capped model key.

![Trust boundary: the GitHub permissions, secrets and data that each of the jobs prepare, collect, agent and publish can read and write](diagrams/trust-boundary.drawio.svg)

Each job makes its own GitHub App token with only the permissions it needs.

| Job | GitHub permissions | Secrets | Supabase | Other systems |
|---|---|---|---|---|
| `prepare` | contents read; pull-requests, issues and checks write (the Steward: checks read). Some runs get a second token with contents write for a `repository_dispatch` event, or for the learned-rule PRs of the nightly Steward run. | App key, Supabase URL and key | Reads the month cost, writes the run row | none |
| `collect` | Reviewer and Approvals: contents, pull-requests, issues and checks read. Steward: contents, checks, statuses and actions read; issues and pull-requests write, for its labels and its status comment. | App key, Supabase URL and key | The Steward reads and writes its watch, signals and attempts | none |
| `agent` | `permissions: {}`, no token | The capped model key only | none | Model provider |
| `publish` | issues and pull-requests write; checks write (the Steward: checks read). The Reviewer and the Approvals agent get contents write to resolve review threads. The Steward gets contents and actions write to push and to start flaky jobs again, and workflows write when `steward.workflows` is on. | App key, Supabase URL and key, Langfuse keys | Writes the run end, the cost, findings and outcomes | Langfuse: traces and scores |

## Rules that make the split safe

- **No token in the untrusted job.** `agent` has `permissions: {}` and gets no App key. Every checkout uses `persist-credentials: false`.
- **PR code runs as its own user.** `agent` runs as the user `pr-agent`, without sudo. That user cannot read `/home/runner`, the processes of the runner or the `ACTIONS_RUNTIME_TOKEN` of later steps. The code of pr-agents belongs to root.
- **The agent stops before the upload.** `stop-agent.sh` locks the user `pr-agent` and stops all its processes. Then it copies only `result.json` and `commits.bundle`, and only regular files, to `result/`. A link cannot point to a file of the runner.
- **The model key leaves no trace.** `agent.ts` removes the model key from `result.json` before it writes the file.
- **Trusted jobs never run PR code.** `prepare`, `collect` and `publish` check out only the code of pr-agents.
- **Config comes from the default branch.** `prepare` reads `.pr-agents/config.yml` from the default branch, so a PR cannot change its own rules.
- **`publish` treats the result as untrusted.** It checks the result against a strict schema: at most 5,000,000 bytes, at most 20 actions, and a limit on each text. When any part fails the check, `publish` writes nothing from the result.
- **`publish` checks the context too.** The agent name, the run ID, the PR number and the head commit in `context.json` must match the outputs of `prepare`.
- **Only trusted code writes the merge gate.** For the Approvals agent, only `publishApprovals` writes the check. A check in the result of the untrusted job never reaches GitHub.
- **Untrusted IDs count only when trusted input has them.** A learned rule in the result counts only when the trusted input has its ID. A finding that the result leaves out gets the outcome `unclear`.
- **A lost result costs the full cap.** The first step of `agent` writes a failed `result.json`. Without a result, `publish` records the full cost cap of the agent.

## The artifacts

The jobs pass data only through GitHub Actions artifacts. The diagram shows which job writes each artifact and which job reads it.

![Artifacts: prepare writes context-<agent>, collect writes context-full-<agent>, agent writes result-<agent>, and publish reads the context and the result](diagrams/artifacts.drawio.svg)

| Artifact | Folder | File | Written by | Read by |
|---|---|---|---|---|
| `context-<agent>` | `context/` | `context.json`: the trigger, the command, the PR, the actor, the config and the state | `prepare` | `collect`; also `agent` and `publish` in a run without `collect` |
| `context-full-<agent>` | `context/` | `context.json`: the same fields, plus `input`, the output of the collect step | `collect` | `agent`, `publish` |
| `result-<agent>` | `result/` | `result.json`: the status, the actions, the state, the review, the Steward or Approvals result, and the usage with the cost | `agent` | `publish` |
| `result-<agent>` | `result/` | `commits.bundle`: the Steward commits, which `publish` checks and pushes | `agent` (Steward only) | `publish` |

The code checks `context.json` and `result.json` against 1 schema in `packages/core/src/artifacts.ts`. The `commentText` and the `input` in `context.json` can hold untrusted text.

**The artifacts of a public repo are public.** Anybody can download them. Never write a secret into `context.json` or `result.json`.

## Concurrency group

A concurrency group lets only 1 main run of an agent work on a PR at a time. `prepare` builds its name from the agent and the PR number: `agent-<agent>-pr-<PR number>`. So each agent has its own group on each PR, and 2 PRs never wait for each other.

The group covers `collect`, `agent` and `publish` together. It starts after `prepare`, so an ignored event cannot cancel a run.

The Steward and the Approvals agent queue their runs. When a second event comes for the same PR, its run waits for the first run to end. Then its `collect` reads the PR again and sees all that the first run posted.

```mermaid
sequenceDiagram
    participant github as GitHub
    participant firstPrepare as prepare (run 1)
    participant firstRun as collect, agent, publish (run 1)
    participant secondPrepare as prepare (run 2)
    participant secondRun as collect, agent, publish (run 2)
    github->>firstPrepare: First event on a PR
    firstPrepare->>firstRun: Start in the Steward group of this PR
    github->>secondPrepare: Second event on the same PR
    secondPrepare->>secondRun: Start in the same group
    Note over secondRun: Waits, because run 1 holds the group
    firstRun->>github: publish posts the result of run 1
    firstRun-->>secondRun: Run 1 ends, so the group is free
    secondRun->>github: collect reads the PR again, with the result of run 1
    secondRun->>github: publish posts the result of run 2
```

The Reviewer works in another way. A new review run cancels the review run that is still in progress on the same PR. `publish` of the cancelled run then records only its cost.

Some runs use their own group, with the suffix `-info`, for example `@pr-agents ping` or the answer to an unknown command. For the Reviewer, each run that is not a review uses this group. So these runs never cancel or delay a main run.
