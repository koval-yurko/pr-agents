---
name: platform-ops
description: Operate the PR agents Platform - run Supabase migrations, query the runs table, set GitHub secrets of pr-agents-sandbox from .env, and run live tests (ping, cost cap, cancel, planted cases, re-review, close) on the sandbox. Use when a task needs a database change, a secret, or proof in the sandbox.
---

# Platform operations

Do these steps yourself. Ask the user only for a credential that is missing in `.env`.

## Places

- Code and migrations: this repo (`supabase/migrations/`).
- Test repo: `koval-yurko/pr-agents-sandbox`, test PR 6. The branches `eval/*` are the planted cases of `evals/cases.json`: do not delete or change them.
- Keys: `.env` in the root of this repo. The main checkout has the original, and Paseo copies it into new worktrees. If you add a key in a worktree, add it to the main checkout too. Merge by key; do not overwrite the file.

Load the keys with `set -a; . ./.env; set +a`. Print only key names, never values.

| Key | Use |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | Read and write rows through the REST API. They cannot create tables. |
| `SUPABASE_DB_URL` | Migrations. The session pooler connection string with the database password. Local only: never a GitHub secret. |
| `LANGFUSE_*` | Read traces and scores, change the dashboard "Reviewer" (`/api/public/unstable/dashboards`). |

If `SUPABASE_DB_URL` is missing, ask the user for it: Supabase Dashboard, Connect, Session pooler. Special characters in the password must be URL-encoded. Do not sign in to the Supabase account of the user.

## Run a migration

1. Add a new file to `supabase/migrations/`. Never edit a file that was applied.
2. Preview it:
   ```bash
   npx -y supabase@3.6.0 db push --remote="$SUPABASE_DB_URL" --workdir "$(git rev-parse --show-toplevel)" --skip-vault --dry-run </dev/null
   ```
3. Check that the list has only the files that you expect. Then run it again with `--yes` in place of `--dry-run`.
4. Get the approval of the user first if a migration deletes or rewrites data.

In CLI 3.6.0 the flag is `--remote=<url>`. Older guides show `--db-url`.

## Query the runs

```bash
curl -s "$SUPABASE_URL/rest/v1/runs?select=agent,status,cost_usd,cost_estimated,trace_id&order=started_at.desc&limit=5" -H "apikey: $SUPABASE_SERVICE_KEY"
```

## Set a sandbox secret

```bash
printenv SUPABASE_URL | tr -d '\n' | gh secret set SUPABASE_URL -R koval-yurko/pr-agents-sandbox
```

## Live tests

- **Ping.** Comment `@pr-agents ping`, `@pr-agents ping steward` or `@pr-agents ping approvals` on PR 6. Expect a reply from the correct App in about 1 minute.
- **Cost cap.** Set the repo variable `PR_AGENTS_CONFIG` to `capsUsd: { reviewer: 0.0001 }`, then comment `@pr-agents ping`. Expect the reply "Stopped at the cost cap" and the status `cap_reached`. Use `ping`, because it has 2 model sessions: a run with 1 model step ends as `done`, because the cap is checked between steps. Delete the variable after the test.
- **Monthly budget.** Set `PR_AGENTS_CONFIG` to `monthlyCapUsd: 0.0005`, then comment `@pr-agents ping`. Expect the reply "the monthly budget of $0.0005 is used". Delete the variable after the test.
- **Cancel.** Comment a ping, wait until the `agent` job runs, then use `gh run cancel`. Expect that `publish` still runs and posts nothing.
- **Compare the cost.** The cost in the reply, in `runs` and in Langfuse must be equal. Langfuse: `GET $LANGFUSE_BASE_URL/api/public/v2/observations?traceId=<trace_id>&fields=core,basic,model,usage,metrics` with the public and secret key as basic auth.

- **Planted cases.** Do this after each change of a Reviewer prompt or model. Open 1 new PR for each case, with the title from `evals/cases.json` and an empty body. When all reviews are complete, run `GITHUB_TOKEN=$(gh auth token) node evals/compare.ts <case id> <PR number>`. Expect exit code 0 for all 10. All 10 cost $0.50 to $0.80. Then close the PRs. A second review needs a new PR.
- **Test a branch of this repo.** Push it, then change `run-agent.yml@master` to `run-agent.yml@<branch>` for 1 agent in the workflow on the sandbox `main`. Change it back after the test.
- **Fix and return.** On a PR with 2 bugs, push a fix for 1. Expect 1 resolved thread and no new comment. Bring the bug back: expect a new comment.
- **No repeated review.** Push an empty commit. Expect "Review not repeated" and the cost 0 in `runs`.
- **Fast pushes.** Push 2 times in 30 seconds. Expect 1 `cancelled` run and no double comment.
- **Close.** Add a 👎 to a finding and close the PR. Expect rows in `finding_outcomes` and `feedback_events`, and scores in `GET $LANGFUSE_BASE_URL/api/public/v3/scores`. First check that `gh api repos/<repo>/pulls/<number> --jq .mergeable` is `true`: without it, GitHub starts no run.

Supabase problems do not stop a run. Look for `##[warning]Supabase` in the log of `prepare` and `publish`.

## Safety

- Stop only processes that you started, by PID. Never use `pkill` with a pattern.
- Do not use the App keys in `~/.config/pr-agents/`. Access to them was refused.
