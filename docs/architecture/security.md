# Security

This page shows the 3 GitHub Apps, the secrets and the jobs that read each secret. It also lists the threats and the check for each threat.

## The 3 GitHub Apps

Each agent posts to the PR as its own GitHub App. A run of 1 agent uses only the key of that App.

| App | Permissions |
| --- | --- |
| Reviewer | contents write (only to resolve review threads), pull requests write, issues write, checks write |
| Steward | contents write, pull requests write, issues write, checks read, commit statuses read, actions write (and workflows write, only for `steward.workflows`) |
| Approvals | contents write (only to resolve review threads), pull requests write, issues write, checks write |

Each step makes a token with only the permissions that it needs:

- Only the steps `resolve` and `push` of `publish`, and the dispatch step of `prepare`, ask for `contents: write`.
- The `collect` token of the Reviewer and Approvals is read-only.

## Secrets and jobs

| Secret | Jobs that read it |
| --- | --- |
| `REVIEWER_APP_KEY`, `STEWARD_APP_KEY`, `APPROVALS_APP_KEY` | `prepare`, `collect`, `publish` (only the key of the agent of the run) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | `prepare`, `collect`, `publish` |
| `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | `publish` |
| `MODEL_API_KEY` | `agent` |

The diagram shows the same split. The untrusted `agent` job gets only the capped model key and no GitHub token.

![Secrets and jobs: the trusted jobs prepare, collect and publish get the App key and the Supabase key, publish also gets the Langfuse keys, and the untrusted agent job gets only the capped model key](diagrams/secrets-and-jobs.drawio.svg)

A run that Dependabot starts gets only the Dependabot secrets, so Approvals on a Dependabot PR needs its own copy of its secrets. The Steward key is never in that copy.

## Threats and checks

Each row names an attack and the check that stops it.

| Threat | Check |
| --- | --- |
| **Prompt injection** | The `agent` job has no GitHub token, and `publish` checks each action in `result.json` before it writes. |
| **PR changes the model tools** | OpenCode ignores the project config of the PR, and the Reviewer can only read files. |
| **Secret theft by PR code** | PR code runs as the user `pr-agent`, without `sudo`, and the model key is its only secret. |
| **Secrets in public artifacts** | The `agent` job removes the model key from `result.json`. Never write a secret to an artifact. |
| **Cost abuse** | Each run has a cost cap, each repo a monthly cap of $40, and the config can only lower them. |
| **Command from an outsider** | Only a person with write access can start a command. |
| **Fork PRs** | Pull request events of a fork start no job, and the Steward never pushes to a fork. |
| **PR changes the config** | `prepare` reads the config from the default branch or a repo variable only. |
| **Harmful or looping Steward** | `publish` checks each commit before the push, and `steward-guard.ts` limits the pushes. |

## Remaining risks

- **Model key leak.** PR code can send the model key out, so keep a low spend cap on it.
- **Shared virtual machine.** A kernel exploit could reach the runner token.
- **Supabase down.** Then only the cap of each run and of the model key apply.
