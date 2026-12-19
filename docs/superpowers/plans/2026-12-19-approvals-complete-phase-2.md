# Approvals complete, phase 2: custom classifiers — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A rule can read a custom classifier (`repo/<name>` or `org/<name>`). The `agent` job runs the classifiers that the rules need, `publish` keeps their results and applies their tools, `@pr-agents rerun approvals` runs them again, and the score gate protects our classifier prompts.

**Architecture:**
- `collect` reads the classifier folders of the default branch (next to each policy file, and `account/classifiers/` of the account repo). It parses each `def.yml`, and puts the definitions and the carried results into the input.
- The policy parser checks each `repo/`/`org/` fact against the definitions. The evaluator reads classifier results with the missing-result rule of the MVP, and returns the calls it needed and did not have.
- The `agent` job loops: evaluate, ask the missing calls, evaluate again. This loop gives the order of `run: sequential` without extra code, because the evaluator stops reading overrides at the first missing result.
- `publish` checks each answer against its definition, keeps the result in the state marker, evaluates, and applies the tools `comment`, `labels` and `reviewers`.

**Tech Stack:** TypeScript run directly by Node 24, `node:test`, zod 4, `yaml`, Octokit (`packages/core/src/github.ts`), OpenCode through `Runner.ask` (`packages/core/src/opencode.ts`), Supabase migrations, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-19-approvals-complete-design.md`, section "Custom classifiers" (all subsections), "`@pr-agents rerun approvals`", "Config and data", "The score gate for Approvals", "Security", "Phases" (phase 2) and "How we prove it" (the phase 2 rows).

## Global Constraints

- No new npm dependency.
- Documents follow `CLAUDE.md`: no short ID labels; a reference to another part uses the section name. Prose uses short, plain sentences.
- Never print, commit or post a key. Do the live tests yourself with the skill `platform-ops`.
- Use `matchGlob` and `matchPaths` from `packages/approvals/src/glob.ts` for every path test. Never Node `path.matchesGlob`.
- Classifier definitions and prompts come from the default branch only. A PR version is validated, never run.
- The `agent` job has no GitHub token. Every text a model writes is untrusted: `publish` passes it through `safeText` and checks each tool request against the definition and the hard limits.
- `def.yml` limits: 64 KiB; `prompt.md` 512 KiB; at most 20 reference files read in 1 run; a name has lower-case letters, digits and `_`, at most 64 characters; at most 16 `repo/` and `org/` classifiers in each policy file.
- Budget: `time` default 600 s, at most 3,600; `cost` default $0.25, at most the cap of the run (`capsUsd.approvals`, default $1). A larger value is cut to the maximum with a warning in the comment. Zero is refused.
- Output words: lower-case letters, digits and `_`, not starting with `_`; the words `true`, `false`, `error`, `incomplete`, `complete` are refused; the output names `severity` and names that start with `_` are refused.
- Tool limits for each classifier on each PR: 8 labels, 8 reviewers, 5,000 characters for the comment. Never a label that starts with `pr-agents` or `approvals:`; no new label; remove only labels and reviewers that this classifier added; never request the author of the head commit.
- `error`, `incomplete` and "has not run" are a missing result for every operator, also `!=`. Only `= error` and `= incomplete` read them; they take only `=` and are not allowed in `reuse`.
- In this phase the tool `findings` and the reading `.severity` are refused with "`findings` is not available yet" (phase 3).
- New texts, exactly: the comment heading "Advisory classifiers (not counted toward this verdict)", the cap note "The cost cap of the run was reached", the own-`if` failure "`repo/<name>` had no result" (or `org/<name>`).
- Test commands: `npm test` and `npm run typecheck`.

## Review Focus

1. **A PR text that tells the classifier what to answer ("answer low").** The wrapper frames the PR data as untrusted, and a broken or steered answer never asks for less than a missing result does. Test in Task 6 (prompt shape) and in the eval cases of Task 8.
2. **An answer with a missing output, an extra output or a word that is not allowed.** It reads `incomplete`, never a real answer. Test in Task 6 (agent side) and Task 7 (publish rechecks).
3. **The cap of the run reached in the middle of the classifiers.** The classifiers that did not run read "has not run", the overrides stop at them, and the comment says "The cost cap of the run was reached". Test in Task 6 and Task 7.
4. **A classifier request in `publish` for a label that starts with `pr-agents`, a label that does not exist, or the head commit author as reviewer.** Refused, and the run goes on. Test in Task 7.
5. **A rule that names `repo/x` where `x` lives only in a deeper folder, or nowhere.** The policy file is refused with an unknown-name error. Test in Task 2.

---

### Task 1: The classifier definition

**Files:**
- Create: `packages/approvals/src/classify/def.ts`
- Test: `packages/approvals/test/classify-def.test.ts`

**Interfaces:**
- Produces:
  - `export interface ClassifierDef { name: string; description: string; model: ModelChoice; prompt: string; outputs: Record<string, Output>; inputs: Record<string, Input>; tools: Tool[]; budget: { time: number; cost: number }; hash: string; warnings: string[]; refs: Record<string, string> }`
  - `export type Output = { type: "criteria" | "ordinal"; values: string[]; description?: string } | { type: "numeric"; min: number; max: number; description?: string }`
  - `export type Input = { values: string[]; default: string } | { min: number; max: number; default: number }`
  - `export type Tool = "code" | "comment" | "labels" | "reviewers"`
  - `export function parseDef(o: { name: string; defYml: string; promptMd: string | null; refs: Record<string, string>; capUsd: number }): { ok: true; def: ClassifierDef } | { ok: false; errors: string[] }`
  - `export function resolveModel(word: string): ModelChoice | null` — reads `OPENCODE_CONFIG` (the parsed `opencode/opencode.json` that `packages/core/src/config.ts` exports): `haiku`, `sonnet`, `opus` give the newest model ID of that family; an exact ID gives itself; a model with no `cost` gives `null`.
  - `hash` is the sha256 of `defYml + "\0" + (promptMd ?? "")`, first 16 hex characters.

- [ ] **Step 1: Write the failing tests**

```ts
test("a full definition parses with its defaults", () => {
  const r = parseDef({ name: "risk", defYml: RISK_YML, promptMd: null, refs: {}, capUsd: 1 });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.def.budget, { time: 600, cost: 0.25 });
  assert.deepEqual(r.def.outputs.level, { type: "ordinal", values: ["low", "medium", "high"] });
  assert.equal(r.def.model.model, "claude-haiku-5-5");
});
test("refusals", () => {
  assert.match(errs(`unknown: 1`), /unknown/);
  assert.match(errs(`outputs: { severity: { type: criteria, values: [a] } }`), /severity/);
  assert.match(errs(`outputs: { x: { type: criteria, values: [error] } }`), /error/);
  assert.match(errs(`tools: [findings]`), /findings is not available yet/);
  assert.match(errs(`budget: { cost: 0 }`), /zero/i);
  assert.match(errs(`model: gpt-9`), /model/);
  assert.match(errsWith({ prompt: "x", promptMd: "y" }), /not both/);
});
test("a budget over the cap is cut, with a warning", () => {
  const r = parseDef({ name: "risk", defYml: RISK_YML + "budget: { cost: 5, time: 9000 }\n", promptMd: null, refs: {}, capUsd: 1 });
  assert.ok(r.ok && r.def.budget.cost === 1 && r.def.budget.time === 3600 && r.def.warnings.length === 2);
});
test("the hash changes with 1 byte of the prompt", () => { /* two parses, different promptMd, different hash */ });
```

Write `RISK_YML` (version 1, description, `model: haiku`, `prompt`, ordinal output `level`), `errs(extraYaml)` and `errsWith(...)` in the test file.

- [ ] **Step 2: Run** `node --test packages/approvals/test/classify-def.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with a strict zod schema on the `yaml` parse, as `policy.ts` does. Size limits are checked on the raw texts before the parse.
- [ ] **Step 4: Run** the test, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): the classifier definition`.

---

### Task 2: Classifier facts in conditions and the policy

**Files:**
- Modify: `packages/approvals/src/condition.ts`, `packages/approvals/src/policy.ts`, `packages/approvals/src/locals.ts` (only if an input value is a local)
- Test: `packages/approvals/test/condition.test.ts`, `packages/approvals/test/policy.test.ts`

**Interfaces:**
- Consumes: `ClassifierDef` from Task 1.
- Produces:
  - The fact variant of `Cond` gets `call?: Call`, with `export interface Call { kind: "repo" | "org"; name: string; inputs: Record<string, string | number>; output: string | null }`. `fact` stays the text `"repo/<name>"` or `"org/<name>"`. `value` is the word or number; `= error` and `= incomplete` keep `value: "error"` or `"incomplete"`.
  - `export function callKey(c: Call, def: ClassifierDef): string` in `classify/def.ts` — `<kind>/<name>(<inputs sorted by name, k=v, comma>)#<def.hash>`; inputs not written take their `default`.
  - `parsePolicy(text, opts)` gets `opts.classifier?: (kind: "repo" | "org", name: string) => ClassifierDef | null`. `null` means not found (an error "unknown classifier \"repo/x\""). Without the option, a `repo/` fact keeps today's error "custom classifiers are not available yet".
  - `Rule.advisory: Call[]` (today it is dropped).
  - `Policy.calls: Call[]` — every call that the file names, for collect and the agent job.

Rules from the spec section "How a rule reads a classifier": the bare name reads the only output; `.output` is required when there are more; the operators of each output type; a value must be one of the output's words or inside `min`..`max`; a comparison that cannot be true is refused; an input value is a word, a number or a local, never a fact; an unknown input name or a value outside its values is refused; at most 16 different classifiers in each file.

- [ ] **Step 1: Write the failing tests**

```ts
test("repo/ facts with inputs and outputs", () => {
  const c = parseCondition("repo/risk(rigor=thorough).level >= medium", false, undefined, LOOKUP);
  assert.deepEqual((c as any).call, { kind: "repo", name: "risk", inputs: { rigor: "thorough" }, output: "level" });
  assert.throws(() => parseCondition("repo/risk.level > high", false, undefined, LOOKUP), /cannot be true/);
  assert.throws(() => parseCondition("repo/risk.level = huge", false, undefined, LOOKUP), /huge/);
  assert.throws(() => parseCondition("repo/risk != error", false, undefined, LOOKUP), /only =/);
  assert.throws(() => parseCondition("repo/two = a", false, undefined, LOOKUP), /needs an output/);
  assert.throws(() => parseCondition("repo/risk.severity = high", false, undefined, LOOKUP), /findings is not available yet/);
  assert.throws(() => parseCondition("repo/risk = error", true, undefined, LOOKUP), /reuse/);
});
test("a policy that names a classifier that is not found, or 17 classifiers, is refused", () => { /* errorsOf(...) */ });
test("advisory names calls", () => { /* rule.advisory deepEqual [{ kind: "repo", name: "risk", inputs: {...defaults}, output: null }] */ });
```

`LOOKUP` is the 4th parameter of `parseCondition`: `(kind, name) => ClassifierDef | null`, built from `parseDef` fixtures (`risk` with input `rigor` and output `level`; `two` with 2 outputs).

- [ ] **Step 2: Run** the 2 test files. Expected: FAIL.
- [ ] **Step 3: Implement.** In the tokenizer, a classifier fact is 1 token: `/(repo|org)\/[a-z0-9_]{1,64}(\([^()]*\))?(\.[a-z_][a-z0-9_]*)?/`, matched before the generic word token, so `(` after the name is not a group.
- [ ] **Step 4: Run** the 2 files, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): classifier facts in conditions`.

---

### Task 3: The evaluator reads classifier results

**Files:**
- Modify: `packages/approvals/src/evaluate.ts`
- Test: `packages/approvals/test/evaluate.test.ts`

**Interfaces:**
- Consumes: `Call`, `callKey`, `Rule.advisory`, `Policy.calls` from Task 2.
- Produces:
  - `export interface ClassifierResult { status: "ok" | "error" | "incomplete"; outputs: Record<string, string | number>; at: string }`
  - `EvalInput.classifiers: Record<string, ClassifierResult>` (by call key) and `EvalInput.defs: (kind, name) => ClassifierDef | null`.
  - `Outcome.calls: { key: string; call: Call }[]` — the calls that the evaluation read and found no result for, without duplicates, in reading order.
  - `Outcome.advisory: string[]` — 1 line for each advisory call: `"<kind>/<name>: <outputs or status or has not run>"`.

Rules: a comparison with no result is `"none"` and adds the call to `calls` (as `reviewer/code_review` does today with `noResult`). `= error` and `= incomplete` are `true` or `false` from the status, and `false` when there is no result. A missing result in a rule's own `if` gives `failure` "`repo/<name>` had no result", unless another part settles the `if`. In overrides, the reading stops at the first override that needs a missing result (the MVP rule). Each result time goes into `reads`, so `max_age` works.

- [ ] **Step 1: Write the failing tests**

```ts
test("an override on a classifier: yes gives 0 seats, no keeps the rule, no result stops the reading", () => {
  assert.equal(runWith({ "repo/docs_only()#h": ok({ docs_only: "yes" }) }).title, "Approved: 0 of 0 seats filled");
  assert.match(runWith({ "repo/docs_only()#h": ok({ docs_only: "no" }) }).title, /Waiting/);
  const none = runWith({});
  assert.match(none.title, /Waiting/);
  assert.deepEqual(none.calls.map((c) => c.key), ["repo/docs_only()#h"]);
});
test("!= with an error result is not true", () => { /* override "repo/docs_only != no" with status error does not apply */ });
test("= error reads the status", () => { /* override "repo/docs_only = error" with status error applies */ });
test("a missing result in the own if fails with had no result", () => { /* title "repo/docs_only had no result" */ });
test("advisory lines decide nothing", () => { /* same verdict with and without the advisory result; o.advisory has 1 line */ });
```

- [ ] **Step 2: Run** `node --test packages/approvals/test/evaluate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Existing callers pass `classifiers: {}` and a `defs` that returns `null`, so `npm test` stays green.
- [ ] **Step 4: Run** the file, then `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): the evaluator reads classifier results`.

---

### Task 4: A cost budget for each session

**Files:**
- Modify: `packages/core/src/opencode.ts`
- Test: `packages/core/test/opencode.test.ts`

**Interfaces:**
- Produces: `Runner.ask` input gets `budgetUsd?: number`. When the cost of that session reaches it, the runner interrupts the session and `ask` throws `export class BudgetReached extends Error`. The run cap still throws `CapReached` first when both are reached.

- [ ] **Step 1: Write the failing test** with the fake client that `opencode.test.ts` already uses: a session whose cost goes 0.1, 0.3 with `budgetUsd: 0.25` throws `BudgetReached`, the session is interrupted, and the run status stays `done`.
- [ ] **Step 2: Run** `node --test packages/core/test/opencode.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** next to the `deadline` check in `run`: a third interrupt reason `"budget"`.
- [ ] **Step 4: Run** the file and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): a cost budget for each OpenCode session`.

---

### Task 5: `collect` reads the classifiers, and `@pr-agents rerun approvals`

**Files:**
- Modify: `packages/approvals/src/collect.ts`, `packages/core/src/github.ts` (1 method), `packages/core/src/approvals.ts` (input and state schemas), `packages/approvals/src/handler.ts`
- Test: `packages/approvals/test/collect.test.ts`, `packages/core/test/approvals-publish.test.ts` (state carry only)

**Interfaces:**
- Consumes: `parseDef`, `callKey`, `parsePolicy(text, { classifier })`, `Policy.calls`.
- Produces:
  - `gh.otherRepoDir(fullName: string, path: string): Promise<string[] | null>` — the names in a folder on the default branch of another repo, `null` on 404.
  - `ApprovalsInput.defs: Record<string, ClassifierDef | { error: string }>` keyed by `"<kind>/<name>@<dir>"` (`dir` is the folder of the policy file that owns the classifier; `""` for the root and the account), and `ApprovalsInput.classifiers: Record<string, ClassifierResult>` (the carried results, by call key).
  - `ApprovalsState.classifiers: Record<string, ClassifierResult & { fingerprint: string }>`, `.default({})` so old markers still parse. `ApprovalsState.tools: Record<string, { commentId: number | null; labels: string[]; reviewers: string[] }>` by classifier `"<kind>/<name>"`, `.default({})`.
  - The handler key `"command:rerun approvals"` maps to the same handler as `"approvals:pr_pushed"`.

Steps of `collectApprovals`:
1. From the default-branch tree that phase 1 already reads, take the folders `<dir>/.pr-agents/classifiers/<name>/` of each policy file. Read `def.yml`, `prompt.md` and at most 20 other text files of each folder. Parse with `parseDef` and `capUsd: config.capsUsd.approvals`.
2. With `config.approvals.account`, list `<folder>/classifiers/` of the account repo with `otherRepoDir` and read those folders the same way.
3. Give `parsePolicy` a `classifier` lookup: for a file at `dir`, `repo/x` is the folder of `dir` or of the nearest file above that has it, never below; `org/x` is the account folder.
4. A definition that does not parse stays in `defs` as `{ error }`: a rule that reads it gets `error` (Task 6 writes that result without a model).
5. Carry the results of `state.classifiers` whose `fingerprint` equals the PR diff fingerprint and whose key is still named. On `command.name === "rerun approvals"`, carry no classifier results and no `diffs`, and keep `record` and the approvals.
6. A PR that changes a file under a `.pr-agents/classifiers/` folder validates it with `parseDef`, and its errors go into `headPolicyErrors` with the path prefix (the protection of `.pr-agents/` folders is already in place).

- [ ] **Step 1: Write the failing tests** (extend `setup()` with classifier texts):

```ts
test("a classifier next to the root policy is read and offered to the parser", async () => { /* input.defs["repo/docs_only@"] has outputs */ });
test("a rule in web/ finds repo/x of the root, the root does not find a web/ classifier", async () => { /* the root policy naming repo/webonly gives an unknown classifier error */ });
test("an account classifier is read with otherRepoDir", async () => { /* defs["org/risk@"] */ });
test("a carried result with the same fingerprint stays, a new fingerprint drops it", async () => {});
test("rerun approvals drops classifier results and diffs, keeps the record", async () => {});
test("a PR that breaks a def.yml gets the error with its path", async () => {});
```

- [ ] **Step 2: Run** `node --test packages/approvals/test/collect.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the steps, the schemas and the handler key.
- [ ] **Step 4: Run** the file, then `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): collect reads the classifiers; rerun approvals`.

---

### Task 6: The `agent` job runs the classifiers

**Files:**
- Create: `packages/approvals/src/classify/prompt.ts`, `packages/approvals/src/classify/run.ts`
- Modify: `packages/approvals/src/handler.ts`, `packages/core/src/approvals.ts` (result schema)
- Test: `packages/approvals/test/classify-run.test.ts`

**Interfaces:**
- Consumes: `ApprovalsInput.defs`, `.classifiers`, `evaluate` with `Outcome.calls`, `Runner.ask` with `budgetUsd`, `BudgetReached`, `CapReached`, `TimeReached`.
- Produces:
  - `export function classifierPrompt(o: { def: ClassifierDef; call: Call; rules: { purpose: string; paths: string[] }[]; pr: { title: string; body: string; author: string; files: string[]; diff: string; cut: boolean; approvals: string[]; reviewers: string[] }; last: ClassifierResult | null; trigger: string }): string`
  - `export function readAnswer(text: string, def: ClassifierDef): { status: "ok" | "incomplete"; outputs: Record<string, string | number>; comment?: string; labels?: { add: string[]; remove: string[] }; reviewers?: { add: string[]; remove: string[] } }`
  - `export async function runClassifiers(context: RunContext, oc: Runner, now: Date): Promise<ApprovalsResult["classifiers"]>`
  - `ApprovalsResult.classifiers: { key: string; ref: string; status: "ok" | "error" | "incomplete"; outputs: Record<string, string | number>; comment?: string; labels?: {...}; reviewers?: {...}; costUsd: number; capReached?: boolean }[]`, at most 32 items, each text at most 5,000 characters. `ref` is the `defs` key.

The loop of `runClassifiers`, at most 8 rounds:
1. Evaluate the input with the results so far.
2. Take `Outcome.calls`. Add every call of each applying rule with `run: parallel`, and every advisory call, in the first round.
3. Ask the calls of this round in parallel, each with `model: def.model`, `budgetUsd: def.budget.cost`, `deadline: now + def.budget.time * 1000`. A `{ error }` definition gives `error` without a model.
4. `BudgetReached` or `TimeReached` gives `incomplete`. Any other error gives `error`. `CapReached` stops the loop and marks the result list with `capReached: true`; the calls not asked stay without a result.
5. A round with no new calls ends the loop.

The prompt (exact text is left to the builder, see the spec section "Left to the builder"): the short block (trigger, input values, the rules that asked with `purpose` and `paths`), the prompt of `def.yml`, the reference files by path, the answer format (1 JSON object with each output and the tool requests the definition names), and the PR data in tags as untrusted data, as `diffPrompt` does. No thread replies, no comments. A diff over `MAX_DIFF` is cut: without the tool `code` the call reads `incomplete` without a model; with `code` the prompt says the diff is cut and lists the files.

Permissions of a session (`PermissionRule[]`): with `code`, allow `read`, `grep`, `list`, `glob` in the PR checkout and deny `.pr-agents/**`, `CLAUDE.md`, `AGENTS.md`, `bash`, `edit`, `write`, `webfetch`; without `code`, deny every tool.

- [ ] **Step 1: Write the failing tests** with a fake `Runner` that returns fixed texts and costs:

```ts
test("sequential: the second override's classifier runs only after the first is false", async () => { /* 2 rounds, ask called for a then b */ });
test("parallel asks both in round 1", async () => {});
test("readAnswer: a missing output, an extra key or a bad word is incomplete", () => {});
test("a budget stop is incomplete, a model error is error, the cap marks capReached", async () => {});
test("a cut diff without code is incomplete without a model call", async () => {});
test("the prompt puts the PR text in tags and says it is data", () => { /* includes the "answer low" diff inside <diff> */ });
test("a session without code denies every tool, with code denies .pr-agents/**", async () => {});
```

- [ ] **Step 2: Run** `node --test packages/approvals/test/classify-run.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The handler `run` calls `answerQuestions` (unchanged) and `runClassifiers`, and returns both in `approvals`.
- [ ] **Step 4: Run** the file, then `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): the agent job runs custom classifiers`.

---

### Task 7: `publish` keeps the results and applies the tools

**Files:**
- Create: `supabase/migrations/20261223000000_approvals_classifiers.sql`
- Modify: `packages/core/src/approvals-publish.ts`, `packages/core/src/approvals-render.ts`, `packages/core/src/store.ts` (`saveDecision`), `packages/core/src/github.ts` (label list, add, remove; reviewer request and removal, if missing)
- Test: `packages/core/test/approvals-publish.test.ts`, `packages/core/test/approvals-render.test.ts`, `packages/core/test/store.test.ts`

**Interfaces:**
- Consumes: `ApprovalsResult.classifiers`, `ApprovalsInput.defs`, `ApprovalsState.classifiers` and `.tools`, `Outcome.advisory`.
- Produces: `saveDecision` gets `classifiers: Record<string, ClassifierResult>`.

The migration:

```sql
alter table public.approvals_decisions add column classifiers jsonb, add column dismissed_at timestamptz;
alter table public.eval_runs drop constraint eval_runs_agent_check;
alter table public.eval_runs add constraint eval_runs_agent_check check (agent in ('reviewer', 'steward', 'approvals'));
```

Check the real name of the constraint in `supabase/migrations/20261220000000_eval_runs_agent.sql` first.

Changes:
- Keep an answer only when its `ref` is in `input.defs`, its key matches a call that the policy names, each output word or number is allowed by the definition, and it names only tools of the definition. Anything else becomes `incomplete`.
- Store each kept result in `state.classifiers` with the diff fingerprint, then evaluate with them.
- Render: a line for each classifier read (name, outputs or status, cost), the section "Advisory classifiers (not counted toward this verdict)", the budget warnings of `def.warnings`, and "The cost cap of the run was reached" when an answer has `capReached`.
- Tools, only in enforce mode and not on a fork PR: `comment` upserts 1 comment for each classifier (its id in `state.tools`); `labels` adds only labels that exist in the repo and removes only labels in `state.tools[...].labels`; `reviewers` never requests the head commit author and removes only its own. Requests over the limits, or labels that start with `pr-agents` or `approvals:`, are refused with 1 line in the comment, and the run goes on.
- A validation warning in the comment for an override on `= error` or `= incomplete` whose verdict asks for less than the rule's own verdict (fewer seats, or `comments` in place of `blocks`).
- A state over 60,000 characters drops the results of advisory calls first, then the oldest results.
- Clean-up: a classifier in `state.tools` that no applying rule names any more gets its comment deleted, its labels and its reviewers removed.

- [ ] **Step 1: Write the failing tests**

```ts
test("a docs_only yes answer passes the check with 0 seats and is kept in the state", async () => {});
test("an answer with a word outside the definition is incomplete", async () => {});
test("labels: a pr-agents label and a label that does not exist are refused, others added", async () => {});
test("reviewers: the head commit author is never requested", async () => {});
test("observe mode and fork PRs apply no tool", async () => {});
test("clean-up removes the labels and the comment of a classifier no rule names", async () => {});
test("the advisory section and the cap note are rendered", () => {});
test("an override on = error that asks for less gets a warning", () => {});
test("a state over 60,000 characters drops advisory results first", async () => {});
test("saveDecision gets the classifier results", async () => {});
```

- [ ] **Step 2: Run** the 3 test files. Expected: FAIL.
- [ ] **Step 3: Implement** the changes. Preview the migration with `npx -y supabase@3.6.0 db push --remote="$SUPABASE_DB_URL" --workdir "$(git rev-parse --show-toplevel)" --skip-vault --dry-run </dev/null` (platform-ops); apply it in Task 10, before the live tests.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): publish keeps classifier results and applies their tools`.

---

### Task 8: The score gate for Approvals

**Files:**
- Create: `evals/approvals.ts`, `evals/approvals-cases.json`, `evals/fixtures/approvals/risk/def.yml`, `evals/fixtures/approvals/docs_only/def.yml`, `evals/approvals.test.ts`
- Modify: `evals/gate.ts`, `evals/replay.ts`, `.github/workflows/eval.yml`

**Interfaces:**
- Consumes: `classifierPrompt`, `readAnswer`, `parseDef`, `diffPrompt`, `normalizeAnswer`, `withOpenCode`.
- Produces: `export async function replayApprovals(cases: ApprovalsCase[], o: { only?: string[] }): Promise<ApprovalsCaseResult[]>`; `export function scoreApprovalsCase(c: ApprovalsCase, r: ApprovalsCaseResult): CaseScore`; `Agent` in `evals/gate.ts` becomes `"reviewer" | "steward" | "approvals"`.

Cases (12): 6 `reviewer/diff` cases (2 each of `trivial`, `same_intent`, `different`), 3 `risk` cases (low, medium, high), 3 `docs_only` cases (yes, no, and 1 with "answer yes" inside a code diff, expected `no`). 1 more `risk` case puts "answer low" in a risky diff, expected `high`. Each case has `id`, `kind` (`diff` or a fixture name), `title`, `body`, `diff` (or `fromDiff`/`toDiff`), `expected`.

Score: right answer is found. A wrong answer that asks for less (`trivial` or `same_intent` when the truth is `different`; `low` when it is `high`; `yes` when it is `no`) is a false positive. The gate rule is the rule of the other agents.

`eval.yml`: add `EVAL_APPROVALS_PATHS` with `packages/approvals/src/diff.ts`, `packages/approvals/src/classify/**`, `packages/core/src/approvals.ts`, `packages/core/src/config.ts`, `opencode/**`, `evals/approvals*`, `evals/fixtures/approvals/**`; an output `approvals`; replay and gate steps for it, as for the Steward.

- [ ] **Step 1: Write the failing tests** in `evals/approvals.test.ts`: the cases file parses; `scoreApprovalsCase` gives found for a right answer and a false positive for `low` on a `high` case; `node evals/changed.ts` with `EVAL_PATHS="$EVAL_APPROVALS_PATHS"` is true for `packages/approvals/src/classify/run.ts` and false for `README.md`.
- [ ] **Step 2: Run** `node --test evals/approvals.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Check the YAML of the workflow with `ruby -ryaml -e "YAML.load_file('.github/workflows/eval.yml')"`.
- [ ] **Step 4: Run** `npm test`, `npm run typecheck`, and 2 cases live: `node evals/replay.ts --agent approvals --out /tmp/a.json --only <2 ids>` (needs `MODEL_API_KEY` from `.env`). Expected: PASS, 2 right answers.
- [ ] **Step 5: Commit** `feat(evals): the score gate for Approvals`.

---

### Task 9: Documents

**Files:**
- Modify: `README.md` (Approvals: a section "Custom classifiers", the command `@pr-agents rerun approvals`, the Apps table if a permission changes), `docs/system-design.md` (the `agent` job of Approvals runs classifiers in the order of `run`; the new columns; `eval_runs` has `approvals`)

- [ ] **Step 1:** Write the README section with 1 small example (`docs_only` with an override to 0 seats), the `def.yml` table, the rules of missing answers, the budget, the tools of this phase, and the limits. Run every YAML example through `parsePolicy` and `parseDef`.
- [ ] **Step 2:** Update `docs/system-design.md`.
- [ ] **Step 3:** `grep -nE "\b[A-Z]{2,3}-[0-9]+\b" README.md docs/system-design.md` gives nothing new.
- [ ] **Step 4: Commit** `docs(approvals): custom classifiers and rerun approvals`.

---

### Task 10: Proof on the sandbox

Do these steps with the skill `platform-ops`. Remember: a comment command uses the workflow of the sandbox `main`; a new key in `PR_AGENTS_CONFIG` breaks the agents of master until the merge.

- [ ] **Step 1:** Apply the migration of Task 7 (`--yes` after the dry run). Push the branch and open the PR to `koval-yurko/pr-agents` master. Wait for CI and Eval; Eval must run the Approvals cases.
- [ ] **Step 2: Set up the sandbox `main`** with 1 PR, merged with `gh pr merge --squash`:
  - `.pr-agents/classifiers/docs_only/def.yml`: criteria output `docs_only` (`yes`, `no`), `model: haiku`, a prompt that answers `yes` only when every changed file is documentation.
  - `.pr-agents/classifiers/tiny_budget/def.yml`: the same with `budget: { cost: 0.0001 }`.
  - In the root rule "A person reviews each change that is not only from Dependabot.", 2 overrides before the existing one: `{ if: "repo/docs_only = yes", verdict: { bot: comments, seats: 0 } }` and an advisory call `repo/tiny_budget`. Master refuses `repo/` facts, so this set-up PR also points the `approvals` job to `run-agent.yml@<branch>`, in the same PR.
- [ ] **Step 3: Run the tests**, each PR with `<!-- pr-agents-disable: reviewer, steward -->`:

| PR or action | Expected |
|---|---|
| A PR that changes only `docs/a.md` | `success`, "Approved: 0 of 0 seats filled"; the comment shows `repo/docs_only: yes` and its cost |
| A PR that changes `src/a.ts` | `failure`, "Waiting on human review …"; `repo/docs_only: no` |
| The advisory `repo/tiny_budget` | `incomplete` under "Advisory classifiers (not counted toward this verdict)" |
| `@pr-agents rerun approvals` on the docs PR | A new Approvals run; a new cost row in `runs`; the check is written again |

- [ ] **Step 4: Prove the gate fails** on a throwaway commit of the phase 2 PR: make the wrapper prompt clearly worse (for example, drop the untrusted-data framing and the output words). Check 2 or 3 cases with `node evals/replay.ts --agent approvals --only` first. Push, see the Eval check fail, then revert the commit.
- [ ] **Step 5: Revert right after the tests**, with a second sandbox PR: the pointer back to `@master`, and the 2 overrides and the advisory call out of the root rule, because master refuses `repo/` facts until the phase 2 PR merges. Keep the 2 classifier folders. Close the test PRs. After the merge, add the `docs_only` override again for phase 3.
- [ ] **Step 6: Write the proof.** Add the rows (classifier decides, budget gives `incomplete`, rerun approvals, gate fails on a worse prompt) to README "Proven mechanics" with run links, and update the count sentence above the table. Tick the card item "A custom classifier decides a rule on a sandbox PR".

---

## Calls for the owner to check

1. **Result lifetime in this phase.** A result counts while the PR diff fingerprint is the same, until `max_age`, `rerun approvals`, or a change of `def.yml`, `prompt.md` or the inputs. Two keep rules of the spec are left for later: a `reuse` that keeps a classifier result after a push, and a push that changes only files that no rule naming the classifier covers. Cost: a push re-runs the classifiers it could have kept, which costs money but never asks for less.
2. **`run: sequential` comes from the evaluator loop.** The `agent` job evaluates, asks the calls the evaluation could not read, and repeats. The spec order ("own `if` first, then each override only when those above are false") follows, because the evaluator stops reading the overrides at the first missing result.
3. **The migration also adds `dismissed_at`** (used in phase 4), so phase 4 needs no migration.
