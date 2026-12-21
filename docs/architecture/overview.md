# Architecture overview

This page shows the parts of pr-agents and where they run. It covers the repositories, the packages, the containers of 1 agent run and the deployment. For the people and systems around pr-agents, see the [system context](../index.md#system-context).

## Repositories

pr-agents uses 2 repositories for each set-up.

| Repository | What it holds |
|---|---|
| `koval-yurko/pr-agents` | The shared code, the reusable workflows, the OpenCode config and the evals. Each agent run checks out this repo at the commit of the workflow. |
| Target repo | The repo whose PRs the agents work on. It holds the thin workflow and the config files. |

### Folders of pr-agents

| Folder | What it holds |
|---|---|
| `packages/core` | The shared code: the 4 jobs in `src/jobs/`, the event routing, the GitHub client, the Supabase store, the traces and the publish steps of each agent. |
| `packages/reviewer` | The Reviewer: it finds, verifies and ranks bugs in a PR. It also has a local mode. |
| `packages/steward` | The Steward: it plans fixes for failing checks, merge conflicts, findings and review comments. It also has a local mode. |
| `packages/approvals` | Approvals: it reads the policy files, runs the classifiers and decides if a PR can merge. |
| `evals` | The eval cases, the replay of the cases, the score gate and the nightly sync of failed cases. See [Evaluation](../agents/evaluation.md). |
| `templates` | `pr-agents.yml`, the thin workflow that each target repo copies. |
| `opencode` | `opencode.json` with the models and their prices, and the OpenCode commands `review` and `steward`. |
| `account` | `approvals.yml`, the account policy. It applies only to a repo whose config names it. |
| `supabase/migrations` | The SQL files that create the tables of the outcome store. |
| `.github/workflows` | `run-agent.yml` and `execute.yml` for the agent runs, and `ci.yml`, `eval.yml` and `failed-cases.yml` for this repo. |

Node 24 runs the TypeScript files directly. There is no build step.

### Files in the target repo

| File | Job |
|---|---|
| `.github/workflows/pr-agents.yml` | The thin workflow. It is a copy of `templates/pr-agents.yml`. It calls `run-agent.yml` once for each agent: `reviewer`, `steward` and `approvals`. |
| `.pr-agents/config.yml` | The configuration: models, caps, and the mode of each agent. The repo variable `PR_AGENTS_CONFIG` wins over this file. |
| `.pr-agents/approvals.yml` | The Approvals policy file. A subdirectory can have its own policy file. |
| `.pr-agents/classifiers/` | The custom classifiers of Approvals. |
| `.pr-agents/steward.md` | Rules for the Steward. |
| `REVIEW.md` | Review rules for the Reviewer, in the repo root or in a folder. Learned-rule PRs add lines to the root file. |

The agents read these files from the default branch, so a PR cannot change them. The copy of the thin workflow does not update itself: copy the template again after each change.

## Containers of 1 agent run

The diagram shows 1 run of 1 agent. A GitHub event starts the thin workflow, and 4 jobs then run in order. The trusted jobs hold the GitHub App key. The `agent` job runs the PR code and holds only the capped model key.

![Containers of 1 agent run: the thin workflow, the jobs prepare, collect, agent and publish, and what each job reads and writes](diagrams/containers.drawio.svg)

| Container | Trust | What it does |
|---|---|---|
| Thin workflow | trusted | It gets the GitHub event and calls `run-agent.yml` with `workflow_call`. |
| `prepare` | trusted | It routes the event, reads the config from the default branch and checks the budget. It can post a reply or a skip check. It writes `context/`. |
| `collect` | trusted | It reads the current PR state, inside the concurrency group of the PR. It adds this input to `context/`. The Steward also sets its labels and its status comment here. |
| `agent` | untrusted | It checks out the PR code and runs OpenCode on it. It has no GitHub permissions. It writes `result/`. |
| `publish` | trusted | It validates `result/`. Then it posts to GitHub, writes to Supabase and sends the trace to Langfuse. |

Some facts about the run:

- `run-agent.yml` holds `prepare`. `execute.yml` holds `collect`, `agent` and `publish`. These 3 jobs share 1 concurrency group, so 2 runs on 1 PR do not overlap.
- `prepare` decides if the run continues. When the run has no `collect` step, `agent` uses the `context/` of `prepare`.
- When `collect` finds no work, the run ends, and `agent` and `publish` do not start.
- `publish` also runs after a cancel or a failure, to report the result and record the cost.
- The jobs pass data only as the artifacts `context/` and `result/`. The artifacts of a public repo are public, so they never hold a secret.

## Deployment

The diagram shows where each part runs. The code lives in 2 GitHub repos. All jobs run on GitHub Actions runners. The data goes to Supabase, Langfuse and the model provider.

![Deployment: the target repo, the pr-agents repo, the GitHub Actions runners, Supabase cloud, Langfuse and the model provider](diagrams/deployment.drawio.svg)

| Node | What runs there | Key or token |
|---|---|---|
| GitHub Actions | Each job runs on its own `ubuntu-latest` runner. | The trusted jobs make short-lived GitHub App tokens from the App key. The `agent` job has `permissions: {}`. |
| Supabase cloud | The outcome store: 1 Postgres project for all repos. It holds runs, findings, Steward state, Approvals decisions, eval runs and failed cases. | `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, only in the trusted jobs. |
| Langfuse | Traces of each run, the review queue of failed cases, and the eval datasets. | `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`, only in `publish`. |
| Model provider | The chat API at `https://ocp.kovalchuk.win/v1`. OpenCode calls it with the models from `opencode/opencode.json`. | `MODEL_API_KEY`, only in the `agent` job. Use a key with a low spend cap that only these agents use. |

When Supabase does not answer, the Reviewer and Approvals still run. The Steward does not push without Supabase.

The pr-agents repo also runs 3 workflows of its own on GitHub Actions. `ci.yml` runs the tests and the diagram check. `eval.yml` runs the score gate. `failed-cases.yml` runs the nightly sync of failed cases.
