# Nightly runs

3 runs start each night. They do work that no GitHub event can start.

| Run | What it does in 1 sentence |
|---|---|
| [Run 1: nightly judge](#run-1-nightly-judge) | It finds closed PRs that the Reviewer did not judge, and starts that work. |
| [Run 2: sync of failed cases](#run-2-sync-of-failed-cases) | It turns the mistakes of the agents into test cases and rules. |
| [Run 3: learned-rule PRs](#run-3-learned-rule-prs) | It opens a PR that adds a rule to `REVIEW.md`, or removes an old one. |

Each section below explains 1 run only. A **target repo** is a repo whose PRs the agents work on.

## Run 1: nightly judge

**Why do we need it?** When a PR closes, the Reviewer judges its own work: was each finding fixed, and did it miss a bug? This is the **close run**. Sometimes GitHub sends no close event, for example for a PR with a merge conflict. Then nobody judges the PR.

```mermaid
flowchart LR
    closed(["A closed PR has no close run"]) --> judge["The nightly judge starts the close run"] --> result(["The Reviewer judges its findings and saves its mistakes"])
```

| Question | Answer |
|---|---|
| When and where? | 02:23 UTC, in each target repo |
| Which PRs? | PRs that closed in the last 30 days, had a review and have no finished close run |
| How many? | At most 5 each night, the newest first |
| Does it use a model? | The judge does not. The close runs that it starts do. |
| When does it do nothing? | When the monthly budget of the repo is used |

**Example.** A PR with a merge conflict closes on Monday, and GitHub sends no event. On the next night, the judge finds this PR and starts its close run.

## Run 2: sync of failed cases

**Why do we need it?** A **failed case** is a saved mistake of an agent. This run uses the mistakes to make the agents better. It does 3 separate jobs:

```mermaid
flowchart LR
    signs(["Signs of a mistake"]) --> collect["Job 1: collect new mistakes"] --> queue(["Queue in Langfuse"])
    decisions(["Decisions of people"]) --> apply["Job 2: apply the decisions"] --> tests(["Test cases"])
    mistakes(["Reviewer mistakes"]) --> learn["Job 3: write rules"] --> rules(["Rules in Supabase"])
```

| Question | Answer |
|---|---|
| When and where? | 03:17 UTC, in the `pr-agents` repo, for all target repos |
| Which workflow? | `failed-cases.yml` |
| Does it use a model? | Only job 3, for at most $1 each night |

### Job 1: collect new mistakes

It looks for 2 signs of a mistake:

- **Bad fix.** A person reverted a Steward commit, or the check still fails after the commit.
- **Missed bug.** A fix PR changes lines that a reviewed PR added in the last 30 days. The Reviewer probably missed a bug there.

It puts new mistakes in the Langfuse queue `pr-agents-failed-cases`, also those that a close run saved but did not put there. A person then confirms or rejects it.

### Job 2: apply the decisions

- **Confirmed.** A Reviewer mistake becomes a test case of the [Evaluation](../agents/evaluation.md).
- **Rejected.** It gives no test case. If it already has a test case, the job removes it.

### Job 3: write rules

This job writes rules that can prevent the same mistake. It uses 2 types of Reviewer mistakes:

| Mistake | Form of the rule |
|---|---|
| A person disputed a finding in a reply, and nobody rejected the mistake in Langfuse | "Do not report ..." |
| The Reviewer missed a bug, and a person confirmed it in Langfuse | "Always check ..." |

It takes at most 20 mistakes each night, the oldest first. The rules stay in Supabase. This job does not change `REVIEW.md`.

### How does the sync write a rule?

For each mistake, the model writes 1 rule. In the same answer, it says if the repo already has a rule with the same meaning.

- **No such rule:** the job saves the new rule, with support from this PR.
- **Same meaning:** the job adds this PR as support to the existing rule.

**Example.** The Reviewer reports a missing null check in a test file, and a person replies "this is only a test".

| Mistake | Result |
|---|---|
| In the first PR | New rule: "Do not report missing null checks in test files". Support: 1 PR. |
| In a second PR | Same meaning. Support: 2 PRs. |
| In a third PR | Same meaning. Support: 3 PRs. The rule is ready for run 3. |

## Run 3: learned-rule PRs

**Why do we need it?** A rule in Supabase has no effect. The Reviewer follows it only when it is in `REVIEW.md` of the target repo. The Steward opens a PR for this change, so that a person decides.

```mermaid
flowchart LR
    ready(["A rule has support from 3 PRs"]) --> open["The Steward opens a PR for REVIEW.md"] --> person{"Does a person merge it?"}
    person -- Yes --> active(["The Reviewer follows the rule"])
    person -- "No, it is closed" --> unused(["The rule is not used"])
```

| Question | Answer |
|---|---|
| When and where? | 02:23 UTC, in each target repo |
| How many? | 1 open PR at a time. The Steward waits until a person merges or closes it. |
| Which rule is first? | The oldest rule with support from 3 PRs |
| Does it remove rules? | Yes. With no rule to add, it opens a PR that removes a rule with no match in 90 days. |
| Does it use a model? | No |
| How do I stop it? | Set `steward.mode: off` |

**Example.** The rule about null checks has support from 3 PRs. On the next night, the Steward opens a PR that adds the rule to `REVIEW.md`. A person merges it, and the Reviewer follows the rule from then on.

## How are the runs connected?

No run starts another run. They share only saved data:

1. Run 1 makes sure that the mistakes of each closed PR are saved.
2. Run 2 reads the saved mistakes and writes rules.
3. Run 3 reads the rules and opens PRs.

## What happens when a run fails?

The next night does the work again, so 1 failed night loses nothing. You can also start a run by hand on the GitHub page "Actions":

- **Runs 1 and 3:** `PR Agents` in the target repo. It starts both.
- **Run 2:** `Failed cases` in `pr-agents`.

## Related pages

- [Event routing](event-routing.md): the runs that a GitHub event starts.
- [Evaluation](../agents/evaluation.md): how we use the test cases.
- [Documentation home](../index.md)
