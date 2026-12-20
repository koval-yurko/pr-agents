# Approvals complete, phase 4: approve and the approving review — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `@pr-agents approve` from a person with write access counts as their approval for the check. The Approvals App posts an approving review that is information only, and it dismisses that review when the verdict changes. A person's dismissal is kept as a signal in Supabase. At the end, the row "Approvals complete" in `docs/epics.md` is done.

**Architecture:**
- The Approvals state marker gets a short list of the head commits that Approvals saw, each with a time (`seen`). An approve comment binds to the newest head that Approvals saw before the comment. From there it is the same as a GitHub review with the state `APPROVED` on that commit: the MVP rules after a push apply (the same diff keeps it, `reuse` can keep it).
- `collect` reads the PR comments on each run. It turns each valid approve comment of a person with write access into a review-like entry, and merges it with the GitHub reviews by time. So the latest of the reviews and approve comments of a person counts. For the comment that started an `approve` run, `collect` also writes the reason when it does not count, and `publish` replies with it.
- The evaluator gives `approves: true` only on `success` when every rule that decides says `bot: approves`. `publish` posts or dismisses the approving review from that, and keeps the review ID and the run ID in the state.
- A dismissal by a person starts an Approvals run (the event `pull_request_review` `dismissed`). `collect` sees that the kept review is `DISMISSED`. `publish` sets `dismissed_at` on the decision row of the run that posted it, and posts no new review until the inputs change.

**Tech Stack:** TypeScript run directly by Node 24, `node:test`, zod 4, Octokit (`packages/core/src/github.ts`), Supabase REST (`packages/core/src/store.ts`), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-19-approvals-complete-design.md`, sections "`@pr-agents approve`", "The approving review", "Facts checked on 19 Dec 2026" (fact 3), "Config and data" (the column `dismissed_at`), "Phases" (phase 4) and "How we prove it" (the phase 4 rows).

## Global Constraints

- No new npm dependency. No Supabase migration: the column `approvals_decisions.dismissed_at` exists (`supabase/migrations/20261223000000_approvals_classifiers.sql`).
- No change in `evals/`. Phase 4 touches `packages/core/src/approvals.ts`, so the Eval runs the Approvals cases. It must not start the Reviewer gate (see the open idea about the Reviewer baseline of 11 of 11).
- Documents follow `CLAUDE.md`: no short ID labels; a reference to another part uses the section name. Prose uses short, plain sentences.
- Never print, commit or post a key. Do the live tests yourself with the skill `platform-ops`.
- An approve comment counts only when its whole body, trimmed, is `@pr-agents approve` (any case), it is not edited (`updated_at` equals `created_at`), its writer is not a bot, and its writer has write access now. A deleted comment is not in the list, so it does not count.
- The author of a PR is the account that opened it (`openedBy`). Their approve comment never counts.
- A later `CHANGES_REQUESTED` or `DISMISSED` review of the same person ends an approve comment, and a later approve comment ends a `CHANGES_REQUESTED` review. Compare the review `submitted_at` with the comment `created_at`.
- `seen` keeps at most 50 entries, oldest dropped first. An approve comment older than every entry binds to nothing and does not count.
- The approving review is posted only when all of these are true: the conclusion is `success`; the decision mode is `enforce` (the same test as the `mode` of `saveDecision`); `approves` is true; no changed file is protected (`ChangedFile.protected`); the PR is not a fork.
- The Approvals App never posts a second approving review while its kept review is live. A live review stays on a new head while the conditions stay true.
- New texts, exactly:
  - the reply to the author: "The author of a PR cannot approve it."
  - the reply to a stale approve: "This approval came before the newest push. Post `@pr-agents approve` again."
  - the reply to an approve comment with more text: "Write only `@pr-agents approve` in the comment, with no other text."
  - the body of the approving review: "Approvals approves this PR: <check title>. This review is information only. The required check `PR Agents Approvals` is the merge gate."
  - the dismissal message: "The check is now <conclusion>: <check title>." or, when the check is still `success`: "A rule that decides no longer says `bot: approves`."
- Rulings of this plan, where the spec is silent or loose:
  - **Binding.** The spec says a comment that came before Approvals saw the current head "does not count". This plan treats the comment as an approval of the older head, so the MVP rule "the same diff keeps the approval" also covers it. The stale reply is sent only when the comment does not count now. If this is wrong, the cost is 1 line in `collect`.
  - **Protected files.** The spec names a symlink, a submodule pointer and `.gitattributes`. This plan uses every protected file, which includes those 3. It is stricter, never weaker.
  - **Failed run and opt-out.** When a run fails, or the PR opts out of Approvals, the check stops being `success`, so the live review is dismissed there too.
  - **After a person's dismissal.** "A new commit, a new approval, a new result or a rerun" is a key made from the head SHA, the approvals, the time of each classifier result read and the time of the Reviewer result. A new review is posted only when the key differs from the kept key, or on `@pr-agents rerun approvals`.

## Review Focus

- **A person approves, then pushes a commit that changes the diff.** The approve comment stops counting, as a GitHub review does. A test in Task 2 pins it.
- **A push and an approve comment at nearly the same time.** The push run is queued first, so the comment run sees the new head. When `collect` sees a head for the first time, its time is now, after the comment, so the comment binds to the old head. A test in Task 2 pins it.
- **The approving review and a person who dismisses it.** The next run must not post a new review at once. A test in Task 4 pins it.
- **The approving review and a later `failure`, including a failed run.** It must be dismissed, with the reason. Tests in Task 4 pin both.
- **An approve comment edited from another text.** It must not count. A test in Task 2 pins it.

---

### Task 1: State, GitHub reads and writes, and the store

**Files:**
- Modify: `packages/core/src/approvals.ts` (state type and schema, input schema)
- Modify: `packages/core/src/github.ts` (`reviews`, new `issueComments`, `approveReview`, `dismissReview`)
- Modify: `packages/core/src/store.ts` (new `markDismissed`)
- Test: `packages/core/test/state.test.ts` or `packages/approvals/test/collect.test.ts` (state carry), `packages/core/test/github.test.ts`, `packages/core/test/store.test.ts`

**Interfaces:**
- Produces, in `ApprovalsState`:
  - `seen: { sha: string; at: string }[]`, schema `.default([])`, at most 50.
  - `review: { id: number | null; runId: string; heldKey: string | null } | null`, schema `.default(null)`. `id` is the live approving review; `heldKey` is set only after a person dismissed it.
- Produces, in `approvalsInputSchema`:
  - `approve: z.strictObject({ by: z.string(), error: z.string().nullable() }).nullable()` (the approve comment of this run).
  - `reviewDismissed: z.boolean()` (the kept review is `DISMISSED` on GitHub).
- Produces, in `github.ts`:
  - `reviews(pr)` returns also `id: number` and `submittedAt: string` (`submitted_at`, or `""`).
  - `issueComments(pr: number): Promise<{ id: number; nodeId: string; login: string; isBot: boolean; body: string; createdAt: string; updatedAt: string }[]>`, all pages, oldest first.
  - `approveReview(pr: number, headSha: string, body: string): Promise<number>`: `pulls.createReview` with `event: "APPROVE"` and `commit_id`; returns the review ID.
  - `dismissReview(pr: number, reviewId: number, message: string): Promise<void>`: `pulls.dismissReview`.
- Produces, in `store.ts`: `markDismissed(runId: string, at: string): Promise<boolean>`. It sets `dismissed_at` on the row of `run_id` only when it is null. false: no row, already set, or not saved.
- `carryState` keeps working for a state of before phase 4 (no `seen`, no `review`).

- [ ] **Step 1: Write the failing tests**
  - `carryState` of an old marker without `seen` and `review` gives `seen: []` and `review: null`.
  - `issueComments` maps the fields: `user.type === "Bot"` gives `isBot: true`; `node_id` gives `nodeId`.
  - `reviews` gives `id` and `submittedAt`.
  - `approveReview` sends `event: "APPROVE"`, `commit_id: headSha`, and returns `data.id`.
  - `markDismissed` updates with `.eq("run_id", runId).is("dismissed_at", null)` and gives false without Supabase.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test packages/core/test/github.test.ts packages/core/test/store.test.ts packages/core/test/state.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the fields, the 3 GitHub calls and `markDismissed`. Add the new calls to the `GitHub` and `Store` types and to every fake in `packages/core/test/samples.ts` and `packages/approvals/test/samples.ts`.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): state and GitHub calls for approve and the approving review`.

### Task 2: `collect` reads approve comments and the kept review

**Files:**
- Modify: `packages/approvals/src/collect.ts`
- Test: `packages/approvals/test/collect.test.ts`

**Interfaces:**
- Consumes: Task 1 (`issueComments`, `reviews` with `id` and `submittedAt`, `state.seen`, `state.review`, `input.approve`, `input.reviewDismissed`).
- Produces: `input.eval.approvals` holds the approvals from comments too, with the fingerprint of the head that each comment binds to. `input.approve` is set only on a run with `context.command?.name === "approve"`.

- [ ] **Step 1: Write the failing tests** (names and assertions):
  - `collect appends the head it sees for the first time to seen, with the time now`; a head that is already the last entry adds nothing; 51 entries keep the newest 50.
  - `an approve comment of a writer after the head was seen counts as an approval of the head`: `approvals` has `{ by, fingerprint: headPrint }`.
  - `an approve comment from before the head was seen binds to the older head`: with the same diff it counts for the head; with another diff its fingerprint is the older diff's, so it does not fill a seat for the head.
  - `an edited approve comment does not count`, `an approve comment with more text does not count`, `a bot approve comment does not count`, `an approve comment of a person without write access does not count`.
  - `the latest of a review and an approve comment counts`: comment after `CHANGES_REQUESTED` gives an approval and no `changesRequested`; `CHANGES_REQUESTED` after the comment gives `changesRequested: [by]`.
  - `the approve comment of the opener does not count`, and on an approve run `input.approve` is `{ by, error: "The author of a PR cannot approve it." }`.
  - On an approve run whose comment does not count for the head: `error` is the stale text. With more text: `error` is the "Write only" text. A valid one: `error: null`. The comment of the run is found by `nodeId === context.commentId`.
  - `reviewDismissed is true when the kept review is DISMISSED`, false when it is `APPROVED` or not there, and false when `state.review.id` is null.
- [ ] **Step 2: Run** `node --test packages/approvals/test/collect.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Read `gh.issueComments(number)` in the existing `Promise.all`. Add `seen` after `carryState`, with `pr.headSha` and `new Date()`. Build the comment entries as `{ state: "APPROVED", commitId: <bound sha>, at: createdAt }` and the review entries with `at: submittedAt`; pick the latest entry of each account by `at` (today the order of the list decides). Add the commenters to `people`, so their permission is read. The existing loop over `writers` then computes the fingerprint of each bound commit with `gh.compareFiles`. Keep the existing rule that `DECIDES` reviews of bots never count.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): @pr-agents approve counts as the approval of the commenter`.

### Task 3: The evaluator says when the rules approve, and the handler takes `approve`

**Files:**
- Modify: `packages/approvals/src/evaluate.ts` (`Outcome.approves`)
- Modify: `packages/core/src/approvals-publish.ts` (only the `outcome()` helper default)
- Modify: `packages/approvals/src/handler.ts` (`"command:approve": classify`)
- Modify: `packages/core/src/commands.ts` (help text of `approve`: "approve this PR for the Approvals check")
- Test: `packages/approvals/test/evaluate.test.ts`, `packages/core/test/jobs.test.ts` or `handlers.test.ts`, `packages/core/test/commands.test.ts`

**Interfaces:**
- Produces: `Outcome.approves: boolean`. It is true only on the `success` return, when the rules that decide (`applied`) are 1 or more and each verdict has `bot: "approves"`. Every other return gives false.
- Produces: `approvalsHandlers["command:approve"]` is the `classify` handler, so `prepare` no longer replies "not available yet".

- [ ] **Step 1: Write the failing tests**
  - `approves is true when every deciding rule says bot: approves and the check passes`.
  - `approves is false when 1 deciding rule says comments`, `false on failure`, `false on neutral` (no rule covers the files), and `false when an override changes the verdict to comments`.
  - `prepare starts an Approvals run for @pr-agents approve` (no "not available yet" comment).
- [ ] **Step 2: Run** the 3 test files. Expected: FAIL.
- [ ] **Step 3: Implement** the field, the handler line and the help text.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): the evaluator tells when the rules approve; approve has a handler`.

### Task 4: `publish` replies to approve, posts and dismisses the approving review, and keeps the signal

**Files:**
- Modify: `packages/core/src/approvals-publish.ts`
- Test: `packages/core/test/approvals-publish.test.ts`

**Interfaces:**
- Consumes: Task 1 (`approveReview`, `dismissReview`, `markDismissed`, `state.review`, `input.approve`, `input.reviewDismissed`), Task 3 (`Outcome.approves`).
- Produces: `ApprovalsPublishGitHub` adds `"approveReview" | "dismissReview"`; the `store` parameter becomes `Pick<Store, "saveDecision" | "markDismissed">`. Update `packages/core/src/jobs/publish.ts` if it narrows the type.

- [ ] **Step 1: Write the failing tests**
  - `an approve run replies with the error of collect after the check`, and `a valid approve run posts no reply`.
  - `posts an approving review when the check passes in enforce mode and every rule approves`: `approveReview` gets the head SHA and the exact body; the new check text keeps `review: { id, runId: context.runId, heldKey: null }`.
  - `posts no approving review` in each case: observe mode, a protected file, a fork PR, `approves` false, a live review already kept.
  - `dismisses the live review when the check fails`, with "The check is now failure: <title>."; `when a rule stops approving and the check still passes`, with the second message; the state then has `review: null`.
  - `dismisses the live review when the run fails` (the catch path) and `when the PR opts out`. A failed dismissal is a log line, not a thrown error, and the check is still written.
  - `a person's dismissal sets dismissed_at and posts no new review on the same inputs`: with `reviewDismissed: true`, `markDismissed(runId of the kept review, now)` is called, and the state has `review: { id: null, runId, heldKey: <key> }`. A later run with the same key posts nothing; a run with a new head, a new approval or `rerun approvals` posts again.
- [ ] **Step 2: Run** `node --test packages/core/test/approvals-publish.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** in `decide`, after `gh.checkRun` and the replies, and before `saveDecision`:
  - `reviewKey(headSha, input.eval.approvals, read, input.eval.reviewer.at): string` (a JSON string of these, with the classifier entries sorted by key).
  - When `input.reviewDismissed`: call `i.store.markDismissed`, then set `state.review = { id: null, runId: <kept runId>, heldKey: reviewKey(...) }`.
  - Then `want = o.conclusion === "success" && mode === "enforce" && o.approves && !input.eval.files.some((f) => f.protected) && !pr.isFork`.
  - `want` and no live review, and (`heldKey` is null, or differs from the key, or the command is `rerun approvals`): `approveReview`, then keep `{ id, runId: context.runId, heldKey: null }`.
  - Not `want` and a live review: `dismissReview` with the message, then `state.review = null`.
  - The review state must reach the check text. Write the check after this step, or write it again; keep the rule "the check is written before the replies".
  - Each GitHub call of this step is inside its own `try`: a failure adds a note and the run goes on.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): the approving review, its dismissal and the dismissal signal`.

### Task 5: Documents

**Files:**
- Modify: `README.md` (section of Approvals, "Commands", "Approvals", the verdict line, the opening paragraph)
- Modify: `docs/system-design.md` only if it still says that Approvals posts no review or that `approve` is not available

- [ ] **Step 1: Change the README:**
  - The opening paragraph of Approvals: it posts an approving review that is information only; it still never pushes, merges or edits a file.
  - "Commands": `approve` counts as the approval of the commenter, with the rules of Global Constraints (whole body, no edit, write access, not the author, bound to the head seen before the comment, the 3 reply texts).
  - The paragraph "Approvals": an approval is the latest review with the state `APPROVED` or approve comment of a person with write access.
  - The verdict line: `approves` now also asks for the approving review; describe when it is posted, dismissed and not posted again, and the column `dismissed_at`.
- [ ] **Step 2: Check** `grep -n "not available yet\|posts no approving review\|same effect" README.md docs/*.md` finds no line about `approve` or `approves`.
- [ ] **Step 3: Run** `npm test` (the README is read by some tests). Expected: PASS.
- [ ] **Step 4: Commit** `docs(approvals): approve and the approving review`.

### Task 6: PR, live tests, proof rows and the epics row (the controller does this, not a subagent)

- [ ] **Step 1:** Push the branch `approvals-complete-phase-4` and open the PR. Wait for `test` and `eval` (expected: the Approvals gate runs and passes, the Reviewer and Steward gates do not run).
- [ ] **Step 2: Set-up sandbox PR.** On the sandbox `main`: point the `approvals` job to `run-agent.yml@approvals-complete-phase-4`, and add 2 test rules to `.pr-agents/approvals.yml`: `docs/**` with `bot: approves` and 0 seats, and the files of the Dependabot PR (`package.json`, `package-lock.json`) with 1 seat from `humans`. Read the current policy first and keep its other rules. Merge it with `gh pr merge --squash`.
- [ ] **Step 3: Approve.** Use Dependabot PR 99 or 100; check first with `gh api .../reviews` that `koval-yurko` has no live approval on it. Expect the check `failure` "Waiting on human review from any person (0/1)". Comment `@pr-agents approve`. Expect the check `success` "Approved: 1 of 1 seats filled". Then comment `@pr-agents approve` on a test PR that `koval-yurko` opened, and expect the reply "The author of a PR cannot approve it."
- [ ] **Step 4: The approving review.** Open a test PR that changes only `docs/phase4.md`. Expect the check `success` and an approving review of the Approvals App. Push a file that no rule covers. Expect the check `failure` and the review `DISMISSED` with "The check is now failure: …". Remove the file again; expect a new approving review. Dismiss it as `koval-yurko` with `gh api -X PUT repos/koval-yurko/pr-agents-sandbox/pulls/<n>/reviews/<id>/dismissals`. Expect no new review, and `dismissed_at` set on the decision row (query `approvals_decisions` with `run_id` of the run that posted it).
- [ ] **Step 5: Revert** the sandbox with 1 PR: remove the 2 test rules and move the pointer back to `@master`. One step is enough here, because the rules use no fact that only the branch knows. Close the test PRs and delete their branches. Leave the Dependabot PRs open.
- [ ] **Step 6: Proof rows.** Add the rows to README "Proven mechanics", with the run links, and change the count sentence. Set the row "Approvals complete" in `docs/epics.md` to done, with a pointer to the Approvals rows of README "Proven mechanics". Commit, push, update the PR description, and wait for `test` and `eval`.
