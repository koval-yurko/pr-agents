# pr-agents

Shared code and reusable workflows for 3 GitHub pull request agents that run on OpenCode: Reviewer, Steward and Approvals.

**Status:** the Reviewer works. The Steward and Approvals have no fix or approval logic yet, so their commands get the reply "not available yet". `@pr-agents ping` tests the set-up, and an unknown command gets a suggestion.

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
6. Merge the workflow file to the default branch, then comment `@pr-agents ping` on a PR.

When an App gets a new permission later, accept it for the installation at `https://github.com/settings/installations`. Until then, a token request with the new permission fails.

`MODEL_API_KEY` must be a key that only these agents use, with a low spend cap at the provider.

| App | Permissions |
| --- | --- |
| Reviewer | contents write (only to resolve review threads), pull requests write, issues write, checks write |
| Steward | contents write, pull requests write, issues write, checks read, commit statuses read, actions write |
| Approvals | contents read, pull requests write, issues write, checks write |

## The Reviewer

It looks for bugs, not for style. Each finding is a comment on its line. GitHub does not accept a comment on each line: such a finding is only in the list of the check. The check `PR Agents Review` lists all open findings and is always neutral, so it never blocks a merge.

- **Push:** it checks the open findings again, resolves the fixed ones and posts only new Important findings. When the PR has the same changes as before, it repeats nothing and uses no model. Exception: when an Important finding was resolved since then, it does 1 full review.
- **Reply in a thread:** on the next push or review, it resolves the finding or answers 1 time.
- **`@pr-agents review`:** a new full review.
- **`@pr-agents feedback <text>`:** saves a note about the Reviewer. A 👎 on a finding counts too.
- **Closed PR:** it judges if each finding was fixed, and sends the scores to the Langfuse dashboard "Reviewer".

**Rule files.** It reads `CLAUDE.md`, `AGENTS.md` and `REVIEW.md` from the default branch, in the root and in the folders of the changed files. A PR cannot change the rules of its own review. Each list item under a heading "Always check" in `REVIEW.md` gets its own check. `REVIEW.md` can also limit the nits and name paths or categories to skip.

**Known limits.** A renamed file can get its findings again, because a finding belongs to its file name.

GitHub starts no workflow for a push or a close when the PR has a merge conflict, or when it did not calculate the merge state yet. Such a PR gets no review until the conflict is solved. If it closes without a merge, its findings have no outcome.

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
reviewer: { mode: every_push } # once: no review after a push. manual: only `@pr-agents review`
```

The model stages are `reviewer.find`, `reviewer.verify`, `reviewer.rank`, `steward`, `approvals.classify`, `judge` and `suggest`. The models and their prices are in `opencode/opencode.json`.

To keep an agent off a PR, put `<!-- pr-agents-disable: reviewer|steward|approvals -->` in the PR description, with the agents that you want to stop.

## Proven mechanics

The first 4 facts were tested on 13 Dec 2026 in [pr-agents-sandbox](https://github.com/koval-yurko/pr-agents-sandbox), on PR 6. The others were tested on 14 Dec 2026 with the Reviewer.

| Fact | Run |
| --- | --- |
| A public repo calls the workflows with its own named secrets; `job.workflow_repository` and `job.workflow_sha` give the `pr-agents` commit; the token of `agent` gets HTTP 403 on a write | [49154532867](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154532867) |
| `queue: max` keeps each waiting run. The order is the order of arrival in the group, not of the comments | [49154538936](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154538936) |
| After a cancel, `publish` still runs and gets the artifact | [49154542472](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154542472) |
| A check run from an App starts the thin workflow through `check_run` | [49154791501](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154791501) |
| The Reviewer finds the 7 planted bugs and posts nothing on the 3 clean PRs (`evals/cases.json`). This was correct in 5 rounds: PRs 12 to 21, 26 to 35, 37 to 46, 48 to 57, and 59 to 68 with the final code. 1 round costs $0.50 to $0.80. This link is the first run of the last round | [49326122190](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49326122190) |
| A fix resolves its thread, and the other finding is not posted again | [49294551862](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49294551862) |
| A bug that comes back gets a new comment | [49294936969](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49294936969) |
| A force push back to a commit with the bug gives a full review and a new comment | [49314089513](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49314089513) |
| A half fix of a security bug does not resolve its thread | [49315195097](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49315195097) |
| An empty commit uses no model | [49295473298](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49295473298) |
| A clean rebase with a force push uses no model | [49296530029](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49296530029) |
| A reply of a person with write access gets exactly 1 answer | [49296917797](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49296917797) |
| A new push cancels the review that runs, and there is no double comment | [49297436443](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49297436443) |
| A review that reaches its cost limit says "Review did not finish" | [49298246038](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49298246038) |
| A closed PR gets an outcome for each finding, the feedback rows and 4 kinds of scores | [49298784923](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49298784923) |
| When a PR merges during its review, the Reviewer still reads the real changes | [49306108421](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49306108421) |
| A close without a known merge state starts no run. After GitHub calculated the state, the close of the same PR started this run | [49307744571](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49307744571) |

## Develop

```bash
npm ci
npm run setup:opencode # only when npm does not run install scripts
npm run typecheck
npm test
```

Node 24 runs the TypeScript files directly. There is no build step. An agent epic adds its logic as a handler in `packages/core/src/handlers.ts`.
