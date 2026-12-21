# Approvals

Approvals decides if a PR can merge. You write the rules in a policy file, for example "1 person must approve each change". Approvals checks each PR against these rules and shows the result as the check `PR Agents Approvals`. GitHub blocks the merge until this check passes.

It never merges a PR, never pushes and never changes a file.

## Which rules can I write?

| You want | The rule says |
|---|---|
| A person approves each change | 1 seat for all files. A **seat** is 1 approval that the PR needs. |
| More people approve sensitive code | 2 seats for `billing/**` |
| No merge with an Important finding of the [Reviewer](reviewer.md) | Block when `reviewer/code_review = fail` |
| Dependabot updates merge without a person | 0 seats for the lockfile when Dependabot is the only author |
| An approval stays after a small push | Reuse the approval when the new diff has the same intent |

This policy has the first and the third rule of the table:

```yaml
version: 1
rules:
  - purpose: "A person reviews each change."
    paths: ["**"]
    verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/authors"] }] }
    override:
      - { if: "reviewer/code_review = fail", verdict: { bot: blocks } }
```

The page [Policy file](../reference/policy-file.md) explains the full syntax.

## How does Approvals decide?

```mermaid
flowchart TD
    event(["Someone pushes to the PR or reviews it"]) --> rules["Find the rules for the changed files"]
    rules --> block{"Does a rule or a person block the PR?"}
    block -- No --> people{"Did enough people approve?"}
    people -- Yes --> pass(["The check passes: the PR can merge"])
    block -- Yes --> fail(["The check fails: the PR cannot merge"])
    people -- No --> fail
```

- **Code decides, not a model.** A model only answers a question that a rule asks, for example "Is the new diff only a small change?".
- **All rules count.** When several rules apply to a PR, 1 blocking rule is enough to block it, and every seat must be filled.
- **It decides again** after each push, each review and each result of the Reviewer.
- **A PR cannot change its own rules.** Only the policy file on the default branch counts.

## Whose approval counts?

- **Who.** Only people with write access. An approval of a bot never counts.
- **How.** Approve the PR on GitHub, or write `@pr-agents approve` in a comment. The person who opened the PR cannot use this command.
- **The author.** A person with write access who opens a PR fills 1 seat without an approval. So with `seats: 1`, they can merge alone. To ask for another person, write `"!pr/authors"` in the rule, as in the example.
- **After a push.** An approval stays when the diff of the PR is the same, for example after a rebase. When the diff changes, the PR needs a new approval, except when the rule has `reuse`.
- **Protected files.** Files that control the agents or the owners, for example `.pr-agents/`, `REVIEW.md` and `CODEOWNERS`, always need 1 person with write access. This person can be the author.

## What does the check tell me to do?

| Title of the check | What you do |
|---|---|
| "Waiting on human review from ..." | Ask one of the named people to approve. |
| "Changes requested by ..." | Fix the change. Then the same person approves, or someone dismisses the review. |
| "Held by the rule ..." | Fix the cause, for example the Important finding. |
| "Waiting for the Reviewer" | Wait. Approvals decides again when the review ends. |
| "reviewer/code_review had no result" | Write `@pr-agents review` to start a review. |
| "No rule applies to ..." | Add a rule for this file to the policy. |
| "The policy file cannot be used" | Repair the policy file on the default branch. The check also blocks this repair, so turn the ruleset off for the merge. |
| "Draft: not evaluated yet" | Mark the PR as ready for review. |
| "Skipped for budget" | Wait for the next month, or raise `monthlyCapUsd`. |

A comment on the PR also lists what is missing. The check passes without an approval when the repo has no policy file, or when no rule covers the changed files.

## Which policy file decides?

Most repos need only the root file `.pr-agents/approvals.yml`. A directory can have its own file, for example `billing/.pr-agents/approvals.yml`. The file nearest to the changed file decides:

```mermaid
flowchart TD
    file(["The PR changes billing/invoice.ts"]) --> near{"Does the policy file in billing/ have a rule for it?"}
    near -- Yes --> own(["The billing policy decides"])
    near -- No --> root(["The root policy decides"])
```

- **A minimum for all directories.** A root rule with `nested: inherit` always counts, also when a directory has its own policy.
- **1 policy for many repos.** The config key `approvals.account` names an account policy. It stands above the root policy of each repo.

## How do I turn it on?

1. Add the policy file with `mode: observe`. The check then only shows what it would decide, and blocks nothing.
2. Read the check on some PRs.
3. When the results are right, remove `mode: observe`.
4. Require the check `PR Agents Approvals` in a ruleset of the repo. Without this step, a failed check does not stop a merge.

## How do we know a change does not make it worse?

The decision is plain code, and unit tests check it. The answers of the model can get worse without a sign. So each change of the questions or the model runs on 15 questions with a known answer. The change can merge only when the answers are as good as before. [Evaluation](evaluation.md) explains the datasets and the scores.

## Related pages

- [Policy file](../reference/policy-file.md): all keys, conditions and people of the policy.
- [Commands](../reference/commands.md): all commands of the agents.
- [Evaluation](evaluation.md): how we test the agents.
- [Documentation home](../index.md)
