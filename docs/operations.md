# Operations

This page is for the person who operates pr-agents. It shows how to set up the database, change a key, block merges without an approval, and solve common problems.

To set up a new target repo, see [Getting started](getting-started.md).

## Supabase

The agents save their runs and costs in Supabase. 1 Supabase project serves all target repos.

1. Run the files in `supabase/migrations/` in name order. Use `supabase db push --remote="<connection string>"` or the SQL editor of the project.
2. Set the project URL as the secret `SUPABASE_URL`, and the secret key of the project as `SUPABASE_SERVICE_KEY`. The section [Secrets](#secrets) shows where.

To change a table later, add a new migration file. Do not edit a file that is already applied. [Data and state](architecture/data.md) explains the tables.

## Secrets

| Place | Secrets |
|---|---|
| Each target repo | The 3 App keys, `MODEL_API_KEY`, the 3 Langfuse values and the 2 Supabase values |
| Dependabot secrets of a target repo | The same, without `REVIEWER_APP_KEY` and `STEWARD_APP_KEY` |
| The `pr-agents` repo | `MODEL_API_KEY`, the 3 Langfuse values and the 2 Supabase values |

Keep a low spend cap on `MODEL_API_KEY` at the provider. The code of a PR can read this key. [Security](architecture/security.md#secrets-and-jobs) shows which job reads which secret.

## How do I change a key?

1. Make the new key at the provider: GitHub, the model provider, Langfuse or Supabase.
2. Set the new value in each place of the table in [Secrets](#secrets). Do not forget the Dependabot copy.
3. Comment `@pr-agents ping`, `@pr-agents ping steward` and `@pr-agents ping approvals` on a PR of a target repo.
4. When the agents answer, remove the old key at the provider.

## How do I block merges without an approval?

A failed check of Approvals stops a merge only when a ruleset of the repo requires the check. First test the policy in observe mode, as [How do I turn it on?](agents/approvals.md#how-do-i-turn-it-on) explains. If the repo uses Dependabot, also wait until a Dependabot PR gets a correct check.

Then add this ruleset. Put the App ID of Approvals in place of `<APPROVALS_APP_ID>`, and add your CI checks to `required_status_checks`:

```bash
gh api -X POST repos/<owner>/<repo>/rulesets --input - <<'JSON'
{
  "name": "PR Agents Approvals",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "pull_request", "parameters": { "required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false, "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false } },
    { "type": "required_status_checks", "parameters": { "strict_required_status_checks_policy": false, "required_status_checks": [{ "context": "PR Agents Approvals", "integration_id": <APPROVALS_APP_ID> }] } },
    { "type": "non_fast_forward" },
    { "type": "deletion" }
  ]
}
JSON
```

The `integration_id` makes the Approvals App the only source of the check. No other App or workflow can post a passing check with that name.

### How do I merge when the check itself is broken?

Do this only in 2 cases: a broken policy file on the default branch blocks its own fix, or a fork PR gets no check.

Warning: while the ruleset is off, any PR can merge without a check. Merge only the 1 PR, then turn the ruleset on again at once.

1. Find the ID of the ruleset: `gh api repos/<owner>/<repo>/rulesets`.
2. Turn the ruleset off: `gh api -X PUT repos/<owner>/<repo>/rulesets/<id> -f enforcement=disabled`.
3. Merge the PR.
4. Turn the ruleset on again: `gh api -X PUT repos/<owner>/<repo>/rulesets/<id> -f enforcement=active`.

## What runs at night?

3 jobs start each night without a GitHub event. [Nightly runs](architecture/nightly-runs.md) explains them. To start them by hand:

| Job | Command |
|---|---|
| The nightly jobs of a target repo | `gh workflow run pr-agents.yml --repo <owner>/<repo>` |
| The sync of failed cases | `gh workflow run failed-cases.yml` in the `pr-agents` repo |

## What do I do when something looks wrong?

| You see | Reason | What to do |
|---|---|---|
| "Review did not finish" | It reached its cost cap or time limit, or a part of the PR was not reviewed. | Comment `@pr-agents review` to run it again. |
| No review starts on a PR with a merge conflict | GitHub starts no `pull_request` workflow for this PR. | Fix the conflict. |
| An agent works on a Dependabot PR that had an opt-out marker | A Dependabot rebase writes the PR description again and removes the marker. | Add the marker again. |
| A PR with the marker `<!-- pr-agents-disable: approvals -->` cannot merge | The marker stops Approvals, so the required check does not pass. | Remove the marker. |
| The Steward does not push, but the other agents work | Supabase does not answer. The Steward needs it to count its pushes. | Check the Supabase project. |

For problems of the set-up, for example an empty key, see [When something fails](getting-started.md#when-something-fails).

To try a change on a live PR first, use the test repo [pr-agents-sandbox](https://github.com/koval-yurko/pr-agents-sandbox).
