# Feedback

The agents make mistakes on real PRs. For example, the Reviewer reports a bug that is not a bug, or it misses a real one. We use these mistakes to make the agents better.

## What happens with a mistake?

A mistake can have 2 results: a new test for the agent, or a new rule for the repo.

```mermaid
flowchart TD
    closed(["A PR closes"]) --> mistake["The Reviewer saves its possible mistakes"]
    mistake -- "A person confirms<br/>the mistake" --> test["New test case"]
    mistake -- "The same mistake<br/>in 3 PRs" --> rule["New rule in REVIEW.md, after a person merges it"]
    test --> testresult(["Each changed Reviewer runs on this test"])
    rule --> ruleresult(["The next reviews of the repo follow this rule"])
```

- **The Reviewer saves its possible mistakes.** After the PR closes, the Reviewer checks its findings again: was each one fixed, and did people name a bug that it missed? This run is the **close run**.
- **A person confirms the mistake.** The possible mistakes wait in the Langfuse queue `pr-agents-failed-cases`. A person sets the score `failed_case` to `confirmed` or `rejected`.
- **New test case.** Each night, the workflow `failed-cases.yml` adds the confirmed Reviewer mistakes to the dataset. [Evaluation](evaluation.md) explains how the tests work.
- **New rule.** The section [How does a learned rule get into REVIEW.md?](#how-does-a-learned-rule-get-into-reviewmd) shows each step.

## What if GitHub sends no close event?

Some PRs get no close event, for example a PR with a merge conflict. Without it, there is no close run, and we lose the mistakes of that PR. So the **nightly judge** looks for these PRs each night.

```mermaid
flowchart LR
    night(["Each night"]) --> find["Find closed PRs without a close run"] --> start["Start the close run for at most 5 PRs"]
```

It looks at the PRs that closed in the last 30 days. It starts nothing when the monthly budget is used.

## Which mistakes do we save?

A saved mistake is a **failed case**. A 👎, a reply or a comment counts only when its author has write access.

| Mistake | When we save it |
|---|---|
| Wrong finding | A finding is not fixed at close, and a writer gave it a 👎 or a disputing reply. |
| Missed bug from a comment | A writer named a bug in a line comment, and the Reviewer did not find it. |
| Missed bug from a fix PR | A fix PR changes lines that a reviewed PR added in the last 30 days. |
| Bad Steward fix | A person reverted a Steward commit, or the same check still fails after it. |

- The close run saves the first 2 kinds. The nightly workflow `failed-cases.yml` saves the last 2.
- Only a Reviewer mistake from a public repo can become a test case. A Steward mistake stays in the list for people to read.

## How does a learned rule get into `REVIEW.md`?

`REVIEW.md` is the file in a repo that tells the Reviewer what to check and what to skip. A learned rule is 1 new line in this file. It stops a mistake that the Reviewer makes again and again.

```mermaid
flowchart TD
    mistake(["The Reviewer made a mistake"]) --> write["A model writes 1 rule that prevents the mistake"]
    write --> count{"Did the same mistake happen in 3 PRs?"}
    count -- "Not yet" --> wait["Keep the rule in Supabase and count the next mistakes"]
    count -- Yes --> pr["The Steward opens a PR that adds the rule to REVIEW.md"]
    pr --> merge{"Does a person merge the PR?"}
    merge -- Yes --> active(["The Reviewer follows the rule"])
    merge -- "No, it is closed" --> rejected(["The rule is not used"])
```

**Why 3 PRs?** 1 mistake can be an accident. The same mistake in 3 PRs shows a pattern.

| Mistake | Rule that the model writes |
|---|---|
| A person disputed a finding in a reply. | "Do not report ..." |
| The Reviewer missed a bug, and a person confirmed it in Langfuse. | "Always check ..." |

- **When.** The model writes the rules each night. The Steward opens the PR in its own nightly run.
- **1 at a time.** A repo has at most 1 open PR for a learned rule.
- **Old rules.** When a rule matches nothing for 90 days, the Steward opens a PR that removes it.

## Related pages

- [Evaluation](evaluation.md): the datasets, the scores and the reports.
- [Documentation home](../index.md)
