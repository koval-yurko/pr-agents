# Steward complete, phase 4: the workflow-file opt-in, the branch update modes and drafts — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 3 new config keys under `steward`: `workflows` lets the Steward change files in `.github/workflows/` (but never the thin workflow), `update` chooses when the Steward merges the base branch, and `drafts` starts the Steward automatically on draft PRs.

**Architecture:** All 3 keys are code and never reach the model. `drafts` changes 1 rule in `decideSteward`. `update` changes the conflict check after a push (`checkConflicts`) and the plan in `collect`. A PR that is behind gets the problem key `conflict` with the label "update with the base branch", and the clean merge runs without a model session, as today. `workflows` changes the workflow rule in 3 places: the commit in the untrusted job (`packages/steward/src/git.ts`), `checkBundle` in `publish`, and the push token in `execute.yml`. The thin workflow `.github/workflows/pr-agents.yml` stays protected in all 3 places.

**Tech Stack:** TypeScript run directly by Node 24, `node:test`, zod, Octokit, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-18-steward-complete-design.md`, sections "Toggles" (the keys `drafts`, `update` and `workflows`), "Workflow-file opt-in", "Branch update modes", "Automatic runs on drafts", "Phases" (phase 4) and "How we prove it" (live tests 7 to 9; live test 10, local mode, was proven in phase 1).

## Global Constraints

- The model stays `claude-sonnet-5-5`, the cap stays $6 for each run, and the loop limits of `LIMITS` stay. No GitHub token in the `agent` job. No push without Supabase. A state save must not overwrite a stop.
- New config keys under `steward`, with these defaults: `drafts: false`, `update: "only_on_conflicts"`, `workflows: false`. The values of `update` are `only_on_conflicts`, `when_behind` and `never`.
- **`drafts`.** With `true`, `decideSteward` treats a draft PR as a normal PR. With `false`, the MVP rule stays: only a command or the label starts the Steward on a draft. A bot PR or an author without write access stays skipped with both values.
- **`update: only_on_conflicts`.** The MVP behavior, without a change.
- **`update: when_behind`.** After a push to a branch, the conflict check also chooses the open PRs whose base is that branch and that have no conflict. The limit of 3 runs for each push stays, and conflicts come first. In `collect`, a PR without a conflict that is behind its base gets 1 problem `{ kind: "conflict", key: "conflict", label: "update with the base branch" }`. It is the only problem of its run, like a conflict. The clean merge needs no model session. Its row counts as a push in a row, as in the MVP. `when_behind` works also with `steward.checks: false`, because an update is not a check.
- **`update: never`.** The Steward never merges the base branch. A conflict gets 1 PR comment, once for each watch: "This PR has a merge conflict with `<base>`. `steward.update` is `never`, so a person must solve it." The run plans nothing else and ends with the status "waiting for a person: merge conflict (`steward.update` is `never`)".
- **`workflows: true`.** The untrusted job and `checkBundle` accept changed files in `.github/workflows/`, except the protected paths. The protected paths are the thin workflow `.github/workflows/pr-agents.yml` (also `.yaml`, any letter case), and the entries `.github` and `.github/workflows` themselves (a link or a submodule can take their place). The prompt does not change: it does not forbid workflow changes today.
- **The push token.** With `workflows: true`, `publish` pushes with a token that also has `workflows: write`. Without the accepted App permission, that token step fails, `publish` uses the normal push token, and GitHub refuses a workflow change as in the MVP.
- **The App permission** `workflows: write` of the Steward App, and its acceptance by the sandbox installation, is an owner step in the GitHub settings. The agent cannot do it: the App keys in `~/.config/pr-agents/` are not allowed (skill `platform-ops`). Ask the owner before live test 7.
- No prompt changes. So no new eval case, but the `eval` check runs the Steward replay (the Steward paths change), and it must pass 10 of 10.
- Docs: no short ID labels (CLAUDE.md). Never print or commit a key. Live tests use the skill `platform-ops`. Do not change the existing `eval/*` branches.

## Review Focus

1. **The thin workflow under the opt-in, written in another way.** `.GitHub/Workflows/PR-Agents.YML`, `pr-agents.yaml`, and a commit that replaces `.github/workflows` with a link must all be refused, in the untrusted job and in `checkBundle`. Tests in Task 3.
2. **`when_behind` and a push to the head branch of a PR.** A push to the PR's own branch does not make that PR "behind". Only PRs whose base is the pushed branch are chosen. Test in Task 4.
3. **`never` over several runs.** The comment comes once for each watch, not once for each push to the base branch. Test in Task 4.
4. **`drafts: true` and a draft from a bot or from an author without write access.** It stays skipped. Test in Task 2.
5. **`workflows: true` without the accepted App permission.** The token step fails without failing the job, `publish` uses the normal push token, and the push error is explained as in the MVP. Test in Task 3 (the YAML of `execute.yml`).

---

### Task 1: The config keys

**Files:**
- Modify: `packages/core/src/config.ts`, `packages/core/src/jobs/prepare.ts` (the literal steward config for the events without config)
- Test: `packages/core/test/config.test.ts`

**Interfaces:**
- Produces: `Config["steward"]` with `drafts: boolean`, `update: "only_on_conflicts" | "when_behind" | "never"`, `workflows: boolean`. Export `UPDATE_MODES = ["only_on_conflicts", "when_behind", "never"] as const` from `config.ts`.

- [ ] **Step 1: Write the failing tests** in `config.test.ts`: the defaults are `drafts: false`, `update: "only_on_conflicts"`, `workflows: false`; an override `{ steward: { update: "when_behind", drafts: true, workflows: true } }` keeps the other steward keys; `update: "always"` is refused with an error that names the key.
- [ ] **Step 2:** Run `node --test packages/core/test/config.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Add the keys to `configSchema.shape.steward` and `DEFAULTS`. In `prepare.ts`, replace the literal `{ mode: "auto", comments: true, checks: true, findings: true }` with the steward part of the default config (`loadConfig(null, null).config.steward` or an exported default), so a new key cannot be missing there again.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Fix each test sample that builds a full steward config (`packages/core/test/samples.ts` and others the type check names). Expected: PASS.
- [ ] **Step 5: Commit** `feat(config): steward.drafts, steward.update and steward.workflows`.

---

### Task 2: Automatic runs on drafts

**Files:**
- Modify: `packages/core/src/steward-route.ts`
- Test: `packages/core/test/steward-route.test.ts`, `packages/core/test/steward-prepare.test.ts`

**Interfaces:**
- Consumes: `Config["steward"].drafts` from Task 1.

- [ ] **Step 1: Write the failing tests:**
  - `decideSteward` with `pr.isDraft: true`, trigger `pr_opened`, no watch, `drafts: true` → `{ act: "run", change: "start" }`.
  - The same with `drafts: false` → `act: "skip"` (the MVP rule).
  - `drafts: true` and a draft from a bot → skip; `drafts: true` and an author with permission `read` → skip.
  - `checkConflicts` with `drafts: true`: a conflicting draft PR gets a dispatch.
- [ ] **Step 2:** Run the 2 test files. Expected: FAIL for the `drafts: true` cases.
- [ ] **Step 3:** In `decideSteward`, change the condition to `((pr.isDraft && !i.steward.drafts) || pr.author.isBot || !canWrite(i.authorPermission)) && !row?.by_person`. Change its skip reason only if a test needs it.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(steward): steward.drafts starts the Steward on draft PRs`.

---

### Task 3: The workflow-file opt-in

**Files:**
- Modify: `packages/core/src/steward-git.ts`, `packages/steward/src/git.ts`, `packages/steward/src/handler.ts`, `packages/steward/src/collect.ts` (import the constant), `packages/core/src/steward-publish.ts`, `packages/core/src/jobs/collect.ts`, `.github/workflows/execute.yml`
- Test: `packages/core/test/steward-git.test.ts`, `packages/steward/test/git.test.ts`, `packages/steward/test/handler.test.ts`, `packages/core/test/workflows.test.ts`, `packages/core/test/jobs.test.ts`

**Interfaces:**
- Produces in `steward-git.ts`:
  - `export const THIN_WORKFLOW = ".github/workflows/pr-agents.yml"` (move it from `collect.ts`, which then imports it).
  - `export const isProtectedWorkflow = (path: string): boolean` — true for `.github`, `.github/workflows` and `.github/workflows/pr-agents.yml` or `.yaml`, any letter case.
  - `foreignWorkflows(dir, commit, allowed, o: { allowWorkflows?: boolean } = {})` — with `allowWorkflows`, it returns only the foreign paths for which `isProtectedWorkflow` is true.
  - `PushJob.workflows: boolean`. `checkBundle` passes it as `allowWorkflows`.
- Produces in `packages/steward/src/git.ts`: `openCheckout(dir, pr, o: { author?: Person; workflows?: boolean })`. `commit` and `commitMerge` refuse only protected paths when `workflows` is true.
- Produces in `jobs/collect.ts`: the job output `workflows: "true" | "false"`, `"true"` only for a Steward run with `context.config.steward.workflows`.

- [ ] **Step 1: Write the failing tests:**
  - `isProtectedWorkflow`: true for `.github`, `.github/workflows`, `.github/workflows/pr-agents.yml`, `.GitHub/Workflows/PR-Agents.YML` and `.github/workflows/pr-agents.yaml`; false for `.github/workflows/ci.yml` and `.github/dependabot.yml`.
  - `checkBundle` with `workflows: true`: a commit that changes `.github/workflows/ci.yml` passes; a commit that changes `.github/workflows/pr-agents.yml` throws `InvalidResult` "changes a workflow file"; a commit that replaces `.github/workflows` with a link throws. With `workflows: false`, the ci.yml commit throws, as today.
  - The checkout with `workflows: true`: `commit` of a change to `ci.yml` returns a sha; a change to `pr-agents.yml` returns `refused: "workflow"`. A merge whose conflict is in `ci.yml` is not refused for the workflow.
  - `runSteward` with `workflows: true` and a session that changes `pr-agents.yml`: the row is `cannot_fix` with the text that starts "The fix needs a change in `.github/workflows/pr-agents.yml`, the workflow that starts the Steward, and I never change it". With `workflows: false`, the MVP text stays.
  - `collect()` of the jobs: output `workflows: "true"` for a Steward context with `workflows: true`, `"false"` otherwise.
  - `workflows.test.ts`: `execute.yml` has a step `id: workflows` in the publish job, with `if:` that tests `inputs.agent == 'steward'` and `needs.collect.outputs.workflows == 'true'`, `continue-on-error: true`, and `permission-contents: write`, `permission-actions: write`, `permission-workflows: write`. `SECOND_TOKEN` is `${{ steps.workflows.outputs.token || steps.push.outputs.token }}`. The collect job has the output `workflows`.
- [ ] **Step 2:** Run the test files. Expected: FAIL.
- [ ] **Step 3:** Implement the interfaces above. `runSteward` passes `config.steward.workflows` to `openCheckout`. `publishSteward` sets `workflows: context.config.steward.workflows` in the `PushJob`. In `execute.yml`, add the step after the step `push`, and the output `workflows: ${{ steps.collect.outputs.workflows }}` to the collect job.
- [ ] **Step 4:** Check the YAML: `ruby -ryaml -e "YAML.load_file('.github/workflows/execute.yml')"`. Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(steward): steward.workflows lets the Steward change workflow files, never the thin workflow`.

---

### Task 4: The branch update modes

**Files:**
- Modify: `packages/core/src/github.ts`, `packages/core/src/steward-prepare.ts` (`checkConflicts`), `packages/steward/src/collect.ts`, `packages/core/src/steward-render.ts`
- Test: `packages/core/test/github.test.ts`, `packages/core/test/steward-prepare.test.ts`, `packages/steward/test/collect.test.ts`, `packages/core/test/steward-render.test.ts`

**Interfaces:**
- Consumes: `Config["steward"].update` from Task 1.
- Produces:
  - `GitHub.behind(base: string, head: string): Promise<boolean>` — `compareCommitsWithBasehead` with `${base}...${head}`, true when `behind_by > 0`. Add it to the `Pick` types of `collect` that need it.
  - `renderUpdateNever(baseRef: string): string` in `steward-render.ts` — the exact text of the Global Constraints, with `baseRef` through the same safe-text function that the other render functions use.

- [ ] **Step 1: Write the failing tests:**
  - `github.behind`: a fake compare with `behind_by: 2` → true; `behind_by: 0` → false.
  - `checkConflicts` with `update: "when_behind"` and a push to `main`: open PRs A (base `main`, mergeable `true`), B (base `main`, mergeable `false`), C (head `main`, base `release`, mergeable `true`). Expected dispatches: B first, then A; C is not chosen. With 5 such PRs, only 3 dispatches. With `only_on_conflicts`: only B, as today.
  - `checkConflicts` with `update: "when_behind"` and `checks: false`: A is still chosen, B is not.
  - `collect` with `update: "when_behind"`, mergeable `true` and `behind` true: the plan has exactly 1 problem `{ kind: "conflict", key: "conflict", label: "update with the base branch" }`, also when a check fails. With `behind` false: the normal plan. With `only_on_conflicts`: `behind` is never called.
  - `collect` with `update: "never"` and a conflict: no plan (null), 1 comment with the text of `renderUpdateNever("main")`, and the status "waiting for a person: merge conflict (`steward.update` is `never`)". A second run with the same history (now with the `limit` row of the first run) posts no second comment.
  - `renderUpdateNever("main")` equals the text of the Global Constraints.
- [ ] **Step 2:** Run the test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `checkConflicts`: return `[]` early when `steward.checks` is false and `update` is not `when_behind`. A PR is a conflict candidate only with `checks` on, as today. With `when_behind`, a PR with `baseRef === branch`, `headRef !== branch` and mergeable `true` is a behind candidate. Dispatch conflicts first, then behind PRs, at most `LIMITS.conflictRuns` together.
  - `collect`: read the mergeable state when `checks` is on or `update` is `when_behind`. A conflict with `update: "never"` posts the comment through `postOnce` with the key `update:never` and the kind `conflict`, then ends with the status. A conflict with the other modes and `checks` on: the MVP problem. No conflict, `update: "when_behind"` and `gh.behind(pr.baseRef, headSha)`: the update problem, as the only problem. `postOnce` and the counts are defined after the plan today: move the `never` branch to the place where `postOnce` exists, or define `postOnce` earlier; keep the order "save the row, then post".
  - The handler needs no change: `startMerge` gives `clean` and the merge commit runs without a session.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(steward): steward.update merges the base branch when the PR is behind, or never`.

---

### Task 5: Documents

**Files:**
- Modify: `README.md` (the Steward section: the 3 keys, the protected thin workflow, the App permission for the opt-in; the row "No new permission is necessary" stays a fact of its date, so add the new rule in the Steward section, not in that row), `docs/system-design.md` (the 3 keys, the token step `workflows` in `publish`, the collect output), `docs/PRD-opencode-pr-agents.md` (only if a fact there differs from the code)

- [ ] **Step 1:** Write the changes. Each fact must match the code of Tasks 1 to 4. Follow CLAUDE.md: no short ID labels; short, plain sentences.
- [ ] **Step 2:** Check: `git diff | grep -E '\b[A-Z]{1,3}-?[0-9]+\b'` prints nothing that is an ID label. `npm test` passes.
- [ ] **Step 3: Commit** `docs: the Steward options for workflow files, branch updates and drafts`.

---

### Task 6: Live proof on the sandbox and the PR

**Files:** `README.md` (the proof rows) and `docs/epics.md` (the status), after the tests.

- [ ] **Step 1:** Push the branch. Push events, `repository_dispatch` events and comment commands run the workflow of the sandbox `main` (project memory). So open a sandbox PR that points the `steward` job of the sandbox `main` workflow to `run-agent.yml@kanban/steward-complete-phase-4`, and merge it with `gh pr merge --squash` (the owner allowed this for these sandbox PRs). Use `<!-- pr-agents-disable: reviewer approvals -->` in each test PR. Set the config through the repo variable `PR_AGENTS_CONFIG`, and delete it after the tests.
- [ ] **Step 2 (live test 9, drafts):** `PR_AGENTS_CONFIG` = `steward: { drafts: true }`. Open a new draft PR with a failing test. Expected: the Steward watches it without a command (the label and the status comment) and pushes a fix.
- [ ] **Step 3 (live test 8, `when_behind`):** `PR_AGENTS_CONFIG` = `steward: { update: when_behind }`. Open a PR without a conflict. Push a commit to the sandbox `main` through a sandbox PR that touches another file (merge it). Expected: the PR gets a merge commit "Merge … into …" from the Steward, with no model session (cost 0 in `runs`).
- [ ] **Step 4 (live test 7, workflow files):** Ask the owner first: add the permission `workflows: write` to the Steward App, and accept it on the sandbox installation. Confirm it with a live run, not with the App settings (project memory). Then `PR_AGENTS_CONFIG` = `steward: { workflows: true }`, and a PR whose CI fails only because of its workflow file (for example `node-version: 99` in a workflow that is not `pr-agents.yml`). Expected: a Steward push that changes the workflow file. Then, without the opt-in, the same set-up: a comment that the fix needs a workflow change, as in the MVP.
- [ ] **Step 5:** Delete `PR_AGENTS_CONFIG`. Open and merge a sandbox PR that sets the `steward` job back to `@master`. Close the test PRs and delete their branches. Open the phase 4 PR to `master`. Expected: `test` passes, and `eval` runs the Steward replay with 10 cases and passes.
- [ ] **Step 6:** Add 1 row to README "Proven mechanics" for each live test, with the run link and the cost, to the phase 4 PR, and add the sentence for them to the intro paragraph. In `docs/epics.md`, set "Steward complete" to done with the date and "the live tests are in README "Proven mechanics"". Merge only when the owner says so.
