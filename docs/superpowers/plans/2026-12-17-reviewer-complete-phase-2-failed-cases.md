# Reviewer complete, phase 2: the failed-case loop. Implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Reviewer mistake that a trusted person shows (a disputed finding, a missed bug in a comment, a later fix PR) becomes a candidate in a Langfuse review queue. After a person confirms it, it becomes an eval case, and the next replay of the score gate runs it.

**Architecture:** The close run of the Reviewer gets 2 new outputs: `disputed` for each finding, and `missed` for each review comment of a writer that names a bug that no finding covers. The trusted publish job turns them into rows of the new table `failed_cases`, writes 1 small Langfuse trace for each row, and adds the trace to the queue `pr-agents-failed-cases`. A nightly workflow in `pr-agents` adds candidates from fix PRs and from bad Steward fixes, queues rows that are not in the queue yet, and reads the scores of the queue. A `confirmed` score adds a row to the new table `eval_cases` and an item to the Langfuse dataset `pr-agents-reviewer`. The eval workflow reads `eval_cases` in a trusted step, so the replay runs the planted cases and the confirmed cases.

**Tech Stack:** TypeScript on Node 24 (no build step), `node --test`, zod, `@supabase/supabase-js`, `@langfuse/otel` and `@langfuse/tracing` (already installed), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-17-reviewer-complete-design.md`, section "Phase 2: the failed-case loop", and the sections "Facts from the sandbox" and "Data". Read them before each task.

## Global Constraints

- Do not change `evals/cases.json` or the sandbox branches `eval/*`.
- No new npm dependency. Langfuse calls use REST, and traces use the OpenTelemetry path of `packages/core/src/traces.ts`. The legacy REST ingestion API accepts no traces any more on Langfuse Cloud.
- Langfuse names, exact: the queue `pr-agents-failed-cases`, the score config `failed_case` (categorical: `confirmed` = 1, `rejected` = 0), the dataset `pr-agents-reviewer`, the trace name `failed-case`. The queue and the score config already exist. Find the queue ID by its name; do not put an ID in the code.
- Only the word of a writer counts: `isWriter(by)` from `packages/core/src/findings.ts` (not a bot, permission `admin` or `write`). Feedback from bots or from people without write access never makes a candidate.
- A candidate never becomes an eval case without a `confirmed` score that a person set in the queue. The latest score of a trace decides.
- 1 Langfuse trace for each candidate, because a queue score belongs to a whole trace.
- The status of a row in `failed_cases` is `candidate`, `confirmed` or `rejected`.
- A missed bug from a fix PR counts only for a reviewed PR merged at most 30 days before the fix PR.
- Untrusted text (comments, replies, titles) is cut before it goes into a row or a trace: at most 1000 characters for a comment, 200 for a title.
- The replay step sees only `MODEL_API_KEY`. The step that reads `eval_cases` is a trusted step with the Supabase keys, and it runs before the replay.
- Write texts, comments and docs in the style of the repo: short, plain sentences. No short ID labels in documents (`CLAUDE.md`).
- Never print, commit or post a key. Use the skill `platform-ops` for the migration, the secrets and the live tests.

## Calls made in this plan (not in the spec)

The spec leaves these to the builder, or this plan changes them. The owner can correct each one before the work starts.

1. **A separate workflow `failed-cases.yml`** for the nightly sync, not a `schedule` in `eval.yml`. So the job of the required check `eval` keeps the same triggers.
2. **Fix PRs are read from `pr-agents`**, for each repo that had a Reviewer run in the last 30 days, until the nightly judge of phase 3 exists. Only public repos work, because the job clones without a token. The same limit is true for the replay of a real case.
3. **The close publish job queues at once, and the nightly sync queues again** each row that has no queue item yet. So a Langfuse failure at close loses nothing.
4. **A `rejected` score after a `confirmed` score** removes the row from `eval_cases` and archives the dataset item.
5. **A real case has a PR number.** The replay fetches `refs/pull/<number>/head`, because the branch of a merged PR is often deleted.
6. **Missed bugs from comments** use only the line comments of a PR review (`GET /pulls/{n}/comments`), at most 30, from writers. A comment in a Reviewer thread is a reply, not a missed bug. Review bodies and normal PR comments are not read.
7. **Night time:** 03:17 UTC.

## Review Focus

1. **A second close of the same PR** (reopen, then close). It must not make a second row or a second queue item. Test in Task 1 (unique key) and Task 5 (publish twice).
2. **Langfuse is down at close.** The publish job still finishes, the row is saved without a queue item, and the next sync queues it. Test in Task 2 and Task 7.
3. **A person changes a score from `confirmed` to `rejected`.** The case leaves `eval_cases`, and the next replay does not run it. Test in Task 7.
4. **A real case whose PR head cannot be fetched** (deleted repo, private repo). The case gets `error` with a reason that names the PR, and the replay does not hang. Test in Task 6.
5. **The model names a comment or a finding that is not in the input.** The publish job ignores it and makes no candidate. Test in Task 4 and Task 5.

---

### Task 1: The tables `failed_cases` and `eval_cases`

**Files:**
- Create: `supabase/migrations/20261218000000_failed_cases.sql`
- Modify: `packages/core/src/store.ts`
- Test: `packages/core/test/store.test.ts`

**Interfaces:**
- Produces: table `public.failed_cases` with `id uuid primary key default gen_random_uuid()`, `repo text not null`, `pr int not null`, `source text not null check (source in ('wrong_finding','missed_comment','missed_fix','steward_fix'))`, `key text not null`, `agent text not null check (agent in ('reviewer','steward'))`, `finding_id text`, `base_sha text`, `head_sha text`, `title text not null`, `expected jsonb not null`, `evidence jsonb not null`, `review_trace_id text`, `trace_id text not null unique`, `queue_item_id text`, `status text not null default 'candidate' check (status in ('candidate','confirmed','rejected'))`, `created_at timestamptz not null default now()`, `decided_at timestamptz`, unique `(repo, pr, source, key)`.
- Produces: table `public.eval_cases` with `id text primary key` (the case ID), `failed_case_id uuid not null unique references public.failed_cases (id)`, `agent text not null`, `repo text not null`, `pr int not null`, `base_sha text not null`, `head_sha text not null`, `title text not null`, `bugs jsonb not null`, `not_bugs jsonb not null`, `created_at timestamptz not null default now()`.
- Produces in `store.ts`:
  - `FailedCaseRow` with the columns above except `id`, `created_at`, `decided_at` and `status` (the database sets them), and `queue_item_id: string | null`.
  - `Store.saveFailedCases(rows: FailedCaseRow[]): Promise<boolean>`: upsert on `repo,pr,source,key` with `ignoreDuplicates`, so a second close changes nothing.
  - `Store.unqueuedCases(repo: string, pr: number): Promise<FailedCaseRow[] | null>`: the rows of the PR with `queue_item_id` null.
  - `Store.markQueued(traceId: string, queueItemId: string): Promise<boolean>`.

- [ ] **Step 1:** Write the migration. Copy the access rules of `20261214000000_findings.sql`. Grants: `select, insert, update` on `failed_cases`; `select, insert, delete` on `eval_cases`.
- [ ] **Step 2:** Write the failing tests in `store.test.ts` with `fakeSupabase`: `saveFailedCases sends on_conflict=repo,pr,source,key and ignores duplicates` (assert the URL has `on_conflict=repo%2Cpr%2Csource%2Ckey` and the header `prefer` has `resolution=ignore-duplicates`), `unqueuedCases reads the rows of the PR without a queue item` (assert `queue_item_id=is.null&repo=eq.o/r&pr=eq.7`), `markQueued sets the queue item of 1 trace`.
- [ ] **Step 3:** Run `node --test packages/core/test/store.test.ts`. Expected: the 3 new tests fail.
- [ ] **Step 4:** Implement the 3 methods with the existing `save` and `call` helpers. Run the tests again. Expected: PASS.
- [ ] **Step 5:** Preview the migration with the `platform-ops` dry run. Expected: only this file. Apply it with `--yes`. Check both tables with `curl "$SUPABASE_URL/rest/v1/failed_cases?select=id&limit=1"`. Expected: `[]`.
- [ ] **Step 6:** Commit: `feat: add the tables failed_cases and eval_cases`.

### Task 2: The trace and the queue item of a candidate

**Files:**
- Create: `packages/core/src/failed-cases.ts`
- Modify: `packages/core/src/traces.ts`
- Test: `packages/core/test/failed-cases.test.ts`, `packages/core/test/traces.test.ts`

**Interfaces:**
- Consumes: `FailedCaseRow`, `Store` from Task 1.
- Produces in `traces.ts`: `sendCaseTrace(row: FailedCaseRow, exporter?: SpanExporter): Promise<boolean>`. 1 root observation with the name `failed-case`, the trace ID `row.trace_id`, `input: { repo, pr, source, title, expected, evidence }`, `metadata: { candidate: "<repo>#<pr>:<source>:<key>", source, agent, findingId, reviewTraceId }`. Reuse the provider, the time limit and the warning of `sendTrace`: move them into 1 local helper that both functions call. Does not throw.
- Produces in `failed-cases.ts`:
  - `QUEUE = "pr-agents-failed-cases"`.
  - `queueId(fetch?: typeof globalThis.fetch): Promise<string | null>`: `GET /api/public/annotation-queues?limit=100`, the `id` of the entry whose `name` is `QUEUE`. null after an error or when it is missing, with a `::warning::`.
  - `queueCases(rows: FailedCaseRow[], deps: { markQueued: Store["markQueued"]; sendCaseTrace?: typeof sendCaseTrace; fetch?: typeof globalThis.fetch }): Promise<number>`: for each row, send the trace, then `POST /api/public/annotation-queues/{queueId}/items` with `{ objectId: row.trace_id, objectType: "TRACE" }`, then `markQueued(row.trace_id, item.id)`. Returns the number of queued rows. Does not throw: a failed row stays without a queue item. Reads the `LANGFUSE_*` variables as `scores.ts` does.

- [ ] **Step 1:** Write the failing tests. In `traces.test.ts`: `sendCaseTrace sends 1 span named failed-case with the trace ID of the row` (use the in-memory exporter of the existing tests; assert the trace ID and the metadata `candidate`). In `failed-cases.test.ts` with a fake `fetch`: `queueCases adds 1 queue item for each row and marks it`, `queueCases leaves a row without a queue item when the item call fails` (HTTP 500; assert `markQueued` was not called and the result is 0), `queueCases does nothing when the queue is missing` (the list has no entry with the name).
- [ ] **Step 2:** Run `node --test packages/core/test/failed-cases.test.ts packages/core/test/traces.test.ts`. Expected: the new tests fail.
- [ ] **Step 3:** Implement. Run the tests again and `npm test`. Expected: PASS, and the existing `sendTrace` tests still pass.
- [ ] **Step 4:** Commit: `feat: a trace and a queue item for each failed-case candidate`.

### Task 3: The review comments of writers at close

**Files:**
- Modify: `packages/core/src/github.ts`, `packages/core/src/findings.ts`, `packages/reviewer/src/collect.ts`
- Test: `packages/core/test/github.test.ts`, `packages/reviewer/test/collect.test.ts`

**Interfaces:**
- Produces in `github.ts`: `reviewComments(pr: number): Promise<{ githubId: string; login: string; isBot: boolean; path: string; line: number; body: string }[]>`. All pages of `GET /repos/{owner}/{repo}/pulls/{pr}/comments`. `githubId` is `node_id`, the same ID as a reply in `reviewThreads`. `line` is `line ?? original_line`; a comment without both is left out.
- Produces in `findings.ts`: `reviewInputSchema` gets `comments: z.array(z.strictObject({ githubId: z.string(), by: personSchema, path, line, body: z.string() })).max(30).default([])`. Export the type `PrComment`.
- Produces in `collect.ts`: only when `context.trigger === "pr_closed"`, `comments` has the review comments of writers (`isWriter`) that are not a reply in a Reviewer thread (their `githubId` is not in `known[].replies`). Each body is cut to 1000 characters with `cut`. At most 30, the oldest first.

- [ ] **Step 1:** Write the failing tests. In `github.test.ts`: `reviewComments reads all pages and uses node_id`. In `collect.test.ts`: `collect at close keeps only the review comments of writers`, with 4 comments: a writer, a bot, a person with `read`, and a writer reply in a Reviewer thread. Assert that only the first comment is in `comments`. Also `collect of a push reads no review comments` (assert `reviewComments` was not called).
- [ ] **Step 2:** Run `node --test packages/core/test/github.test.ts packages/reviewer/test/collect.test.ts`. Expected: the new tests fail.
- [ ] **Step 3:** Implement. Add `reviewComments` to the fake GitHub in `packages/reviewer/test/samples.ts` if the tests use one. Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 4:** Commit: `feat: collect the review comments of writers when a PR closes`.

### Task 4: Disputes and missed bugs in the final judgement

This task changes prompts, so the score gate of phase 1 runs on its PR.

**Files:**
- Create: `packages/reviewer/src/missed.ts`
- Modify: `packages/reviewer/src/recheck.ts`, `packages/reviewer/src/handler.ts`, `packages/core/src/findings.ts`, `packages/core/src/publish-validate.ts`
- Test: `packages/reviewer/test/recheck.test.ts`, `packages/reviewer/test/missed.test.ts`, `packages/reviewer/test/handler.test.ts`, `packages/core/test/publish-validate.test.ts`

**Interfaces:**
- Consumes: `PrComment` from Task 3.
- Produces in `findings.ts`: the `final` result gets `disputed: z.boolean()` in each outcome, and `missed: z.array(z.strictObject({ commentId: z.string(), reason: z.string().max(1000) })).max(30)`.
- Produces in `recheck.ts`: `recheck` returns `Checked[]`, with `type Checked = Recheck & { disputed: boolean }`. Only the final prompt (`final: true`) asks for `"disputed": true|false`: true when a person with write access said in the thread that the finding is not a bug. The code sets `disputed` to false when the finding has no reply by a writer (`byWriter`), whatever the model says. `runReview` removes `disputed` before it puts the rechecks into its result, because `recheckSchema` is strict.
- Produces in `missed.ts`: `findMissed(oc: Runner, context: RunContext, comments: PrComment[], findings: KnownFinding[]): Promise<{ commentId: string; reason: string }[]>`. 1 session with the model `context.config.models.judge`, only when `comments` is not empty. The prompt shows the findings (ID, path, line, title) and the comments (ID, path, line, text) as data, with `DATA_RULE` and `data()` from `prompt.ts`. The answer is `{"comments": [{"id": "...", "bug": true, "coveredBy": "<finding ID or null>", "reason": "..."}]}`. The result has each comment with `bug: true` and `coveredBy: null` whose ID is in `comments`. Never throws: after an error or a limit it returns `[]`.
- Produces in `handler.ts`: `runFinal` calls `findMissed` with the `late` runner after the rechecks, and returns `disputed` and `missed`.
- Produces in `publish-validate.ts`: for `final`, demand that each `missed[].commentId` is in `input.comments`, with the message `the comment <ID> is not known`.

- [ ] **Step 1:** Write the failing tests. `recheck.test.ts`: `the final recheck asks for disputed`, `disputed is false without a writer reply`, `a review recheck has no disputed in its prompt`. `missed.test.ts` with a fake runner: `findMissed returns an uncovered bug`, `findMissed drops a comment that a finding covers`, `findMissed drops an ID that is not in the input`, `findMissed starts no session without comments`, `findMissed returns [] after a failed session`. `handler.test.ts`: `runFinal returns disputed and missed`. `publish-validate.test.ts`: `a final result with an unknown missed comment is not valid`.
- [ ] **Step 2:** Run `node --test packages/reviewer/test/recheck.test.ts packages/reviewer/test/missed.test.ts packages/reviewer/test/handler.test.ts packages/core/test/publish-validate.test.ts`. Expected: the new tests fail.
- [ ] **Step 3:** Implement. Write the new prompt text in the style of `recheckPrompt`: short sentences, the data rule, and the JSON answer at the end. Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 4:** Commit: `feat: the final judgement finds disputed findings and missed bugs`.

### Task 5: Candidates from the close run

**Files:**
- Modify: `packages/core/src/failed-cases.ts`, `packages/core/src/jobs/publish.ts`
- Test: `packages/core/test/failed-cases.test.ts`, `packages/core/test/jobs.test.ts`

**Interfaces:**
- Consumes: `saveFailedCases`, `unqueuedCases`, `markQueued` (Task 1), `queueCases` (Task 2), `comments` (Task 3), `disputed` and `missed` (Task 4).
- Produces in `failed-cases.ts`: `closeCandidates(context: RunContext, input: ReviewInput, outcomes: FinalOutcome[], missed: { commentId: string; reason: string }[]): Promise<FailedCaseRow[]>`, with `FinalOutcome` the type of 1 entry of the `final` outcomes. The rules:
  - **Wrong finding.** The outcome is `not_fixed`, and a writer gave the finding a 👎 (`value: "down"` and `isWriter`), or `disputed` is true and the finding has a reply by a writer. `key` is the finding ID. `expected` is `{ bugs: [], notBugs: [{ path, line }] }`. `evidence` has the finding title and the writer replies, each cut to 1000 characters.
  - **Missed bug from a comment.** For each `missed` entry whose `commentId` is in `input.comments`. `key` is `comment:<githubId>`. `expected` is `{ bugs: [{ path, line, description: <the comment, cut to 300> }], notBugs: [] }`. `evidence` has the comment and the reason.
  - For both: `agent: "reviewer"`, `base_sha` and `head_sha` from `context.pr`, `title` from `context.pr.title` cut to 200, `review_trace_id: context.traceId`, `trace_id: await createTraceId("failed-case:<repo>#<pr>:<source>:<key>")`, `queue_item_id: null`.
- Produces in `publish.ts`: `saveClose` saves the candidates after the outcomes, then calls `queueCases(await store.unqueuedCases(repo, pr) ?? [], { markQueued: store.markQueued })`. Only when the result is a `final` result: a failed agent job makes no candidate.

- [ ] **Step 1:** Write the failing tests in `failed-cases.test.ts`: `a writer thumbs down on a not_fixed finding makes a wrong-finding candidate`, `a thumbs down by a bot or a reader makes no candidate`, `disputed without a writer reply makes no candidate`, `a fixed finding with a thumbs down makes no candidate`, `a missed comment makes a missed-bug candidate`, `a missed ID that is not in the comments makes no candidate`, `the trace ID is the same for the same candidate` (call twice, compare), `a long comment is cut in the evidence`. In `jobs.test.ts`: `publish of a close saves the candidates and queues them`, `publish of the same close twice queues each candidate once` (the fake store returns no unqueued rows the second time), `publish of a failed close makes no candidate`.
- [ ] **Step 2:** Run `node --test packages/core/test/failed-cases.test.ts packages/core/test/jobs.test.ts`. Expected: the new tests fail.
- [ ] **Step 3:** Implement. Add the 3 store methods to the fake store of `jobs.test.ts`. Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 4:** Commit: `feat: the close run saves failed-case candidates and queues them`.

### Task 6: Confirmed cases in the replay

**Files:**
- Create: `evals/cases.ts`
- Modify: `evals/replay.ts`, `evals/gate.ts`, `.github/workflows/eval.yml`
- Test: `evals/cases.test.ts`, `evals/replay.test.ts`, `evals/gate.test.ts`, `packages/core/test/workflows.test.ts`

**Interfaces:**
- Produces in `replay.ts`: `EvalCase` gets `pr: number | null` (null for a planted case). `loadCases(file?: string): EvalCase[]`: without `file`, the planted cases of `cases.json`, as now; with `file`, the JSON list in it. The CLI gets `--cases <file>`. Before the reviews start, `replay` fetches `+refs/pull/<n>/head:refs/pull/<n>/head` once for all cases of a repo that have a `pr`, in the bare clone. When the fetch fails, each such case gets `error` with `cannot fetch pull/<n>/head of <repo>`. Export `cloneBare`.
- Produces in `cases.ts`: `realCases(rows: EvalCaseRow[]): EvalCase[]` maps a row of `eval_cases` with `agent = 'reviewer'` to an `EvalCase`: `branch` is `pull/<pr>/head`, `notBugs` is `not_bugs`. The CLI `node evals/cases.ts --out <file>` reads `eval_cases` with the Supabase keys, and writes the planted cases and the real cases into 1 list. It exits 1 when Supabase does not answer, so the gate fails and does not run fewer cases.
- Produces in `gate.ts`: `--cases <file>`, the same list as the replay.
- Produces in `eval.yml`: after `npm ci`, a step `Cases` with the Supabase secrets runs `node evals/cases.ts --out evals/cases-all.json`. The step `Isolate the replay` copies the folder after it, so the file is in `/opt/pr-agents`. Both review steps and both gate steps pass `--cases`.

- [ ] **Step 1:** Write the failing tests. `cases.test.ts`: `realCases maps a row`, `realCases leaves out Steward rows`. `replay.test.ts`: `a case with a PR number fetches its pull ref once for its repo`, `a case whose pull ref cannot be fetched gets an error that names the PR` (Review Focus 4). `gate.test.ts`: `a new real case that is not in master is only a note`. `workflows.test.ts`: `the eval workflow reads the cases before the replay and passes --cases to each step`.
- [ ] **Step 2:** Run `node --test evals/cases.test.ts evals/replay.test.ts evals/gate.test.ts packages/core/test/workflows.test.ts`. Expected: the new tests fail.
- [ ] **Step 3:** Implement. Run `npm test` and `npm run typecheck`. Expected: PASS. Check the YAML with `ruby -ryaml -e "YAML.load_file('.github/workflows/eval.yml')"`.
- [ ] **Step 4:** Commit: `feat: the replay runs the confirmed eval cases`.

### Task 7: The confirmation sync and bad Steward fixes

**Files:**
- Create: `evals/sync.ts`, `evals/fixtures/queue-scores.json`, `.github/workflows/failed-cases.yml`
- Modify: `evals/langfuse.ts`
- Test: `evals/sync.test.ts`, `packages/core/test/workflows.test.ts`

**Interfaces:**
- Consumes: `queueCases`, `queueId`, `QUEUE` (Task 2), `upsertItems`, `DATASET` from `evals/langfuse.ts`.
- Produces in `langfuse.ts`: `queueScores(queueId: string): Promise<{ traceId: string; value: "confirmed" | "rejected"; at: string }[]>`: all pages of `GET /api/public/v3/scores?queueId=<id>&name=failed_case&fields=details,subject,annotation`. Throws, because a lost read must fail the sync. `archiveItem(name: string, id: string): Promise<void>`: upsert the item with `status: "ARCHIVED"`.
- Produces in `sync.ts`:
  - `SyncStore`, with methods that throw: `cases(traceIds: string[])`, `decide(traceId, status)`, `saveEvalCase(row)`, `removeEvalCase(failedCaseId)`, `unqueued(limit: number)`, `markQueued`, `saveFailedCases`, `badStewardFixes(sinceDays: number)` (the rows of `steward_signals` with `kind` in `reverted` or `still_failing`).
  - `stewardCandidates(signals: SignalRow[]): Promise<FailedCaseRow[]>`: `source: "steward_fix"`, `agent: "steward"`, `key: "<commit_sha>:<kind>"`, `expected: { commitSha, kind }`, no SHAs of a PR, `title: "Steward commit <first 7 of the SHA>: <kind>"`.
  - `sync(deps): Promise<{ confirmed: number; rejected: number; queued: number }>`. Order: save the Steward candidates of the last 2 days; queue the unqueued rows (at most 50); read the queue scores; keep the latest score of each trace; for each trace whose row has another status, apply it. `confirmed`: set the row, save 1 `eval_cases` row for a Reviewer row (the case ID is `fc-<first 8 of the row ID>`), and upsert the dataset item. `rejected`: set the row, remove the `eval_cases` row, and archive the dataset item.
  - The CLI `node evals/sync.ts` exits 1 after an error and prints the 3 numbers.
- Produces `.github/workflows/failed-cases.yml`: `on: schedule: - cron: "17 3 * * *"` and `workflow_dispatch`. 1 job with `permissions: { contents: read }`, `timeout-minutes: 15`: checkout, setup-node 24, `npm ci --ignore-scripts`, then `node evals/sync.ts` with the Supabase and Langfuse secrets.

- [ ] **Step 1:** Capture the real answer of the score read. With `platform-ops`: write 1 test score `failed_case` = `confirmed` on a test trace in the queue, read it with the URL above, save the answer as `evals/fixtures/queue-scores.json` with the IDs replaced by fake ones, then delete the test score and the queue item. Note which field has the label (`stringValue` or `value`), and where the trace ID is (`subject.id`). Also check with 1 test item that `POST /api/public/dataset-items` accepts `status: "ARCHIVED"`, then remove the test item.
- [ ] **Step 2:** Write the failing tests in `sync.test.ts`, with a fake store and a fake Langfuse that read the fixture: `a confirmed score adds an eval case and a dataset item`, `a rejected score sets the row and adds nothing`, `a second sync of the same scores changes nothing`, `rejected after confirmed removes the eval case and archives the item` (Review Focus 3), `a Steward fix is confirmed without an eval case of the Reviewer`, `the sync queues a row that the close could not queue` (Review Focus 2), `a reverted Steward commit becomes a candidate once`. In `workflows.test.ts`: `the failed-cases workflow runs at night and by hand, with read access only`.
- [ ] **Step 3:** Run `node --test evals/sync.test.ts packages/core/test/workflows.test.ts`. Expected: the new tests fail.
- [ ] **Step 4:** Implement. Run `npm test` and `npm run typecheck`. Expected: PASS. Check the YAML with `ruby -ryaml`.
- [ ] **Step 5:** Commit: `feat: the nightly sync turns confirmed failed cases into eval cases`.

### Task 8: Missed bugs from fix PRs

**Files:**
- Create: `evals/fixes.ts`
- Modify: `evals/sync.ts`, `.github/workflows/failed-cases.yml`
- Test: `evals/fixes.test.ts`

**Interfaces:**
- Consumes: `cloneBare` (Task 6), `SyncStore.saveFailedCases` (Task 7).
- Produces in `fixes.ts` (`Git` is the type `(args: string[]) => string` of `packages/reviewer/src/local.ts`; export it there):
  - `isFixPr(pr: { title: string; headRef: string; labels: string[] }): boolean`: true when the title, a word of the branch name (split at `/`, `-` and `_`) or a label is `fix`, `fixes`, `fixed`, `bug`, `bugfix`, `hotfix` or `revert`, case-insensitive, or the title starts with `Revert "`.
  - `removedLines(git: Git, before: string, after: string): { path: string; line: number }[]`: the old-side lines that `git diff --unified=0 before after` removes or changes.
  - `fixCandidates(git: Git, fix: FixPr, reviewed: ReviewedPr[]): Promise<FailedCaseRow[]>`: for each removed line, `git blame --porcelain -L <line>,<line> <before> -- <path>` gives the commit and the original line. A line whose commit is the merge commit or 1 commit of a reviewed PR, merged at most 30 days before the fix PR, belongs to that PR. 1 candidate for each reviewed PR: `source: "missed_fix"`, `key: "fix:<fix PR number>"`, `pr` the reviewed PR, its base and head SHA, `expected: { bugs: [...at most 20 lines, description: "Changed by fix PR #<n>: <title>"], notBugs: [] }`, `evidence: { fixPr, title, url }`. `before` is the first parent of the merge commit of the fix PR. The types `FixPr` and `ReviewedPr` hold the fields of the GitHub API that the function needs.
  - The CLI step, run by `sync.ts` before the queue step: for each repo with a Reviewer run in `runs` in the last 30 days, list the PRs merged in the last 2 days with `GITHUB_TOKEN`, keep the fix PRs, read the reviewed PRs (those with Reviewer runs, merged in the 30 days before), clone the repo bare, and save the candidates. A repo that cannot be read gives a `::warning::` and the sync goes on.
- Produces in `failed-cases.yml`: the job gets `GITHUB_TOKEN: ${{ github.token }}`.
- shortcut: the line of a squash commit is used as the line of the PR head; when the base moved during the PR, the line can be off. The compare tolerance of 3 lines covers small moves.

- [ ] **Step 1:** Write the failing tests in `fixes.test.ts`. Build a small git repo in a temporary folder in the test: a reviewed commit that adds 3 lines, then a fix commit that changes 1 of them. Tests: `isFixPr finds fix words in the title, branch and labels`, `isFixPr ignores prefix, because it is no fix word`, `removedLines reads the old side of a diff`, `fixCandidates blames a changed line on the reviewed PR`, `fixCandidates ignores a reviewed PR older than 30 days`, `fixCandidates ignores a line from a PR without a review`.
- [ ] **Step 2:** Run `node --test evals/fixes.test.ts`. Expected: the new tests fail.
- [ ] **Step 3:** Implement. Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 4:** Commit: `feat: missed bugs from fix PRs become failed-case candidates`.

### Task 9: Documents

**Files:**
- Modify: `README.md`, `docs/epics.md`, `docs/PRD-opencode-pr-agents.md`, `docs/system-design.md`

- [ ] **Step 1:** README: a section "The failed-case loop": the 4 sources, who can give feedback that counts, the queue `pr-agents-failed-cases` and how a person confirms a case, the nightly workflow and how to start it by hand, and that a confirmed case runs in the next replay. Add the secrets of `failed-cases.yml` to the list of secrets.
- [ ] **Step 2:** `docs/epics.md`, PRD section "Feedback and evals" and system design section "Feedback and evals": the tables `failed_cases` and `eval_cases`, and the calls made in this plan that change the spec (the separate workflow, the fix PRs read from `pr-agents` until phase 3, public repos only).
- [ ] **Step 3:** Read each changed part once for short ID labels and long sentences.
- [ ] **Step 4:** Commit: `docs: the failed-case loop`.

### Task 10: Live proof

Do these steps yourself with the skill `platform-ops`. Stop before a merge to `master`: the owner approves it.

- [ ] **Step 1:** Push the branch and open the PR to `master`. Expected: `test` passes, and `eval` passes against the master baseline (the prompts changed in Task 4).
- [ ] **Step 2:** Point the Reviewer of the sandbox to the branch ("Test a branch of this repo" in `platform-ops`). Open a sandbox PR with a real bug, and wait for the review.
- [ ] **Step 3:** As the owner account, give 1 finding a 👎 and a reply that says why it is not a bug. Add 1 line comment on another line that names a bug that the Reviewer did not find. Check that `mergeable` is `true`, then close the PR without a fix.
- [ ] **Step 4:** Expected: 2 rows in `failed_cases` (`wrong_finding` and `missed_comment`) with a `queue_item_id`, and 2 traces `failed-case` in the queue `pr-agents-failed-cases`.
- [ ] **Step 5:** Start `failed-cases.yml` by hand on the branch with `gh workflow run`. Expected: `queued 0, confirmed 0, rejected 0`.
- [ ] **Step 6:** Ask the owner to set `confirmed` on 1 trace and `rejected` on the other in the Langfuse queue. Only a person does this click.
- [ ] **Step 7:** Start `failed-cases.yml` again. Expected: `confirmed 1, rejected 1`, 1 row in `eval_cases`, and 1 new item in the dataset `pr-agents-reviewer`.
- [ ] **Step 8:** Start `eval.yml` by hand on the branch. Expected: the replay has 11 cases, and the summary names the new case as "not in master".
- [ ] **Step 9:** Point the sandbox back to `run-agent.yml@master`. Add the runs to "Proven mechanics" in the README, and push.
- [ ] **Step 10:** Report the PR, the runs and the rows to the owner, and wait for the approval of the merge.
