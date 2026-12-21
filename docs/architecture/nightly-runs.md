# Nightly runs

Some work has no event on GitHub that can start it. For example, nobody tells us that a close event is missing. So 3 runs do this work each night.

## What do we have?

| Run | When and where | What it does |
|---|---|---|
| [Nightly judge](#what-does-the-nightly-judge-do) | 02:23 UTC, in each target repo | It finds closed PRs that the Reviewer did not judge, and starts this work. |
| [Learned-rule PRs](#what-does-the-steward-do-at-night) | 02:23 UTC, in each target repo | The Steward opens a PR that adds a rule to `REVIEW.md`, or removes an old one. |
| [Sync of failed cases](#what-does-the-sync-of-failed-cases-do) | 03:17 UTC, in the `pr-agents` repo | It turns mistakes of the agents into test cases and rules. |

A **target repo** is a repo whose PRs the agents work on. Approvals has no nightly run.

## How do they work together?

The 3 runs help the agents to learn from their mistakes. Each run does 1 part of this work, and a person decides between the parts.

```mermaid
flowchart TD
    judge["Nightly judge: find the PRs that nobody judged"] -- "mistakes" --> person{{"A person confirms or rejects each mistake in Langfuse"}}
    person -- "decisions" --> sync["Sync of failed cases: write test cases and rules"]
    sync -- "rules" --> steward["Steward: open a PR with a rule that 3 PRs support"]
    steward -- "PR" --> merge{{"A person merges or closes the PR"}}
```

This takes more than 1 night, because each part waits for the part before it. A person can confirm a mistake at any time.

## What does the nightly judge do?

When a PR closes, the Reviewer judges its own findings: was each one fixed, and did it miss a bug? This is the **close run**. Sometimes GitHub sends no close event, for example for a PR with a merge conflict. Then the nightly judge starts the close run.

1. It stops when the monthly budget of the repo is used.
2. It finds PRs that closed in the last 30 days, had a review and have no finished close run.
3. It starts the close run for at most 5 of them, the newest first.

The close runs use a model, so they count in the monthly budget.

## What does the sync of failed cases do?

A **failed case** is a saved mistake of an agent. The workflow `failed-cases.yml` does 5 steps:

1. **Decisions.** A confirmed Reviewer mistake becomes a test case of the [Evaluation](../agents/evaluation.md). A rejected one does not, and an existing test case of it is removed.
2. **Bad fixes.** A bad fix is a Steward commit that a person reverted, or a commit after which the check still fails.
3. **Missed bugs.** It looks at the fix PRs of the last 2 days. When a fix PR changes lines that a reviewed PR added in the last 30 days, the Reviewer probably missed a bug there.
4. **Queue.** People see the new mistakes in the queue `pr-agents-failed-cases`.
5. **Rules.** The next section explains this step. Only this step uses a model. It stops at $1 for each night.

## How does the sync write a rule?

For each mistake, 1 model call does 2 things: it writes a rule, and it says if the repo already has a rule with the same meaning.

```mermaid
flowchart TD
    mistake(["1 mistake: the finding and the replies, or the missed bug"]) --> model["The model writes 1 rule and compares it with the existing rules"]
    model --> same{"Is there a rule with the same meaning?"}
    same -- No --> new["Save the new rule, with support from 1 PR"]
    same -- Yes --> support["Add this PR as support to the existing rule"]
```

**Example.** The Reviewer reports a missing null check in a test file, and a person replies "this is only a test".

| Mistake | Result |
|---|---|
| In the first PR | New rule: "Do not report missing null checks in test files". Support: 1 PR. |
| In a second PR, in another test file | The rule has the same meaning. Support: 2 PRs. |
| In a third PR | Support: 3 PRs. The rule is ready for the Steward. |

- **Which mistakes?** A finding that a person disputed in a reply gives a "Do not report ..." rule. It needs no confirmation in Langfuse, but a rejected mistake gives no rule. A missed bug that a person confirmed gives an "Always check ..." rule.
- **How many?** At most 20 mistakes for each night, the oldest first. A mistake with a wrong answer from the model waits for the next night.
- **Limit.** Nothing tests if the rule is good. So a rule needs 3 PRs, and a person must merge it.

## What does the Steward do at night?

It works on 1 rule at a time, so a repo has at most 1 open PR of this kind. It uses no model.

1. **Follow the open PR.** A merged PR makes the rule active. A closed PR means that the rule is not used. While the PR is open, the Steward waits.
2. **Add a rule.** It opens a PR for the oldest rule that has support from 3 PRs.
3. **Remove an old rule.** With no rule to add, it opens a PR that removes a rule with no match in 90 days.

`steward.mode: off` stops this run.

## What happens when a run fails?

The next night does the work again. The judge looks back 30 days. The sync looks back 2 days for bad fixes and fix PRs, so 1 failed night loses nothing.

You can also start each run by hand on the GitHub page "Actions": `PR Agents` in the target repo, or `Failed cases` in `pr-agents`.

## Related pages

- [Event routing](event-routing.md): the runs that a GitHub event starts.
- [Evaluation](../agents/evaluation.md): how we use the test cases.
- [Documentation home](../index.md)
