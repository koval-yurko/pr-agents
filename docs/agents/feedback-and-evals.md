# Feedback and evals

The agents learn from their mistakes in 2 ways. A confirmed Reviewer mistake becomes an eval case for the score gate. A mistake that repeats in 3 PRs becomes a learned rule in `REVIEW.md`. A person decides at each step.

## How does a mistake come back as a test or a rule?

The loop starts when a PR closes. The upper path makes eval cases. The lower path makes learned rules.

![The feedback loop: a closed PR gives failed cases, a person confirms them, and they become eval cases and learned rules](diagrams/feedback-loop.drawio.svg)

- **Close run.** The Reviewer judges each finding as `fixed`, `not_fixed` or `unclear`, and looks for bugs that people named in comments.
- **Failed cases.** The close run saves its candidates in `failed_cases` and adds them to the Langfuse queue `pr-agents-failed-cases` at once.
- **Decision.** A person with write access sets the score `failed_case` to `confirmed` or `rejected`. The latest score decides.
- **Nightly sync.** `failed-cases.yml` runs at 03:17 UTC. It applies the scores, adds Steward and fix-PR candidates, and writes candidate rules.
- **Scores.** Each close run also sends `finding_fixed`, `finding_thumbs_down`, `pr_findings` and `pr_cost_usd` to Langfuse.

## What if GitHub sends no close event?

Some PRs get no close event, for example a PR with a merge conflict. The nightly judge finds them and starts their close run.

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

A close run that started in the last 6 hours also counts as done. The code is in `packages/core/src/nightly.ts`.

## What counts as a failed case?

Only people with write access count. A bot never counts.

| Source | When it is a candidate |
|---|---|
| Wrong finding | A finding is not fixed at close, and a writer gave it a 👎 or a disputing reply. |
| Missed bug from a comment | A writer named a bug in a line comment, and the Reviewer did not find it. |
| Missed bug from a fix PR | A fix PR changes lines that a reviewed PR added in the last 30 days. |
| Bad Steward fix | A person reverted a Steward commit, or the same check still fails after it. |

A confirmed Reviewer case becomes a row of `eval_cases` and an item of the Langfuse dataset `pr-agents-reviewer`. A later `rejected` removes it. Only public repos work, because the clones use no token.

## How does a learned rule get into `REVIEW.md`?

- **Candidate.** The nightly sync asks a model for 1 rule for each case. A disputed finding gives a `skip` rule. A confirmed missed bug gives an `always_check` rule.
- **Support.** A rule that means the same as an existing one adds support to it.
- **PR.** A rule with support from 3 different PRs becomes a PR to the root `REVIEW.md`. The Steward opens it in its nightly run.
- **Active.** A rule is active only when a person merges the PR. A repo has at most 1 open learned-rule PR.
- **Removal.** After 90 days with no match, the Steward opens a removal PR.

## When does the score gate fail a PR?

`eval.yml` replays the eval cases of each agent. On a PR, a replay runs only when a path on its list changed. A push to `master` runs all 3.

| Replay | Cases |
|---|---|
| Reviewer | The 10 planted cases of `evals/cases.json` and the confirmed rows of `eval_cases`. |
| Steward | The 10 cases of `evals/steward-cases.json`. |
| Approvals | The 15 classifier questions of `evals/approvals-cases.json`. |

- **Rule.** The gate compares the PR with the newest complete run on `master`, on the cases both runs have.
- **Fail.** It fails when the PR finds fewer known bugs or passes fewer cases, or when precision drops by more than 0.1.
- **Second try.** It runs the worse cases once more, and fails only when they still fail.
- **Error case.** A case with an error never passes.
- **Baseline.** A push to `master` writes the new baseline. A drop does not fail the push.

## Where is the score gate data?

- **Supabase.** Each run writes 1 row to `eval_runs`: the agent, the commit, the totals, recall, precision, cost and the score of each case.
- **Langfuse.** A Reviewer replay is an experiment run on the dataset `pr-agents-reviewer`, with the scores `found`, `false_positives` and `cost_usd`.
- **Job summary.** It shows the totals of the PR and of `master`, and the cases that changed.
