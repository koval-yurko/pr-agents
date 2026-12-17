# Reviewer complete, phase 1: the score gate. Implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A change to a Reviewer prompt, a model or the orchestrator in `pr-agents` runs the planted cases offline and fails its check when the scores drop below the last `master` run.

**Architecture:** A local-mode entry point runs `runReview` on a git worktree of any base and head. The replay runs it for each case as the user `pr-agent`, with only the model key, and writes a results file. A trusted step scores the results, compares them with the newest `master` row of the Supabase table `eval_runs`, runs the worse cases 1 more time, writes the final row, and sends 1 Langfuse experiment run.

**Tech Stack:** TypeScript on Node 24 (no build step), `node --test`, zod, `@supabase/supabase-js`, `@langfuse/otel` and `@langfuse/tracing` (already installed), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-17-reviewer-complete-design.md`, section "Phase 1: the score gate". Read it before each task.

## Global Constraints

- Do not change `evals/cases.json` or the sandbox branches `eval/*`.
- No new npm dependency. Langfuse calls use REST and the existing OpenTelemetry path of `packages/core/src/traces.ts`.
- **Langfuse fact found while this plan was written:** the REST API has no write call for dataset runs any more (`/api/public/experiments` and `/api/public/experiment-items` are read only). An experiment run is written with OpenTelemetry attributes on the trace: `langfuse.experiment.id`, `langfuse.experiment.name`, `langfuse.experiment.dataset.id`, `langfuse.experiment.item.id`, `langfuse.experiment.item.root_observation_id` (the span ID of the item root) and `langfuse.experiment.item.expected_output`. Source: `https://langfuse.com/integrations/native/opentelemetry/experiments.md`. This replaces "dataset run item" in the spec.
- Matching: a finding matches an expected bug in the same file within 3 lines, 1 finding for at most 1 bug. Use `compare` from `evals/compare.ts`; do not copy it.
- Gate rule: fail when `found` is lower than master by 1 or more on the common cases, or when precision is lower than master by more than 0.1. When it fails, run once more only the worse cases, merge, and decide again. Without a complete master row, pass.
- A case that errors or whose review is `incomplete` runs 1 more time at once. If it fails again, its status is `error`, and a replay with an `error` case never passes.
- The review step sees only `MODEL_API_KEY`. Supabase and Langfuse keys are only in the trusted steps.
- Gate paths, in 1 place in `eval.yml`: `packages/reviewer/**`, `packages/core/src/opencode.ts`, `packages/core/src/config.ts`, `opencode/**`, `evals/**`.
- The eval job runs on each PR and is never skipped by an `if`. It passes at once when no gate path changed.
- Write texts, comments and docs in the style of the repo: short, plain sentences. No short ID labels in documents (`CLAUDE.md`).
- Never print, commit or post a key. Use the skill `platform-ops` for the migration, the secrets and the live tests.

## Review Focus

1. **Local mode must not touch the checkout of a developer.** `withOpenCode` calls `cleanCheckout`, which deletes each `AGENTS.md` in its directory. Local mode always works in a temporary `git worktree`, never in the current folder. Test in Task 2.
2. **A replay where the model key is wrong or the provider is down.** All cases error twice. The gate must fail with a clear reason and write the row with `status: error`, not pass with recall `null`. Test in Task 4.
3. **The first master run, or a master row with fewer cases.** No baseline passes with a note. Only common case IDs count. Test in Task 4.
4. **A PR that changes only docs.** The job passes in seconds, costs nothing and still reports its check. Test in Task 6.
5. **A case repo that cannot be cloned** (deleted branch, network error). The case gets `error` after its retry, and the replay does not hang. Test in Task 3.

---

### Task 1: The table `eval_runs`

**Files:**
- Create: `supabase/migrations/20261217000000_eval_runs.sql`

**Interfaces:**
- Produces: table `public.eval_runs` with columns `id uuid primary key default gen_random_uuid()`, `commit_sha text not null`, `branch text not null`, `event text not null`, `cases int not null`, `expected int not null`, `found int not null`, `matched int not null`, `false_positives int not null`, `recall numeric`, `precision numeric`, `cost_usd numeric not null`, `results jsonb not null`, `status text not null check (status in ('complete','error'))`, `created_at timestamptz not null default now()`. Index on `(branch, status, created_at desc)`.

- [ ] **Step 1:** Write the migration. Copy the access rules of `20261214000000_findings.sql`: row-level security on, `revoke all ... from anon, authenticated`, `grant select, insert on public.eval_runs to service_role`.
- [ ] **Step 2:** Preview with the `platform-ops` dry run. Expected: only this file in the list.
- [ ] **Step 3:** Apply it with `--yes`. Check with `curl "$SUPABASE_URL/rest/v1/eval_runs?select=id&limit=1"`. Expected: `[]`.
- [ ] **Step 4:** Commit: `feat: add the table eval_runs for the score gate`.

### Task 2: Local mode and `/review`

**Files:**
- Create: `packages/reviewer/src/local.ts`
- Create: `opencode/command/review.md`
- Test: `packages/reviewer/test/local.test.ts`

**Interfaces:**
- Consumes: `runReview(context, oc, dir)` from `handler.ts`; `readRules(gh, pr)` from `rules.ts`; `withOpenCode` and `Usage` from `core/src/opencode.ts`; `loadConfig(null, null)` and `contextSchema` from core.
- Produces:
  - `localRules(git: (args: string[]) => string, base: string, head: string): Promise<Pick<ReviewInput, "rules" | "rulesLeftOut" | "reviewMdHash">>`. It calls `readRules` with an object whose `changedPaths` is `git diff --name-only base head`, `defaultBranchPaths` is `git ls-tree -r --name-only base`, and `defaultBranchFile(p)` is `git show base:p` (null when it fails). So the rules come from the base, as in a PR.
  - `localContext(opts: { repo: string; base: string; head: string; title: string; input: ReviewInput }): RunContext`. Trigger `command`, command `{ name: "review", agent: "reviewer", arg: "" }`, `pr.baseRef: ""` (so `readDiff` uses `baseSha`), `pr.number: 1`, new `runId` and `traceId`, `agentVersion` from `git rev-parse HEAD` of `pr-agents` or `"local"`. Parse it with `contextSchema`.
  - `reviewLocal(opts: { repoDir: string; base: string; head: string; title?: string; repo?: string; modelApiKey: string; traceId?: string; withOpenCode?: typeof withOpenCode }): Promise<{ status: "done" | "cap_reached"; review: ReviewResult | null; usage: Usage; context: RunContext }>`. It adds a detached `git worktree` of `head` in a new temporary folder, runs `runReview` there with the Reviewer cap, and always removes the worktree in `finally`. `input` is `{ reviewed: false, merged: false, state: null, known: [], ...localRules }`.
  - CLI: `node packages/reviewer/src/local.ts [--base <ref>] [--head <ref>] [--json]`. Default head `HEAD`, default base `git merge-base HEAD origin/HEAD`. Key from `MODEL_API_KEY`; exit 2 with "MODEL_API_KEY is not set" without it. Prints findings by severity as `path:line severity: title` and the explanation, then the cost. With `--json`, prints `{ status, review, costUsd }`.

- [ ] **Step 1: Write the failing tests** in `local.test.ts`, on a real temporary git repo (see the helpers in `diff.test.ts`):
  - `localRules reads REVIEW.md from the base, not from the head`: base has `REVIEW.md` "base rule", head changes it to "head rule". Expect `rules` to contain "base rule" only.
  - `localContext is a full review by command`: expect `trigger === "command"`, `command.name === "review"`, `pr.baseSha === base`, and `contextSchema.parse` passes.
  - `reviewLocal works in a temporary worktree and leaves the checkout alone`: the repo has `AGENTS.md` at the root. A fake `withOpenCode` records `options.directory` and calls `cleanCheckout` on it like the real one. Expect the directory is not `repoDir`, `AGENTS.md` still exists in `repoDir`, and `git worktree list` has 1 entry after the call, also when the fake throws.
- [ ] **Step 2:** Run `node --test packages/reviewer/test/local.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement `local.ts` with the interfaces above.
- [ ] **Step 4:** Run the test again. Expected: PASS.
- [ ] **Step 5:** Write `opencode/command/review.md`: an OpenCode command whose template runs `!node <path to pr-agents>/packages/reviewer/src/local.ts $ARGUMENTS` and asks the model to show the output unchanged. The README (Task 7) explains where to copy it and how to set the path.
- [ ] **Step 6:** Live check: `MODEL_API_KEY=<CLAUDE_OCP_KEY from .env> node packages/reviewer/src/local.ts --base <base> --head <head>` in a clone of the sandbox, with `case-2-free-cart`. Expected: 1 finding at `src/cart.js` near line 14, cost under $0.15.
- [ ] **Step 7:** Run `npm run typecheck && npm test`. Commit: `feat: Reviewer local mode and the OpenCode command /review`.

### Task 3: The replay review step

**Files:**
- Create: `evals/replay.ts`
- Test: `evals/replay.test.ts`

**Interfaces:**
- Consumes: `reviewLocal` (Task 2); `Case` from `evals/compare.ts`.
- Produces:
  - `type EvalCase = Case & { repo: string; notBugs: { path: string; line: number }[] | null }`. `null` marks a planted case.
  - `loadCases(): EvalCase[]`: `cases.json` with `repo: "koval-yurko/pr-agents-sandbox"` and `notBugs: null`. Phase 2 adds the rows of `eval_cases` here.
  - `type CaseResult = { id: string; status: "complete" | "error"; error: string | null; findings: { path: string; line: number; severity: string; title: string }[]; costUsd: number; traceId: string; usage: Usage; context: RunContext | null }`.
  - `replay(cases: EvalCase[], opts: { cacheDir: string; modelApiKey: string; parallel?: number; review?: typeof reviewLocal }): Promise<CaseResult[]>`. 1 bare clone for each repo in `cacheDir` (`git clone --bare --filter=blob:none https://github.com/<repo>`), then `reviewLocal` with `repoDir` = that clone. Up to 3 cases at a time. A thrown error, a status other than `done`, or `review.incomplete !== null` counts as a failure and runs 1 more time; the second failure gives `status: "error"` with the reason.
  - CLI: `node evals/replay.ts --out <file> [--only <id,id>]`. Reads `MODEL_API_KEY`, writes the `CaseResult[]` as JSON. It never reads other secrets.

- [ ] **Step 1: Write the failing tests** with a fake `review` and a local bare repo as the "remote" (set the clone URL through an option `cloneUrl?: (repo: string) => string`):
  - `a failed case runs 1 more time`: the fake throws the first time. Expect 1 result `complete` and 2 calls.
  - `an incomplete review twice is an error`: the fake returns `incomplete: "error"` both times. Expect `status: "error"` and an `error` text.
  - `a repo that cannot be cloned gives error, and the other cases still run`: 2 repos, 1 URL is wrong. Expect 1 `error` and 1 `complete`.
  - `at most 3 reviews run at the same time`: 6 cases, the fake counts the open calls. Expect the maximum to be 3.
  - `--only runs only these cases`: expect 2 results for `--only a,b`.
- [ ] **Step 2:** Run `node --test evals/replay.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `replay.ts`.
- [ ] **Step 4:** Run the tests. Expected: PASS. Run `npm run typecheck`.
- [ ] **Step 5:** Commit: `feat: the offline replay runs the eval cases in local mode`.

### Task 4: Scores and the gate rule

**Files:**
- Create: `evals/score.ts`
- Test: `evals/score.test.ts`

**Interfaces:**
- Consumes: `compare` from `evals/compare.ts`; `EvalCase`, `CaseResult` (Task 3).
- Produces:
  - `type CaseScore = { id: string; status: "complete" | "error"; expected: number; found: number; matched: number; falsePositives: number; costUsd: number }`.
  - `scoreCase(c: EvalCase, r: CaseResult): CaseScore`. `found = matched = compare(c.bugs, r.findings).found`. Planted case: `falsePositives = compare(c.bugs, r.findings).extra`. Real case: `falsePositives = compare(c.notBugs.map(toBug), r.findings).found`. An `error` result has 0 for each count.
  - `type Totals = { cases: number; expected: number; found: number; matched: number; falsePositives: number; recall: number | null; precision: number | null; costUsd: number; status: "complete" | "error" }`.
  - `totals(scores: CaseScore[]): Totals`. `recall = found / expected` (null when `expected` is 0). `precision = matched / (matched + falsePositives)` (null when both are 0). `status` is `error` when 1 case is `error`.
  - `gate(change: CaseScore[], master: CaseScore[] | null): { pass: boolean; reason: string; worse: string[] }`.

- [ ] **Step 1: Write the failing tests:**
  - `a planted case counts each other finding as a false positive`: bugs at `a.js:10`, findings at `a.js:12` and `b.js:1`. Expect `found 1, falsePositives 1`.
  - `a real case counts only the notBugs as false positives`: `notBugs` at `a.js:5`, findings at `a.js:6` and `c.js:9`. Expect `falsePositives 1`.
  - `totals are sums, not averages`: case A 3 of 3 bugs, case B 0 of 1. Expect `recall 0.75`.
  - `no master row passes with a note`: `gate(x, null)` gives `pass: true` and a reason that contains "no master run".
  - `1 missed known bug fails`: master found 7, change found 6 on the same IDs. Expect `pass: false` and `worse` with the case ID.
  - `precision lower by 0.1 passes, by more fails`: master 1.0; change 0.9 passes; change 0.875 fails.
  - `only common cases count`: the change has 1 more case with a miss. Expect `pass: true`, and the reason names the new case.
  - `an error case never passes`: also when the other scores are better.
  - `all cases error`: expect `pass: false` and reason "the replay has errors". This is Review Focus 2.
- [ ] **Step 2:** Run `node --test evals/score.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `score.ts`. Compare precision with a small epsilon (`> 0.1 + 1e-9`).
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: the scores and the gate rule of the offline replay`.

### Task 5: Langfuse experiment run and the gate step

**Files:**
- Modify: `packages/core/src/traces.ts` (optional experiment attributes)
- Create: `evals/langfuse.ts`
- Create: `evals/gate.ts`
- Test: `packages/core/test/traces.test.ts`, `evals/gate.test.ts`

**Interfaces:**
- Consumes: `sendTrace`; `totals`, `gate`, `scoreCase` (Task 4); `loadCases`, `CaseResult` (Task 3).
- Produces:
  - `sendTrace(context, result, exporter?, experiment?: { id: string; name: string; datasetId: string; itemId: string; expectedOutput: unknown })`. When `experiment` is set, the root and each child span get the experiment attributes of the Global Constraints, and `langfuse.experiment.item.root_observation_id` is the span ID of the root. Without it, nothing changes.
  - `evals/langfuse.ts`: `ensureDataset(name: string): Promise<string>` (`POST /api/public/v2/datasets`, then `GET /api/public/v2/datasets/{name}` for the ID), `upsertItems(name: string, cases: EvalCase[]): Promise<void>` (`POST /api/public/dataset-items` with `id` = case ID, `input` = `{ repo, base, head, title }`, `expectedOutput` = `{ bugs, notBugs }`), `sendItemScores(scores: { traceId: string; observationId: string; name: string; value: number }[]): Promise<void>`. Dataset name `pr-agents-reviewer`. Each function warns and does not throw, as `sendScores` does.
  - `evals/gate.ts` CLI: `node evals/gate.ts --results <file> [--rerun <file>] --event <push|pull_request|workflow_dispatch> --branch <name> --commit <sha>`. Reads `SUPABASE_*` and `LANGFUSE_*`.
    - It merges the rerun results over the first results by case ID.
    - On `push`: write the row, send Langfuse, exit 0. The job summary shows a drop against the earlier master row, if there is one.
    - Else: read the newest `complete` row with `branch = master`. When `gate` fails and no `--rerun` was given and `worse` is not empty, write `worse` (comma separated) to `$GITHUB_OUTPUT` as `rerun`, write no row, and exit 0. Else write the row, send Langfuse, and exit 1 when the gate fails.
    - The job summary (`$GITHUB_STEP_SUMMARY`) has the totals of the change and of master, the changed cases, and the experiment name `<commit SHA> <event>`.

- [ ] **Step 1: Write the failing tests:**
  - `traces.test.ts`: `with an experiment, the root span has the experiment and item attributes, and root_observation_id is its own span ID`; `without an experiment, no langfuse.experiment attribute is set`. Use the in-memory exporter that the file already uses.
  - `gate.test.ts`, with a fake store and fake Langfuse functions passed as options: `a first failure asks for a rerun and writes no row`; `the rerun results replace the first ones before the second decision`; `a push to master writes the row and never fails`; `the row has status error when a case is error`.
- [ ] **Step 2:** Run both test files. Expected: FAIL.
- [ ] **Step 3:** Implement the changes.
- [ ] **Step 4:** Run the tests and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Live check of the experiment.** Run Task 3 with `--only case-2-free-cart`, then `evals/gate.ts --event workflow_dispatch --branch local-test --commit <sha>`. Then call `GET /api/public/experiments?fromTimestamp=<today>&fields=core,scores` and `GET /api/public/experiment-items?...`. Expected: 1 experiment with the run name, linked to the dataset `pr-agents-reviewer`, with 1 item and its scores. If Langfuse does not link the item, fix the attributes before you continue. Delete the `local-test` row from `eval_runs` afterwards.
- [ ] **Step 6:** Commit: `feat: the gate step writes eval_runs and a Langfuse experiment run`.

### Task 6: The workflow `eval.yml`

**Files:**
- Create: `.github/workflows/eval.yml`
- Create: `evals/changed.ts`
- Test: `packages/core/test/workflows.test.ts`, `evals/changed.test.ts`

**Interfaces:**
- Consumes: the CLIs of Tasks 3 and 5; `matchPaths` from `packages/approvals/src/glob.ts` (not `path.matchesGlob`, which skips dot folders).
- Produces:
  - `evals/changed.ts`: `gatePathsChanged(changed: string[], patterns: string[]): boolean`. CLI: reads the changed paths from stdin and the patterns from `EVAL_PATHS` (1 for each line), prints `true` or `false`.
  - `eval.yml`, 1 job `eval` (`runs-on: ubuntu-latest`, `timeout-minutes: 40`, `permissions: { contents: read }`), triggers `pull_request` (branches `master`), `push` (branches `master`), `workflow_dispatch`. Steps:
    1. Checkout with `fetch-depth: 0`, `persist-credentials: false`. Setup Node 24, `npm ci --ignore-scripts`, `npm run setup:opencode`.
    2. `changed`: on `pull_request`, `git diff --name-only origin/master...HEAD | node evals/changed.ts`. On `push` and `workflow_dispatch`, always `true`. When `false`, write "No prompt, model or orchestrator change" to the job summary. Later steps have `if: steps.changed.outputs.run == 'true'` on the step, never on the job.
    3. Secrets check: when `MODEL_API_KEY` is empty, fail with "The eval needs the secrets of pr-agents; a maintainer runs it with workflow_dispatch on this branch".
    4. `Isolate the replay` and `Review`: the same pattern as the steps "Isolate the agent", "Agent" and "Stop the agent" of `execute.yml`. Run `evals/replay.ts --out /home/pr-agent/result/results-1.json` as `pr-agent` with `--preserve-env=MODEL_API_KEY` only. Copy only regular files named `results-*.json` out.
    5. `Gate`: `node evals/gate.ts --results result/results-1.json ...` with the Supabase and Langfuse secrets, `id: gate`.
    6. `Review again` (`if: steps.gate.outputs.rerun != ''`): the review step with `--only ${{ steps.gate.outputs.rerun }}` passed through an `env` variable (no expression inside `run`), out `results-2.json`, then the stop step again.
    7. `Gate again` with `--rerun result/results-2.json`.
  - The gate path list lives once, as `env.EVAL_PATHS` of the job.

- [ ] **Step 1: Write the failing tests:**
  - `changed.test.ts`: `a README change is not a gate path`; `packages/reviewer/src/prompt.ts is a gate path`; `opencode/opencode.json is a gate path`; `a dot-folder path such as .github/workflows/eval.yml is not matched by accident and evals/** matches evals/cases.json`.
  - `workflows.test.ts`: `the eval job has no if and runs on each PR to master`; `the review steps of eval.yml see only MODEL_API_KEY` (parse the `env` and `run` of each step that runs as `pr-agent`); `each action of eval.yml has a full commit SHA, and no script contains an expression`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement `changed.ts` and `eval.yml`. Copy the pinned action SHAs from `ci.yml` and `execute.yml`.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Expected: PASS. Check the YAML with `ruby -ryaml -e "YAML.load_file('.github/workflows/eval.yml')"`.
- [ ] **Step 5:** Set the secrets of `koval-yurko/pr-agents` with `gh secret set ... -R koval-yurko/pr-agents`: `MODEL_API_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, from `.env` as `platform-ops` shows. Check that `MODEL_API_KEY` is the agents' capped key (in `.env` it may have another name, such as `CLAUDE_OCP_KEY`). Then confirm with a probe step that prints only "set" or "empty" for each one (project pitfall: an empty secret still looks set).
- [ ] **Step 6:** Commit: `feat: the eval workflow gates prompt, model and orchestrator changes`.

### Task 7: Documents

**Files:**
- Modify: `README.md` (new section "Score gate" after "The Reviewer", and a short "Local mode" part), `docs/epics.md` (overview: "Reviewer complete" is started; the rule about the offline replay names the workflow `eval.yml`), `docs/PRD-opencode-pr-agents.md` (section "Feedback and evals": baseline in Supabase, the gate rule, dataset `pr-agents-reviewer`), `docs/system-design.md` (section "Feedback and evals": OpenTelemetry experiment attributes, not `dataset.runExperiment`; prompts in `packages/reviewer/src`).

- [ ] **Step 1:** Write the changes. The README says: what the gate checks, the paths, the rule, the cost of 1 run, the secrets, how to run local mode, how to copy `opencode/command/review.md`, and that local mode reviews commits, not uncommitted changes.
- [ ] **Step 2:** Check for short ID labels: `grep -nE '\b[A-Z]{1,3}-?[0-9]+\b'` on the changed files. Expected: no new label.
- [ ] **Step 3:** Commit: `docs: the score gate and Reviewer local mode`.

### Task 8: Live proof

- [ ] **Step 1:** Open a PR to `master` with Tasks 1 to 7, and merge it after its gate passes. With no master row yet, the gate passes with the note "no master run".
- [ ] **Step 2:** The push to `master` writes the first baseline row. Check: 1 row in `eval_runs` with `branch = master` and `status = complete`, recall 1.0 on the 10 planted cases, and 1 experiment in Langfuse.
- [ ] **Step 3:** Open a test PR that makes a prompt clearly worse: remove the lens for logic and edge cases in `packages/reviewer/src/find.ts`. Expected: the gate fails after the second run, and the summary names the missed cases. Close the PR without a merge. This proves the first "Done when" of the epic.
- [ ] **Step 4:** Open a PR that changes only the README. Expected: the check passes in under 2 minutes with no model cost. Close or merge it.
- [ ] **Step 5:** Add the facts with run links to README "Proven mechanics".
- [ ] **Step 6:** Ask the owner before you make the check required in the ruleset of `pr-agents`. This changes who can merge.
