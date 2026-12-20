# Feedback and evals

The agents learn from their mistakes in 2 ways. A confirmed Reviewer mistake becomes an eval case, and the score gate runs it on each later change. A repeated Reviewer mistake becomes a learned rule in the root `REVIEW.md`. A person decides at each step.

This page explains the full loop. The [entry page](../index.md) lists the other pages.

## The feedback loop

The diagram starts at the top left, when a PR closes. The upper path makes eval cases for the score gate. The lower path makes learned rules for the next review.

![The feedback loop: a closed PR gives failed cases, a person confirms them, and they become eval cases and learned rules](diagrams/feedback-loop.drawio.svg)

| Step | What happens | Code |
|---|---|---|
| Close run | The Reviewer judges each finding: `fixed`, `not_fixed` or `unclear`. It also looks for bugs that people named in review comments. | `runFinal` in `packages/reviewer/src/handler.ts` |
| Failed cases | The close run saves its candidates in the table `failed_cases` and adds them to the review queue at once. | `closeCandidates` and `queueCases` in `packages/core/src/failed-cases.ts` |
| Nightly sync | It applies the decisions of the queue, adds more candidates, and writes candidate rules. | `evals/sync.ts`, `evals/learn.ts` |
| Eval case | A confirmed Reviewer case goes to the table `eval_cases` and to the Langfuse dataset `pr-agents-reviewer`. | `sync` in `evals/sync.ts` |
| Learned-rule PR | The nightly run of the Steward opens a PR that adds the rule to `REVIEW.md`. | `learnedRules` in `packages/core/src/learned-rules.ts` |

## Langfuse scores of a closed PR

Each close run sends scores to Langfuse. A lost score gives a warning and does not stop the `publish` job.

| Score | Type | Attached to | Value |
|---|---|---|---|
| `finding_fixed` | Boolean | The trace of the run that posted the finding | 1 when the judge says `fixed`, 0 when it says `not_fixed` |
| `finding_thumbs_down` | Boolean | The trace of the run that posted the finding | 1 when a person with write access gave the finding a 👎 |
| `pr_findings` | Numeric | The trace of the close run | The number of findings of the PR |
| `pr_cost_usd` | Numeric | The trace of the close run | The cost of all runs of the PR |

Each score has a fixed ID and the time of the PR creation. So a second close of the same PR replaces the scores of the first close. When a score has no value, the close run deletes the old score. Examples: a finding that is `unclear` now, or a PR cost that Supabase did not give. The code is in `packages/core/src/scores.ts`.

## The nightly judge

GitHub sends no close event for some PRs, for example a PR with a merge conflict. The nightly judge finds these PRs and starts their close run.

```mermaid
sequenceDiagram
    participant Schedule as Thin workflow (02:23 UTC)
    participant Judge as Nightly judge (reviewer prepare job)
    participant Supabase
    participant GitHub
    participant CloseRun as Close run (reviewer job)
    Schedule->>Judge: schedule or workflow_dispatch
    Judge->>Supabase: Cost of this month
    alt The monthly budget is used
        Judge-->>Schedule: No dispatch
    else Budget left
        Judge->>Supabase: PRs with a Reviewer run and no close run that is done
        Judge->>GitHub: PRs closed in the last 30 days
        Note over Judge: PRs on both lists, highest number first, at most 5 PRs
        loop Each chosen PR
            Judge->>GitHub: repository_dispatch pr-agents-judge
            GitHub->>CloseRun: Starts a run with the trigger pr_closed
        end
    end
```

- **Which PRs.** A PR needs a Reviewer run of the last 90 days with the trigger `pr_opened`, `pr_pushed`, `command` or `retry`. It must have no close run with the status `done`. A close run that started in the last 6 hours also counts as done.
- **Where it runs.** In the `prepare` job of the Reviewer, on the `schedule` or `workflow_dispatch` event of the thin workflow. The job starts no agent job itself.
- **Token.** `repository_dispatch` needs `contents: write`, so `run-agent.yml` makes an extra Reviewer App token for this run.
- **Failure.** When Supabase does not answer, the judge writes a warning and dispatches nothing. A failed dispatch writes an error for that PR only.

The code is `judgeClosed` in `packages/core/src/nightly.ts` and `unjudgedPrs` in `packages/core/src/store.ts`.

## Failed cases

A failed case is a mistake of an agent that a person confirms. Only people with write access count. A bot never counts.

### The 4 sources

| Source (`source`) | Agent | Made by | When it is a candidate |
|---|---|---|---|
| `wrong_finding` | Reviewer | Close run | A finding is `not_fixed`, and a writer gave it a 👎 or a reply that disputes it. |
| `missed_comment` | Reviewer | Close run | A writer named a bug in a line comment, and the Reviewer did not find it. The case uses the commit and line of the comment. |
| `missed_fix` | Reviewer | Nightly sync | A fix PR changes lines that a reviewed PR added. Git blame finds the reviewed PR. It merged at most 30 days before. |
| `steward_fix` | Steward | Nightly sync | A person reverted a Steward commit, or the same check still fails after it. |

A fix PR has a fix word in its title, branch name or labels, for example `fix`, `bug`, `hotfix` or `revert`. The list is `FIX_WORDS` in `evals/fixes.ts`.

### The decision

Each candidate is an item of the Langfuse review queue `pr-agents-failed-cases`. A person sets the score `failed_case` on the item to `confirmed` or `rejected`. The latest score decides. A later `rejected` removes the eval case and archives its dataset item.

### The nightly sync

The workflow `.github/workflows/failed-cases.yml` runs `node evals/sync.ts` at 03:17 UTC. Start it by hand with `gh workflow run failed-cases.yml`.

1. **Scores.** It reads the scores of the queue and applies the latest one to each row of `failed_cases`. A confirmed Reviewer case becomes a row of `eval_cases` and an item of the dataset `pr-agents-reviewer`.
2. **Steward cases.** It makes candidates from the bad Steward fixes of the last 2 days.
3. **Fix PRs.** It makes candidates from the fix PRs of the last 2 days. This step stops after 8 minutes.
4. **Queue.** It queues at most 50 rows that are not in the queue yet.
5. **Candidate rules.** It writes candidate rules. See [Learned rules](#learned-rules).

It exits with 1 on an error, and the next night does the work again. Its secrets are `MODEL_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and the built-in `GITHUB_TOKEN`.

### Limits

- **Public repos only.** The fix-PR step and the replay of a real case clone without a token.
- **Readable commits.** A confirmed case becomes an eval case only when its base and head commits can be read without a token. Otherwise the sync logs an error and keeps the row a candidate, so a person can reject it.
- **Error case.** A real case that cannot be fetched at replay time is an error case. It fails the gate until a person rejects it.
- **Only Reviewer cases.** A confirmed Steward case gets no eval case.

## Learned rules

A learned rule is a line in the root `REVIEW.md`. It comes from Reviewer mistakes that repeat in 3 different PRs.

### Candidate rules

The last step of the nightly sync reads at most 20 failed cases that support no rule yet. It asks the model of the `judge` stage for 1 rule for each case. The step has a cost cap of $1.

| Failed case | Rule kind | Form of the rule |
|---|---|---|
| `wrong_finding` with a reply of a writer, not rejected | `skip` | "Do not report X in Y" |
| `missed_comment` or `missed_fix`, confirmed | `always_check` | "Always check Z" |

When the model says that an existing rule means the same, the case becomes support for that rule. Otherwise the step adds a new row to `candidate_rules` with the status `collecting`. The code is `learnRules` in `evals/learn.ts`.

### The learned-rule PR

The `prepare` job of the Steward does this on the nightly run, when `steward.mode` is not `off`. It uses a Steward App token with `contents: write` and `pull-requests: write`.

1. **Follow the open PR.** A repo has at most 1 open learned-rule PR. When it is merged or closed, the job saves the new status of the rule.
2. **Open the next PR.** The oldest rule with support from 3 different PRs gets a PR. The branch is `pr-agents/learned-rule-<id>`. The PR body links the 3 PRs.
3. **Remove an idle rule.** An active rule that matched no finding in 90 days gets a removal PR.

The rule line ends with the marker `<!-- pr-agents-rule:<id> -->`. A `skip` rule goes under `## Learned rules`. An `always_check` rule goes under the first heading with "Always check", or under a new `## Always check` heading.

A rule is active only when a person merges the PR. Root `REVIEW.md` is a protected file for Approvals, so a person always decides.

| Status | Meaning |
|---|---|
| `collecting` | The rule waits for support from 3 PRs. |
| `proposed` | A PR adds the rule. |
| `active` | The PR is merged. |
| `rejected` | The PR was closed without a merge. |
| `removing` | A PR removes the rule. When a person closes it without a merge, the rule is `active` again. |
| `removed` | The removal PR is merged, or the line is no longer in `REVIEW.md`. |

A rule that cannot match gets no removal PR. Examples: an `always_check` rule at level `quick`, or a `skip` rule on an unprotected default branch. Its 90 days start again.

## Eval runs and the score gate

The workflow `.github/workflows/eval.yml` replays the eval cases of each agent. It runs on each PR to `master`, on each push to `master` and with `workflow_dispatch`. The ruleset "Score gate" requires its check `eval` on `master`.

### The 3 replays

| Replay | Cases | Path list in `eval.yml` | What counts |
|---|---|---|---|
| Reviewer | The 10 planted cases of `evals/cases.json` and the rows of `eval_cases` | `EVAL_PATHS` | A known bug is found when a finding is on the same file, at most 3 lines away. In a real case, only a finding on a known not-bug is a false positive. |
| Steward | The 10 cases of `evals/steward-cases.json` | `EVAL_STEWARD_PATHS` | A case passes when each answer is expected, each check passes, and no protected path changed |
| Approvals | The 15 classifier questions of `evals/approvals-cases.json` | `EVAL_APPROVALS_PATHS` | A case passes when the answer is the expected value |

On a PR, a replay runs only when a changed path is on its list. A push to `master` and `workflow_dispatch` run all 3 replays. When no replay runs, the job ends with success and the text "No prompt, model or orchestrator change". So the required check always arrives.

The step `Cases` runs `node evals/cases.ts`. It merges the planted cases with the confirmed Reviewer cases of `eval_cases`. The replay runs as the user `pr-agent` with only `MODEL_API_KEY`. A later step with the Supabase and Langfuse keys writes the scores.

### The gate rule

The gate compares the PR with the newest complete row of `master`: same agent, event `push`. It compares only the cases that both runs have.

- **Fewer found.** It fails when the PR finds fewer known bugs, or passes fewer cases.
- **Lower precision.** It fails when the precision is lower by more than 0.1. For Approvals, a wrong answer that is lower on the scale of the classifier counts as a false positive.
- **Second try.** When it fails, it runs only the worse cases once more. It fails only when the new totals still fail.
- **Error case.** A case with an error never passes. On a PR or a `workflow_dispatch` it gets 1 more try.
- **No baseline.** When `master` has no row, the gate passes and says so.
- **Push to `master`.** The row is the new baseline. A drop in the scores does not fail the push. A push with an error case fails and is not a baseline.

The code is `gate` in `evals/score.ts` and `runGate` in `evals/gate.ts`.

### The score gate data

Each gate writes 1 row to the Supabase table `eval_runs`.

| Column | Value |
|---|---|
| `agent` | `reviewer`, `steward` or `approvals` |
| `commit_sha`, `branch`, `event` | The commit, the branch and the GitHub event of the run |
| `cases`, `expected`, `found`, `matched`, `false_positives` | The totals of all cases |
| `recall`, `precision` | `found / expected` and `matched / (matched + false_positives)` |
| `cost_usd` | The model cost of the replay |
| `results` | The score of each case |
| `status` | `complete`, or `error` when a case has an error |

The job summary shows the totals of the PR and of `master`, and the cases that changed.

For the Reviewer replay, the gate also sends a Langfuse experiment run on the dataset `pr-agents-reviewer`. The run name is `<commit SHA> <event>`. Each case is 1 trace with the scores `found`, `false_positives` and `cost_usd`. The job summary links to the run. The Steward and Approvals replays send no experiment.

### Cost and secrets

1 Reviewer replay of the 10 planted cases costs about $0.80 to $0.90. A failed PR adds a replay of only the worse cases.

The job needs `MODEL_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`. The step "Secrets check" prints `set` or `empty` for each one. A PR from a fork gets no secrets, so the job fails when a replay must run. A maintainer then runs the eval with `workflow_dispatch` on the branch.

### Run a replay by hand

```
node evals/replay.ts --agent steward --out <file>
node evals/replay.ts --agent approvals --out <file>
node evals/gate.ts --agent steward --results <file> --event workflow_dispatch --branch <name> --commit <sha>
```

`replay.ts` reads only `MODEL_API_KEY`. `gate.ts` also reads `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` and the `LANGFUSE_*` keys, and it writes a row to `eval_runs`.
