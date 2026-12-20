# Getting started

This page shows how to set up a target repo, so that the 3 agents run on its PRs.

## Before you start

You need these items once for all target repos:

- The 3 GitHub Apps: Reviewer, Steward and Approvals.
- A Supabase project with the migrations applied. See [Operations](operations.md#supabase).
- A Langfuse project for the traces.
- A model key that only these agents use, with a low spend cap at the provider.

## The steps in order

```mermaid
flowchart TD
    installApps["Install the 3 GitHub Apps"] --> addVariables["Add the 3 App ID variables"]
    addVariables --> addSecrets["Add the 9 secrets"]
    addSecrets --> usesDependabot{"Does the repo use Dependabot?"}
    usesDependabot -- "yes" --> addDependabotSecrets["Add the 7 Approvals secrets as Dependabot secrets"]
    usesDependabot -- "no" --> copyTemplate["Copy the thin workflow"]
    addDependabotSecrets --> copyTemplate
    copyTemplate --> listWorkflows["List the CI workflows under workflow_run"]
    listWorkflows --> mergeWorkflow["Merge the workflow to the default branch"]
    mergeWorkflow --> pingAgents["Comment @pr-agents ping on a PR"]
```

## Set up a target repo

1. Install the 3 GitHub Apps on the repo.
2. Add the repo variables `REVIEWER_APP_ID`, `STEWARD_APP_ID` and `APPROVALS_APP_ID`.
3. Add the repo secrets `REVIEWER_APP_KEY`, `STEWARD_APP_KEY`, `APPROVALS_APP_KEY`, `MODEL_API_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`.
4. If the repo uses Dependabot, add the secrets of the `approvals` job again as Dependabot secrets, with the same names:
   `APPROVALS_APP_KEY`, `MODEL_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`.
   A run that Dependabot starts reads only the Dependabot secrets. It reads the repo variables as usual. Do not add the Steward key here.
5. Copy `templates/pr-agents.yml` to `.github/workflows/pr-agents.yml` in the target repo.
6. Under `workflow_run.workflows`, list each CI workflow of the repo by name. The template lists only `"CI"`.
7. Merge the workflow file to the default branch.
8. Comment `@pr-agents ping` on a PR. This tests the Reviewer. To test the other agents, comment `@pr-agents ping steward` and `@pr-agents ping approvals`.

## When something fails

| Problem | What to do |
|---|---|
| A job such as `approvals / prepare` fails with "APPROVALS_APP_KEY is empty". | Set the App key of that agent. On a Dependabot run, set it as a Dependabot secret. |
| `gh secret list` shows a secret, but the run says it is empty. | Set the value again. An empty value also shows as set. |
| A token request fails after an App got a new permission. | Accept the new permission for the installation at `https://github.com/settings/installations`. |
| The Steward ignores a push or a label. | Copy the template again. The Steward needs the triggers `push`, `repository_dispatch`, `labeled` and `unlabeled`. |

The workflow in the target repo is a copy. After each change of `templates/pr-agents.yml`, copy it again.

## Next steps

- Add a policy file for Approvals and roll it out in observe mode. See the Policy file page in the [documentation index](index.md#reference-and-guides).
- To change models, caps or modes, see the Configuration page in the same index.
- For the secrets and the jobs that read them, see [Security](architecture/security.md#secrets-and-jobs).
