# pr-agents

Shared code and reusable workflows for 3 GitHub pull request agents that run on OpenCode: Reviewer, Steward and Approvals.

**Status:** the platform only. The agents have no review, fix or approval logic yet. `@pr-agents ping` tests the set-up, and an unknown command gets a suggestion. Each other command gets the reply "not available yet".

## How a run works

1. The thin workflow in the target repo calls `run-agent.yml` for each agent.
2. `prepare` (trusted) reads the event, checks the run rules and the budget, and writes `context.json`.
3. For the Reviewer, `collect` (trusted) then reads the review state, the known findings with their threads and the replies. It starts after an earlier run has ended.
4. `agent` (untrusted) runs OpenCode on the PR code. It has no GitHub permissions. Its only secret is the capped model key.
5. `publish` (trusted) checks `result.json`, posts as the GitHub App, sends the trace to Langfuse and records the cost in Supabase. For the Reviewer it also saves the findings, and when a PR closes the outcomes, the feedback and the Langfuse scores.

The artifacts of a public repo are public. Never write a secret to `context.json` or `result.json`.

## Set up a target repo

1. Install the 3 GitHub Apps on the repo.
2. Add the variables `REVIEWER_APP_ID`, `STEWARD_APP_ID` and `APPROVALS_APP_ID`.
3. Add the secrets `REVIEWER_APP_KEY`, `STEWARD_APP_KEY`, `APPROVALS_APP_KEY`, `MODEL_API_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`.
4. Copy `templates/pr-agents.yml` to `.github/workflows/pr-agents.yml`.
5. List each CI workflow of the repo by name under `workflow_run.workflows`.
6. When an App gets a new permission, accept it for the installation at `https://github.com/settings/installations`. Until then, a token request with the new permission fails.
7. Merge it to the default branch, then comment `@pr-agents ping` on a PR.

`MODEL_API_KEY` must be a key that only these agents use, with a low spend cap at the provider.

| App | Permissions |
| --- | --- |
| Reviewer | contents write (only to resolve review threads), pull requests write, issues write, checks write |
| Steward | contents write, pull requests write, issues write, checks read, commit statuses read, actions write |
| Approvals | contents read, pull requests write, issues write, checks write |

## Supabase

Create 1 project for all repos and run the files in `supabase/migrations/` in order, with `supabase db push --remote="<connection string>"` or in the SQL editor. Use the secret key of the project as `SUPABASE_SERVICE_KEY`.

When Supabase does not answer, the agents still run. Then only the cap of each run and the cap of the model key apply.

## Configuration

Put these values in `.pr-agents/config.yml` on the default branch, or in the repo variable `PR_AGENTS_CONFIG`. The variable wins. A PR cannot change them. This example shows some of the defaults:

```yaml
models:
  reviewer.find: { model: claude-sonnet-5-5, effort: medium } # effort is optional
  steward: { model: claude-sonnet-5-5 }
capsUsd: { reviewer: 3, steward: 6, approvals: 1 } # for each run; you can only lower them
monthlyCapUsd: 40 # for each repo and UTC month; you can only lower it
```

The model stages are `reviewer.find`, `reviewer.verify`, `reviewer.rank`, `steward`, `approvals.classify`, `judge` and `suggest`. The models and their prices are in `opencode/opencode.json`.

To keep an agent off a PR, put `<!-- pr-agents-disable: reviewer|steward|approvals -->` in the PR description, with the agents that you want to stop.

## Proven mechanics

These facts were tested on 13 Dec 2026 in [pr-agents-sandbox](https://github.com/koval-yurko/pr-agents-sandbox), on PR 6.

| Fact | Run |
| --- | --- |
| A public repo calls the workflows with its own named secrets; `job.workflow_repository` and `job.workflow_sha` give the `pr-agents` commit; the token of `agent` gets HTTP 403 on a write | [49154532867](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154532867) |
| `queue: max` keeps each waiting run. The order is the order of arrival in the group, not of the comments | [49154538936](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154538936) |
| After a cancel, `publish` still runs and gets the artifact | [49154542472](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154542472) |
| A check run from an App starts the thin workflow through `check_run` | [49154791501](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154791501) |

## Develop

```bash
npm ci
npm run setup:opencode # only when npm does not run install scripts
npm run typecheck
npm test
```

Node 24 runs the TypeScript files directly. There is no build step. An agent epic adds its logic as a handler in `packages/core/src/handlers.ts`.
