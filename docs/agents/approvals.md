# Approvals

Approvals decides if a PR can merge. It posts the check `PR Agents Approvals`, and a ruleset requires that check.

- It reads the policy file `.pr-agents/approvals.yml` from the default branch. A PR cannot change the policy that judges it.
- The decision is code. A model answers only the questions that a rule needs: `reviewer/diff` and the custom classifiers.
- It never pushes, merges or edits a file. When every rule that decides says `bot: approves`, it also posts an approving review.
- A bot PR gets the same policy, but a bot never fills a seat.

## What are the parts?

Approvals works in 3 steps. Each step is 1 job of the workflow run.

```mermaid
flowchart LR
    read["Read: the PR and the policy"] --> ask["Ask: a model answers the questions of the rules"] --> decide["Decide: code applies the rules and posts the check"]
```

| Step | Job | What it does |
|---|---|---|
| Read | `collect` | It reads the changed files, the reviews and the policy, and finds the questions to ask. |
| Ask | `agent` | A model answers the questions, for example "Does this diff change the login?". This job has no GitHub token. |
| Decide | `publish` | Code applies the rules to the facts and the answers. Then it posts the check. |

- **Who decides?** The code in `evaluate.ts`. The model only answers questions.
- **How many questions?** At most 32 answers in 8 rounds, in about 20 minutes. The cost cap is `capsUsd.approvals`.
- **Does it ask again after each push?** Not when the diff is the same: then it keeps the answers. `@pr-agents rerun approvals` drops them.

## How does Approvals decide?

The flowchart shows the order of the checks in `evaluate.ts`. The first check that stops gives the conclusion and the title.

```mermaid
flowchart TD
    Start["Run of Approvals on the head commit"] --> Policy{"Policy files on the default branch?"}
    Policy -- "None" --> NoPolicy["neutral: No policy file"]
    Policy -- "Broken or too many" --> Broken["failure: the policy cannot be used"]
    Policy -- "Loaded" --> Early{"More than 2,000 files, or a change request?"}
    Early -- "Yes" --> Stop["failure: stops early"]
    Early -- "No" --> Select["Select the rules for each changed file: paths, if, nested"]
    Select --> Classifiers["Ask the classifiers that a selected rule reads"]
    Classifiers --> Conditions{"Is each own if of a selected rule known?"}
    Conditions -- "No result" --> NoResult["failure: had no result"]
    Conditions -- "Yes" --> Covered{"Does each matched file have a rule that applies?"}
    Covered -- "No" --> NoRule["failure: No rule applies"]
    Covered -- "No file is matched or protected" --> Nothing["neutral: Nothing to check"]
    Covered -- "Yes" --> Reviewer{"Does a rule wait for the Reviewer?"}
    Reviewer -- "Yes" --> Wait["in_progress: Waiting for the Reviewer"]
    Reviewer -- "No" --> Blocks{"Does a verdict say bot: blocks?"}
    Blocks -- "Yes" --> Held["failure: Held by the rule"]
    Blocks -- "No" --> People["Fill the seats: approvals, the author seat, reuse"]
    People --> Seats{"Is every seat filled?"}
    Seats -- "No" --> Missing["failure: Waiting on human review"]
    Seats -- "Yes" --> Age{"Are the results newer than max_age?"}
    Age -- "No" --> Old["failure: Results are older than the policy allows"]
    Age -- "Yes" --> Success["success: Approved"]
```

- Before this, `prepare` gives `action_required` for a draft, the opt-out marker or a used budget.
- `publish` gives `action_required` ("Superseded by a newer push") when the head moved during the run.
- In observe mode, every conclusion becomes `neutral`, with a title that starts with "(observe mode) Would".
- An approval counts on the same diff. After a push, only a true `reuse` condition keeps it.
- A protected file, for example anything under `.pr-agents/`, always needs 1 person with write access.

## Which policy file decides?

A repo can have a policy file in each directory, and an account policy above the root. Each changed file walks up to the file that decides it.

![Which policy file decides: the account policy, the root policy and a directory policy above a changed file](diagrams/approvals-policy-files.drawio.svg)

- A rule applies to a file when its `paths` match and its `if` is not false.
- `nested: inherit` makes a rule a minimum for the files below it.
- The account policy applies only when the config key `approvals.account` names its folder.

## Why does the check wait for the Reviewer?

A rule can read `reviewer/code_review`, the result of the check `PR Agents Review`. While a Reviewer job runs, that result is not known, so Approvals waits.

```mermaid
sequenceDiagram
    actor Developer
    participant GitHub
    participant Reviewer
    participant Approvals
    Developer->>GitHub: Pushes to the PR
    GitHub->>Reviewer: pull_request synchronize
    GitHub->>Approvals: pull_request synchronize
    Approvals->>GitHub: Reads the check PR Agents Review and the Reviewer jobs
    Note over Reviewer,Approvals: Reviewer job runs: no result yet
    Approvals->>GitHub: Check PR Agents Approvals: in_progress, Waiting for the Reviewer
    Reviewer->>GitHub: Check PR Agents Review, with the hidden severity line
    GitHub->>Approvals: check_run completed (trigger reviewer_result)
    Approvals->>GitHub: Finds the PR of the head commit, reads the Reviewer result
    Note over Reviewer,Approvals: pass or fail, from the findings
    Approvals->>GitHub: Check PR Agents Approvals: the verdict
```

- The check is `in_progress` with the title "Waiting for the Reviewer". Approvals posts no comment then.
- A completed check of the Reviewer App starts a new Approvals run.
- With no Reviewer check and no Reviewer job, the check is `failure` ("reviewer/code_review had no result").

## What does the check mean?

| Conclusion | Meaning |
|---|---|
| `success` | Every seat is filled. The PR can merge. |
| `failure` | A seat is missing, a rule blocks, or the policy cannot be used. The comment says what is needed. |
| `neutral` | No policy file, observe mode, or no rule covers a file. GitHub accepts it as passed. |
| `in_progress` | Approvals waits for the Reviewer. |
| `action_required` | A draft, the opt-out marker, a used budget, or a newer push. GitHub does not accept it as passed. |

Approvals keeps 1 comment on the PR when the check fails. The comment lists the missing seats and the rules that decided.

## How do I turn it on?

1. Merge the policy file with `mode: observe`. Each check is then `neutral`.
2. Read the check titles on some PRs. When they are right, remove `mode: observe`.
3. Require the check `PR Agents Approvals` in the ruleset, with the Approvals App as its source.

The full policy syntax is on the page [Policy file](../reference/policy-file.md).

## How do we know a change does not make it worse?

Only the model answers can get worse without a sign. So each change of the questions or the model runs on 15 questions with a known answer, and the PR can merge only when the answers are as good as before. The decision itself is plain code, and unit tests check it. [Evaluation](evaluation.md) explains the datasets, the scores and the reports.

## Related pages

- [Evaluation](evaluation.md)
- [pr-agents documentation](../index.md)
