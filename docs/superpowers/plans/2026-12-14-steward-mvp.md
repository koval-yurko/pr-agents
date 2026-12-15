# Steward MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Steward fixes failing checks, merge conflicts and Important findings on an open PR, pushes the fixes, and stops at its limits or when a person says so.

**Architecture:** `prepare` turns an event into a start, a stop or a wake-up. `collect` reads the current PR and makes the plan inside the concurrency group. The untrusted `agent` job runs 1 OpenCode session for each problem and returns `commits.bundle`. `publish` checks the bundle and the live state, then pushes. The limits are pure functions over rows in Supabase.

**Tech Stack:** Node 24 (runs TypeScript directly, no build), `node:test`, zod, `@octokit/rest`, `git` CLI, OpenCode 2.5.1, Supabase, GitHub Actions. No new dependency.

**Spec:** [Steward MVP design](../specs/2026-12-14-steward-mvp-design.md)

## What your approval of this plan includes

| Action | Why |
| --- | --- |
| Push the branch `kanban/epic-steward-mvp-fix-failing-checks-merg-34994c` to the public repo `koval-yurko/pr-agents`, and open a PR to `master` at the end | The sandbox can only call workflows that are on GitHub. You merge the PR |
| Change files on `main` of `pr-agents-sandbox`: 1 temporary workflow ([Prove the 2 GitHub facts](#task-1-prove-the-2-github-facts)), the new thin workflow, and small test files. Open and close test PRs there | `repository_dispatch` and `workflow_run` only start workflows from the default branch |
| Run 1 Supabase migration that only adds tables | Watches, attempts and signals |
| Use model budget on the sandbox, at most the monthly limit of $40 | 12 live tests. The real cost is not known yet |

## Differences from the design

The work on this plan showed 2 places where a smaller solution does the same. Your approval of the plan includes them.

| Design | Plan | Reason |
| --- | --- | --- |
| The status comment has a hidden marker | No marker. `steward_watches.comment_id` finds the comment | The Steward does nothing without Supabase, so a second way to find it has no use |
| A revert is found in the new commits of a push | It is found in all commits of the PR, in each run | A lost push event then hides no revert |

## Global Constraints

- Node 24, ES modules, only type syntax that Node can strip, `.ts` in import paths. Packages import each other with relative paths (`../../core/src/...`).
- The `agent` job has `permissions: {}`, `persist-credentials: false` and exactly 1 secret: `MODEL_API_KEY`.
- `prepare`, `collect` and `publish` never check out or run PR code. Rules and config come from the default branch only.
- No `${{ }}` expression inside a `run:` script. Each action has a full commit SHA.
- Limits: 3 attempts for each problem, 5 pushes in a row without a person, 5 pushes in 1 hour, 3 conflict runs for each push, $6 for each run, 20 minutes of work, 10 problems in a run, 100 KB of log for each check, 20 commits, 10 MB bundle.
- Commits: author and committer `PR Agents Steward <bot@kovalchuk.win>`, Conventional Commit messages, no hooks.
- Labels: `pr-agents-steward-watching`, `pr-agents-steward-working`.
- The Steward never force-pushes (no `+`, `--force` or `--force-with-lease`), never writes a check run and never writes in a review thread.
- Without an answer of Supabase there is no push.
- Artifacts of a public repo are public. Never write a secret to `context/` or `result/`. No token in a command line or in a log.
- Documents use clear names, not short ID labels. Never print or commit a key.

## Review Focus

1. **A repo without `.gitignore`, where the session runs `npm ci`:** `node_modules` must not be in the commit. Pinned in [Commits, merge and bundle in the checkout](#task-8-commits-merge-and-bundle-in-the-checkout).
2. **A branch named `feat/ä#1`, or a file name with spaces or non-English letters:** commit, bundle check and push must work. Pinned in Tasks 8 and 10.
3. **The same check name from 2 workflow runs (`push` and `pull_request`) or a test matrix:** 1 problem for each name, with the logs of all its failed jobs. Pinned in [Read the checks](#task-5-read-the-checks).
4. **A session that never ends, for example a test command in watch mode:** the fixes that are complete must still be pushed. Pinned in [The fix sessions](#task-9-the-fix-sessions).
5. **A person deletes the status comment:** the next run must post a new one and not fail. Pinned in [The plan](#task-6-the-plan).

## File Structure

| File | Responsibility |
| --- | --- |
| `packages/core/src/steward.ts` (new) | Names, limits, types and schemas: watch, attempt, signal, plan, result |
| `packages/core/src/steward-guard.ts` (new) | Pure: which limit, explanation or revert blocks a problem |
| `packages/core/src/steward-route.ts` (new) | Pure: what an event does to the watch |
| `packages/core/src/steward-prepare.ts` (new) | Applies that decision; the conflict check after a push to a branch |
| `packages/core/src/checks.ts` (new) | Pure: raw checks of a commit to running, failing and review state |
| `packages/core/src/steward-render.ts` (new) | Pure: all Steward texts |
| `packages/core/src/steward-git.ts` (new) | Checks a bundle and pushes it; the rule for workflow files |
| `packages/core/src/steward-publish.ts` (new) | The last live check, attempts, push, comments, restarts |
| `packages/core/src/{artifacts,config,commands,route,handlers,github,store,opencode}.ts`, `jobs/*.ts` | Extended |
| `packages/steward/src/collect.ts` | The plan |
| `packages/steward/src/signals.ts` | Pure: reverts, checks that still fail, rewritten lines |
| `packages/steward/src/git.ts` | Commits, merge and bundle in the PR checkout |
| `packages/steward/src/prompt.ts`, `handler.ts` | The prompts; the order of the sessions |

---

### Task 1: Prove the 2 GitHub facts

**Files:** none in this repo. In the sandbox: `.github/workflows/tmp-steward-chain.yml` on `main`, for a time.

- [x] **Step 1: Add the temporary workflow to the sandbox `main`.** Triggers: `repository_dispatch: { types: [tmp-steward] }` and `workflow_run: { workflows: ["CI"], types: [completed] }`. `permissions: {}`. 1 job, only for the branch `tmp-steward-chain` or the dispatch event:
  - makes a Steward token with `permission-contents: write` (`actions/create-github-app-token`, the SHA from `execute.yml`)
  - on `workflow_run`: reads the number in `count.txt` on the branch, and pushes a commit with the next number while it is below 6
  - on `repository_dispatch` with `client_payload.step == 1`: prints `RESULT dispatch from a person`, then sends the same event with `step: 2` with the App token; on `step == 2` it prints `RESULT dispatch from the App`
- [x] **Step 2: Run it.** Create the branch `tmp-steward-chain` with `count.txt` = `0` and open a PR whose body has `<!-- pr-agents-disable: reviewer -->`. Send the first dispatch with `gh api repos/koval-yurko/pr-agents-sandbox/dispatches`.
  Expected: `count.txt` reaches `6`, so CI wakes the workflow after each App push and the limit of 3 levels does not apply. The log shows `RESULT dispatch from the App`.
- [x] **Step 3: If one fails, stop.** Report it to the owner with a new proposal. Do not start [Bring the documents in line with the design](#task-2-bring-the-documents-in-line-with-the-design).
- [x] **Step 4: Clean up.** Close the PR, delete the branch and the workflow. Write both run numbers into the table "Facts from the sandbox" of the spec and remove the "To prove first" list. Commit `docs: prove the events that wake the Steward`.

### Task 2: Bring the documents in line with the design

**Files:** Modify `docs/PRD-opencode-pr-agents.md`, `docs/system-design.md`, `docs/epics.md`

- [ ] **Step 1: Apply the section "Changes to other documents" of the spec** to these 3 documents. The README changes in [Workflows, template and README](#task-12-workflows-template-and-readme), with the feature.
  - PRD, "Agent 2: Steward": **Loop guard** is "3 attempts for each problem, 5 pushes in a row without a person, 5 pushes in 1 hour, and a problem whose fix a person reverted stays untouched until `@pr-agents fix`". **Opt-out marker** is `<!-- pr-agents-disable: steward -->`. **Reviewer findings**: Important only, nits are ignored, no reply in the thread. **First comment** and **Progress comments**: 1 edited status comment, 1 new comment for each push. **Branch-update mode** and drafts: "epic Steward complete".
  - System design: `collect` is for the Reviewer and the Steward; event table rows for `push`, `repository_dispatch`, `labeled` and `unlabeled`; "Per-PR state" says that the Steward state is in Supabase; the 3 tables in "Outcome store".
  - Epics: add "the branch update modes and automatic runs on drafts" to Steward complete.
- [ ] **Step 2: Check.** Run `grep -nE '\b(ST|CR|SP|FE|AP|IX)-[0-9]+' docs/epics.md docs/system-design.md docs/PRD-opencode-pr-agents.md`. Expected: no output.
- [ ] **Step 3: Commit** `docs: align the documents with the Steward MVP design`

### Task 3: Contract, store and loop guard

**Files:**
- Create: `packages/core/src/steward.ts`, `packages/core/src/steward-guard.ts`, `packages/core/test/steward-guard.test.ts`, `supabase/migrations/20261215000000_steward.sql`
- Modify: `packages/core/src/{artifacts,config,commands,store,github}.ts`, `packages/core/src/jobs/prepare.ts` (the new PR field), `packages/core/test/samples.ts`
- Test: also `packages/core/test/{artifacts,config,commands,store,github}.test.ts`

**Interfaces — Produces** (`steward.ts`; `Schema` versions in zod, strict, for `StewardPlan` and `StewardResult`):

```ts
export const WATCH_LABEL = "pr-agents-steward-watching";
export const WORK_LABEL = "pr-agents-steward-working";
export const DISPATCH_EVENT = "pr-agents-steward";
export const AUTHOR = { name: "PR Agents Steward", email: "bot@kovalchuk.win" };
export const LIMITS = { attempts: 3, inRow: 5, inHour: 5, conflictRuns: 3, problems: 10, logBytes: 100 * 1024, commits: 20, bundleBytes: 10 * 1024 * 1024 };

export interface Watch { status: "watching" | "stopped" | "closed"; by_person: boolean; person_at: string; person_sha: string | null; fix_at: string; comment_id: number | null }
export type ProblemKind = "conflict" | "check" | "finding";
/** limit: the limit comment was posted. dropped: never reached the branch, so it does not count. */
export type AttemptResult = "pushed" | "failed" | "explained" | "flaky" | "limit" | "dropped";
export interface AttemptRow { repo: string; pr: number; run_id: string; key: string; kind: ProblemKind | "pause"; result: AttemptResult; head_sha: string; commit_sha: string | null; text: string; created_at: string }
export interface SignalRow { repo: string; pr: number; commit_sha: string; kind: "reverted" | "still_failing" | "rewritten"; at: string }

interface Base { key: string; label: string /* for texts: "check `test`" */; earlier: { result: AttemptResult; commit: string | null; text: string }[] }
export type Problem = Base & (
  | { kind: "conflict" }
  | { kind: "check"; title: string; summary: string; url: string; workflow: string | null; failsOnBase: boolean; passedBefore: boolean; jobIds: number[]; log: string }
  | { kind: "finding"; path: string; line: number; title: string; body: string });
export interface StewardPlan { problems: Problem[] /* 1 to 10 */; rules: { path: string; text: string }[]; pushesInRow: number }

export type Answer = "fixed" | "already_fixed" | "flaky" | "not_ours" | "cannot_fix" | "failed" | "not_started";
export interface StewardResult { problems: { key: string; answer: Answer; commit: string | null /* 40 hex, only with "fixed" */; subject: string /* 100 */; text: string /* 2000 */ }[] }
```

`steward-guard.ts`:

```ts
export interface History { watch: Watch; attempts: AttemptRow[]; signals: SignalRow[] }
export interface Guard { pause: "in_row" | "in_hour" | null; pushesInRow: number; blocked(key: string): "limit" | "explained" | "reverted" | null; limitPosted(key: string): boolean }
export function guard(h: History, now: Date): Guard;
```

- The start of the counts is the later one of `person_at` and `fix_at`. `blocked` and `limitPosted` use only rows after it. Exception: `reverted` uses only `fix_at`.
- `limit`: 3 rows of the key with `pushed` or `failed`. For `kind: "conflict"`, `pushed` does not count.
- `reverted`: a signal `reverted` with `at` after `fix_at` whose `commit_sha` belongs to an attempt of the key.
- `pushesInRow`: different `run_id` with `pushed` after the start. `in_row` at 5. `in_hour`: 5 different `run_id` with `pushed` in the last 60 minutes and after `fix_at`.
- `limitPosted` also takes the keys `pause:in_row` and `pause:in_hour`.

Other contracts:
- `TRIGGERS` gets `"conflict"`, `"label_added"`, `"label_removed"`.
- `contextSchema.pr` and `PrData` get `headRef: string`. `PrData` also gets `labels: string[]`.
- `contextSchema` gets `push: { before: string; after: string }` (optional): a push by a person started this run.
- `resultSchema` gets `steward: stewardResultSchema.optional()`.
- `Config` gets `steward: { mode: "auto" | "manual" | "off" }`, default `auto`, with an optional override.
- `SYNONYMS` gets `steward` and `watch`, both `["fix", "steward"]`.
- `Store` gets (no method throws; `null` or `false`: Supabase did not answer):

```ts
watch(repo: string, pr: number): Promise<Watch | "none" | null>;
/** Creates the row, or changes only the given fields. */
saveWatch(repo: string, pr: number, change: Partial<Watch>): Promise<boolean>;
history(repo: string, pr: number): Promise<{ attempts: AttemptRow[]; signals: SignalRow[] } | null>;
/** Replaces the rows with the same run and key. */
saveAttempts(rows: AttemptRow[]): Promise<boolean>;
/** Keeps existing rows, so `at` stays the first time. */
saveSignals(rows: SignalRow[]): Promise<boolean>;
```

**Migration:** 3 tables. Primary keys: `steward_watches (repo, pr)`, `steward_attempts (repo, pr, run_id, key)`, `steward_signals (repo, pr, commit_sha, kind)`. `check` constraints with the values above. Defaults: `by_person false`, `person_at now()`, `fix_at now()`, `created_at now()`. The access rules are the same as in `20261214000000_findings.sql`.

- [ ] **Step 1: Write the failing tests.**

```ts
// steward-guard.test.ts; rows are 1 minute apart, `at(n)` is minute n
test("3 pushed or failed attempts block a problem, and 2 do not")          // blocked(k): null with 2, "limit" with 3; another key stays null
test("flaky, dropped and explained do not count as attempts")              // 3 x flaky → null; 3 x dropped → null
test("a solved conflict does not count, but a failed one does")            // 3 x conflict pushed → null and pushesInRow 3; 3 x conflict failed → "limit"
test("an explanation blocks until a person pushes or uses fix")            // person_at after the row → null
test("a push by a person starts the attempts and the pushes in a row again, but not the hour")
test("fix starts all 3 counts again")
test("2 commits of 1 run are 1 push")                                      // same run_id, 2 keys → pushesInRow 1
test("5 pushes in a row pause, 4 do not; 5 in 61 minutes do not pause for the hour")
test("a revert blocks its problem also after a push by a person, until fix")
test("a limit comment is posted 1 time for each start of the counts")
// others
test("steward.mode has a default and an override, and refuses other values")   // "auto"; "manual"; "on" → ConfigError
test("steward and watch are synonyms of fix")                                   // parseComment("@pr-agents watch") → { name: "fix", agent: "steward", arg: "" }
test("the Steward result refuses a commit that is no SHA, and long texts")      // "HEAD", "--x", subject of 101 → throws
test("each Steward store call gives null or false when Supabase fails")
test("watch tells a missing row from a missing answer")                         // "none" | null
test("pr() gives the head branch and the labels")
```

- [ ] **Step 2: Run** `npm test`. Expected: the new tests fail, because the module is missing.
- [ ] **Step 3: Implement.** Keep `sampleContext` valid for all old tests (`headRef: "feat"`). Add `samplePlan(over)`, `sampleWatch(over)` and `sampleAttempt(over)` to `samples.ts`.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Preview the migration** with the command in the skill `platform-ops` (`--dry-run`). Expected: only `20261215000000_steward.sql` is in the list. Do not apply it yet.
- [ ] **Step 6: Commit** `feat: add the Steward contract, store and loop guard`

### Task 4: Start, stop and the conflict check

**Files:**
- Create: `packages/core/src/steward-route.ts`, `packages/core/src/steward-prepare.ts`, `packages/core/test/steward-route.test.ts`, `packages/core/test/steward-prepare.test.ts`
- Modify: `packages/core/src/route.ts` (`classify`, export `optedOut` and `canWrite`), `packages/core/src/jobs/prepare.ts`, `packages/core/src/handlers.ts` (the field `plans`), `packages/core/src/github.ts`

**Interfaces:**
- Consumes: [Contract, store and loop guard](#task-3-contract-store-and-loop-guard).
- Produces:

```ts
// handlers.ts, Handler
/** The collect step decides if there is work. It checks the budget and starts the row in `runs`. */
plans?: true;

// steward-route.ts
export interface StewardEvent { trigger: Trigger; arg: string | null /* the text after `fix` */; isFix: boolean; isStop: boolean; pushSha: string | null }
export type StewardDecision =
  | { act: "skip"; reason: string; reply: string | null }
  | { act: "run"; change: "none" | "start" | "restart" | "person_push" }
  | { act: "stop" } | { act: "close" };
export function decideSteward(i: { event: StewardEvent; pr: PrFacts; watch: Watch | "none"; mode: Config["steward"]["mode"]; actorPermission: Permission; authorPermission: Permission }): StewardDecision;

// steward-prepare.ts
/** Applies the decision. Returns true when a run follows. */
export async function applySteward(d: StewardDecision, i: { repo: string; pr: PrData; watch: Watch | "none" | null; pushSha: string | null; gh: StewardPrepareGitHub; store: Store; now: Date }): Promise<boolean>;
/** After a push to a branch. Returns the numbers of the PRs that get a run. */
export async function checkConflicts(i: { payload: any; repo: string; mode: Config["steward"]["mode"]; gh: StewardPrepareGitHub; store: Store; wait?: (ms: number) => Promise<void> }): Promise<number[]>;

// github.ts
openPrs(branch: string): Promise<PrData[]>;                    // same repo, base or head is the branch, newest update first
mergeable(pr: number): Promise<boolean | null>;                // the REST field; null: not calculated yet
waitMergeable(pr: number, wait?: (ms: number) => Promise<void>): Promise<boolean | null>;  // asks 12 times, 5 s apart
addLabel(pr: number, label: string): Promise<void>;
removeLabel(pr: number, label: string): Promise<void>;         // 404 is no error
dispatch(payload: { pr: number; push: { before: string; after: string } | null }): Promise<void>;  // event_type DISPATCH_EVENT, uses the second token
```

**Rules:**
- `classify` for the Steward: `labeled` and `unlabeled` only for `WATCH_LABEL` and only when the sender is not a bot. `synchronize` of a bot gives `null`. `repository_dispatch` with the action `DISPATCH_EVENT` gives the trigger `conflict` and the PR of the payload. The other agents get `null` for all new events.
- `decideSteward`, in this order: stop and `label_removed` → `stop` (a stop command needs write access; `label_removed` on a PR that is not watched → `skip`). `pr_closed` → `close`. Then for `fix` and `label_added`: no write access → silent skip; mode `off`, closed PR, fork, opt-out, or `arg` not empty → `skip` with a reply; else `restart`. Then for automatic events: mode `off`, closed PR, fork, opt-out → skip; `watch.status` is `stopped` → skip; draft, PR of a bot or author without write access → skip unless `watch.by_person`; mode `manual` without a row that is `watching` → skip; no row or `closed` → `start`; `pushSha` is set and is not `watch.person_sha` → `person_push`; else `none`.
- Replies, exact: `The Steward is off in this repo.` · `The PR is closed, so the Steward did not start.` · `The Steward cannot push to a fork.` · `The PR description turns the Steward off.` · `Instructions after \`fix\` are not available yet, so nothing started. Use \`@pr-agents fix\` without a text.`
- `applySteward`: `start` and `restart` first add the label, then save the row. `restart` sets `status`, `by_person: true`, `person_at` and `fix_at`. `start` sets `status`, `person_at`, `person_sha`, and keeps `by_person` and `fix_at` of an old row. `person_push` saves only `person_at` and `person_sha`. `stop` saves `status: "stopped"`, removes both labels and comments. `close` removes the labels, and saves `closed` only when the status was `watching`.
- Supabase does not answer: an automatic event ends without a comment. `fix` gets the reply `The store did not answer, so the Steward did not start. Try again later.` `stop` still removes the labels and gets the reply `Not saved: the store did not answer. The Steward does not push until it answers. Send \`@pr-agents stop\` again later.`
- `checkConflicts`: ignores tags and deleted branches. Asks `decideSteward` with the trigger `conflict` for each PR, so stopped PRs, forks and drafts use no place. Dispatches at most 3. `push` goes with the event only when the branch is the head of the PR and the sender is a person. Logs the numbers of the others.
- `prepare`: the Steward path (all but `ping` and `suggest`) replaces `decide`. The concurrency group stays `agent-steward-pr-<n>`, without cancel. For a handler with `plans`, it does not check the budget and does not call `startRun`. The context gets `push` from `synchronize` or from the dispatch payload.

- [ ] **Step 1: Write the failing tests.**

```ts
// steward-route.test.ts: 1 table test for each group, with each row of the rules above
test("what an event does to the watch")                         // at least: each trigger x no row / watching / stopped / closed
test("stopped stays stopped for a push, a reopened PR, a CI result and a conflict")
test("a person can start the Steward on a draft and on a PR of a bot, and later events then run")
test("the same push counts 1 time")                             // pushSha === person_sha → change "none"
test("fix with a text starts nothing and gets a reply")
test("a stranger gets no reply and starts nothing")
test("both opt-out markers stop a watch that runs")
// route.test.ts
test("label events count only for the watching label and only from a person")
test("a push by a bot does not wake the Steward, but it still wakes the Reviewer")
// steward-prepare.test.ts, with the recorder of jobs.test.ts
test("stop is saved before the queue, removes both labels and confirms")
test("stop without a store says that it is not saved")
test("start adds the label before it saves the row")            // order ["addLabel", "saveWatch"]
test("close keeps a stop")
test("a push to the base finds the PRs with a conflict and starts 3 runs at most")   // 5 conflicts → 3 dispatches, 2 in the log
test("a merge state that is not known yet is asked again")      // null, null, false → dispatch
test("only a push by a person to the head branch goes with the event")
test("prepare starts no run row for a handler that plans")
test("the Reviewer flow of prepare does not change")            // the old tests of jobs.test.ts stay green, unchanged but for the new PR field
```

- [ ] **Step 2: Run** `npm test`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** Register in `handlers.ts` nothing yet; the tests pass their own `handlers`.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: start and stop the Steward, and find merge conflicts`

### Task 5: Read the checks

**Files:** Create `packages/core/src/checks.ts`, `packages/core/test/checks.test.ts`. Modify `packages/core/src/github.ts`, `packages/core/test/github.test.ts`.

**Interfaces — Produces:**

```ts
export interface RawChecks {
  checkRuns: { id: number; name: string; status: string; conclusion: string | null; startedAt: string | null; appId: number; appSlug: string; suiteId: number; title: string; summary: string; url: string }[];  // filter "all"
  statuses: { context: string; state: string; description: string; url: string; updatedAt: string }[];   // newest for each context
  workflowRuns: { id: number; name: string; suiteId: number; event: string }[];
}
export interface FailingCheck { key: string; name: string; title: string; summary: string; url: string; workflow: string | null; jobIds: number[]; passedBefore: boolean }
export interface HeadChecks { running: string[]; failing: FailingCheck[]; workflows: string[]; review: { state: "none" | "pending" | "done"; slug: string | null } }
export function readChecks(raw: RawChecks, i: { ownAppIds: number[]; reviewerAppId: number; now: Date }): HeadChecks;

// github.ts
rawChecks(sha: string): Promise<RawChecks>;
jobLog(jobId: number, maxBytes: number): Promise<string>;   // the end of the log, without timestamps and colour codes; "" when GitHub has no log (404, 410)
rerunJob(jobId: number): Promise<void>;                     // uses the second token
```

**Rules:**
- Keys: `check:<appId>:<name>` and `status:<context>`.
- For Actions, the newest check run for each name, workflow name and event counts. For other Apps, the newest for each App and name. Do not group by suite: each reopened PR makes a new suite on the same commit (7 runs of `test` on 1 sandbox commit, seen on 14 Dec 2026). `failure` and `timed_out` fail. `passedBefore`: an older run with the same key on this commit has `success`.
- `running` has `queued`, `in_progress`, `pending` and `requested`. It leaves out `waiting`, and all that started more than 60 minutes ago.
- Checks of the 3 own Apps, and check runs whose suite belongs to a workflow run with the name `THIN_WORKFLOW_NAME`, are neither running nor failing.
- `review.state`: `done` when a check `PR Agents Review` of the Reviewer App exists. `pending` when a thin run of the event `pull_request` has a check run `reviewer / ...` that is not completed. Else `none`.
- `jobIds` are the IDs of the failed check runs of GitHub Actions (App ID 15368). An Actions job and its check run have the same ID (checked on sandbox run 49333843955). All other checks have `[]`.

- [ ] **Step 1: Write the failing tests.**

```ts
test("the jobs of the thin workflow never count as running or failing")
test("a running reviewer job makes the review pending, and its check makes it done")
test("2 workflow runs with the same check name give 1 problem with both jobs")
test("a newer success in another suite replaces an old failure, and a newer failure knows that it passed before")
test("a check that waits for a person or runs for 61 minutes does not block")
test("our own checks are no CI, also when Approvals fails")
test("a failed commit status is a problem without a log")
test("cancelled, skipped, neutral and action_required are no failures")
test("jobLog keeps the end of a long log and cuts no character in half")
test("jobLog gives an empty text when the log is gone")
```

- [ ] **Step 2: Run** `npm test`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** `rawChecks` uses `checks.listForRef` (`filter: "all"`), `repos.getCombinedStatusForRef` and `actions.listWorkflowRunsForRepo({ head_sha })`, all with `paginate`.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass. **Commit** `feat: read the checks of a commit for the Steward`

### Task 6: The plan

**Files:**
- Create: `packages/steward/package.json` (as `packages/reviewer/package.json`, name `@pr-agents/steward`), `packages/steward/src/collect.ts`, `packages/steward/src/signals.ts`, `packages/core/src/steward-render.ts`, and 1 test file for each
- Modify: `packages/core/src/handlers.ts`, `packages/core/src/jobs/collect.ts`, `packages/core/src/github.ts`, `packages/reviewer/src/handler.ts` (the new return form), `package-lock.json` (`npm install --package-lock-only --ignore-scripts`)

**Interfaces:**
- Consumes: Tasks 3 to 5; `collectReview` and `readRules` of the Reviewer.
- Produces:

```ts
// handlers.ts
/** null: there is no work, and the run ends. */
export type Collected = { input: unknown; pr?: RunContext["pr"] } | null;
export interface CollectTools { store: Store; ownAppIds: number[] /* Reviewer, Steward, Approvals */; as(appId: number, slug: string): GitHub }
// Handler.collect: (context: RunContext, gh: GitHub, tools: CollectTools) => Promise<Collected>
// jobs/collect.ts returns the job outputs { run: "true" | "false", head_sha: string }

// packages/steward/src/collect.ts
export async function planSteward(context: RunContext, gh: GitHub, tools: CollectTools, o?: { now?: () => Date; wait?: (ms: number) => Promise<void> }): Promise<Collected>;

// signals.ts (pure)
export interface PrCommit { sha: string; message: string; authorEmail: string; date: string }
export function findReverts(commits: PrCommit[], ours: AttemptRow[]): SignalRow[];            // "This reverts commit <40 hex>"; `at` is the date of the commit
export function findStillFailing(failing: FailingCheck[], ours: AttemptRow[], headSha: string, now: Date): SignalRow[];
export function findRewritten(removed: FilePatch[], ours: { row: AttemptRow; added: FilePatch[] }[], now: Date): SignalRow[];
export interface FilePatch { path: string; patch: string }

// github.ts
prCommits(pr: number): Promise<PrCommit[]>;
patches(before: string, after: string): Promise<FilePatch[]>;   // compare; [] when GitHub does not know a commit
commitPatches(sha: string): Promise<FilePatch[]>;
/** Edits the comment, or posts a new one when it is gone. Returns its ID. */
upsertComment(pr: number, id: number | null, body: string): Promise<number>;

// steward-render.ts (pure; model texts go through safeText or plainText)
export function renderStatus(s: { now: string; pushesInRow: number; unwatched: string[] }): string;
export function renderPushed(fixes: { sha: string; subject: string; label: string; merge: boolean }[]): string;
export function renderExplained(items: { label: string; answer: "not_ours" | "cannot_fix" | "flaky"; text: string }[]): string;
export function renderLimit(p: { kind: "limit"; label: string; tries: string[] } | { kind: "in_row" | "in_hour" }): string;
export function renderStopped(): string;
```

**Order in `planSteward`:**
1. Read the PR and the watch. End with `null` when the PR is closed, the store does not answer, or the status is not `watching`. A missing watching label: save `stopped`, comment, `null`. Opt-out marker: status comment, `null`.
2. Find and save the signals. `findRewritten` runs only with `context.push`, and only for attempts of the last 24 hours without a revert. It ignores lines without a letter or digit. The guard in step 6 already uses the new signals.
3. `waitMergeable` gives `false` → the only problem is `conflict`.
4. Else read the checks of the head commit. Checks run → status comment "waiting for ...", `null`. Review `pending` → ask again each 10 seconds for 2 minutes, then `null`.
5. Problems: each failing check (key as above), then each open Important finding. For the findings, call `collectReview({ ...context, agent: "reviewer" }, tools.as(reviewerAppId, slug), slug)`. They count only when `state.reviewed.sha` is the head commit, so an unfinished review gives none. Leave out findings with a reply `byWriter`. Key: `finding:<ID without its suffix>`.
6. Apply `guard`. For a problem at its limit, or a pause while problems are left: post `renderLimit` 1 time and save a row with the result `limit`.
7. No problem left → status comment with the reason, `null`.
8. `monthCost` at the cap → status comment "paused: the monthly budget of $N is used", `null`.
9. Take the first 10 problems. Read the logs, the same check on the base commit, and the rules without `REVIEW.md`. Call `startRun`. Add the label `WORK_LABEL`. Write the status comment "working on ...". Return the plan and the PR with the current head commit.

The status comment names the CI workflows from `unwatchedWorkflows` in `stale-list.ts` (`HeadChecks.workflows` and the thin workflow of the default branch). It is written 1 time at most in each run. `saveWatch` keeps a new `comment_id`.

- [ ] **Step 1: Write the failing tests.**

```ts
// signals.test.ts
test("a git revert of a Steward commit is found, also of a merge and with other text around it")
test("a revert that names a commit of a person gives nothing")
test("the same check on the commit that we pushed still fails")           // another head_sha → nothing
test("a removed line that we added counts, a lone brace does not")
// collect.test.ts
test("a conflict is the only problem, also with failing checks")
test("the plan waits for a running check and says so")
test("the plan waits for a review for 2 minutes, then ends")
test("an unfinished review gives no findings")
test("nits, resolved findings and findings with a reply of a writer are not in the plan")
test("a finding without a thread is in the plan")
test("the Reviewer rules file is not in the rules")                        // no REVIEW.md
test("a problem at its limit gets 1 comment, and the others stay in the plan")
test("a pause gets 1 comment and starts no run")
test("a revert found in this run already blocks its problem")
test("a missing label counts as a stop")
test("the status comment names a CI workflow that the thin workflow does not list")
test("no work gives null, no run row and no working label")
test("a used budget starts no run")
test("the plan has the head commit of now, not of the event")
test("a deleted status comment is posted again and its new ID is saved")
test("a store that does not answer gives null")
// steward-render.test.ts
test("the push comment names each commit and the undo command, newest first")   // "git revert d4e5f6a a1b2c3d"
test("a merge gets `git revert -m 1` and the warning about later merges")
test("model texts cannot notify a person or hide a marker")
// jobs.test.ts
test("collect says run=false for null and gives the head commit of the plan")
```

- [ ] **Step 2: Run** `npm test`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** The texts of the 2 comments are in the section "What the Steward posts" of the spec, word for word. `jobs/collect.ts` opens the store and writes the outputs to `GITHUB_OUTPUT`.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: plan the work of the Steward`

### Task 7: The rule for workflow files

**Files:** Create `packages/core/src/steward-git.ts`, `packages/core/test/steward-git.test.ts`.

**Interfaces — Produces:**

```ts
/** Each call: no shell, no hooks, no external program, no user config, no prompt. `env` can add the auth header. */
export function git(dir: string, args: string[], env?: Record<string, string>): string;
/** Paths in .github/workflows/ whose content in `commit` is in none of the `allowed` commits. A missing file is a content too. */
export function foreignWorkflows(dir: string, commit: string, allowed: string[]): string[];
```

- [ ] **Step 1: Write the failing tests**, on real temporary repos as in `packages/reviewer/test/diff.test.ts`.

```ts
test("a changed, new, renamed or deleted workflow file is foreign")
test("a workflow file that comes from the base is allowed")
test("a workflow file that mixes both sides is foreign")
test("the rule does not depend on the case of the folder name")     // .GitHub/Workflows/x.yml is foreign
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** with `git ls-tree -r -z` for each commit and a comparison of the blob IDs.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass. **Commit** `feat: protect workflow files from Steward commits`

### Task 8: Commits, merge and bundle in the checkout

**Files:** Create `packages/steward/src/git.ts`, `packages/steward/test/git.test.ts`.

**Interfaces:**
- Consumes: `git`, `foreignWorkflows`, `cleanCheckout`, `AUTHOR`.
- Produces:

```ts
export type Committed = { sha: string } | { refused: "no_change" | "workflow" | "markers"; detail: string };
export interface Checkout {
  /** All changes since the last commit, without the files that the Platform removed. */
  commit(message: string): Committed;
  /** Back to the last commit. Ignored files such as node_modules stay. */
  reset(): void;
  startMerge(): { state: "up_to_date" | "clean" | "conflict"; files: string[] };
  commitMerge(): Committed;
  readonly commits: string[];
  /** false: there is no commit. */
  bundle(file: string): boolean;
}
/** Call it after withOpenCode cleaned the checkout. */
export function openCheckout(dir: string, pr: { headSha: string; baseRef: string }): Checkout;
```

**Rules:**
- A commit is made with `write-tree` and `commit-tree`, never with `git commit`. So hooks and signing do not run, and a commit or an aborted merge by the session does not change the parents.
- The files that `cleanCheckout` removed go back into the index with their old mode and blob. After each commit the worktree is reset and cleaned again.
- `.git/info/exclude` gets `node_modules/`, `.venv/`, `__pycache__/`, `coverage/` and `*.log`.
- `startMerge` merges `origin/<baseRef>` with `--no-commit --no-ff`. A conflict in `AGENTS.md`, or in a workflow file that both sides changed, gives `refused` in `commitMerge`.
- `markers`: a line in a conflicted file starts with `<<<<<<< ` or `>>>>>>> `.
- The bundle has 1 ref, `refs/heads/steward`, without the commits of the head and of the base.

- [ ] **Step 1: Write the failing tests.**

```ts
test("a commit has the Steward as author and committer, and no hook runs")   // core.hooksPath with a pre-commit that fails
test("AGENTS.md files and outside links that the Platform removed stay in the commit")
test("node_modules is not committed in a repo without .gitignore")
test("a file name with spaces and non-English letters is committed")
test("a commit made by the session becomes part of our 1 commit")
test("a change in a workflow file is refused, and reset removes it")
test("reset keeps ignored files and removes new ones")
test("a clean merge and a solved conflict give 1 commit with 2 parents")
test("a merge with a marker left is refused")
test("a merge that brings a workflow file of the base is allowed")
test("a merge that the session aborted does not become a normal commit")     // the merge commit still has 2 parents, or it is refused as "no_change"
test("the bundle opens in a repo that has only the head and the base")
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass. **Commit** `feat: make Steward commits in the PR checkout`

### Task 9: The fix sessions

**Files:**
- Create: `packages/steward/src/prompt.ts`, `packages/steward/src/handler.ts`, `packages/steward/test/handler.test.ts`
- Modify: `packages/core/src/opencode.ts`, `packages/core/src/handlers.ts` (register), `packages/core/src/jobs/agent.ts`, `packages/core/test/{opencode,opencode-server,jobs}.test.ts`

**Interfaces:**
- Consumes: Tasks 6 and 8; `askJson` and `isLimit` of `packages/reviewer/src/ask.ts`; `data` and `DATA_RULE` of `packages/reviewer/src/prompt.ts`.
- Produces:

```ts
// opencode.ts
export class TimeReached extends Error {}
// Runner.ask gets `deadline?: number` (ms since 1970). At the deadline the session is interrupted and ask throws TimeReached.

// handlers.ts: run(context, oc, dir, resultDir) may return `steward?: StewardResult`
// handler.ts
export const PERMISSIONS: PermissionRule[];   // allow shell, edit, write; then deny shell "git push*" and "gh *"
export async function runSteward(context: RunContext, oc: Runner, dir: string, resultDir: string, now?: () => number): Promise<StewardResult>;
export const stewardHandlers: Record<string, Handler>;
// keys: steward:pr_opened, steward:pr_pushed, steward:ci_completed, steward:reviewer_result, steward:conflict, steward:label_added, command:fix
// each: { stage: "steward", plans: true, collect: planSteward, run }
```

**Rules:**
- A probe on 14 Dec 2026 showed: these permissions work on the real server over the default "deny all", and `cd . && git push origin x` is refused too.
- The answer of a session is JSON: `{ "answer": "fixed" | "already_fixed" | "flaky" | "not_ours" | "cannot_fix", "subject": string, "text": string }`. `subject` is a Conventional Commit line. Code cuts it to 100 characters and removes line breaks, `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]` and `skip-checks:`. An empty subject becomes `fix: <label>`.
- A wrong answer format is `failed`. The session does not run a second time, because its first run already changed files.
- `fixed` → `commit`. `no_change` → `failed`. `workflow` → `cannot_fix` with the text `The fix needs a change in a workflow file, and I do not change these files: <paths>.` and the text of the model.
- `already_fixed` without an earlier commit → `cannot_fix`. `flaky` for a problem without `jobIds` → `cannot_fix`.
- Conflict: `up_to_date` → `already_fixed`. `clean` → `commitMerge` without a session, subject `Merge branch '<base>'`. `conflict` → session, then `commitMerge`.
- `CapReached` and `TimeReached` stop the run: the open problem is `failed`, the ones after it are `not_started`. `runSteward` does not throw them, so the complete fixes stay. Work time: 20 minutes.
- The bundle is written after each commit to `<resultDir>/commits.bundle`.
- The prompt has the 5 rules of the spec, the data for the kind of the problem from the table in "The fix sessions", and for a conflict also the files without markers (Git keeps our side of a binary file). Rules of the repo are trusted; all other texts go through `data`.

- [ ] **Step 1: Write the failing tests** (fake `Runner` that changes files in a real temporary repo).

```ts
test("2 problems give 2 commits in order, and the second session sees the first fix")
test("a failed session leaves nothing for the next one")
test("the cap in the second session keeps the first commit")        // answers: fixed, failed, not_started
test("the deadline interrupts an open session and keeps the first commit")
test("already_fixed needs an earlier commit of this run")
test("a fix in a workflow file becomes an explanation")
test("a clean merge uses no session")
test("a subject cannot skip CI or have 2 lines")
test("the log, the PR text and the finding are data in the prompt, the rules are not")
test("earlier attempts are in the prompt with their commits")
// opencode.test.ts
test("ask interrupts the session at its deadline and throws TimeReached")
// opencode-server.test.ts, real server
test("the Steward session can run commands and edit, but not push")
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** `jobs/agent.ts` passes `input.resultDir` and saves `value.steward`.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass. **Commit** `feat: fix problems in separate sessions`

### Task 10: Check the bundle and push

**Files:** Modify `packages/core/src/steward-git.ts`, `packages/core/test/steward-git.test.ts`.

**Interfaces:**
- Consumes: [The rule for workflow files](#task-7-the-rule-for-workflow-files), `StewardPlan`, `StewardResult`, `InvalidResult`.
- Produces:

```ts
export interface Remote { url: string; token: string | null }
export interface PushJob { workDir: string; bundle: string; remote: Remote; headRef: string; headSha: string; baseRef: string; plan: StewardPlan; result: StewardResult }
/** Reads the bundle into a new bare repo. Throws InvalidResult when a rule of "Checks before the push" is broken. Returns the new commits, oldest first. */
export function checkBundle(job: PushJob): { sha: string; subject: string; key: string; merge: boolean }[];
/** moved: somebody pushed first. refused: GitHub said no for another reason. */
export function pushHead(job: PushJob, sha: string): { state: "pushed" } | { state: "moved" } | { state: "refused"; reason: string };
```

- The token goes into an `http.extraHeader` through the variables `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0` and `GIT_CONFIG_VALUE_0`, never into an argument or a URL. `reason` has no token.
- `pushHead` first reads the head of the branch with `ls-remote`. Another SHA than `headSha` is `moved`. This also covers a person who moved the branch back to an older commit, where a normal push would bring the removed commits back.
- The push is `<sha>:refs/heads/<headRef>` without force.

- [ ] **Step 1: Write the failing tests.** The remote is a local bare repo. Each hostile bundle is made by hand with `git`.

```ts
test("a good bundle with 2 fixes is accepted and pushed")
test("a solved conflict is accepted")
// 1 table test "a hostile bundle is refused", with these rows:
//   starts at another commit | 21 commits | over 10 MB | 2 refs | another author | another committer
//   a merge in a run without a conflict | a merge whose second parent is not in the base | 3 parents
//   a changed workflow file | a workflow file changed in commit 1 and restored in commit 2
//   "[skip ci]" in a subject | "skip-checks: true" in a body
//   a commit that no problem names | 2 problems with the same commit | a problem that is not in the plan | a missing bundle with a "fixed" answer
test("the branch feat/ä#1 is pushed to the right branch")
test("a push by a person in between gives moved, and their commit stays")
test("a branch that was moved back gives moved")
test("a hook of the remote that refuses gives refused, and the reason has no token")
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** Check the size before Git reads the file. Check the rule for workflow files on each commit, not only on the last one.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass. **Commit** `feat: check and push Steward commits`

### Task 11: Publish

**Files:** Create `packages/core/src/steward-publish.ts`, `packages/core/test/steward-publish.test.ts`. Modify `packages/core/src/jobs/publish.ts`, `packages/core/src/publish-validate.ts`, `packages/core/test/jobs.test.ts`.

**Interfaces:**
- Consumes: Tasks 3 to 10.
- Produces:

```ts
export interface StewardPublishInput {
  context: RunContext; plan: StewardPlan;
  /** null: the run failed or its result is not valid. */
  result: StewardResult | null;
  cancelled: boolean; resultDir: string; runUrl: string;
  gh: StewardPublishGitHub; store: Store; remote: Remote; now?: () => Date;
  checkBundle?: typeof checkBundle; pushHead?: typeof pushHead;
}
/** Always removes the working label. Returns "invalid_result" when the bundle was refused. */
export async function publishSteward(i: StewardPublishInput): Promise<{ status: "done" | "invalid_result"; githubError: unknown }>;
```

**Order:**
1. `cancelled` → only steps 8 and 9.
2. `checkBundle` when an answer is `fixed`. A broken rule, or `result: null`: 1 row `failed` for each problem of the plan, and 1 comment `The Steward run failed. Nothing was pushed. See the [log](<url>).`
3. Read the live state again: PR open, same head commit, watch `watching`, label there, no opt-out marker, `guard` without a pause, history from the store. Otherwise drop the commits. `pushHead` is not called.
4. Rows: `fixed` → `pushed` with its commit; `failed` → `failed`; `not_ours` and `cannot_fix` → `explained`; `flaky` → `flaky`, or `explained` when this key already has a `flaky` row for the same head commit. Without any `pushed`, `explained` or `flaky` row, the first problem gets `failed`. A dropped commit gets `dropped`.
5. Save the rows. The answer `false` → no push.
6. Push. `moved` → change the `pushed` rows to `dropped`. `refused` → change them to `failed` and comment with the reason.
7. Comments: `renderPushed`, then 1 `renderExplained`. Then `rerunJob` for each job of the `flaky` rows.
8. Remove `WORK_LABEL`. Update the status comment.
9. `publish.ts` continues as now: trace, then `finishRun`.

- A failed `collect` job of the Steward posts no comment, because there was no plan. It still removes `WORK_LABEL`.
- `checkReviewResult` also refuses `result.steward` for the other agents, and `actions` in a Steward plan run.

- [ ] **Step 1: Write the failing tests.**

```ts
test("a fix is saved, pushed and reported in this order")                  // ["saveAttempts", "pushHead", "comment", "removeLabel", "upsertComment"]
// 1 table test "no push when the state changed", with these rows; each expects no pushHead call:
//   stopped during the run | label gone | PR closed | opt-out marker added | another head commit | a pause | the store gives null | saveAttempts gives false
test("a push by a person in between drops the fixes and counts no attempt")
test("a push that GitHub refuses counts and gets a comment")
test("a hostile bundle counts for each problem and gets 1 comment")
test("a run without a result counts for each problem")
test("a result that says not_started for all counts for the first problem")
test("flaky restarts the jobs 1 time, and the second time it is explained")
test("all explanations are in 1 comment")
test("the working label goes away after a success, a failure and a cancel")
test("a cancelled run pushes nothing and counts nothing")
test("the Reviewer result still goes the old way")                         // old tests of jobs.test.ts stay green
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all pass. **Commit** `feat: publish the work of the Steward`

### Task 12: Workflows, template and README

**Files:** Modify `.github/workflows/run-agent.yml`, `.github/workflows/execute.yml`, `templates/pr-agents.yml`, `README.md`, `packages/core/test/workflows.test.ts`.

**Changes:**
- `run-agent.yml`: in `prepare`, a token step `dispatch` with only `permission-contents: write`, `if: inputs.agent == 'steward' && github.event_name == 'push'`. It goes to `prepare.ts` as `SECOND_TOKEN`. `own_app_ids` goes to `execute.yml`.
- `execute.yml`, `collect`: outputs `run` and `head_sha`; secrets `supabase_url` and `supabase_service_key`; `OWN_APP_IDS`, `RUN_ID`. The Reviewer keeps its read token. The Steward gets its own token step: contents, checks, statuses and actions `read`, issues and pull requests `write`. Step limit 8 minutes, job limit 12.
- `agent` and `publish`: not when `needs.collect.outputs.run == 'false'`. Both use `needs.collect.outputs.head_sha || inputs.head_sha`.
- `publish`: a token step `push` for the Steward with only `permission-contents: write` and `permission-actions: write`, as `SECOND_TOKEN`. `RESOLVE_TOKEN` of the Reviewer does not change.
- Template: `pull_request` types get `labeled` and `unlabeled`; new triggers `push: { branches: ["**"] }` and `repository_dispatch: { types: [pr-agents-steward] }`. The jobs `reviewer` and `approvals` skip these 4. The job `steward` starts for a label only when it is `pr-agents-steward-watching` and the sender is not a bot.
- README: a section "The Steward" (what it fixes, start and stop, limits, labels, undo, known limits), `steward.mode` in "Configuration", "copy the new template" in "Set up a target repo", the status line at the top, and the marker text.

- [ ] **Step 1: Change and add the tests.**

```ts
test("the agent job has no permissions and only the model key")             // unchanged
test("the Reviewer collect token only reads, and the Steward one writes only labels and comments")
test("contents: write is asked for 3 times: resolve, push and dispatch, each alone in its step")   // push also has actions: write
test("the dispatch token exists only for a push event of the Steward")
test("agent and publish do not start when collect found no work")
test("a push, a dispatch and a label start only the steward job")
test("only the watching label from a person starts the steward job")
test("a slow step of collect or agent fails before its job reaches the time limit")   // unchanged rule, new numbers
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Change the files.** An empty permission input of `create-github-app-token` is not documented, so use 2 steps with `if`, not an expression that gives an empty text.
- [ ] **Step 4: Run** `npm test && npm run typecheck`, and `actionlint` if it is installed. Expected: all pass. **Commit** `feat: run the Steward in the workflows`

### Task 13: Prove it on the sandbox

**Files:** Modify `README.md` ("Proven mechanics"), `docs/epics.md`, `.claude/skills/platform-ops/SKILL.md`. Use the skill `platform-ops`.

- [ ] **Step 1: Apply the migration** `20261215000000_steward.sql`. Expected: the 3 tables answer through the REST API with the service key, and they refuse the anonymous key.
- [ ] **Step 2: Push the branch.** On the sandbox `main`, put the new template and set only the `steward` job to `run-agent.yml@<branch>`.
- [ ] **Step 3: Run the 12 live tests.** Write the run number and the cost of each one.

| Test | Set-up | Expected |
| --- | --- | --- |
| Failing check | A PR breaks `src/cart.js`, so `npm test` fails | 1 push, CI green, push comment with the undo command |
| Loop limit | A PR adds a test that compares with a new random number in each run, with a message that names a wrong cause | No more than 3 pushes for the check, then 1 limit comment. If the Steward explains the random number at once, that is correct too: then prove the limit with 3 `failed` rows and the next CI result |
| Merge conflict | 2 changes of the same line, 1 on `main` | The push to `main` alone starts the run, 1 merge commit, `mergeable: true` |
| Lockfile conflict | `package-lock.json` differs on both sides | The lockfile is made with `npm`, and `npm ci` works |
| Important finding | The branch of the case `eval/case-1-last-items`, copied to a new branch | 1 push, and the next review resolves the thread |
| Stop during a run | `@pr-agents stop` while `agent` runs | No push. A later push and a CI result start nothing. `fix` starts it again |
| Workflow file | A PR adds a CI workflow with a wrong command | 1 comment, no push |
| Token of `agent` | A temporary commit on our branch adds a step that tries to comment with the job token | HTTP 403. Remove the commit |
| Flaky job | A PR whose CI fails before the tests at the first attempt (`github.run_attempt`) | 1 restart, CI green, no push |
| Revert | `git revert` of a Steward commit, pushed by a person | Signal `reverted`, the problem is not touched again until `fix` |
| Same cause | A test matrix with 2 jobs that fail for the same reason | 1 commit, the other problem is `already_fixed` |
| Push during a run | A person pushes while `agent` runs | Their commit stays, the fixes are dropped, a new run starts |

- [ ] **Step 4: Fix what fails,** each with a test first. Repeat the live test.
- [ ] **Step 5: Clean up.** Close the test PRs, delete their branches, set the sandbox workflow back to `@master`. The old code ignores the new events until the PR is merged.
- [ ] **Step 6: Write the facts** into "Proven mechanics", the status "done" into `docs/epics.md`, and the Steward tests into `platform-ops`.
- [ ] **Step 7: Run** `npm test && npm run typecheck`. Expected: all pass. **Commit** `docs: record the live tests of the Steward`
- [ ] **Step 8: Open the PR** to `master`. Do not merge it.
