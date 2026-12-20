# System design: OpenCode PR agents

Dec 13, 2026 · @Yurii Kovalchuk · Status: approved design; spikes done: merge gate, trust split, CI event, OpenCode orchestration, job start-up, eval

This document explains how the system in [PRD-opencode-pr-agents.md](PRD-opencode-pr-agents.md) works: the parts, where each part runs, how data moves, and where the risks are. Requirement names in the text, for example "Reviewer local mode", point to the matching item in the PRD. Items marked **Proposal** are design calls made here and not yet decided in the PRD.

## 1. Goals that shape the design

1. **Own and change it.** No paid PR service; any model through the OpenAI-compatible provider.
2. **Measure and improve it.** Every finding, push and decision has a recorded outcome (see "Feedback and evals" in the PRD).
3. **No new servers in v1.** Everything runs in GitHub Actions (see the runtime and the event router in the PRD). The only hosted services are the model provider, Supabase and Langfuse.
4. **The model never holds a GitHub credential.** Untrusted work and trusted writes run in separate jobs (the trust-split spike proved this).

## 2. Context

```mermaid
flowchart LR
  Dev["Developer<br/>(PRs, comments, reviews)"] --> GH["GitHub<br/>3-5 personal repos"]
  GH -- "events" --> GHA["GitHub Actions<br/>(all agent runs)"]
  GHA -- "comments, checks, reviews, pushes<br/>as 3 Apps" --> GH
  GHA -- "chat completions" --> OCP["Model provider<br/>ocp.kovalchuk.win/v1"]
  GHA -- "runs, findings, outcomes" --> SB["Supabase<br/>outcome store"]
  GHA -- "traces" --> LF["Langfuse<br/>traces, review queue, datasets"]
  Dev -- "dashboards, labelling" --> LF
```

| External system | Used for | Who calls it |
| --- | --- | --- |
| GitHub | Events, code, comments, checks, pushes | Trusted jobs only, with App tokens |
| Model provider | All LLM calls | The `agent` job (capped key) |
| Supabase (Postgres) | The outcome store, budget totals for cost control | Trusted jobs only |
| Langfuse | Traces for observability, the review queue and eval datasets for the failed-case dataset | Trusted jobs only (Proposal, see "Traces") |

## 3. Building blocks

### 3.1 Repositories

**Proposal:** one monorepo `koval-yurko/pr-agents` (answers the PRD open question "monorepo or three repos").

```
pr-agents/
  .github/workflows/
    run-agent.yml         # reusable (on: workflow_call), 1 for all agents: prepare, then execute.yml
    execute.yml           # nested reusable: collect (all 3 agents), agent, publish
  packages/
    core/                 # router, command parser, state marker, GitHub client, budget, artifact schema, publish validator
    reviewer/             # find/verify/rank orchestrator, prompts
    steward/              # fix loop orchestrator, prompts, loop guards
    approvals/            # policy parser, validator, evaluator (deterministic), classifiers
    feedback/             # resolution judge, signal collectors, rule miner
  opencode/               # opencode.jsonc profiles per agent (tools, permissions, models)
  evals/                  # planted-bug case tooling; replay task for the offline replay in Langfuse
  templates/pr-agents.yml # the thin workflow each repo copies
```

- **Language: TypeScript on Node 24** (Proposal). OpenCode is TypeScript, the GitHub and Supabase clients are first-class there, and one language covers the router, orchestrators and the deterministic Approvals engine.
- **Each target repo** holds only the thin workflow `.github/workflows/pr-agents.yml`, optional `.pr-agents/config.yml`, `REVIEW.md` and `.pr-agents/approvals.yml`.
- **The sandbox repo** `koval-yurko/pr-agents-sandbox` is the first target of every epic.

### 3.2 Identities and secrets

| Identity | Permissions (see GitHub App identities in the PRD) | Holds secrets for |
| --- | --- | --- |
| `pr-agents-reviewer[bot]` | contents R/W (only to resolve review threads), pull requests R/W, issues R/W, checks R/W | Reviewer posts, Reviewer check run |
| `pr-agents-steward[bot]` | contents R/W, pull requests R/W, issues R/W, checks R, statuses R, actions R/W | Pushes, labels, re-runs, learned-rule PRs (Proposal) |
| `pr-agents-approvals[bot]` | contents R/W (only to resolve review threads), pull requests R/W, issues R/W, checks R/W | Approvals check, comment, review, finding threads |

| Secret | Job that may read it |
| --- | --- |
| `<AGENT>_APP_KEY` | `prepare`, `collect`, `publish` only |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | `route`, `prepare`, `collect` (Steward), `publish` only |
| `LANGFUSE_*` | `publish` only |
| `MODEL_API_KEY` (capped) | `agent` only |

## 4. The run model: 4 jobs per agent run, 5 for the Reviewer and the Steward

**Built in epic Platform:** `route` is part of `prepare`, so each run has 3 jobs. The concurrency group starts after `prepare` and covers `agent` and `publish` together (for the Reviewer and the Steward also `collect`, as its first job), so an ignored event cannot cancel a running review.

The trust-split spike proved a 2-job split. Real agents also need inputs that require a token: CI logs, PR comments, earlier findings, `REVIEW.md` from the base branch. So each run has a trusted job before and after the untrusted one.

```mermaid
flowchart LR
  EV["GitHub event"] --> T["Thin workflow<br/>in target repo"]
  T --> R["route<br/>(trusted, read token)"]
  R -- "skip: draft, fork, bot PR (not Approvals),<br/>opt-out, no permission, budget" --> X["tip comment or<br/>'skipped' check"]
  R --> P["prepare<br/>(trusted, read token)"]
  P -- "Reviewer and Steward" --> CO["collect<br/>(trusted, read token,<br/>inside the concurrency group)"]
  CO -- "artifact: context/" --> A
  P -- "Approvals: artifact: context/" --> A["agent<br/>(untrusted, NO GitHub token,<br/>capped model key)"]
  A -- "artifact: result/" --> PB["publish<br/>(trusted, write token)"]
  PB --> GH["GitHub: comments, checks,<br/>push, labels"]
  PB --> SB["Supabase"]
  PB --> LF["Langfuse"]
```

| Job | Trust | Reads | Writes | Runs PR code? |
| --- | --- | --- | --- | --- |
| `route` | trusted | event payload, commenter permission (live API), config from default branch, budget totals | nothing except a 👀 reaction or a skip notice | no |
| `prepare` | trusted | PR metadata, diff, comments, reviews, CI logs, earlier state, `REVIEW.md`/`AGENTS.md`/policy from base branch | artifact `context/` | no |
| `collect` | trusted | Reviewer: review state, rules, known findings with threads, replies and reactions, the permission of each person who replied. Steward: the current PR, the checks and logs, the Reviewer findings, the Steward state in Supabase, and the plan | artifact `context/` | no |
| `agent` | **untrusted** | `context/`, PR checkout | artifact `result/` | **yes** (Steward tests, lockfile tools) |
| `publish` | trusted | `result/`, live PR state | GitHub, Supabase, Langfuse | no |

**`collect` (Reviewer, Steward and Approvals).** It is the first job inside the concurrency group, so it starts after the earlier run has ended and sees all findings that run posted and all pushes that run made. `prepare` runs before the group and cannot promise this. Approvals also has a `collect`: it reads the current PR, the approvals, the push record and the Reviewer result, runs the evaluator, and writes the questions for `reviewer/diff` (design: Approvals MVP). For the Steward, `collect` reads the PR again, saves signals, makes the plan and starts the row in `runs`; without work, the run ends there and no `agent` job starts. It needs Supabase and a token that can write labels and comments, and it runs no PR code. Design: Reviewer MVP and Steward MVP.

**Rules that make the split safe:**
1. `agent` has `permissions: {}` and no App key. It checks out with `persist-credentials: false` (trust-split spike: a write attempt returned 403).
2. `publish` never checks out or runs PR code. It treats `result/` as untrusted input: it validates the JSON schema, sizes, file paths and the API-call allow-list before any write.
3. `prepare` reads config only from the default branch (the trust boundary). The PR head is fetched as data for `agent`, never executed in `prepare`.
4. `route` and `prepare` can run in one job to save runner time; they stay logically separate.

**Artifacts (Proposal).** One versioned JSON schema in `packages/core`:
- `context/`: `pr.json`, `diff.patch`, `files/`, `comments.json`, `state.json`, `rules/` (REVIEW.md and includes), `ci-logs/` (Steward).
- `result/`: `actions.json` (the planned writes: comments, review comments, check output, labels, thread resolutions), `commits.bundle` (Steward), `usage.json` (tokens, cost, models), `trace.jsonl` (OpenCode events).

## 5. Event routing

The router is the `on:` block of the thin workflow plus `route` logic in `packages/core`. This is the event router in the PRD.

| Event | Reviewer | Steward | Approvals | Feedback |
| --- | --- | --- | --- | --- |
| `pull_request` opened, reopened, ready_for_review | run (mode `once`/`every_push`) | start watch (Steward auto-start) | evaluate | |
| `pull_request` synchronize | run (`every_push`, Reviewer incremental scope) | push by a person: start the counts again, then plan; push by the Steward: nothing | re-evaluate (Approvals: after a push) | |
| `pull_request` edited | | | re-evaluate (opt-out marker, body) | |
| `pull_request` closed | | stop, remove labels | | **resolution judge, feedback, missed bugs, Steward and Approvals signals** (for Approvals, `pr_closed` runs with no check and records the signal `reverted`) |
| `issue_comment` created | `@pr-agents review …` | `@pr-agents fix …`, `@pr-agents stop` | `@pr-agents approve`, `rerun approvals`, `resolve` | `@pr-agents feedback …` (explicit feedback) |
| `pull_request_review`, `pull_request_review_comment` | replies to findings (Reviewer replies) | only a submitted `pull_request_review` on a watched PR plans the open review threads (Steward: human review comments); `pull_request_review_comment` never starts a Steward run | re-evaluate (approval counting) | missed-bug candidates |
| `workflow_run` completed, CI workflows listed by name | | plan: fix failing or flaky check | | |
| `push` to any branch | | look for open PRs with a conflict, with this branch as base or head; send a `repository_dispatch` event for each (at most 3 for each push) | | |
| `repository_dispatch` `pr-agents-steward` from the Steward App | | a normal run for the PR number in the event | | |
| `repository_dispatch` `pr-agents-judge` from the nightly judge, `pr-agents-retry` after a failed run | a close run (judge) or the run again (retry) for the PR number in the event | | | |
| `schedule` (02:23 UTC), `workflow_dispatch` | nightly judge: send a `pr-agents-judge` event for each PR closed in the last 30 days with no judged close | | | |
| `pull_request` labeled, unlabeled (`pr-agents-steward-watching`) | | label added by a person with write access: start; label removed: stop | | |
| `check_run` completed, check `PR Agents Review` from the Reviewer App | | plan: Important findings to fix (Steward: Reviewer findings) | evaluate with new `reviewer/code_review` (Approvals reads the Reviewer result) | |
| `check_run` completed, `status` (non-Actions CI) | | plan: fix failing check | | |
| `schedule` (nightly) | | learned rules: open, follow and remove learned-rule PRs (no agent job) | | missed bugs from reverts; the candidates for learned rules come from the nightly sync of the failed cases |

**Approvals waits for Reviewer through `check_run`.** The Reviewer App creates its check run, so GitHub delivers the `check_run` event (tested in epic Platform). GitHub blocks this event only when Actions created the check suite. All agents share 1 thin workflow, and a `workflow_run` trigger on that workflow would start itself. When the check `PR Agents Review` completes, Approvals runs again and reads its output. The router accepts the check only from the Reviewer App.

**Steward wake-up.** An event only wakes the Steward. The Steward reads the current PR and plans the work; it does not act on the content of the event. The new triggers `push`, `repository_dispatch`, `labeled` and `unlabeled` start only the `steward` job of the thin workflow, so they cost no jobs of the other agents. GitHub starts no `pull_request` workflow for a PR that has a conflict, so the `push` trigger finds such PRs. Design: Steward MVP.

**Steward review comments.** Only a submitted `pull_request_review` wakes the Steward for human review comments, because a reply in a thread also sends a submitted review. A review does not start a stopped Steward or the watch of an unwatched PR, and it does nothing when `steward.comments` is off (default `true`). `collect` reads the open threads, and a thread is a problem when its first comment comes from a person with write access and its newest such comment is newer than the last one that the Steward handled. The key is `comment:<id of the first comment>`, and the column `steward_attempts.comment_id` keeps the ID of the newest person comment that the session saw. A comment session answers `fixed`, `too_large`, `no_change` or `cannot_fix`. A fix has at most 10 files and 300 lines (added plus deleted), checked in the untrusted job and again by `checkBundle` in `publish`. After a successful push, `publish` replies in the thread and resolves it. Every answer gets 1 reply, with the text "I made no change." when a `no_change` or `cannot_fix` text is empty. A failed push gives no reply, and the next run plans the thread again. After a person reverts a Steward fix of a thread, a new comment in that thread waits for `@pr-agents fix`.

**Steward instructions.** `route` takes `fix <instruction>` only from a person with write access (the PR author needs it too), and only from the first line of the comment. It cuts the text to 1000 characters and saves it with the database ID of the comment in `steward_watches.instruction` and `steward_watches.instruction_id`. `fix` without a text sets both to null, and a new `fix <instruction>` replaces the old values. `collect` plans the instruction as the first problem, kind `instruction`, key `instruction:<comment ID>`. A conflict stays the only problem of its run. An instruction session answers `fixed`, `too_large`, `no_change`, `cannot_fix` or `steering`. A `fixed` commit has the limit of a comment fix (10 files and 300 lines), checked in the untrusted job and again by `checkBundle`. After a change answer the instruction is handled, so the next plan does not repeat it. The answer `steering` writes a row with the result `steering`. While such a row has the key of the instruction of the watch, the steering is active: `collect` puts its text in the plan (`steering`), and each session whose problem is not the instruction gets it. A session outside the steering answers `skipped`. `publish` writes a row with the result `skipped` and the column `steward_attempts.instruction_id`, counts it as no attempt and posts no comment. The next plan leaves out a problem with such a row for the active instruction. `skipped` without an active steering, for the instruction problem, or for a merge conflict, and `steering` for another problem, become `cannot_fix`. `publish` posts the reply to an instruction as 1 new PR comment: `**Your instruction:** ` and the text (through `safeText`), then the text of a comment reply for the change answers, or for `steering` the sentence "I follow this instruction in the next runs on this PR, until a new `@pr-agents fix`." and the model text.

**Steward rules.** `collect` reads `.pr-agents/steward.md` from the default branch, never from the PR, and cuts it at 20 KB. Without the file, the plan has no Steward rules (`stewardRules` is null). The status comment names the instruction files that the Steward follows. The prompt orders its sources, strongest first: the rules of the Steward prompt, the instruction of the PR, `.pr-agents/steward.md`, `CLAUDE.md` and `AGENTS.md`, and the defaults of the prompt. The start and stop settings and the toggles are code and never reach the model. A review comment cannot change this order. Local mode reads the file from the base commit.

**Steward toggles.** The config keys `steward.checks` (failing checks and merge conflicts), `steward.findings` (Important findings of the Reviewer) and `steward.comments` default to `true`. `collect` leaves out a problem whose toggle is off, and each wait follows its own toggle. With `steward.checks: false`, a push starts no conflict run. An instruction works with all toggles off.

**Steward drafts, update and workflow files.** `steward.drafts` (default `false`): with `true`, the Steward starts on a draft PR as on a normal PR; bots and authors without write access stay skipped. `steward.update` (default `only_on_conflicts`): `when_behind` also sends, after a push to a branch, the PRs with that base and no conflict (at most 3 runs for each push, conflicts first). Such a PR gets 1 problem, "update with the base branch", alone in its run, and a clean merge needs no model session. It works also with `steward.checks: false`, and with an unknown merge state the run makes no update. `when_behind` updates the oldest PRs first. It never updates a PR whose head is the default branch. A PR whose head is another long-lived branch (for example `develop`) can still get updates, bounded by the push limits. An update counts as a push for the limits "5 pushes in a row" and "5 in 1 hour", and it is the only problem of its run. `never` makes no merge: a conflict gets 1 comment, and it comes again after a person pushes, sends `@pr-agents fix`, or adds the watching label again. `steward.workflows` (default `false`): With `true`, the Steward can write workflows that read the repo secrets. Only the thin workflow is protected. The Steward may change files in `.github/workflows/`, never the protected paths (`.github/workflows/pr-agents.yml` or `.yaml` in any letter case, and the entries `.github` and `.github/workflows`). The `agent` job checks this, and `checkBundle` in `publish` checks it again. `collect` outputs `workflows`. Then `publish` makes a token with `workflows: write` in a step that may fail (the App needs the permission, and each installation must accept it). Without that token, the normal push token is used, and GitHub refuses a workflow change as before.

**Nightly judge and retry.** The nightly run reaches `prepare` of the Reviewer, which finds the candidates (Supabase: PRs with a Reviewer run and no close run `done`, a close run of the last 6 hours counts; GitHub: PRs closed in the last 30 days), takes at most 5 within the monthly budget and sends 1 `repository_dispatch` event `pr-agents-judge` for each PR. The event starts a normal close run, and the nightly run itself starts no agent job. The retry works the same way: when a Reviewer run of `pr_opened`, `pr_pushed`, `@pr-agents review` or a close fails (not a cancel, not an invalid result, and only for the first attempt), `publish` sends 1 `repository_dispatch` event `pr-agents-retry`. Both dispatches use the Reviewer App token with `contents: write`. The commands `review always` and `review once` start no retry, because the retry has no command and would lose the subscription. The `steward` job accepts only the `pr-agents-steward` event, the `approvals` job none.

**Commands.** `route` parses only the first line of a new top-level comment, case-insensitive, with the prefix `@pr-agents`. It routes the text in the 3 layers of the PRD comment commands: exact words for `approve`, `stop` and `fix <instruction>`; a synonym table in `packages/core`; otherwise a Haiku 5.5 suggestion that runs nothing. It checks the commenter's permission live. Unknown commands get a help reply and nothing runs.

## 6. Agent designs

### 6.1 Reviewer (writes no code)

It never builds, runs or pushes code. Its `contents: write` is used only in `publish`, to resolve review threads.

```mermaid
sequenceDiagram
  participant P as prepare
  participant O as Orchestrator (agent job)
  participant F as Finders (parallel OpenCode sessions)
  participant V as Verifier (fresh session per candidate)
  participant PB as publish
  P->>O: diff, files, REVIEW.md rules, open findings, last reviewed SHA
  O->>O: scope (full or since last SHA: incremental scope), skip if diff unchanged (keep earlier result)
  O->>F: one lens each: logic, security, concurrency, API, AGENTS.md rules, each REVIEW.md "always check"
  F-->>O: candidate findings (file, line, claim, evidence)
  O->>V: each candidate
  V-->>O: confirmed or refuted, with reasoning
  O->>O: rank: merge duplicates, severity, caps and exclusions, match against open findings for auto-resolve and replies
  O-->>PB: actions.json (inline comments, summary, check output with JSON line, threads to resolve)
  PB->>PB: validate, then post as pr-agents-reviewer
```

- **Orchestration (Proposal).** A TypeScript orchestrator drives OpenCode sessions (`opencode serve` plus the SDK, or parallel `opencode run` processes). The pipeline order, merging and caps are code, not prompts. This keeps runs reproducible for the offline replay and lets the orchestrator stop at the per-run cost cap.
- **Models (model config).** Strong model for find and verify, cheap model for rank and summary. Review levels change the number of finders and the context size.
- **Stable finding IDs.** Hash of (file, normalized code anchor, category). The ID links the GitHub thread, the state marker and the Supabase row, so later runs can resolve or follow up (auto-resolve).
- **No shell.** The OpenCode profile denies `shell` (spike: `{ "action": "shell", "resource": "*", "effect": "deny" }`).
- **Reviewer local mode.** The same orchestrator runs from a developer machine and prints to the terminal. The offline replay uses this mode.

### 6.2 Steward (writes code)

```mermaid
sequenceDiagram
  participant P as prepare
  participant C as collect
  participant A as agent (OpenCode with shell)
  participant PB as publish
  P->>P: run rules, then save a start, a stop or a person's push
  P->>C: wake up for this PR (the runs of 1 PR wait in a queue)
  C->>C: read the current PR and the counts from Supabase, list the problems, apply the loop guards
  C->>A: plan, CI logs, findings, CLAUDE.md and AGENTS.md (default branch)
  A->>A: for each problem: diagnose, edit, run tests, one local commit
  A-->>PB: commits.bundle + 1 answer for each problem
  PB->>PB: validate the bundle, then read the live state, the stop and the limits again
  PB->>PB: push without force as pr-agents-steward, then post the undo command with each commit SHA
```

- **Shell is allowed** in the `agent` job, because Steward must run tests and lockfile tools (Steward: failing check, lockfiles and generated files). The job has no GitHub token, so a hostile test can only reach the capped model key and the PR code.
- **Merge conflicts:** `agent` merges the base branch locally; the merge commit travels in the bundle.
- **Re-runs of flaky checks:** the agent answers `flaky`; `publish` calls the Actions API with the Steward token.
- **Loop guards** live in `collect` and `publish`, with counts read from Supabase (the tables `steward_watches`, `steward_attempts` and `steward_signals`), not from the model and not from a comment. Without an answer of Supabase there is no push.
- **Tokens.** Only `publish` makes a token with `contents: write` and `actions: write`. When `collect` outputs `workflows`, `publish` also tries a token with `workflows: write` in a step that may fail, and falls back to the normal push token. `prepare` makes a second token with `contents: write` only for a `push` event of the Steward and for the nightly run of the Reviewer, because `repository_dispatch` needs it. For the nightly run of the Steward it makes one with `contents: write` and `pull-requests: write`, to open learned-rule PRs.
- **Concurrency:** queue, not cancel, so a push is never half-published.

### 6.3 Approvals (deterministic, LLM only for classifiers)

```mermaid
flowchart LR
  P["prepare: policy from default branch,<br/>facts (files, authors, reviews, base),<br/>Reviewer check output"] --> C{"custom classifiers<br/>needed?"}
  C -- no --> E
  C -- yes --> A["agent: run classifiers<br/>(OpenCode, read-only, classifier budget)"]
  A --> E["evaluate in publish (trusted):<br/>rules, seats, verdict combining"]
  E --> PB["check 'PR Agents Approvals', comment,<br/>review when all rules approve"]
```

- **The decision is code.** The policy parser, validator and evaluator are deterministic TypeScript in `packages/approvals`. In epic Approvals MVP the `agent` job only answers the question `reviewer/diff`, with a model, when a rule under `reuse` needs it. In epic Approvals complete, custom classifiers also use it: the `agent` job asks them in rounds, in the order of `run` (`sequential` or `parallel`), then `publish` evaluates again. Each session has a read-only `code` tool or none, and its own budget and deadline. Classifier output is data that the evaluator reads. Definitions come from the default branch (Approvals: custom classifiers). `publish` checks each tool request (comment, labels, reviewers) against the definition and the hard limits, in enforce mode and not on a fork.
- **Findings and resolve.** A classifier with the tool `findings` reports findings with a severity. `publish` checks each finding against the definition and the hard limits, gives it an ID `f-<8 hex characters>` and, in enforce mode on a PR from the same repo, opens a review thread for it (at most 16 open threads for each classifier; a finding with a file and no line gets none). `collect` reads the threads and the command `@pr-agents resolve`, and the evaluator decides who may close a finding from `findings.resolution` (a person with write access only; a bot or an App never). The step `resolve` of `publish` in `.github/workflows/execute.yml` makes the token with `contents: write` for the Reviewer and for Approvals, and only the calls that resolve a thread use it. When the evaluator stops early ("Change too large" or "Changes requested"), a resolve request closes nothing. Observe mode and fork PRs write no thread.
- **Merge gate (merge-gate spike).** GitHub does not count App approvals. The required check `PR Agents Approvals`, pinned to the Approvals App, is the gate (Approvals: recommended ruleset). The bot's approving review is for information.
- **Bot PRs.** Approvals also runs automatically on bot PRs from the same repo, so the required check always arrives. The normal policy decides, and a bot never fills a seat (Approvals: bot PRs). A run that Dependabot starts reads its keys from the Dependabot secrets of the repo.
- **Policy changes in a PR** are validated only (Approvals: policy file, validation); the evaluator always uses the default-branch policy.

### 6.4 Feedback and evals

```mermaid
flowchart LR
  CL["PR closed"] --> J["judge job (agent split):<br/>each finding fixed / not_fixed / unclear (resolution judge)"]
  CL --> S["signals (trusted):<br/>reactions, replies, reverts, Steward outcomes (feedback and agent signals)"]
  N["nightly schedule"] --> M["missed bugs,<br/>rule mining for learned rules"]
  J --> SB[("Supabase")]
  S --> SB
  M --> SB
  SB --> Q["Langfuse review queue (failed-case dataset)"]
  Q -- "human confirms" --> D["eval dataset"]
  D --> E["evals workflow in pr-agents:<br/>Langfuse experiment run on every prompt/model change (offline replay)"]
  M -- "rule with support from 3 PRs" --> RP["PR to REVIEW.md<br/>(human merges)"]
```

- The judge needs an LLM and reads code, so it uses the same `prepare` / `agent` / `publish` split.
- **Learned-rule PRs** need contents write, so the Steward App opens them (Proposal). Root `REVIEW.md` is a protected file (Approvals: protected files), so a human must approve.
- **One replay for each agent.** `eval.yml` has 1 replay for the Reviewer, 1 for the Steward and 1 for Approvals. Each starts when a path of its agent changes, and a shared path starts each replay that has it on its list. `package-lock.json` is on all 3 lists, because it sets the OpenCode version. The Steward replay runs the cases of `evals/steward-cases.json` and uses the same gate rule. The Supabase table `eval_runs` has the column `agent`, so each gate compares a run only with runs of its own agent.
- **Eval replay** is the workflow `eval.yml` in `pr-agents` that writes to Langfuse Cloud (tested in the eval spike). A PR or a push to `master` that changes `packages/reviewer`, `opencode/`, `evals/`, `package-lock.json` or the model and config code of `packages/core` starts it; it can also start by hand. The prompts are in `packages/reviewer/src`, not in a `prompts/` folder. It upserts the cases into the Langfuse dataset `pr-agents-reviewer`. It does not call `dataset.runExperiment`: it marks the trace of each case with the OpenTelemetry attributes `langfuse.experiment.*` (the dataset is made over REST), with the run name `<commit SHA> <event>`. The task checks out the case head in a git worktree and runs the orchestrator in Reviewer local mode through one `opencode serve`. The scores of each case (precision, recall, false positives, cost; a finding matches a known bug on the same file within 3 lines) and the totals go to Langfuse, and the row goes to the Supabase table `eval_runs`. Langfuse stores the runs, so 2 commits compare side by side. The review step runs as the user `pr-agent` with only the model key, and a later step with the Langfuse and Supabase keys writes the scores. The first cases are about 10 planted-bug PRs in the sandbox.
- **Failed-case tables.** `failed_cases` has 1 row for each candidate (unique on repo, PR, source and key; status `candidate`, `confirmed` or `rejected`; `trace_id` and `queue_item_id` link it to Langfuse). `eval_cases` has 1 row for each confirmed Reviewer case: the PR number, the base and head SHA, the expected bugs and the not-bugs. The step `Cases` of `eval.yml` merges `eval_cases` with the planted cases. A real case fetches `refs/pull/<number>/head`, because the branch of a merged PR is often deleted.
- **Failed-case sync.** The close publish job queues each new row in the Langfuse queue `pr-agents-failed-cases` at once. The workflow `failed-cases.yml` (03:17 UTC, `workflow_dispatch`, secrets `SUPABASE_*`, `LANGFUSE_*` and `GITHUB_TOKEN`) is separate from `eval.yml`, so the job of the required check keeps its triggers. It queues the rows that Langfuse missed at close, makes candidates from bad Steward fixes and from fix PRs, and applies the scores `failed_case`. The latest score decides; `rejected` after `confirmed` removes the `eval_cases` row and archives the dataset item. It exits with 1 on an error, and the next run does the work again.
- **Limits.** Until the nightly judge of phase 3 (reliable runs) exists, fix PRs are read from `pr-agents` for each repo with a Reviewer run in the last 30 days. Fix PRs and real-case replays need public repos, because the clones use no token. A real case that cannot be fetched is an error case and fails the gate until it is removed.

## 7. Data and state

### 7.1 Per-PR state

| Agent | Where the hidden JSON marker lives | Why |
| --- | --- | --- |
| Reviewer | Output of its check run `PR Agents Review` | Only the Reviewer App can change its check run, so humans cannot edit the state (Proposal; the PRD allows comment or check output). |
| Steward | Supabase (the tables `steward_watches`, `steward_attempts` and `steward_signals`). The "PR Steward" status comment has no hidden marker; its ID is a column of `steward_watches`. | The loop guard needs counts that a person cannot edit, and a stop must not depend on a comment. |
| Approvals | Output of its check run `PR Agents Approvals` | Same reason as Reviewer. |

For the Reviewer, the findings live in review threads. The marker holds only the findings that have no thread.

Check run output has a size limit (65,535 characters per text field), so the marker holds IDs, SHAs and counts, not finding bodies.

The Approvals marker also holds the findings of its classifiers (`findings`) and the closes that a person with write access made (`closes`). A close stays in the marker, so a later change of the list or of the access does not open the finding again. When the marker is too big, `publish` drops, oldest first: the closed findings, the results of advisory and unnamed calls, the texts of open findings, the oldest results, and last the open findings that have no thread. The table `approvals_decisions` keeps the findings without their texts in the column `classifiers`.

### 7.2 Outcome store (Supabase)

```mermaid
erDiagram
  runs ||--o{ findings : produces
  runs ||--o{ steward_attempts : produces
  steward_watches ||--o{ steward_attempts : "has"
  steward_watches ||--o{ steward_signals : "has"
  runs ||--o{ approvals_decisions : produces
  findings ||--o{ feedback_events : receives
  findings ||--o| finding_outcomes : "judged as"
  candidate_rules }o--o{ feedback_events : "supported by"
  eval_cases }o--|| findings : "from (optional)"
  failed_cases ||--o| eval_cases : "confirmed as"
  runs {
    uuid id
    text repo
    int pr
    text agent
    text head_sha
    text agent_version
    text model
    text review_md_hash
    numeric cost_usd
    text trace_id
  }
```

- Epic Platform creates only the table `runs`. Each later epic adds its own tables. The Steward adds `steward_watches` (1 row for each PR, with the columns `instruction` and `instruction_id`), `steward_attempts` (1 row for each problem in a run, with the kinds `comment` and `instruction`, the results `steering` and `skipped`, and the column `instruction_id`) and `steward_signals` (1 row for each signal). Approvals adds `approvals_decisions` (1 row for each completed evaluation: the run, the PR, the head commit, the mode, the conclusion, the deciding rules, the seats, the classifier results, and later the signal `reverted`). The Approvals complete epic adds the columns `classifiers` (the results) and `dismissed_at`. The table `eval_runs` accepts the value `approvals` in its column `agent`.
- Only trusted jobs write, with the service key. Row-level security stays on for any other client.
- **Budget (cost control):** `route` sums `runs.cost_usd` for the repo and month before it starts a run; the orchestrator stops at the per-run cap; the provider's key cap is the last hard limit.

### 7.3 Traces

**Proposal:** the `agent` job writes OpenCode events (`--format json`) and token usage to `result/trace.jsonl`; `publish` sends them to Langfuse. The Langfuse key then stays out of the untrusted job, and a run that fails before `publish` still leaves its trace in the artifact.

## 8. Security review

| Threat | Path | Control |
| --- | --- | --- |
| Prompt injection makes an agent write | PR text or code steers the model | Model has no GitHub token; `publish` allow-list; Reviewer has no shell |
| Hostile code steals secrets | Steward runs PR tests | Only the capped model key is in `agent`; App keys, Supabase and Langfuse keys are not |
| Fake "passing" Approvals check | Another workflow posts a check with the same name | Ruleset pins the check to the Approvals App (Approvals: recommended ruleset) |
| Config changed in the PR | PR edits `REVIEW.md` or the policy | Read from the default branch only (trust boundary); policy PRs only validated (Approvals: policy file) |
| Command from an outsider | Comment on a public repo | Live permission check (comment commands); bots ignored |
| Feedback poisoning | Fake replies to train rules | Only write-access feedback counts (feedback trust); rules become active only through a human-merged PR (learned rules) |
| Runaway Steward | Fix, fail, fix loop | Attempt and push limits in trusted code (Steward loop guard) |
| Fork PR with secrets | `issue_comment` command on a fork | `agent` gets only the capped key; nothing is pushed to forks (drafts and forks) |
| A person hides a change in a bot PR | Push to the bot branch, or a false bot name in a commit, under a rule with `seats: 0` | The rule tests `ALL pr/authors`, and each account that pushed is in `pr/authors`, and a gap in the push record adds `unknown` (Approvals: bot PRs) |
| Stolen Reviewer App key | The key can push code | Only 1 separate token in `publish` asks for `contents: write`; rotate the key on suspicion |
| Approval without a human | Bot code plus bot approval | `bot:steward` in `pr/authors`; a policy can require a human (Approvals: author seat) |

**Remaining risk:** the capped model key and the code of a public repo can leave the runner, because hosted runners do not filter outbound traffic. Accepted for v1; rotate the key on suspicion.

## 9. Runtime cost and limits

- **Jobs per event.** Up to 4 jobs per agent run (5 for the Reviewer and the Steward), and up to 3 agents per event. Each job has about 20 to 40 seconds of start-up. Public repos have free Actions minutes; private repos pay for them. Merging `route` and `prepare` into one job, and skipping agents early in `route`, keeps the count down.
- **Artifacts.** Upload and download add seconds per job. Keep `context/` small: send the diff and the files the diff touches, and let `agent` read the rest from its own checkout.
- **GitHub API.** Each App installation has its own rate limit, so 3 Apps also spread the load.
- **Model cost.** Per-run cap in the orchestrator, monthly cap per repo in `route`, provider key cap as the hard stop.

## 10. Architecture review: weak points and checks to do

| # | Weak point | Impact | Proposed action |
| --- | --- | --- | --- |
| 1 | ~~OpenCode v2 orchestration API not tested~~ | Resolved by the OpenCode orchestration spike | Use `opencode serve` + `@opencode/client`: parallel sessions work, `session.wait` and `message.list` give results, server ready in 0.6 s. `opencode run --format json` stays as a fallback. |
| 2 | ~~4 jobs per run is slow~~ | Resolved by the job start-up spike: 47 to 64 s for 4 jobs, 37 to 39 s for 3 jobs | Merge `route` into `prepare` by default (saves about 15 s) |
| 2a | ~~The model provider returns no token usage~~ Resolved: OCP v3.45.0 returns usage, and OpenCode computes cost from the Claude list prices in the `cost` block of each model in `opencode/*.jsonc` | None | The `opencode/` profiles are the one place for prices. The orchestrator reads cost per session from `session.get` (not `session.stats`, which adds up all sessions) and stops at the per-run cap |
| 2b | Parallel `opencode run --standalone` processes can fail to start ("Standalone server exited before reporting readiness", 1 of 5 runs in the OpenCode orchestration spike) | A finder is lost | Use one `opencode serve` per run with parallel sessions; this is the default since the OpenCode orchestration spike |
| 2c | ~~Where evals run and where results are stored~~ | Resolved by the eval spike | A workflow in `pr-agents` runs the Langfuse experiment on a prompt or config push; scores and traces are stored in Langfuse Cloud. Next: a gate step that compares the run scores with the last `main` run (the offline replay threshold) |
| 3 | `workflow_run` lists in each repo can go stale | Steward misses a CI failure | Stale-list warning (event router); a setup check in `pr-agents` that compares lists |
| 4 | ~~Comment-based Steward state can be edited by write users~~ | Resolved by the Steward MVP design | The Steward state and loop counts are only in Supabase; the status comment has no marker |
| 5 | Supabase is a hard dependency of `route` (budget) | Supabase outage stops all agents | On a Supabase error, allow the run and rely on the per-run and key caps. The Steward is the exception: without an answer of Supabase it does not push |
| 6 | The resolution judge is an LLM | Wrong main metric | Spot-check 20 judged PRs by hand before trusting the dashboard |
| 7 | Approvals scope is large (full policy language) | Long epics Approvals MVP and Approvals complete | Evaluator is pure code with a test table per Approvals rule; build the test cases from the Claude Approvals docs |
| 8 | Reusable workflows from `pr-agents` must be callable from target repos | Setup failure | The target repos are public, so `pr-agents` is public too (a private repo's workflows are not callable from public repos); pin `@v1` tags; the run version records the SHA. Secrets stay in each target repo |

## 11. Decisions confirmed (13 Dec 2026)

All 7 design calls below were confirmed by the owner. Sections that say **Proposal** for these items are now decided.

1. Monorepo `pr-agents` with TypeScript on Node 24.
2. 4 logical steps per run (`route`, `prepare`, `agent`, `publish`). `route` and `prepare` are 1 job.
3. Approvals runs again when the Reviewer check completes. First decided with `workflow_run`; changed to `check_run` with the owner's approval of the Platform plan (13 Dec 2026).
4. Reviewer and Approvals state in their check-run output; Steward state in Supabase only (changed by the Steward MVP design, 14 Dec 2026; first decided as a comment with Supabase for counts).
5. Traces leave through `publish`, so the Langfuse key stays out of `agent`.
6. The Steward App opens learned-rule PRs.
7. The orchestrator is code that drives OpenCode sessions; prompts do not control the pipeline order.
