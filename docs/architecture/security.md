# Security

This page shows the 3 GitHub Apps, the secrets and the jobs that read each secret. It also lists the threats and the check in the code for each threat.

## The 3 GitHub Apps

Each agent posts to the PR as its own GitHub App. A run of 1 agent uses only the key of that App.

| App | Permissions |
| --- | --- |
| Reviewer | contents write (only to resolve review threads), pull requests write, issues write, checks write |
| Steward | contents write, pull requests write, issues write, checks read, commit statuses read, actions write (and workflows write, only for `steward.workflows`) |
| Approvals | contents write (only to resolve review threads), pull requests write, issues write, checks write |

A trusted job does not use all permissions of the App. Each step makes a token with only the permissions that it needs (`actions/create-github-app-token` in `run-agent.yml` and `execute.yml`). Some examples:

- The token of `collect` for the Reviewer and Approvals is read-only.
- Only the step `resolve` of `publish` asks for `contents: write` for the Reviewer and Approvals.
- Only the step `push` of `publish` asks for `contents: write` and `actions: write` for the Steward.
- `prepare` asks for `contents: write` only for 2 dispatches: the conflict check of the Steward and the nightly judge of the Reviewer.

When an App gets a new permission, accept it for each installation at `https://github.com/settings/installations`. Until then, a token request with the new permission fails.

## Secrets and jobs

The target repo sets the secrets. The thin workflow `templates/pr-agents.yml` gives them to `run-agent.yml`. Each job puts only some secrets in its environment.

| Secret | Jobs that read it |
| --- | --- |
| `REVIEWER_APP_KEY`, `STEWARD_APP_KEY`, `APPROVALS_APP_KEY` | `prepare`, `collect`, `publish` (only the key of the agent of the run) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | `prepare`, `collect`, `publish` |
| `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | `publish` |
| `MODEL_API_KEY` | `agent` |

The diagram shows the same split. The untrusted `agent` job gets only the capped model key and no GitHub token.

![Secrets and jobs: the trusted jobs prepare, collect and publish get the App key and the Supabase key, publish also gets the Langfuse keys, and the untrusted agent job gets only the capped model key](diagrams/secrets-and-jobs.drawio.svg)

`MODEL_API_KEY` must be a key that only these agents use. Set a low spend cap for it at the provider.

## Dependabot secrets

A run that Dependabot starts gets only the Dependabot secrets of the repo. It reads the repo variables as usual.

On a repo with Dependabot, add the secrets of the `approvals` job a second time, as Dependabot secrets with the same names:

- `APPROVALS_APP_KEY`
- `MODEL_API_KEY`
- `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`
- `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`

**Warning:** when you rotate a key, change both copies. An empty value still shows as set in `gh secret list`.

When the App key is empty, the step `key` of `prepare` stops the run. The job error names the secret, for example "APPROVALS_APP_KEY is empty". On a Dependabot run, the error also says that the run reads only Dependabot secrets.

The Steward does not run on a push by Dependabot. The Dependabot secrets do not hold the Steward key (`templates/pr-agents.yml`).

## Threats and checks

| Threat | Check | Where in the code |
| --- | --- | --- |
| **Prompt injection from PR text or code.** The PR steers the model to write to GitHub. | The `agent` job has `permissions: {}` and no App key. `publish` checks each action of `result.json` before it writes. It strips state markers and limits the length of each text. A Reviewer check must be `neutral`. The Steward writes no check. | `execute.yml`; `planWrites` in `packages/core/src/publish-validate.ts` |
| **The PR changes the tools of the model.** | OpenCode ignores the project config of the PR, so the PR cannot add plugins, permissions or instructions. The default is "deny all", with only `read`, `glob` and `grep`. The Reviewer has no shell. The tool `code` of Approvals is read-only and hides `.pr-agents/`, `CLAUDE.md` and `AGENTS.md`. | `serverEnv` in `packages/core/src/opencode.ts`; `opencode/opencode.json`; `packages/approvals/src/classify/run.ts` |
| **Secret theft by the untrusted `agent` job.** The PR code runs its tests and dependency scripts. | The only secret in the job is the capped model key. The PR code runs as the user `pr-agent`, with no `sudo`. A step stops all processes of `pr-agent` before the steps that get `ACTIONS_RUNTIME_TOKEN`. Each checkout has `persist-credentials: false`. | `execute.yml` (steps "Isolate the agent" and "Stop the agent"); `.github/scripts/stop-agent.sh` |
| **Secrets in public artifacts.** The artifacts of a public repo are public. | The `agent` job removes the model key from `result.json` before it saves the file. `stop-agent.sh` copies only regular files, not links, to the artifact. Never write a secret to `context.json` or `result.json`. | `redact` in `packages/core/src/opencode.ts`; `runAgent` in `packages/core/src/jobs/agent.ts` |
| **Cost abuse.** Many runs or a long run use the model key. | Each run has a cost cap: Reviewer $3, Steward $6, Approvals $1. Each repo has a monthly cap of $40. The config can only lower these caps. A run without cost data counts the full cap. The `agent` script stops after 25 minutes. | `withOpenCode` in `packages/core/src/opencode.ts`; `loadConfig` in `packages/core/src/config.ts`; `decide` in `packages/core/src/route.ts`; `packages/core/src/jobs/agent.ts` |
| **Command from an outsider.** A stranger comments `@pr-agents` on a public repo. | Only a person with write access can start a command. The bot stays silent for other people. The thin workflow ignores comments of bots. | `canWrite` in `packages/core/src/route.ts`; `templates/pr-agents.yml` |
| **Fork PRs.** A fork PR gets no secrets on pull request events. | The thin workflow starts no job for pull request events of a fork. `prepare` skips a fork PR. The Steward replies "The Steward cannot push to a fork." Approvals posts no approving review on a fork PR. A command on a fork PR runs the fork code with only the capped model key. | `templates/pr-agents.yml`; `packages/core/src/route.ts`; `packages/core/src/steward-route.ts`; `packages/core/src/approvals-publish.ts` |
| **The PR changes the config or the policy.** | `prepare` reads `.pr-agents/config.yml` from the default branch, or the repo variable `PR_AGENTS_CONFIG`. A PR cannot change them. | `loadConfig` in `packages/core/src/config.ts`; `packages/core/src/jobs/prepare.ts` |
| **The Steward pushes a harmful commit.** | The Steward session cannot run `git push` or `gh`. `publish` checks the Git bundle again before the push: 1 ref, the commit limit, and no change of a protected workflow path. Only `publish` has the push token. | `PERMISSIONS` in `packages/steward/src/handler.ts`; `checkBundle` and `isProtectedWorkflow` in `packages/core/src/steward-git.ts` |
| **The Steward loops.** It fixes, fails and fixes again. | Trusted code limits the attempts and the pushes in a row and in 1 hour. | `guard` in `packages/core/src/steward-guard.ts` |

## Remaining risks

- **The model key can leave the runner.** The PR code can read the model key, and hosted runners do not filter outbound traffic. Rotate the key on suspicion.
- **The runner is 1 virtual machine.** A kernel exploit could still reach the runner token. A container or a separate machine would remove this risk.
- **Supabase does not answer.** Then the Reviewer and Approvals still run, and only the cap of each run and the cap of the model key apply. The Steward does not push without Supabase.
