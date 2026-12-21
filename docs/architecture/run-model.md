# Run model and trust boundary

1 run of 1 agent has up to 4 jobs: `prepare`, `collect`, `agent` and `publish`. Only `agent` runs PR code, and it holds no GitHub token. The 3 other jobs are trusted: they can write to GitHub, but they never run PR code.

## The jobs

| Job | What it does | Time limit |
|---|---|---|
| `prepare` | Decides if the agent runs, from the event, the rules and the budget. | 10 minutes |
| `collect` | Reads the current PR and prepares the input of the agent. | 12 minutes |
| `agent` | Runs OpenCode on the PR code. This job is untrusted. | 40 minutes |
| `publish` | Checks the result, then writes to GitHub, Supabase and Langfuse. | 10 minutes |

Small runs, for example `@pr-agents ping`, have no `collect`. `publish` also runs after a cancel, to record the cost.

## The trust boundary

A PR can contain hostile code or text. So the job that reads it can write nothing, and the jobs that can write do not trust its result.

![Trust boundary: the GitHub permissions, secrets and data that each of the jobs prepare, collect, agent and publish can read and write](diagrams/trust-boundary.drawio.svg)

These rules keep the boundary safe:

- **No token in `agent`.** Its only secret is the model key, which has a spending cap.
- **PR code runs as its own user.** The user `pr-agent` has no sudo and cannot read the files of the runner.
- **The agent stops before the upload.** All its processes end first. Then only the result files leave the job.
- **Config comes from the default branch.** A PR cannot change its own rules.
- **`publish` does not trust the result.** It checks the result against a strict schema. If any part fails, it writes nothing from the result.
- **Only trusted code writes the merge gate.** The untrusted job cannot set the check `PR Agents Approvals`.

## The artifacts

The jobs pass data only through GitHub Actions artifacts.

![Artifacts: prepare writes context-<agent>, collect writes context-full-<agent>, agent writes result-<agent>, and publish reads the context and the result](diagrams/artifacts.drawio.svg)

| File | What it holds |
|---|---|
| `context.json` | The input: the trigger, the PR, the config and the state. `collect` adds the data that the agent needs. |
| `result.json` | The output: the status, the review or fix, and the cost. |
| `commits.bundle` | The commits of the Steward, which `publish` checks and pushes. |

**The artifacts of a public repo are public.** Never write a secret into them.

## Concurrency group

A concurrency group lets only 1 main run of an agent work on a PR at a time. Its name is `agent-<agent>-pr-<PR number>`. So 2 agents, or 2 PRs, never wait for each other.

- **Steward and Approvals: wait.** A new run waits for the older run to end, as the diagram shows.
- **Reviewer: cancel.** A new review cancels the older review of the same PR.
- **Small runs: separate.** Runs such as `@pr-agents ping` have their own group with the suffix `-info`. They never delay a main run.

```mermaid
sequenceDiagram
    participant github as GitHub
    participant firstPrepare as prepare (run 1)
    participant firstRun as collect, agent,<br/>publish (run 1)
    participant secondPrepare as prepare (run 2)
    participant secondRun as collect, agent,<br/>publish (run 2)
    github->>firstPrepare: First event on a PR
    firstPrepare->>firstRun: Start in the Steward group of this PR
    github->>secondPrepare: Second event on the same PR
    secondPrepare->>secondRun: Start in the same group
    Note over secondRun: Waits: run 1<br/>holds the group
    firstRun->>github: publish posts the result of run 1
    firstRun-->>secondRun: Run 1 ends, so the group is free
    secondRun->>github: collect reads the PR again, with the result of run 1
    secondRun->>github: publish posts the result of run 2
```

## Related pages

- [Documentation home](../index.md).
