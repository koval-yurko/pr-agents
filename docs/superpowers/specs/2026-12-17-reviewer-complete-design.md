# Reviewer complete: design

Dec 17, 2026 · Status: draft, waiting for the approval of the owner

Sources: [epics](../../epics.md) (section "Reviewer complete"), [PRD](../../PRD-opencode-pr-agents.md) (sections "Agent 1: Reviewer" and "Feedback and evals"), [system design](../../system-design.md) (sections "Reviewer" and "Feedback and evals"), [Reviewer MVP design](2026-12-14-reviewer-mvp-design.md). Where this document differs from them, this document is newer. The section [Changes to other documents](#changes-to-other-documents) lists the differences.

## Intent

The Reviewer MVP finds bugs and measures if its findings are correct. This epic adds the loop that makes it better, and a guard so that it does not become worse. The owner wants the score gate first: from now on, each change to a prompt, a model or the orchestrator of any agent must pass it. The failed-case dataset starts early, because it grows only with time.

**Success (the "Done when" of the epic):**
- A prompt change with lower scores fails its gate.
- A confirmed failed case goes into the eval dataset.

**Also in scope:** retry and re-run, tip comments, the subscriptions `review always`, `review once` and `review stop`, a nightly judge, `@file.md` includes, protected rules, review levels, local mode `/review`, missed bugs, the review queue in Langfuse, and learned rules as PRs to `REVIEW.md`.

**Failure, even if it works technically:**
- The gate fails a good change because of random model noise, so people stop trusting it.
- The gate is skipped on a PR, and a required check then blocks that PR forever.
- A failed case enters the eval dataset without a human confirmation.
- Feedback from strangers or bots changes the dataset or the rules.
- A learned rule becomes active without a human merge.

**Not in this epic:** a Steward replay (bad Steward fixes go to the queue, but no Steward eval runs on them), an eval of Approvals, and a gate on cost.

## Decisions by the owner

1. 1 design document for the whole epic, built in 4 phases. The gate and local mode come first.
2. **Gate rule.** The gate fails when recall drops by 1 known bug or more, or precision drops by more than 0.1, compared with the last `master` run. When a score drops, the cases that became worse run 1 more time. The gate fails only when the second run also drops.
3. **Baseline.** Each replay writes 1 row to a new Supabase table `eval_runs`. The gate reads the last `master` row. Each replay also writes a Langfuse dataset run, so a person can compare 2 runs side by side.

## Approaches

**For the baseline of the gate:**

| Approach | For | Against |
| --- | --- | --- |
| **Supabase row and Langfuse dataset run (chosen).** | 1 simple query for the gate. Supabase already keeps the eval history. Langfuse keeps the traces and the view. | 1 more table. |
| Langfuse only | No new table. | The gate depends on the Langfuse read API and on the run names. |
| Live sandbox PRs, as `evals/compare.ts` does now | No local mode is needed. | Slow, it fills the sandbox with PRs, and it cannot replay a case from another repo. |

**For the gate rule:**

| Approach | For | Against |
| --- | --- | --- |
| **Drop with a tolerance, then a second run of the worse cases (chosen).** | A real drop fails. Noise costs only a small second run. | A small real drop under the tolerance can pass. |
| Any drop fails | Simplest and cheapest. | Noise blocks good changes. |
| Master and the change in 1 job, 2 runs each | Most exact. | About 4 times the cost and the time. |

**For the Langfuse calls:** plain REST, as `packages/core/src/scores.ts` and `traces.ts` do now. The SDK and `dataset.runExperiment` of the eval spike are not added. This is my call: the replay needs only 4 calls (dataset item upsert, trace, dataset run item, score), and 1 more dependency is not worth it.

## Facts from the code (17 Dec 2026)

- `runReview(context, runner, dir)` in `packages/reviewer/src/handler.ts` needs no GitHub client. It reads the diff with `git` in `dir`, and all other input comes from `context.input`. So local mode only has to build a `RunContext` from a local branch.
- The prompts are TypeScript strings in `packages/reviewer/src/*.ts`. There is no `prompts/` folder. The models are in `opencode/opencode.json`, and the stages and default models in `packages/core/src/config.ts`.
- `evals/compare.ts` compares only the posted findings of live sandbox PRs. No code uses a Langfuse dataset yet.
- `packages/core/src/commands.ts` already parses `review always`, `review once` and `review stop`. No handler uses them, and `route.ts` already treats `review always` and `review once` as review starts.
- `templates/pr-agents.yml` has no `schedule` trigger.
- The rank step in `packages/reviewer/src/rank.ts` applies `REVIEW.md` through 2 values only: `drop` (findings to exclude) and `nitLimit`. Code applies both.
- The finders have 1 lens for each "Always check" item, at most 5 (`MAX_ALWAYS_LENSES` in `find.ts`).
- `opencode/opencode.json` has the models Fable 5.2, Opus 5.5, Sonnet 5.5 and Haiku 5.5, so all review levels of the PRD are possible.
- GitHub starts no `pull_request` workflow when a PR has a merge conflict or no known merge state. This is also true for a close event (README, "Proven mechanics").
- A skipped job never reports its check, so a required check that is skipped blocks the PR.
- A fork PR gets no secrets on a `pull_request` event, so no App can post on it.

## Facts from the sandbox

Tested on 17 Dec 2026, before the owner approved this design.

| Fact | Evidence |
| --- | --- |
| The "Re-run" button of the App check `PR Agents Review` starts no workflow. A click set the check suite of the Reviewer App to `queued`, but neither the thin workflow nor a probe workflow with `check_run: { types: [rerequested, requested_action] }` started. GitHub sends the event only to the webhook of the App, and the Apps have no server | Sandbox PR 6, check 152405108925, check suite 133818741582; probe added in sandbox PR 105 and removed in PR 106 |
| A user token with the `repo` scope gets HTTP 404 from `POST /check-runs/{id}/rerequest` and `POST /check-suites/{id}/rerequest` for a check of the App | Same check |
| The Langfuse API creates a score config (`POST /api/public/score-configs`, categorical with `categories: [{label, value}]`) and an annotation queue (`POST /api/public/annotation-queues` with `name` and `scoreConfigIds`) | The queue `pr-agents-failed-cases` and the score config `failed_case` (`rejected` 0, `confirmed` 1) now exist in the Langfuse project. Phase 2 uses them |
| `POST /api/public/annotation-queues/{queueId}/items` with `objectId` (the trace ID) and `objectType: TRACE` adds a trace. An item has only `status` (`PENDING` or `COMPLETED`), `objectId` and times, no score | Test item on a Reviewer trace, deleted after the test |
| The score of a person is a normal score on the trace with `source: ANNOTATION`, `queueId` and `configId`. `GET /api/public/v3/scores?queueId=<id>&name=failed_case&fields=details,subject,annotation` finds it. Without `fields=subject` the answer has no trace ID. The score appeared about 1 minute after the write | Test score, deleted after the test |
| The REST API has no write call for dataset runs any more: `/api/public/experiments` and `/api/public/experiment-items` are read only. An experiment run is written with OpenTelemetry attributes (`langfuse.experiment.*`) on the trace, which `packages/core/src/traces.ts` already sends. So the replay writes its Langfuse run in this way, and still adds no dependency | The OpenAPI file of Langfuse Cloud and `https://langfuse.com/integrations/native/opentelemetry/experiments.md`, read on 17 Dec 2026 |
| `GET /api/public/traces/{id}` answers HTTP 410: Langfuse removed it on 16 Nov 2026. Use `GET /api/public/v2/observations` | Same test |

## The phases

| Phase | Content | Done when |
| --- | --- | --- |
| 1. The score gate | Local mode and `/review`, the offline replay, the table `eval_runs`, the gate workflow in `pr-agents` | A prompt change with lower scores fails its gate |
| 2. The failed-case loop | Disputes in the final judgement, missed bugs, the review queue in Langfuse, the confirmation sync, the table `eval_cases`, bad Steward fixes in the queue | A confirmed failed case goes into the eval dataset, and the next replay uses it |
| 3. Reliable runs | The nightly judge, the subscriptions, retry and re-run, tip comments | A closed PR without a close run gets its outcomes from the nightly run |
| 4. Rules and levels | Review levels, `@file.md` includes, protected rules, learned rules | A learned rule with support from 3 PRs arrives as a PR to `REVIEW.md` |

Each phase is 1 or more PRs to `pr-agents`. Phase 2 needs phase 1, because a confirmed case is only useful when the replay runs it. Phases 3 and 4 do not depend on each other. Phase 4 changes prompts, so the gate of phase 1 checks it.

## Phase 1: the score gate

### Local mode

A new file `packages/reviewer/src/local.ts` is the entry point:

```
node packages/reviewer/src/local.ts [--base <ref>] [--head <ref>] [--level quick|standard|deep] [--json]
```

- `--base` defaults to the merge base of `HEAD` with the default branch of `origin`. `--head` defaults to `HEAD`.
- It builds a `RunContext` with trigger `command`, so `runReview` does a full review and never keeps an earlier result. The input has no state and no known findings.
- The rules come from the files in the working tree at `--base`, with the same `rulePaths` and size limit as `rules.ts`. `readRules` gets a second source: a small reader over `git show <base>:<path>` in place of the GitHub client.
- It starts 1 `opencode serve` with the same `opencode/opencode.json` and the same `Runner` as the `agent` job. The model key comes from `MODEL_API_KEY` in the environment.
- It prints the findings, grouped by severity, with `path:line`, the title and the explanation. With `--json` it prints the `ReviewResult` as JSON. The replay uses the same function, not the printed text.
- The cost cap is the Reviewer cap of the config defaults.

**The OpenCode command `/review`.** A file `opencode/command/review.md` runs the same entry point through a shell line and shows its output. This is my call: an OpenCode command is a prompt template, so the orchestrator itself cannot be the command. The README explains how to copy the file into a local OpenCode config.

### The offline replay

A new file `evals/replay.ts`:

1. **Cases.** It reads `evals/cases.json` (the 10 planted cases, not changed) and the confirmed rows of `eval_cases` in Supabase (phase 2; empty in phase 1). Each case has a repo, a base SHA, a head SHA, `bugs` (expected findings) and, new for real cases, `notBugs` (findings that a human confirmed as wrong). A case from `cases.json` gets the repo `koval-yurko/pr-agents-sandbox`.
2. **Checkout.** For each repo, 1 bare clone in a cache folder. For each case, a `git worktree` at the head SHA.
3. **Review.** It calls the local-mode function on base and head, at level `standard`, with up to 3 cases in parallel. Each case gets its own Langfuse trace.
4. **Scores for each case.** A finding matches an expected bug in the same file within 3 lines, with the `pair` function of `compare.ts` (moved to a shared file, with no change in its logic).
   - `recall`: found bugs / expected bugs. A case without bugs has no recall.
   - `false_positives`: for a planted case, each finding that matches no bug. For a real case, only the findings that match a `notBugs` entry. Other findings on a real case are unknown, because nobody checked them.
   - `precision`: matched findings / (matched findings + false positives). A case without findings has no precision.
   - `cost_usd`.
5. **Totals.** Recall is the sum of found bugs over the sum of expected bugs. Precision is the sum of matched findings over the sum of matched findings and false positives. The total cost is the sum. These are totals over all cases, not averages of the cases, so a case with 3 bugs counts 3 times.
6. **Write.** 1 row in `eval_runs`, and in Langfuse 1 dataset run with the name `<commit SHA> <event>`, 1 dataset run item for each case, and the scores of each item and of the run.

**Errors.** A review that `runReview` marks `incomplete` (a finder or a verify failed, or the cost or time limit stopped it) counts as an error, the same as a lost checkout or a model error. An error case runs 1 more time at once, in the same replay. When it fails again, it has the status `error` and no scores. A replay with an `error` case never passes the gate: the gate needs a complete run. This is my call: 1 temporary API error in 10 cases is likely, and it must not fail a good change.

**Isolation.** The replay runs case code from target repos, and from phase 2 on these are real PRs. So the replay keeps the split of `execute.yml`. The review step runs as the user `pr-agent`, with only `MODEL_API_KEY`, and writes the results to a file. A second step as `runner`, with the Supabase and Langfuse keys, reads that file, computes the scores and writes them. A prompt injection in a case can then reach only the capped model key. This is my call.

**Only public repos.** `pr-agents` is public, so its job logs and summaries are public. A case from a private repo is not added to `eval_cases`: the sync sets it to `rejected` with the reason "private repo". The replay has no credential to clone a private repo. This is my call, because all repos are public now (PRD, "Open questions").

### The table `eval_runs`

| Column | Content |
| --- | --- |
| `id` | uuid |
| `commit_sha`, `branch`, `event` | the `pr-agents` commit, its branch, `push`, `pull_request` or `workflow_dispatch` |
| `cases` | number of cases |
| `found`, `expected`, `matched`, `false_positives` | the totals of the scores |
| `recall`, `precision` | numbers from 0 to 1, or empty |
| `cost_usd` | the total cost |
| `results` | JSON: for each case its ID, status, found bugs, false positives and cost |
| `status` | `complete` or `error` |
| `created_at` | time |

Same access rules as the other tables: row-level security on, only the service role reads and writes.

### The gate workflow

A new workflow `.github/workflows/eval.yml` in `pr-agents`:

- **Triggers:** each `pull_request` to `master`, each `push` to `master`, and `workflow_dispatch`.
- **It runs on each PR.** A first step compares the changed paths with the list below. When no path is on the list, the job ends at once with success and the text "No prompt, model or orchestrator change". The job is never skipped by an `if`, so a required check always arrives.
- **The paths:** `packages/reviewer/**`, `packages/core/src/opencode.ts`, `packages/core/src/config.ts`, `opencode/**`, `evals/**`. The list is in 1 place in the workflow file. Later epics add their own prompt paths to it.
- **On a PR:** run the replay, then compare with the newest `complete` row of `eval_runs` with `branch = master`.
  1. Fail when `found` of the PR is lower than `found` of master by 1 or more on the same cases, or when `precision` is lower by more than 0.1.
  2. When it fails, run once more only the cases with fewer found bugs or more false positives than in the master run. Replace their results and compute the totals again. Fail only when the new totals still fail.
  3. When master has no complete row, pass, and say so in the job summary.
  4. The comparison uses only the cases that both runs have. New cases are reported, but they do not count for the gate until a master run has them.
- **On a push to master:** run the replay and write the row. This row is the new baseline. A push to master that drops the scores does not fail, but its job summary shows the drop.
- **Output:** the job summary has a table of the totals of the PR and of master, the cases that changed, and the link to the Langfuse dataset run.
- **Secrets** of the `pr-agents` repo: `MODEL_API_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`. The review step sees only `MODEL_API_KEY`, as described under "Isolation" in [The offline replay](#the-offline-replay).
- **Fork PRs to `pr-agents`** get no secrets. The job then fails with the text "The eval needs the secrets of pr-agents; a maintainer runs it with workflow_dispatch on this branch". This is my call: the repo has 1 owner now.
- **Required check:** after the proof, the ruleset of `pr-agents` requires the check of this job on `master`.

**Cost.** 1 replay of the 10 planted cases costs about $0.50 to $0.80. A failed PR adds a second run of only the worse cases.

### Proof for phase 1

1. Unit tests: the scores and totals, the gate rule with the second run, the path filter, a missing baseline, an `error` case.
2. Live: a push to master writes the first baseline row.
3. Live: a test PR to `pr-agents` that makes a prompt clearly worse (for example, it removes the lens for logic and edge cases) fails the gate, also after the second run. The PR is then closed without a merge.
4. Live: a PR that changes only the README passes at once without model cost.

## Phase 2: the failed-case loop

### Where a failed case comes from

| Source | Rule | Expected result |
| --- | --- | --- |
| **Wrong finding** | The final judgement is `not_fixed`, and trusted feedback disputes it: a 👎, or a reply that says the finding is wrong | `notBugs`: the path and line of the finding |
| **Missed bug from a human comment** | On a closed PR, a review comment of a person with write access names a bug that no finding covers | `bugs`: the path, the line and the text of the comment |
| **Missed bug from a revert or fix PR** | A PR merged within 30 days after a reviewed PR reverts it, or changes lines that the reviewed PR added, and its title, branch or labels say "fix", "bug" or "revert" | `bugs`: the lines of the reviewed PR that the fix changed |
| **Bad Steward fix** | A Steward signal `reverted`, or the same check fails again after a Steward push | Kept for a later Steward eval. Not used by the Reviewer replay |

Feedback from people without write access and from bots never makes a failed case.

**Disputing reply.** The final judgement (`runFinal`) already reads the replies of each finding. It gets 1 more output field for each finding: `disputed`, true when a trusted reply says the finding is wrong. This is a prompt change, so the gate of phase 1 checks it.

**Missed bugs from human comments.** The close run already collects the replies on Reviewer threads. It also collects the other review comments of people with write access, cut to the same limits. The judge step asks the model, for each comment, if it names a bug in the PR and if a finding covers it. A "yes, not covered" answer is a missed-bug candidate.

**Missed bugs from revert and fix PRs.** The nightly run of phase 3 checks the PRs merged in the last day. For each one that has a revert title or the words above, it reads which deleted lines come from a reviewed PR that was merged in the last 30 days, with `git blame` on the base commit. No model is used. When phase 3 is not built yet, a manual `workflow_dispatch` of the nightly run does the same.

### The table `failed_cases`

1 row for each candidate: the repo, the PR, the source, the finding ID (when there is one), the base and head SHA, the expected result as JSON, the Langfuse trace ID, the Langfuse queue item ID, the status (`candidate`, `confirmed`, `rejected`) and the time. Unique by repo, PR, source and finding ID or line.

### The review queue in Langfuse

- 1 annotation queue `pr-agents-failed-cases`, with 1 score config `failed_case`, categorical: `confirmed` or `rejected`.
- The trusted job that finds a candidate saves the row. It then writes 1 small trace `failed-case` for that candidate and adds this trace to the queue. A review trace can have more than 1 candidate, but a queue score belongs to a whole trace, so each candidate needs its own trace. The trace holds the candidate ID, the source, the PR link, the finding, the comment or the fix PR, the expected result, and the ID of the review trace (or of the close run, for a missed bug).
- A person opens the queue in Langfuse, reads the case, and sets the score `confirmed` or `rejected`.

### The confirmation sync

A small job in the nightly run of `pr-agents` (a `schedule` in `eval.yml`, and `workflow_dispatch`) reads the scores with `GET /api/public/v3/scores?queueId=<queue>&name=failed_case&fields=details,subject,annotation`. The trace ID of the score (`subject.id`) finds the row in `failed_cases`. A trace can have more than 1 candidate, so the candidate ID is in the trace metadata, and the queue holds 1 trace for each candidate. This is my call. For each `confirmed` score, it:
1. sets the row in `failed_cases` to `confirmed`,
2. adds 1 row to the new table `eval_cases` (the case ID, the repo, the base and head SHA, the title, `bugs`, `notBugs`, the agent, and the ID of the failed case),
3. upserts the case as an item of the Langfuse dataset `pr-agents-reviewer`.

A `rejected` score sets the row to `rejected`. The next replay of phase 1 reads `eval_cases`, so the case is in the next run. It counts for the gate after the first master run that has it.

The dataset name `pr-agents-reviewer` is new. The spike dataset `pr-agents-reviewer-planted` is not used any more.

### Proof for phase 2

1. Unit tests: each source rule, trusted and not trusted feedback, the sync for `confirmed` and `rejected`, a second sync of the same case.
2. Live: on a sandbox PR, the owner gives a 👎 and a reply that disputes 1 finding, then closes the PR without a fix. The row appears in `failed_cases`, and the trace appears in the Langfuse queue.
3. Live: the owner sets `confirmed` in the Langfuse queue. This is 1 click that only a person does. The sync then adds the case to `eval_cases` and to the Langfuse dataset, and the next replay has 11 cases.

## Phase 3: reliable runs

### The nightly judge

- `templates/pr-agents.yml` gets `schedule` (1 time each night, with a minute that is not 0) and `workflow_dispatch`. A new trigger `nightly` goes to the Reviewer, and in phase 4 also to the Steward for the learned-rule PRs.
- `prepare` for `nightly` has no PR. It reads from Supabase the closed PRs of the repo that have a Reviewer review run but no `pr_closed` run with the status `done`, closed in the last 30 days, at most 5 for each night. It reads the state of each PR from GitHub, because Supabase does not know when a PR closed.
- For each such PR, the Reviewer App sends a `repository_dispatch` event `pr-agents-judge` with the PR number. That event starts a normal close run with the trigger `pr_closed`. The Steward already uses this way for conflicts. So each PR gets its own run, its own concurrency group and its own cap, and the close code does not change.
- The same nightly run also finds the missed bugs from revert and fix PRs (phase 2).
- The budget rule applies. When the monthly budget is used, the nightly run ends.

**Permission.** A `repository_dispatch` needs `contents: write`. The Reviewer App has it, only for thread resolve. This adds a second use. This is my call; the other way is the Steward App, which already sends such events, but then the Reviewer depends on the Steward App.

### The subscriptions

The state marker of the Reviewer check gets a field `subscription`: `default`, `always` or `stopped`.

| Command | Effect | Reply |
| --- | --- | --- |
| `@pr-agents review always` | 1 full review now. Later pushes get a review, also when `reviewer.mode` is `once` or `manual` | The review itself |
| `@pr-agents review once` | 1 full review now. Later pushes get no review, also in `every_push` mode | The review itself |
| `@pr-agents review stop` | No review now. Later pushes get no review | 1 comment: "Reviews of each push are stopped. `@pr-agents review always` starts them again." No check |
| `@pr-agents review` | 1 full review now. The subscription does not change | The review itself |

- **Where the push run reads it.** `prepare` decides if a push starts a review. For a push, `prepare` reads the newest Reviewer check of the PR and its marker, with the same code as `collect`. This is 1 more API call on each push. When the marker cannot be read, the repo mode decides.
- `review stop` needs a run that writes the marker but posts no check result. It writes a new check with the same results and the new subscription. This is my call: the marker lives only in the check, so a new marker needs a new check.
- The final judgement at close runs in all cases.

### Retry and re-run

- **An interrupted run retries once.** When the `agent` job fails without a `result.json` (the runner was lost, or OpenCode stopped), `publish` sends 1 `repository_dispatch` event `pr-agents-retry` with the PR, the trigger and the attempt number 2. A second failure posts the check "Review did not finish". A cancel by a new push is not a failure and gets no retry.
- **A failed check is re-run with a command, not with the button.** The "Re-run" button of an App check starts no workflow (see [Facts from the sandbox](#facts-from-the-sandbox)). So the text of a check "Review did not finish" ends with: "Comment `@pr-agents review` to run the review again." No new trigger is needed.

### Tip comments

1 comment for each PR, only the first time, explains why no review started. The config key `reviewer.tips` (default `true`) turns them off.

| Case | Tip |
| --- | --- |
| `reviewer.mode` is `manual`, PR opened | "Automatic reviews are off in this repo. Comment `@pr-agents review` for a review." |
| The PR author has no write access | "No automatic review, because the author has no write access. A person with write access can comment `@pr-agents review`." |

- A fork PR gets no tip. GitHub gives no secrets to a fork PR, so no App can post. The README says this.
- A draft PR gets no tip. The review starts when the PR is ready.

### Proof for phase 3

1. Unit tests: the routing of `nightly`, `rerequested` and the subscriptions, the list of PRs for the nightly judge, the tips.
2. Live: a sandbox PR that is closed with a merge conflict gets no close run. The next nightly run (started with `workflow_dispatch`) judges it.
3. Live: `review stop`, then a push: no review. `review always` in `manual` mode, then a push: a review.
4. Live: a review stopped by a very low cost cap shows the text with `@pr-agents review`, and that command runs the review again.

## Phase 4: rules and levels

### Review levels

A new config key `reviewer.level`: `quick`, `standard` (default) or `deep`.

| Level | Finders | Find model | Verify model | Rank model | Context of the surrounding code |
| --- | --- | --- | --- | --- | --- |
| `quick` | logic and security only, no "Always check" lenses | Haiku 5.5 | Sonnet 5.5 | Haiku 5.5 | as now |
| `standard` | as now | as the model config | as the model config | as the model config | as now |
| `deep` | as now, and up to 8 "Always check" lenses | Opus 5.5 | Fable 5.2 | Sonnet 5.5 | 2 times as now |

- A model that is set in `models` of the config wins over the level.
- The level goes into `runs.model` with the model, so a metric change can be traced to it. A new column `runs.level` is cleaner. This is my call: add the column.
- Local mode has `--level`. The gate always runs `standard`.

### `@file.md` includes

- A line in the root `REVIEW.md` that holds only `@<path>` inlines that file. `<path>` must be a root-level file, or `.claude/skills/<name>/SKILL.md`.
- 1 level only: an include in an included file is plain text.
- At most 8 included files and 150 KB in total, counted with the rule files. A file over the limit is not used, and the check names it.
- The file comes from the default branch, like all rules.
- An included file counts in `review_md_hash`.

### Protected rules

All rules already come from the default branch. A rule that lowers the review (`drop` and `nitLimit` of the rank step) now applies only when the default branch is protected. `collect` counts the branch as protected when `GET /repos/{owner}/{repo}/rules/branches/{branch}` returns a `pull_request` rule, or when `GET /repos/{owner}/{repo}/branches/{branch}` returns `protected: true` (classic protection). Both calls need no new App permission. The detailed protection API needs `administration: read`, so it is not used. This is my call. The first task of phase 4 checks both calls on the sandbox, which has a ruleset.

When the branch is not protected, code ignores `drop` and `nitLimit`, and the check says: "REVIEW.md rules that skip findings or limit nits were not applied, because the default branch is not protected." Rules that add checks ("Always check") still apply.

### Learned rules

- **Candidates.** The nightly run of each target repo reads the trusted replies that disputed a finding (phase 2) and the confirmed missed bugs. A model writes for each one a short candidate rule ("Do not report X in Y", or "Always check Z"), and compares it with the existing candidates of the repo. A match adds the PR to the support of that candidate. A new table `candidate_rules` keeps the text, the kind (`skip` or `always_check`), the supporting PRs with links, and the status.
- **Which job opens the PR.** The Reviewer job never gets the Steward key. The `steward` job of the template also gets the trigger `nightly`, with 1 new handler: it reads the candidates with support from 3 PRs and opens the PRs. So each App key stays in its own job. This is my call.
- **A PR to `REVIEW.md`.** When a candidate has support from 3 different PRs, the Steward App opens 1 PR to the root `REVIEW.md` of the repo. It adds the rule under the heading "Learned rules" (an "Always check" rule goes under "Always check"), with a hidden marker that holds the candidate ID, and lists the supporting PRs in the PR text. The Steward App has `contents: write`, so this needs no new permission. The rule is active only after a human merges the PR.
- **Removal.** Each "Always check" rule has its own finder lens, so a finding knows its rule. A learned rule that matched no finding in 90 days gets a removal PR, in the same way. A `skip` rule matched when the rank step dropped a finding with it.
- At most 1 open learned-rule PR for each repo. A new candidate waits until that PR is merged or closed.
- Root `REVIEW.md` is a protected file in Approvals, so the policy can ask for a person.

### Proof for phase 4

1. Unit tests: the level table, the includes and their limits, the protection check, the candidate support count.
2. The gate of phase 1 runs on the PRs of this phase.
3. Live: a sandbox repo config with `level: quick` and one with `deep`: the run rows show the level and the models.
4. Live: 3 supporting cases in Supabase for 1 candidate give 1 PR to `REVIEW.md` on the sandbox.

## Data

New migrations, with the same access rules as the other tables:

| Table | Phase | 1 row for |
| --- | --- | --- |
| `eval_runs` | 1 | each replay |
| `failed_cases` | 2 | each failed-case candidate |
| `eval_cases` | 2 | each confirmed case |
| `candidate_rules` | 4 | each learned-rule candidate |
| `runs.level` (new column) | 4 | — |

## Changes to other documents

The first task of each phase changes these documents:
- **Epics:** the overview marks "Reviewer complete" as started. The rule "runs the offline eval replay before merge" names the gate workflow.
- **PRD, section "Feedback and evals":** the baseline is in Supabase, and the gate rule is the rule above. The dataset is `pr-agents-reviewer`.
- **System design, section "Feedback and evals":** the replay uses REST, not `dataset.runExperiment`. The prompts are in `packages/reviewer/src`, not in `prompts/`. The nightly judge sends a `repository_dispatch` event for each PR.
- **README:** local mode and `/review`, the gate and its secrets, the subscriptions, the tips, `reviewer.level`, `reviewer.tips`, the includes, the protected rules and the learned-rule PRs.

## Left to the builder

The prompt texts, the exact schemas and function names, the folder for the git cache of the replay, the number of tests, the night time of the schedule, and the order of tasks inside a phase.
