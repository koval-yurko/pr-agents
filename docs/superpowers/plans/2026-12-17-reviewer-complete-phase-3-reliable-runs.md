# Reviewer complete, phase 3: reliable runs. Implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every reviewed PR gets its final judgement, also when GitHub starts no close run. A person can turn the reviews of each push on or off for 1 PR. A failed run starts once more by itself. A new PR that gets no automatic review tells its author why.

**Architecture:** The thin workflow gets a nightly `schedule` and `workflow_dispatch`. For these events, `prepare` of the Reviewer finds closed PRs without a final judgement and sends 1 `repository_dispatch` event `pr-agents-judge` for each. That event starts a normal close run. The Reviewer state marker gets a field `subscription`. `prepare` reads it for each push and decides with it. `publish` sends `pr-agents-retry` once when the agent job fails. `decide` returns 2 new notices for the tips, and `prepare` posts them as comments.

**Tech Stack:** TypeScript on Node 24 (no build step), `node --test`, zod, `@octokit/rest`, `@supabase/supabase-js`, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-17-reviewer-complete-design.md`, section "Phase 3: reliable runs", and the section "Facts from the sandbox". Read them before each task.

## Global Constraints

- Event types, exact: `pr-agents-judge` (the nightly judge) and `pr-agents-retry` (the retry). The Steward keeps `pr-agents-steward` (`DISPATCH_EVENT` in `packages/core/src/steward.ts`).
- New triggers, exact: `nightly` and `retry`. Add them to `TRIGGERS` in `packages/core/src/artifacts.ts`.
- The marker field `subscription` has the values `default`, `always` and `stopped`. A marker without the field means `default`.
- The nightly judge takes PRs closed in the last 30 days, at most 5 each night. The budget rule (`monthlyCapUsd`) applies.
- The cron of the nightly run uses a minute that is not 0: `23 2 * * *`.
- Texts, exact:
  - Comment of `review stop`: "Reviews of each push are stopped. `@pr-agents review always` starts them again."
  - Tip, manual mode: "Automatic reviews are off in this repo. Comment `@pr-agents review` for a review."
  - Tip, no write access: "No automatic review, because the author has no write access. A person with write access can comment `@pr-agents review`."
  - The last line of each check "Review did not finish": "Comment `@pr-agents review` to run the review again."
- The config key `reviewer.tips` is a boolean. Its default is `true`.
- A cancel is not a failure: a cancelled run starts no retry.
- Only 1 retry: a run with `attempt: 2` never sends `pr-agents-retry`.
- The final judgement at close runs in all subscriptions.
- Do not change `evals/cases.json` or the sandbox branches `eval/*`.
- No new npm dependency. No Supabase migration: the table `runs` has all needed columns.
- Write texts, comments and docs in the style of the repo: short, plain sentences. No short ID labels in documents (`CLAUDE.md`).
- Never print, commit or post a key. Use the skill `platform-ops` for the live tests.

## Calls made in this plan (not in the spec)

The spec leaves these to the builder, or this plan changes them. The owner can correct each one before the work starts.

1. **`review once` sets the subscription `stopped`.** The spec says that later pushes get no review, and that is the same state as after `review stop`. Only the first effect differs: `review once` reviews now.
2. **A tip goes out only for the actions `opened` and `ready_for_review`**, not for `reopened`. A draft gets no tip, so `ready_for_review` is the first time for a draft. So "only the first time" needs no stored flag.
3. **`review stop` runs in `prepare`, without a model and without an agent job.** It copies the newest Reviewer check (title, summary, text, conclusion) to the same commit, with the new subscription in the marker. When no Reviewer check exists yet, it writes a neutral check "Reviews of each push are stopped" with an empty state. A copy on the same commit keeps the severity line correct for Approvals.
4. **A review run keeps a newer subscription.** `publish` reads the marker again before it writes the check. If a subscription command came while the review ran, the review keeps that subscription. This follows the project pitfall "A state save must not overwrite a stop command that arrived during the run".
5. **The nightly judge finds candidates in 2 steps.** Supabase gives the PRs with a Reviewer run in the last 90 days and no close run with the status `done`. GitHub gives the PRs closed in the last 30 days. A close run that started in the last 6 hours also counts as done, so a run in progress or a dispatch of the same night is not repeated. A close run that fails every night repeats at most until its PR is 30 days closed.
6. **The retry covers the status `failed` only**, not `invalid_result`. A failed collect job also counts as failed. The first failure still writes the check "Review did not finish: the run failed" with the line "A second attempt starts now.", so Approvals never waits for a check that does not come.
7. **The retry of a review is a full review**, like `@pr-agents review`. The retry of a close run is a close run.
8. **`prepare` reads the marker for each Reviewer push.** The subscription `stopped` matters in every mode, so the read cannot be left out. That is 1 more `readState` for each push, the same call that collect uses.
9. **The live retry test** uses a model name that does not exist in `PR_AGENTS_CONFIG`, so the agent job fails 2 times.

## Review Focus

1. **A subscription command during a running review.** A person comments `review stop` while a review of a push runs. Expected: the stop stays. Task 5 has the test "publish keeps a subscription that changed during the run".
2. **A push to a PR whose newest Reviewer check has no marker** (a failed check, or no check). Expected: the repo mode decides, and the run does not fail. Task 4 has the test "a push without a readable marker follows the repo mode".
3. **A retry that also fails.** Expected: no third run, and the check ends with the line about `@pr-agents review`. Task 6 has the test "attempt 2 sends no retry".
4. **The nightly judge when Supabase does not answer.** Expected: no dispatch, a warning in the log, and the run passes. Task 3 has the test "no Supabase answer: no dispatch".
5. **A `pr-agents-retry` or `pr-agents-judge` payload with a bad PR number** (a string, 0, a negative number). Expected: the event is not for this agent. Task 2 has the test "a dispatch with a bad PR number is ignored".

---

### Task 1: Types, state and config

**Files:**
- Modify: `packages/core/src/artifacts.ts` (`TRIGGERS`, `contextSchema`)
- Modify: `packages/core/src/findings.ts` (`reviewStateSchema`)
- Modify: `packages/core/src/config.ts` (`configSchema.reviewer`, `DEFAULTS`)
- Test: `packages/core/test/artifacts.test.ts`, `packages/core/test/findings.test.ts`, `packages/core/test/config.test.ts`

**Interfaces:**
- Produces:
  - `Trigger` includes `"nightly"` and `"retry"`.
  - `RunContext.attempt?: 2`.
  - `ReviewState.subscription?: "default" | "always" | "stopped"`, and `export type Subscription = NonNullable<ReviewState["subscription"]>` in `findings.ts`.
  - `Config["reviewer"]` is `{ mode: "every_push" | "once" | "manual"; tips: boolean }`.

- [ ] **Step 1: Write the failing tests**
  - "the context accepts attempt 2 and refuses attempt 3".
  - "the review state accepts each subscription and a state without one"; "the review state refuses the subscription `once`".
  - "reviewer.tips is true by default"; "the config file can set reviewer.tips to false"; "PR_AGENTS_CONFIG can set reviewer.tips alone, and the mode stays the default".
- [ ] **Step 2: Run them and see them fail.** Run: `node --test packages/core/test/artifacts.test.ts packages/core/test/findings.test.ts packages/core/test/config.test.ts`
- [ ] **Step 3: Implement.** Add the 2 triggers, `attempt: z.literal(2).optional()`, `subscription: z.enum(["default","always","stopped"]).optional()` inside the strict object, and `tips: z.boolean()` with the default `true`.
- [ ] **Step 4: Run `npm test` and `npm run typecheck`.** Expected: all pass. Fix the fixtures that build a full `Config` by hand.
- [ ] **Step 5: Commit.** `git commit -m "feat: triggers nightly and retry, the subscription marker field and reviewer.tips"`

### Task 2: Routing

**Files:**
- Modify: `packages/core/src/route.ts` (`Classified`, `classify`, `decide`, `startsReview`, `Notice`, `DecideInput`)
- Test: `packages/core/test/route.test.ts`

**Interfaces:**
- Consumes: `Trigger`, `Subscription` (Task 1).
- Produces:
  - `export const JUDGE_EVENT = "pr-agents-judge"` and `export const RETRY_EVENT = "pr-agents-retry"` in `route.ts`.
  - `Classified.attempt?: 2`.
  - `classify("schedule" | "workflow_dispatch", payload, "reviewer", ids)` returns `{ trigger: "nightly", pr: null, sha: null, ... }`. Other agents get `null`.
  - `classify("repository_dispatch", ...)` for the Reviewer: `action === JUDGE_EVENT` gives `pr_closed`. `action === RETRY_EVENT` gives `pr_closed` when `client_payload.trigger === "pr_closed"`, else `retry`, both with `attempt: 2`. `client_payload.pr` must be a positive integer. The Steward keeps its `DISPATCH_EVENT` rule.
  - `Notice` adds `"tip_manual"` and `"tip_no_write"`.
  - `DecideInput` adds `subscription: Subscription` (default `"default"`) and `firstOpen: boolean`.

- [ ] **Step 1: Write the failing tests**
  - "schedule and workflow_dispatch are the nightly trigger of the Reviewer only".
  - "a judge dispatch is a close run of the Reviewer"; "a retry dispatch is a retry with attempt 2"; "a retry dispatch of a close run is a close run with attempt 2".
  - "a dispatch with a bad PR number is ignored": `pr` is `"5"`, `0`, `-1` and missing. Expected `null`.
  - "the Steward ignores the judge and retry dispatches".
  - decide, push: `subscription: "stopped"` with mode `every_push` skips with the reason "reviews of each push are stopped". `subscription: "always"` with mode `once` and with `manual` runs. `default` keeps the mode rules.
  - decide, retry: runs in the mode `manual`.
  - decide, close: `subscription: "stopped"` still runs `pr_closed`.
  - decide, tips: `pr_opened`, mode `manual`, `firstOpen: true` gives the notice `tip_manual`. `firstOpen: false` gives `none`. An author without write access and `firstOpen: true` gives `tip_no_write`. A draft and a fork give `none`.
  - startsReview: `retry` is a main run with `cancel: true`.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test packages/core/test/route.test.ts`
- [ ] **Step 3: Implement** the rules above. The tips apply only to `agent === "reviewer"` and `trigger === "pr_opened"`. The subscription rule replaces the mode rule for `pr_pushed` only.
- [ ] **Step 4: Run `npm test`.** Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "feat: route the nightly judge, the retry, the subscription and the tips"`

### Task 3: GitHub, store and the nightly judge

**Files:**
- Modify: `packages/core/src/github.ts` (`dispatch`, new `closedPrs`, new `newestCheck`)
- Modify: `packages/core/src/store.ts` (new `unjudgedPrs`)
- Modify: every caller of `gh.dispatch` (the Steward conflict check in `packages/core/src/steward-prepare.ts`) and its tests
- Create: `packages/core/src/nightly.ts`
- Test: `packages/core/test/nightly.test.ts`, `packages/core/test/github.test.ts`, `packages/core/test/store.test.ts`

**Interfaces:**
- Consumes: `JUDGE_EVENT` (Task 2).
- Produces:
  - `gh.dispatch(eventType: string, payload: Record<string, unknown>): Promise<void>`. It still needs the second token.
  - `gh.closedPrs(since: Date): Promise<number[]>`: closed PRs of the repo with `closed_at >= since`. It lists pulls with `state: "closed"`, `sort: "updated"`, `direction: "desc"`, and stops the pages when `updated_at < since`.
  - `gh.newestCheck(agent: AgentName, pr: number): Promise<{ sha: string; title: string; summary: string; text: string; conclusion: string } | null>`: the newest own check of the agent on the newest commits of the PR, the same search as `readState`.
  - `store.unjudgedPrs(repo: string, now: Date): Promise<number[] | null>`: the PRs with a Reviewer run (trigger `pr_opened`, `pr_pushed`, `command` or `retry`) started in the last 90 days, and no Reviewer `pr_closed` run with the status `done` and none started in the last 6 hours. `null`: Supabase did not answer.
  - `judgeClosed(input: { repo: string; gh: Pick<GitHub, "closedPrs" | "dispatch">; store: Pick<Store, "unjudgedPrs" | "monthCost">; monthlyCapUsd: number; now: Date }): Promise<number[]>` in `nightly.ts`. It returns the PR numbers it dispatched.

- [ ] **Step 1: Write the failing tests** in `nightly.test.ts`, with fakes:
  - "dispatches the newest 5 PRs that are closed and not judged": 7 candidates, all closed. Expected 5 dispatches with `JUDGE_EVENT` and `{ pr }`, highest numbers first.
  - "skips a PR that is not closed or was closed more than 30 days ago".
  - "no Supabase answer: no dispatch": `unjudgedPrs` returns `null`. Expected: no dispatch, a `::warning::`, no error.
  - "the used budget stops the judge": `monthCost >= monthlyCapUsd`. Expected: no dispatch.
  - "a failed dispatch does not stop the others": the second dispatch throws. Expected: the others go out, and the error is in the log.
  - In `store.test.ts`: "unjudgedPrs leaves out a PR with a done close run and a PR with a close run of the last 6 hours", with the fake Supabase client the file already uses.
  - In `packages/core/test/steward-prepare.test.ts`: the Steward dispatch still sends `pr-agents-steward` with `{ pr, push }`.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test packages/core/test/nightly.test.ts packages/core/test/store.test.ts`
- [ ] **Step 3: Implement** the 4 functions and change the Steward caller to `gh.dispatch(DISPATCH_EVENT, { pr, push })`.
- [ ] **Step 4: Run `npm test` and `npm run typecheck`.** Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "feat: the nightly judge finds closed PRs without a final judgement"`

### Task 4: Prepare

**Files:**
- Modify: `packages/core/src/jobs/prepare.ts`
- Create: `packages/core/src/subscription.ts` (the `review stop` write and the texts)
- Test: `packages/core/test/jobs.test.ts`, `packages/core/test/subscription.test.ts`

**Interfaces:**
- Consumes: `classify`, `decide` with `subscription` and `firstOpen` (Task 2); `judgeClosed`, `gh.newestCheck`, `gh.dispatch`, `gh.closedPrs`, `store.unjudgedPrs` (Task 3).
- Produces:
  - `PrepareInput.gh` adds `"dispatch" | "closedPrs" | "newestCheck"` as optional picks. `PrepareInput.store` adds `"unjudgedPrs"` as an optional pick.
  - `export const STOP_TEXT`, `TIP_MANUAL`, `TIP_NO_WRITE` in `subscription.ts`, with the exact texts of the Global Constraints.
  - `stopReviews(input: { gh: Pick<GitHub, "newestCheck" | "checkRun" | "comment">; pr: PrData }): Promise<void>` in `subscription.ts`.
  - The context of a retry run has `attempt: 2`.

- [ ] **Step 1: Write the failing tests**
  - "the nightly event runs the judge and starts no agent job": `eventName: "schedule"`, agent `reviewer`. Expected: `judgeClosed` dispatches, the output is `{ run: "false" }`. For the agent `steward` and `approvals`: no call, `{ run: "false" }`.
  - "a push without a readable marker follows the repo mode": `readState` returns `null`, mode `every_push`. Expected: the run starts.
  - "a push with the subscription stopped does not run"; "a push with the subscription always runs in the mode manual".
  - "a Reviewer push reads the marker": `readState` is called with `("reviewer", pr)`.
  - "the manual tip is a comment, once": action `opened`, mode `manual`. Expected: 1 comment with `TIP_MANUAL`, no check, `{ run: "false" }`. Action `reopened`: no comment.
  - "reviewer.tips false posts no tip".
  - "the tip for no write access": action `opened`, author permission `read`. Expected: 1 comment with `TIP_NO_WRITE`.
  - "review stop copies the newest check with the new subscription": `newestCheck` returns a check on commit `aaa` with a marker. Expected: `checkRun("aaa", ...)` with the same title, summary and conclusion, the text with the marker `subscription: "stopped"`, and 1 comment with `STOP_TEXT`. No agent job.
  - "review stop without a Reviewer check writes a neutral check on the head": title "Reviews of each push are stopped", state with `reviewed: null` and `subscription: "stopped"`.
  - "a retry dispatch puts attempt 2 in the context".
- [ ] **Step 2: Run them and see them fail.** Run: `node --test packages/core/test/jobs.test.ts packages/core/test/subscription.test.ts`
- [ ] **Step 3: Implement.**
  - The nightly path comes before `classify`, next to the `push` path. It reads the config for `monthlyCapUsd`.
  - `firstOpen` is `payload.action === "opened" || payload.action === "ready_for_review"`.
  - For a Reviewer `pr_pushed`, read `reviewStateSchema.safeParse(await gh.readState("reviewer", pr.number)).data?.subscription ?? "default"`.
  - The tip notices post only when `config.reviewer.tips` is true. They post their own text, not "did not run: ...".
  - `review stop` is handled before the handler lookup: the commenter needs write access (the same rule as other commands), then `stopReviews`, then skip. Use `encodeState` from `state.ts` to replace the marker in the copied text.
  - The main block of `prepare.ts` passes the second token when it is set (Task 7 sets it for the nightly run).
- [ ] **Step 4: Run `npm test` and `npm run typecheck`.** Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "feat: prepare runs the nightly judge, reads the subscription, posts tips and stops reviews"`

### Task 5: Reviewer handlers and the subscription in the check

**Files:**
- Modify: `packages/reviewer/src/handler.ts` (handler keys)
- Modify: `packages/core/src/review-publish.ts` (`nextState`, the check write)
- Test: `packages/reviewer/test/handler.test.ts`, `packages/core/test/review-publish.test.ts`

**Interfaces:**
- Consumes: `ReviewState.subscription` (Task 1); `gh.readState`.
- Produces:
  - Handler keys `"command:review always"`, `"command:review once"` and `"reviewer:retry"` use the `review` handler. `review stop` has no handler (Task 4 handles it in `prepare`).
  - `nextState` sets `subscription`: `always` after `review always`, `stopped` after `review once`, else the subscription of the old state. Leave the field out when it is `default`.

- [ ] **Step 1: Write the failing tests**
  - "review always and review once run a full review": the diff is not incremental, as for `command:review`.
  - "a retry runs a full review".
  - "review always writes the subscription always"; "review once writes stopped"; "a push review keeps the old subscription"; "a complete review after incomplete ones keeps the subscription".
  - "publish keeps a subscription that changed during the run": the context state has no subscription, and `gh.readState` at publish time returns `subscription: "stopped"`. A push review writes `stopped`. A `review always` run writes `always`, because its own command is newer.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test packages/reviewer/test/handler.test.ts packages/core/test/review-publish.test.ts`
- [ ] **Step 3: Implement.** In `publishReview`, read the marker again just before the check write, only when the run is not a subscription command. `handler.ts` line `if (!context.command && diff.fingerprint === ...)` must also treat `retry` as a command, so a retry is never "not repeated".
- [ ] **Step 4: Run `npm test`.** Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "feat: review always and review once set the subscription, and a review keeps a newer one"`

### Task 6: Retry in publish

**Files:**
- Modify: `packages/core/src/jobs/publish.ts` (`failedCheck`, `failureWrites`, the retry dispatch, the `main` block)
- Modify: `packages/core/src/review-publish.ts` (`UNFINISHED` summaries)
- Test: `packages/core/test/jobs.test.ts`, `packages/core/test/review-publish.test.ts`

**Interfaces:**
- Consumes: `RETRY_EVENT` (Task 2); `gh.dispatch` (Task 3); `RunContext.attempt` (Task 1).
- Produces: `PublishInput.gh` adds `"dispatch"`.

- [ ] **Step 1: Write the failing tests**
  - "a failed review run sends 1 retry": Reviewer, `pr_pushed`, agent job `failure`, no `attempt`. Expected: `dispatch(RETRY_EVENT, { pr, trigger: "pr_pushed", attempt: 2 })`, and the failed check with the line "A second attempt starts now."
  - "a failed close run sends a retry of the close": `trigger: "pr_closed"`. Expected: the dispatch with `trigger: "pr_closed"`, and no check.
  - "attempt 2 sends no retry": the check ends with "Comment `@pr-agents review` to run the review again."
  - "a cancelled run sends no retry".
  - "invalid_result sends no retry".
  - "a failed dispatch writes the final failed check": `dispatch` throws. Expected: the check with the `@pr-agents review` line, an `::error::` in the log, and publish does not throw.
  - "the Steward and Approvals never send a retry".
  - In `review-publish.test.ts`: "each check Review did not finish ends with the line about @pr-agents review", for the cost limit, the time limit and the part not reviewed.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test packages/core/test/jobs.test.ts packages/core/test/review-publish.test.ts`
- [ ] **Step 3: Implement.** The retry needs: the agent `reviewer`, the status `failed`, an agent job that is not `cancelled`, no `attempt`, and a handler key of `reviewer:pr_opened`, `reviewer:pr_pushed`, `reviewer:retry`, `reviewer:pr_closed`, `command:review`, `command:review always` or `command:review once`. The dispatch uses the second token (`RESOLVE_TOKEN` for the Reviewer). `failedCheck(runUrl, retrying: boolean)` picks the last line.
- [ ] **Step 4: Run `npm test` and `npm run typecheck`.** Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "feat: a failed Reviewer run starts once more"`

### Task 7: Workflows and documents

**Files:**
- Modify: `templates/pr-agents.yml`
- Modify: `.github/workflows/run-agent.yml` (the `dispatch` token step of `prepare`)
- Modify: `README.md`, `docs/system-design.md`
- Test: `packages/core/test/workflows.test.ts`

**Interfaces:**
- Consumes: the event types and triggers of Tasks 1 and 2.

- [ ] **Step 1: Write the failing tests** that read the YAML:
  - "the thin workflow has the nightly schedule `23 2 * * *` and workflow_dispatch".
  - "repository_dispatch has the types pr-agents-steward, pr-agents-judge and pr-agents-retry".
  - "the reviewer job runs for schedule, workflow_dispatch and the judge and retry dispatches, and not for push or the Steward dispatch".
  - "the steward job runs only for the Steward dispatch, and not for schedule or workflow_dispatch".
  - "the approvals job runs for none of schedule, workflow_dispatch and repository_dispatch".
  - "prepare gets the dispatch token for the Reviewer on schedule and workflow_dispatch".
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.**
  - The `if` of the `steward` job tests `github.event.action == 'pr-agents-steward'` for `repository_dispatch`.
  - The `dispatch` step condition: `(inputs.agent == 'steward' && github.event_name == 'push') || (inputs.agent == 'reviewer' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'))`.
  - Check the YAML with `ruby -ryaml -e "YAML.load_file('templates/pr-agents.yml')"` and the same for `run-agent.yml`.
  - README: the subscriptions, the tips and `reviewer.tips`, the nightly judge, the retry. Add the new commands to the command table.
  - System design: the nightly judge sends 1 `repository_dispatch` for each PR, and the retry sends 1 `repository_dispatch`.
- [ ] **Step 4: Run `npm test`.** Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "feat: the thin workflow starts the nightly judge and the retry; docs"`

### Task 8: Live proof (the controller does this task)

Use the skill `platform-ops`. Do not merge to `pr-agents` master without the approval of the owner.

- [ ] **Step 1: Push the branch and open the PR to master.** Expected: the checks `test` and `eval` pass. No prompt changed, so `eval` passes fast.
- [ ] **Step 2: Point the sandbox to the branch.** Open a sandbox PR that changes `run-agent.yml@master` to `run-agent.yml@<branch>` for the `reviewer` job, and copies the new triggers and `if` conditions of `templates/pr-agents.yml`. Merge it after its checks pass.
- [ ] **Step 3: The nightly judge.** Make a sandbox PR with a bug, wait for its review, then make a merge conflict and close the PR. Expected: no close run (`gh run list`). Start the nightly run with `gh workflow run pr-agents.yml -R koval-yurko/pr-agents-sandbox`. Expected: 1 `pr-agents-judge` dispatch, then 1 close run with the status `done` in `runs`, and rows in `finding_outcomes`.
- [ ] **Step 4: The subscriptions.** On a new PR: comment `@pr-agents review stop`. Expected: the comment `STOP_TEXT` and a check with the same results. Push. Expected: no review run. Set `PR_AGENTS_CONFIG` to `reviewer: { mode: manual }`, comment `@pr-agents review always`, wait for the review, then push. Expected: a review of the push. Delete the variable.
- [ ] **Step 5: The re-run text.** Set `PR_AGENTS_CONFIG` to `capsUsd: { reviewer: 0.0001 }` and open a PR. Expected: the check "Review did not finish: it reached the cost limit" ends with the line about `@pr-agents review`. Delete the variable, comment `@pr-agents review`. Expected: a complete review.
- [ ] **Step 6: The retry.** Set `PR_AGENTS_CONFIG` to a review model that does not exist, and comment `@pr-agents review`. Expected: 2 failed runs, the second with `attempt` 2, and the final check with the line about `@pr-agents review`. Delete the variable.
- [ ] **Step 7: The tips.** Set the mode `manual` and open a PR. Expected: 1 comment `TIP_MANUAL`. Delete the variable.
- [ ] **Step 8: Record and clean up.** Add the runs to README "Proven mechanics". Point the sandbox back to `run-agent.yml@master` with a sandbox PR. Close the test PRs. Report to the owner and wait for the merge approval.
