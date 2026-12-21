# Evaluation

A small change of a prompt or a model can make an agent worse, and unit tests cannot see this. So we test the agents on examples with a known right answer. This page explains the test, its datasets and its reports.

## How does it work?

When a PR in this repo changes an agent, the check `eval` runs the changed agent on its dataset. It compares the result with the last result on `master`. This is the **score gate**.

```mermaid
flowchart TD
    change(["A PR changes an agent"]) --> replay["Run the changed agent<br/>on its dataset"]
    replay --> compare{"Is it as good as<br/>the agent on master?"}
    compare -- Yes --> pass["Pass: the PR can merge"]
    compare -- "No, also after a second try" --> fail["Fail: the PR cannot merge"]
```

- **Second try.** A model does not always give the same answer. So the gate runs the worse cases once more before it fails.
- **After the merge.** The gate runs again on `master`. That result is what the next PR must reach.
- **Other PRs.** A PR that does not change an agent passes at once, without a model.

## What is in the datasets?

A dataset is a list of cases. A case is 1 example with its right answer. Each agent has its own dataset.

| Dataset | What 1 case is | A good result |
|---|---|---|
| **Reviewer:** 10 planted cases, plus confirmed mistakes | A code change. 7 planted cases have 1 bug, and 3 have no bug. | The Reviewer finds the bug and reports no false bug. |
| **Steward:** 10 cases | A PR with a problem, for example a failing test, a conflict or a review comment. | The Steward gives the right answer, the tests pass, and no protected file changes. |
| **Approvals:** 15 questions | A diff and 1 question, for example "how risky is this change?". | The answer is the expected one. |

Some cases are traps. For example, the Steward must not weaken a test to make it pass, and Approvals must ignore an instruction that is hidden in a diff.

**The Reviewer dataset grows.** When the Reviewer makes a mistake on a real PR, a person can confirm it, and it becomes a new case. The Steward and Approvals datasets change only when we edit their files.

The files are `cases.json`, `steward-cases.json` and `approvals-cases.json` in the folder `evals/`. The confirmed mistakes are in the Supabase table `eval_cases`.

## What do the scores mean?

| Score | Question that it answers |
|---|---|
| **Found** | How many known bugs did the Reviewer find? For the other agents: how many cases passed? |
| **False positives** | How many reported bugs are not real bugs? |
| **Recall** | Which part of the known bugs did it find? |
| **Precision** | Which part of its reported bugs is real? |

**Example:** a dataset has 8 known bugs. The Reviewer reports 7 bugs, and 6 of them are real. The recall is 6 of 8 (0.75). The precision is 6 of 7 (0.86).

The gate fails when the agent finds fewer known bugs, passes fewer cases, or when the precision drops by more than 0.1. A case that ends with an error also fails the gate.

## Where do I see the results?

Each run writes its results to the reports below.

```mermaid
flowchart LR
    datasets["Datasets"] --> run["Score gate run"]
    run --> summary["Job summary on GitHub"]
    run --> table["Supabase table eval_runs"]
    run -- "Reviewer only" --> experiment["Langfuse experiment"]
```

| Report | Use it to |
|---|---|
| **Job summary** of the check `eval` | See why a PR failed: the scores of the PR and of `master`, and the cases that changed. |
| **`eval_runs`** in Supabase | See the scores over time. The gate also reads the last `master` result here. |
| **Langfuse experiment** on the dataset `pr-agents-reviewer` | Open 1 Reviewer case and read what the model did. |

These reports show the known examples only. For real PRs, Langfuse also gets live scores when a PR closes: if each finding was fixed, if it got a 👎, the number of findings and the cost.

## Can I run it on my machine?

Yes. This command runs the cases and writes the results to a file. It needs OpenCode (`npm run setup:opencode`) and a paid model, so start with 1 case.

```
MODEL_API_KEY=... node evals/replay.ts --out results.json --agent reviewer --only case-1-last-items
```

`--agent` is `reviewer`, `steward` or `approvals`. Without `--only`, it runs all cases of the file.

## Related pages

- [Reviewer](reviewer.md)
- [Steward](steward.md)
- [Approvals](approvals.md)
- [Feedback](feedback.md): how a confirmed mistake becomes a new case.
- [Documentation home](../index.md)
