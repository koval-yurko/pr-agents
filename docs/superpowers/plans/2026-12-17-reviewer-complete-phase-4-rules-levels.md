# Reviewer complete, phase 4: rules and levels. Implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A repo can choose a review level. `REVIEW.md` can include other files. Rules that lower the review apply only on a protected default branch. Mistakes that people showed again and again become learned rules, which the Steward App proposes as PRs to `REVIEW.md`.

**Architecture:** The level is a config key that `loadConfig` turns into models, and that `find` and `readDiff` read. `readRules` inlines the includes. `collectReview` asks GitHub if the default branch is protected, and `rank` reads that answer. The nightly sync of the failed cases (`evals/sync.ts`, which has the model key) writes candidate rules into a new table `candidate_rules`. The nightly run of the `steward` job reads that table in `prepare`, without a model, and opens or removes 1 learned-rule PR. Review runs record which learned rules matched a finding, so a rule without a match in 90 days gets a removal PR.

**Tech Stack:** TypeScript on Node 24 (no build step), `node --test`, zod, `@octokit/rest`, `@supabase/supabase-js`, OpenCode, GitHub Actions, Supabase migrations.

**Spec:** `docs/superpowers/specs/2026-12-17-reviewer-complete-design.md`, section "Phase 4: rules and levels", and the section "Data". Read them before each task.

## Global Constraints

- Config key `reviewer.level`, values exact: `quick`, `standard`, `deep`. Default `standard`.
- Level models, exact:
  - `quick`: `reviewer.find` = `claude-haiku-5-5`, `reviewer.verify` = `claude-sonnet-5-5`, `reviewer.rank` = `claude-haiku-5-5`.
  - `standard`: the models of the config, no change.
  - `deep`: `reviewer.find` = `claude-opus-5-5`, `reviewer.verify` = `claude-fable-5-2`, `reviewer.rank` = `claude-sonnet-5-5`.
- A model that `.pr-agents/config.yml` or `PR_AGENTS_CONFIG` sets for a stage wins over the level.
- Lenses: `quick` has the `logic` and `security` lenses only, and no rules lens and no "Always check" lenses. `standard` is as now (at most 5 "Always check" lenses). `deep` has at most 8 "Always check" lenses.
- Diff context: `-U3` for `quick` and `standard`, `-U6` for `deep`.
- `runs.level` gets the level of each Reviewer run. The column exists already (`20261213000000_runs.sql`). Other agents write `null`.
- The score gate (`evals/replay.ts`) always runs `standard`.
- Include line, exact form: a line of the root `REVIEW.md` that holds only `@<path>`. `<path>` is a root-level file, or `.claude/skills/<name>/SKILL.md`. Only 1 level.
- Include limits: at most 8 included files, and at most 150 KB for the rule files and the included files together. The rule files alone keep their limit of 100 KB.
- The note for an unprotected branch, exact: "REVIEW.md rules that skip findings or limit nits were not applied, because the default branch is not protected."
- Candidate kinds: `skip` (from a disputed finding) and `always_check` (from a missed bug).
- A candidate opens a PR at support from 3 different PRs. At most 1 open learned-rule PR for each repo. A removal PR after 90 days without a match.
- The marker of a learned rule, exact: `<!-- pr-agents-rule:<id> -->` at the end of its list line. `<id>` is the first 8 characters of the candidate UUID.
- Headings, exact: `## Learned rules` for a `skip` rule. An `always_check` rule goes under the first heading that contains "Always check", or under a new `## Always check` heading.
- The branch of a learned-rule PR: `pr-agents/learned-rule-<id>`.
- Do not change `evals/cases.json` or the sandbox branches `eval/*`.
- No new npm dependency. 1 new migration: `supabase/migrations/20261219000000_candidate_rules.sql`.
- Root `REVIEW.md` is already a protected file in Approvals (`packages/approvals/src/collect.ts`, `PROTECTED`). No change there.
- Write texts, comments and docs in the style of the repo: short, plain sentences. No short ID labels in documents (`CLAUDE.md`).
- Never print, commit or post a key. Use the skill `platform-ops` for the migration, the secrets and the live tests.

## Calls made in this plan (not in the spec)

The spec leaves these to the builder, or this plan changes them. The owner can correct each one before the work starts.

1. **The candidate step runs in the nightly sync of the failed cases, not in the nightly run of each target repo.** The prepare job of a target repo has no model key, and an agent job needs a PR. `evals/sync.ts` already runs each night, reads all `failed_cases` rows and knows which are confirmed. The workflow `failed-cases.yml` gets the secret `MODEL_API_KEY`, which the repo already has for the score gate. The Steward key stays in the `steward` job, as the spec wants.
2. **The inputs of the candidate step.** A `wrong_finding` row with at least 1 trusted reply in `evidence.replies`, and a status that is not `rejected`. A `missed_comment` or `missed_fix` row with the status `confirmed`. The kind comes from the source, in code: `wrong_finding` gives `skip`, a missed bug gives `always_check`. At most 20 failed cases each night.
3. **The support of a candidate** is a jsonb list of `{ failedCaseId, pr, url }`. A failed case that is in the support of any candidate of its repo is done. The count is the number of different PRs in the list.
4. **The status of a candidate:** `collecting`, `proposed` (add PR open), `active` (add PR merged), `rejected` (add PR closed without merge), `removing` (removal PR open), `removed` (removal PR merged). A closed removal PR sets the rule back to `active` and counts as a match on that day, because a person kept the rule. A partial unique index allows only 1 row with `proposed` or `removing` for each repo.
5. **The Steward nightly handler runs in `prepare`,** like the nightly judge of the Reviewer. It needs no model and no agent job. It does not run when `steward.mode` is `off`. The second token of `prepare` (today only for the conflict dispatch) also gets `pull-requests: write` for this.
6. **A match of a learned rule.** Each learned `always_check` rule gets its own lens, named `learned-<id>`, before the other checks. A learned lens that returns at least 1 candidate is a match. The rank step can name the rule of a drop in a new optional field `rule`. Code accepts only the IDs that are in the trusted rules input. The review result gets `matchedRules`, and `publish` sets `candidate_rules.last_matched_at`.
7. **A missing include** stays in the text as a plain line, and the check names it: "Included files that were not found: <paths>".
8. **Local mode and the replay treat the rules as protected.** The rules come from the base commit that the user chose, and the gate must keep its old results.
9. **The live proof of learned rules** writes 3 test rows into `failed_cases` (status `confirmed`, `queue_item_id` = `live-test`, so the sync does not queue them in Langfuse). It runs the sync locally, then the sandbox nightly run. After the test it closes the PR and sets the test rows to `rejected`, because the service role cannot delete them.

## Review Focus

1. **A repo config that sets a model and a level.** `models: { reviewer.find: { model: claude-sonnet-5-5 } }` with `level: quick`. Expected: find uses Sonnet, verify and rank use the `quick` models. Task 4 has the test "a set model wins over the level".
2. **An include that points out of the allowed paths** (`@../x.md`, `@docs/a.md`, `@.claude/skills/a/b/SKILL.md`, `@/etc/passwd`). Expected: the line stays as plain text, no file is read. Task 3 has the test "an include outside the allowed paths is plain text".
3. **GitHub does not answer the protection calls** (404 for a repo without rules, 403, a network error). Expected: a 404 of the rules call means no ruleset; another error means not protected, and the run goes on. Task 1 has the test "a failed protection call means not protected".
4. **A learned-rule PR that a person closed or merged by hand, or a `REVIEW.md` without the marker.** Expected: the status follows the PR, and a removal with no marker line sets `removed` without a PR. Task 8 has the tests "a closed add PR rejects the candidate" and "a removal without the marker sets removed".
5. **A model answer of the candidate step with a bad match ID** (an ID of another repo or of the other kind). Expected: code makes a new candidate. Task 6 has the test "a match ID that is not a candidate of the same repo and kind makes a new candidate".

---

### Task 1: The protection check

**Files:**
- Modify: `packages/core/src/github.ts`
- Test: `packages/core/test/github.test.ts`

**Interfaces:**
- Produces: `GitHub.defaultBranchProtected(): Promise<boolean>`.

- [ ] **Step 1: Check both calls on the sandbox with the Reviewer App token.** The user token already gives: `GET /repos/koval-yurko/pr-agents-sandbox/rules/branches/main` has the types `pull_request`, `required_status_checks`, `non_fast_forward`, `deletion`, and `GET .../branches/main` has `protected: true`. Task 9 confirms the same with the App token in the run log. Note the facts in the report.
- [ ] **Step 2: Write the failing tests** with the fake fetch of `github.test.ts`: "a pull_request rule means protected", "protected: true without rules means protected", "no rule and protected: false means not protected", "a failed protection call means not protected" (403 and a thrown error). A 404 of the rules call is read as no rules.
- [ ] **Step 3: Run `node --test packages/core/test/github.test.ts`.** Expected: FAIL, `defaultBranchProtected` is not a function.
- [ ] **Step 4: Implement `defaultBranchProtected`.** Read `default_branch` from `repos.get`. Then `GET /repos/{owner}/{repo}/rules/branches/{branch}`; a rule of the type `pull_request` gives `true`. Else `repos.getBranch` gives `protected`. Catch each error and return `false`, with a `::warning::` line.
- [ ] **Step 5: Run the test file again.** Expected: PASS.
- [ ] **Step 6: Commit** `feat: read whether the default branch is protected`.

### Task 2: Protected rules

**Files:**
- Modify: `packages/core/src/findings.ts` (`reviewInputSchema`)
- Modify: `packages/reviewer/src/collect.ts`, `packages/reviewer/src/rank.ts`, `packages/reviewer/src/local.ts`
- Test: `packages/reviewer/test/rank.test.ts`, `packages/reviewer/test/collect.test.ts`, `packages/reviewer/test/local.test.ts`

**Interfaces:**
- Consumes: `GitHub.defaultBranchProtected()` from Task 1.
- Produces: `ReviewInput.rulesProtected: boolean` (default `true` in the schema, so old artifacts parse).

- [ ] **Step 1: Write the failing tests.** `rank.test.ts`: "an unprotected branch ignores drop and nitLimit and adds the note" (a `REVIEW.md`, `rulesProtected: false`, an answer with 1 drop and `nitLimit: 0`; expect all findings posted, `DEFAULT_NITS` used, and the exact note from the Global Constraints). "A protected branch applies drop" stays as the existing tests. `collect.test.ts`: "collectReview sets rulesProtected from GitHub". `local.test.ts`: "local mode treats the rules as protected".
- [ ] **Step 2: Run the 3 test files.** Expected: FAIL.
- [ ] **Step 3: Implement.** `collectReview` adds `rulesProtected: await gh.defaultBranchProtected()`. `rank` applies `drop` and `nitLimit` only when `hasReviewMd && s.input.rulesProtected`; when `hasReviewMd` and not protected, it adds the note once. `reviewLocal` sets `rulesProtected: true`.
- [ ] **Step 4: Run the 3 test files, then `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: REVIEW.md rules that lower the review need a protected branch`.

### Task 3: Includes

**Files:**
- Modify: `packages/reviewer/src/rules.ts` (`readRules`), `packages/core/src/findings.ts`, `packages/reviewer/src/handler.ts`
- Test: `packages/reviewer/test/rules.test.ts`, `packages/reviewer/test/handler.test.ts`

**Interfaces:**
- Produces: `ReviewInput.includesMissing: string[]` (default `[]`). `readRules` returns it too. `localRules` keeps its type, because it calls `readRules`.

- [ ] **Step 1: Write the failing tests** in `rules.test.ts`:
  - "an include line inlines the file": root `REVIEW.md` `"a\n@STYLE.md\nb"` gives a rule text with the text of `STYLE.md` in place of the line.
  - "a skill include works": `@.claude/skills/api/SKILL.md`.
  - "an include outside the allowed paths is plain text": `@../x.md`, `@docs/a.md`, `@.claude/skills/a/b/SKILL.md`, `@/etc/passwd`, and `text @STYLE.md` (not alone on the line).
  - "an include in an included file is plain text".
  - "the 9th include is left out": 9 include lines; the 9th path is in `rulesLeftOut`, and its line stays.
  - "includes count in the 150 KB limit": the rule files have 90 KB, an include has 70 KB; the include is in `rulesLeftOut`.
  - "an included file changes reviewMdHash".
  - "a missing include is named": the path is in `includesMissing`, and the line stays.
  - "only the root REVIEW.md has includes": `src/REVIEW.md` with `@STYLE.md` stays as it is.
- [ ] **Step 2: Run `node --test packages/reviewer/test/rules.test.ts`.** Expected: FAIL.
- [ ] **Step 3: Implement in `readRules`.** After the rule files are read, take the root `REVIEW.md` text and replace each matching line with the file text from `gh.defaultBranchFile`. Path pattern: `^[^/]+$` (not `.` or `..`) or `^\.claude/skills/[^/]+/SKILL\.md$`. Count the bytes of the rule files and the included files against `MAX_TOTAL_BYTES = 150 * 1024`. The hash runs on the text after the includes.
- [ ] **Step 4: Add the note** in `runReview`, next to the note of `rulesLeftOut`: "Included files that were not found: <paths joined with ", ">." A handler test checks it.
- [ ] **Step 5: Run the test files, `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 6: Commit** `feat: @file includes in the root REVIEW.md`.

### Task 4: Review levels

**Files:**
- Modify: `packages/core/src/config.ts`, `packages/core/src/store.ts` (`runStart`)
- Modify: `packages/reviewer/src/find.ts` (`lenses`, `find`), `packages/reviewer/src/diff.ts` (`readDiff`), `packages/reviewer/src/handler.ts`, `packages/reviewer/src/local.ts`
- Test: `packages/core/test/config.test.ts`, `packages/core/test/store.test.ts`, `packages/reviewer/test/find.test.ts`, `packages/reviewer/test/diff.test.ts`, `packages/reviewer/test/local.test.ts`

**Interfaces:**
- Produces:
  - `export const LEVELS = ["quick", "standard", "deep"] as const; export type Level = (typeof LEVELS)[number]` in `config.ts`.
  - `Config.reviewer.level: Level`.
  - `lenses(rules: ReviewInput["rules"], level: Level): Lens[]`.
  - `readDiff(dir, pr, state, contextLines = 3)`.
  - `reviewLocal(opts & { level?: Level })`, `localContext(opts & { level?: Level })`. The CLI of `local.ts` takes `--level <quick|standard|deep>`.

- [ ] **Step 1: Write the failing tests.**
  - `config.test.ts`: "the default level is standard", "level quick sets the 3 reviewer models" (exact models from the Global Constraints), "level deep sets the 3 reviewer models", "a set model wins over the level" (a model in the file or in the variable), "standard keeps the configured models", "a bad level is a warning and keeps standard" (the way a bad value works today).
  - `store.test.ts`: "a reviewer run writes its level", "a steward run writes level null".
  - `find.test.ts`: "quick has only logic and security", "standard keeps 5 always-check lenses at most", "deep has 8 always-check lenses at most" (10 checks: 7 own lenses and 1 grouped lens).
  - `diff.test.ts`: "readDiff with 6 context lines shows more context".
  - `local.test.ts`: "--level deep sets the deep models in the context".
- [ ] **Step 2: Run the test files.** Expected: FAIL.
- [ ] **Step 3: Implement.** `loadConfig` remembers which reviewer stages the file and the variable set. After the merge, it copies the level models into the other reviewer stages. `runStart` sets `level` for the Reviewer from `c.config.reviewer.level`. `find` passes `s.context.config.reviewer.level` to `lenses`. `runReview` passes `6` to `readDiff` for `deep`. `localContext` passes the level as the variable YAML `reviewer: { level: <level> }` to `loadConfig`. `evals/replay.ts` passes no level.
- [ ] **Step 4: Run the test files, `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: review levels quick, standard and deep`.

### Task 5: The table `candidate_rules` and the store

**Files:**
- Create: `supabase/migrations/20261219000000_candidate_rules.sql`
- Modify: `packages/core/src/store.ts`
- Test: `packages/core/test/store.test.ts`

**Interfaces:**
- Produces, in `store.ts`:
  - `type CandidateStatus = "collecting" | "proposed" | "active" | "rejected" | "removing" | "removed"`.
  - `interface CandidateRule { id: string; repo: string; kind: "skip" | "always_check"; text: string; support: { failedCaseId: string; pr: number; url: string }[]; status: CandidateStatus; pr: number | null; active_at: string | null; last_matched_at: string | null; created_at: string }`.
  - `Store.candidateRules(repo: string): Promise<CandidateRule[] | null>` (`null` when Supabase does not answer).
  - `Store.updateCandidateRule(id: string, patch: Partial<Pick<CandidateRule, "status" | "pr" | "active_at" | "last_matched_at">>): Promise<boolean>`.
  - `Store.matchRules(repo: string, shortIds: string[], at: Date): Promise<boolean>`: sets `last_matched_at` of the `active` rows whose ID starts with a short ID.
  - `supportCount(c: Pick<CandidateRule, "support">): number`: the number of different PRs.

- [ ] **Step 1: Write the migration.** Columns as in `CandidateRule`, plus `updated_at timestamptz`. `kind` and `status` with `check` lists. `support jsonb not null default '[]'`. A partial unique index on `(repo)` where `status in ('proposed', 'removing')`. Row-level security on, no policies, `revoke all ... from anon, authenticated`, `grant select, insert, update ... to service_role`, as in `20261218000000_failed_cases.sql`.
- [ ] **Step 2: Write the failing store tests** with the fake client of `store.test.ts`: "candidateRules returns null when Supabase fails", "matchRules updates only active rows of the repo", "supportCount counts different PRs" (support with PRs 4, 4 and 7 gives 2).
- [ ] **Step 3: Run `node --test packages/core/test/store.test.ts`.** Expected: FAIL.
- [ ] **Step 4: Implement the store methods** in the style of the other methods: a Supabase error gives a `##[warning]Supabase` line and `null` or `false`.
- [ ] **Step 5: Run the test file, `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 6: Run the migration** with the skill `platform-ops` ("Run a migration"). The dry run must list only `20261219000000_candidate_rules.sql`. This migration deletes no data.
- [ ] **Step 7: Commit** `feat: the table candidate_rules`.

### Task 6: The candidate step in the nightly sync

**Files:**
- Create: `evals/learn.ts`
- Modify: `evals/sync.ts` (`SyncStore`, the main function), `.github/workflows/failed-cases.yml`
- Test: `evals/learn.test.ts` (or the test folder that `evals/sync.ts` tests use)

**Interfaces:**
- Consumes: `CandidateRule`, `supportCount` from Task 5.
- Produces:
  - `SyncStore.learnInputs(limit: number): Promise<FailedCase[]>`: the inputs of call 2, without the rows that are already in some support.
  - `SyncStore.candidateRules(repo: string): Promise<CandidateRule[]>`, `SyncStore.addCandidateRule(row: Pick<CandidateRule, "repo" | "kind" | "text" | "support">): Promise<void>` (status `collecting`) and `SyncStore.setSupport(id: string, support: CandidateRule["support"]): Promise<void>`. These throw, like the other `SyncStore` methods.
  - `type Ask = (prompt: string) => Promise<unknown>` and `learnRules(input: { store: SyncStore; ask: Ask; limit?: number }): Promise<{ added: number; supported: number }>`.

- [ ] **Step 1: Write the failing tests** in `evals/learn.test.ts` with a fake store and a fake `ask`:
  - "a disputed finding makes a skip candidate", "a confirmed missed bug makes an always_check candidate".
  - "a match adds support and makes no new candidate".
  - "a match ID that is not a candidate of the same repo and kind makes a new candidate".
  - "a second support from the same PR does not count twice" (`supportCount` stays 1).
  - "a rejected missed bug and a dispute without a reply are not inputs".
  - "an answer that does not parse skips the case, and the next night tries again".
- [ ] **Step 2: Run the test.** Expected: FAIL.
- [ ] **Step 3: Implement `learnRules`.** For each input, `ask` gets the failed case (title, path, finding or comment, replies or reason) and the candidates of the same repo and kind (short ID, text, status). The answer schema: `{ rule: string (10 to 200 characters), match: string | null }`. A valid match adds `{ failedCaseId, pr, url: https://github.com/<repo>/pull/<pr> }` to that candidate. Else a new `collecting` candidate with this 1 support. The prompt tells the model to write "Do not report X in Y" for `skip` and "Always check Z" for `always_check`, and to keep secrets and names out.
- [ ] **Step 4: Connect it in `evals/sync.ts`** after the existing steps. The live `ask` starts OpenCode as `reviewLocal` does and asks with `askJson` of `packages/reviewer/src/ask.ts`, model `loadConfig(null, null).config.models.judge`. Without `MODEL_API_KEY` the sync logs "The candidate step needs MODEL_API_KEY" and skips it. Print `learned: added <n>, supported <n>`.
- [ ] **Step 5: Change `failed-cases.yml`:** the setup step of `eval.yml` (`npm ci --ignore-scripts --no-audit --no-fund && npm run setup:opencode`), and `MODEL_API_KEY: ${{ secrets.MODEL_API_KEY }}`. `timeout-minutes` of the job goes to 30.
- [ ] **Step 6: Run the test, `npm test` and `npm run typecheck`.** Check the YAML with `ruby -ryaml -e "YAML.load_file('.github/workflows/failed-cases.yml')"`. Expected: PASS.
- [ ] **Step 7: Commit** `feat: the nightly sync writes candidate rules`.

### Task 7: Matches of learned rules in review runs

**Files:**
- Modify: `packages/reviewer/src/rules.ts` (`learnedId`), `packages/reviewer/src/find.ts`, `packages/reviewer/src/rank.ts`, `packages/reviewer/src/handler.ts`, `packages/core/src/findings.ts` (`reviewResultSchema`), `packages/core/src/jobs/publish.ts`
- Test: `packages/reviewer/test/find.test.ts`, `packages/reviewer/test/rank.test.ts`, `packages/core/test/review-publish.test.ts` (or the publish test that covers review results)

**Interfaces:**
- Consumes: `Store.matchRules` from Task 5, `lenses(rules, level)` from Task 4.
- Produces:
  - `learnedId(line: string): string | null` in `rules.ts`: the 8 characters of the marker, or `null`.
  - `find` returns also `matched: string[]` (short IDs of learned lenses with a candidate).
  - `rank` returns also `matched: string[]` (short IDs of the `rule` fields of drops that applied).
  - Review result `kind: "review"` gets `matchedRules: z.array(z.string().regex(/^[0-9a-f]{8}$/)).max(20).default([])`.

- [ ] **Step 1: Write the failing tests.** `find.test.ts`: "a learned check gets its own lens first" (6 checks with 1 learned one last: the lens `learned-<id>` exists), "a learned lens with a candidate is a match", "quick has no learned lens". `rank.test.ts`: "a drop with a learned rule ID is a match", "a rule ID that is not in the rules is ignored", "an unprotected branch gives no skip match". Publish test: "publish sets last_matched_at only for IDs in the trusted rules" (the result names 1 real and 1 made-up ID; `matchRules` gets only the real one).
- [ ] **Step 2: Run the 3 test files.** Expected: FAIL.
- [ ] **Step 3: Implement.** Learned checks take the first lens slots, each named `learned-<id>`. The rank answer gets `drop[].rule: string | null` (`.catch(null)`), and the prompt says: "rule: the ID in the pr-agents-rule marker of the rule that excludes the finding, or null". `runReview` puts the union of both lists into `matchedRules`. `publish` reads the IDs of the trusted rules input with `learnedId`, keeps the IDs that are in both, and calls `store.matchRules(repo, ids, new Date())` for review runs only.
- [ ] **Step 4: Run the test files, `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: record the matches of learned rules`.

### Task 8: Learned-rule PRs (code)

**Files:**
- Create: `packages/core/src/learned-rules.ts`
- Modify: `packages/core/src/github.ts`
- Test: `packages/core/test/learned-rules.test.ts`, `packages/core/test/github.test.ts`

**Interfaces:**
- Consumes: `CandidateRule`, `supportCount`, `Store.candidateRules`, `Store.updateCandidateRule` from Task 5.
- Produces:
  - `GitHub.openFilePr(i: { branch: string; path: string; text: string; title: string; body: string }): Promise<number>`: creates or moves the branch to the head of the default branch, writes the file, opens the PR, returns its number. Writes with the second token.
  - `GitHub.prOutcome(pr: number): Promise<"open" | "merged" | "closed">`.
  - `addLearnedRule(reviewMd: string | null, rule: Pick<CandidateRule, "id" | "kind" | "text">): string`.
  - `removeLearnedRule(reviewMd: string, shortId: string): string | null` (`null` when the marker is not there).
  - `learnedRules(i: { repo: string; gh: Pick<GitHub, "defaultBranchFile" | "openFilePr" | "prOutcome">; store: Pick<Store, "candidateRules" | "updateCandidateRule">; now: Date }): Promise<void>`.

- [ ] **Step 1: Write the failing tests** in `learned-rules.test.ts`:
  - `addLearnedRule`: "a skip rule goes under ## Learned rules", "an always_check rule goes under the existing Always check heading", "a new Always check heading when there is none", "no REVIEW.md gives a new file", and the marker form of the Global Constraints.
  - `removeLearnedRule`: "removes only the line with the marker", "returns null without the marker".
  - `learnedRules`: "support from 3 PRs opens 1 PR and sets proposed", "support from 2 PRs opens nothing", "an open PR blocks a second PR", "a merged add PR sets active, active_at and last_matched_at", "a closed add PR rejects the candidate", "a merged removal PR sets removed", "a closed removal PR sets active and a match today", "an active rule without a match in 90 days gets a removal PR", "a removal without the marker sets removed", "no Supabase answer does nothing".
  - The PR text lists the supporting PRs as `- #<pr>` lines with the link of each, and says: "The rule is active only after a person merges this PR."
- [ ] **Step 2: Write the failing GitHub tests:** "openFilePr writes the file on the new branch and opens the PR", "openFilePr moves an existing branch", "prOutcome reads merged".
- [ ] **Step 3: Run both test files.** Expected: FAIL.
- [ ] **Step 4: Implement** `openFilePr` with `git.createRef` or `git.updateRef` (`force: true`), `repos.createOrUpdateFileContents` (with the `sha` of the existing file), and `pulls.create`. Implement `learned-rules.ts`. The PR title: "Learned rule: <text cut at 60>" or "Remove the learned rule: <text cut at 60>".
- [ ] **Step 5: Run both test files, `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 6: Commit** `feat: the Steward proposes learned rules as PRs to REVIEW.md`.

### Task 9: The Steward nightly run, workflows and documents

**Files:**
- Modify: `packages/core/src/jobs/prepare.ts`, `.github/workflows/run-agent.yml`, `templates/pr-agents.yml`
- Modify: `README.md`, `docs/system-design.md`, `docs/PRD-opencode-pr-agents.md` (only where they describe the rules, the levels or the nightly run)
- Test: `packages/core/test/jobs.test.ts`, `packages/core/test/workflows.test.ts`

**Interfaces:**
- Consumes: `learnedRules` from Task 8.

- [ ] **Step 1: Write the failing tests.** `jobs.test.ts`: "a nightly steward run calls learnedRules and starts no agent job", "steward mode off skips learned rules". `workflows.test.ts`: "the steward job runs on schedule and workflow_dispatch", "the second token of a nightly steward run has contents and pull-requests write".
- [ ] **Step 2: Run both test files.** Expected: FAIL.
- [ ] **Step 3: Implement.** In the nightly branch of `prepare`, the Steward calls `learnedRules` unless `steward.mode` is `off`. In `run-agent.yml`, the step `dispatch` also runs for the Steward on `schedule` and `workflow_dispatch`, with `permission-pull-requests: write` for that case. In the template, remove `github.event_name != 'schedule' && github.event_name != 'workflow_dispatch'` from the `steward` condition, and fix its comment.
- [ ] **Step 4: Check the YAML** of both workflow files with `ruby -ryaml -e "YAML.load_file('<file>')"`. Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Update the documents.** README: `reviewer.level` with the level table, the include line and its limits, the protected rules and their note, the learned-rule PRs (support of 3 PRs, 1 open PR, removal after 90 days), and the new secret of `failed-cases.yml`. Keep the style rules of `CLAUDE.md`.
- [ ] **Step 6: Commit** `feat: the Steward nightly run opens learned-rule PRs`.

### Task 10: Live proof (the controller does this task)

Use the skill `platform-ops`. Push the branch and open the PR first, so the score gate of phase 1 runs on it.

- [ ] **Step 1: The gate.** The `eval` check of the PR must pass. Tasks 2, 4 and 7 change the prompts and the lenses.
- [ ] **Step 2: Levels.** Point the `reviewer` job of the sandbox workflow at this branch. Set `PR_AGENTS_CONFIG` to `reviewer: { level: quick }` and comment `@pr-agents review` on PR 6. Then do the same with `deep`. Expected: 2 rows in `runs` with `level` `quick` and `deep` and the level models, and the `deep` run has at most 8 "Always check" lenses in its trace. Delete the variable after the test.
- [ ] **Step 3: Protection.** The `collect` log of the review shows the protection answer `true` for the sandbox `main`. The check has no note about an unprotected branch.
- [ ] **Step 4: Learned rule.** Insert 3 `failed_cases` rows for 3 different sandbox PRs: `source` `missed_comment`, `status` `confirmed`, `queue_item_id` `live-test`, with the same kind of missed bug. Run `node evals/sync.ts` locally with `MODEL_API_KEY` from `.env`. Expected: 1 `candidate_rules` row with support from 3 PRs. Point the `steward` job of the sandbox workflow at this branch, change its `if` as in the template, and start `gh workflow run "PR Agents" -R koval-yurko/pr-agents-sandbox --ref main`. Expected: 1 PR from the Steward App to `REVIEW.md` with the marker and the 3 PR links, and the row has `status` `proposed`.
- [ ] **Step 5: Clean up.** Close the sandbox PR and delete its branch. Set the 3 test rows to `rejected` and the candidate to `rejected`. Set the sandbox workflow back to `run-agent.yml@master`. Keep the new `if` of the `steward` job only after the merge.
- [ ] **Step 6: Add the proofs** (run links, row IDs without keys) to the README section "Proven mechanics". Commit `docs: live proof of the rules and levels`.
