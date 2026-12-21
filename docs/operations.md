# Operations

This page is for the operator of pr-agents. It covers the Supabase project, the secrets, key rotation, the Approvals rollout and what is proven live on the sandbox.

## Supabase

1 Supabase project serves all target repos. The tables are in [Data and state](architecture/data.md).

**Run the migrations.**

1. Run the files in `supabase/migrations/` in name order. Use `supabase db push --remote="<connection string>"` or the SQL editor of the project.
2. To change a table, add a new migration file. Do not edit a file that is already applied.
3. Set the secret key of the project as `SUPABASE_SERVICE_KEY`, and the project URL as `SUPABASE_URL`.

**When Supabase does not answer.** The Reviewer and Approvals still run. Then only the cap of each run and the spend cap of the model key apply. The Steward does not push without Supabase.

## Secrets

Each secret lives in 1 or more places. The secrets and the jobs that read them are in [Security](architecture/security.md#secrets-and-jobs).

| Place | Secrets |
|---|---|
| Each target repo | The 3 App keys, `MODEL_API_KEY`, the 3 Langfuse values and the 2 Supabase values. |
| Dependabot secrets of a target repo | The same names, without `REVIEWER_APP_KEY` and `STEWARD_APP_KEY`. |
| The `pr-agents` repo | `MODEL_API_KEY`, the 3 Langfuse values and the 2 Supabase values, for `eval.yml` and `failed-cases.yml`. |

Warning: never write a secret to `context.json` or `result.json`. The artifacts of a public repo are public.

## Key rotation

1. Make the new key at the provider: the GitHub App settings, the model provider, Langfuse or Supabase.
2. Set the new value in each place of the table in [Secrets](#secrets). Do not forget the Dependabot copy.
3. Check the value. `gh secret list` shows an empty value as set too.
4. Comment `@pr-agents ping` on a PR of a target repo.
5. Remove the old key at the provider.

Keep a low spend cap on `MODEL_API_KEY`. PR code can send this key out.

## Scheduled jobs

| Job | When | Start it by hand |
|---|---|---|
| Nightly judge of the Reviewer, and the nightly Steward run, in each target repo | 02:23 UTC | `workflow_dispatch` of `pr-agents.yml` |
| Sync of failed cases, in `pr-agents` | 03:17 UTC | `gh workflow run failed-cases.yml` |

## Approvals rollout

**Require the check.**

1. Merge the policy file with `mode: observe`. Each check is then `neutral`, with a title that starts with "(observe mode)".
2. Read the check on some PRs. When the titles are correct, remove `mode: observe`.
3. On a repo with Dependabot, wait until a Dependabot PR gets a correct check.
4. Add the recommended ruleset on the default branch. Put the App ID of Approvals in place of `<APPROVALS_APP_ID>`, and add your CI checks to `required_status_checks`:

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

**Merge past the ruleset.** Do this only when a broken policy file on the default branch blocks its own fix, or when a fork PR gets no check.

Warning: while the ruleset is off, any PR can merge without a check. Merge only the 1 PR, then turn the ruleset on again at once.

1. Find the ID of the ruleset: `gh api repos/<owner>/<repo>/rulesets`.
2. Turn the ruleset off: `gh api -X PUT repos/<owner>/<repo>/rulesets/<id> -f enforcement=disabled`.
3. Merge the PR.
4. Turn the ruleset on again: `gh api -X PUT repos/<owner>/<repo>/rulesets/<id> -f enforcement=active`.

## Proven on the sandbox

These mechanics were tested live in [pr-agents-sandbox](https://github.com/koval-yurko/pr-agents-sandbox) in Dec 2026. Each row is a fact that an operator can rely on.

| Mechanic | What it proves |
|---|---|
| Token of `agent` | The `agent` job gets HTTP 403 on a GitHub write, and it has no other token. |
| Isolated `agent` job | PR code that runs as `pr-agent` cannot read `ACTIONS_RUNTIME_TOKEN`. |
| Cancel | After a cancel, `publish` still runs and gets the artifact. |
| Cost cap | A review that reaches its cap says "Review did not finish", and `@pr-agents review` runs it again. |
| Retry | A failed Reviewer run starts 1 more attempt, which the repo variable `PR_AGENTS_TEST_FAIL` can test. |
| Merge conflict | GitHub starts no `pull_request` workflow for a PR with a conflict, so the nightly judge catches missed close runs. |
| Steward push | A push by the Steward App starts CI again, without the GitHub limit of 3 levels. |
| Workflow files | GitHub refuses a Steward change of a workflow file unless the App has the `workflows` permission. |
| Dependabot secrets | A Dependabot run reads only the Dependabot secrets, and an empty App key gives the error "APPROVALS_APP_KEY is empty". |
| Dependabot push | A push by Dependabot, for example a rebase, starts no job. |
| Dependabot description | A Dependabot rebase writes the PR description again and removes an opt-out marker. |
| Required check | With the ruleset, a PR that waits on a person is `BLOCKED` until the approval. |
| Opt-out marker | `<!-- pr-agents-disable: approvals -->` gives `action_required`, and the required check blocks the merge. |
| Score gate | A worse prompt fails the gate, and a push to `master` writes the new baseline in `eval_runs`. See [Evaluation](agents/evaluation.md). |
| Failed-case sync | A confirmed Reviewer case becomes an eval case, and the next run of the score gate uses it. |
