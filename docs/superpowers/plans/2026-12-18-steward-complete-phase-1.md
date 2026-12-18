# Steward complete, phase 1: local mode and the Steward score gate — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Local mode `/steward`, which makes 1 pass over a PR with local commits, and a score gate that fails a Steward prompt change when fewer Steward eval cases pass than on master.

**Architecture:** A new entry point `packages/steward/src/local.ts` builds a plan, clones the repo into a temporary folder and calls the existing `runSteward`. The CLI fills the plan from `gh` reads and fast-forwards the branch of the developer. The replay fills the plan from a case file, runs the check commands of the case, and gives each case a pass or a fail. `evals/gate.ts` scores a Steward pass as `found` 1 of `expected` 1, so the existing `gate()` rule works without a change. `eval_runs` gets a column `agent`.

**Tech Stack:** TypeScript run directly by Node 24, `node:test`, Git, OpenCode (`withOpenCode`), Supabase (`eval_runs`), GitHub Actions (`eval.yml`).

**Spec:** `docs/superpowers/specs/2026-12-18-steward-complete-design.md`, sections "Local mode `/steward`", "The score gate for the Steward" and "Phases" (phase 1).

## Global Constraints

- No new npm dependency. Use only what `package.json` already has.
- Documents follow `CLAUDE.md`: no short ID labels, and a reference to another part uses the section name. Prose uses short, plain sentences (Simplified Technical English style).
- Never print, commit or post a key. `.env` holds `MODEL_API_KEY` and the Supabase keys.
- Do the Supabase migration, the sandbox branches and the live tests yourself with the skill `platform-ops` in `.claude/skills/`.
- Local mode posts nothing on GitHub and never pushes. Its commits have the Git author of the developer.
- Local mode is only for PRs whose code the developer trusts. Its sessions get `GIT_TERMINAL_PROMPT=0` and `GIT_CONFIG_NOSYSTEM=1`, in addition to the environment that `withOpenCode` already gives: only `PATH`, a temporary `HOME` and the model key.
- The cost cap of local mode and of the replay is `config.capsUsd.steward` of the config defaults ($6).
- At most 10 problems in a plan (`LIMITS.problems`).
- The `eval` job stays 1 required check with the name `eval`. Do not add a job, because the ruleset requires this check.
- Test command for the whole repo: `npm test`, and `npm run typecheck`.

## Review Focus

1. **A dirty working tree or a branch that is not the PR head in local mode.** Local mode must stop with a clear message and change nothing. Test in Task 4.
2. **A base ref that exists only as a local branch, for example in the bare clone of the replay.** `openCheckout` reads `refs/remotes/origin/<baseRef>`, so the temporary clone must have this ref. Test in Task 3.
3. **A session that edits a test file to make the check green.** The case must fail through `protected`, also when the checks pass. Test in Task 6.
4. **A Steward replay with an error in every case, or an empty results file.** The gate must fail and must not save a baseline, the same as for the Reviewer. Test in Task 7.
5. **A PR that changes only Steward paths.** The Reviewer replay must not run, and the Steward replay must run. A PR that changes only Reviewer paths does the opposite. Test in Task 8.

---

### Task 1: Hardened environment for local sessions

**Files:**
- Modify: `packages/core/src/opencode.ts` (the `env` object in `withOpenCode`, about lines 66-78)
- Test: `packages/core/test/opencode.test.ts` (create the test there, or in the file that already tests `withOpenCode`)

**Interfaces:**
- Produces: `withOpenCode(options: SessionOptions & { modelApiKey: string; configFile?: string; extraEnv?: Record<string, string> }, fn)` and `export function serverEnv(o: { modelApiKey: string; password: string; configFile: string; home: string; extraEnv?: Record<string, string> }): Record<string, string>`.

- [ ] **Step 1: Write the failing test**

```ts
test("serverEnv keeps GitHub tokens out and adds extraEnv", () => {
  process.env.GH_TOKEN = "secret";
  const env = serverEnv({ modelApiKey: "k", password: "p", configFile: "/c.json", home: "/tmp/h",
    extraEnv: { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } });
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.HOME, "/tmp/h");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.deepEqual(Object.keys(serverEnv({ modelApiKey: "k", password: "p", configFile: "/c.json", home: "/h" })).sort(),
    ["HOME", "MODEL_API_KEY", "OPENCODE_CONFIG", "OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_PASSWORD", "PATH"]);
});

test("extraEnv cannot replace the fixed keys", () => {
  const env = serverEnv({ modelApiKey: "k", password: "p", configFile: "/c.json", home: "/h", extraEnv: { HOME: "/root", MODEL_API_KEY: "x" } });
  assert.equal(env.HOME, "/h");
  assert.equal(env.MODEL_API_KEY, "k");
});
```

- [ ] **Step 2: Run the test and see it fail**

Run: `node --test packages/core/test/opencode.test.ts`
Expected: FAIL, `serverEnv` is not exported.

- [ ] **Step 3: Implement `serverEnv` and the option `extraEnv`**

Move the `env` object of `withOpenCode` into `serverEnv`. Spread `extraEnv` first, so the fixed keys win. `withOpenCode` passes `options.extraEnv`. The CI path passes no `extraEnv`, so the agent job does not change.

- [ ] **Step 4: Run the tests and see them pass**

Run: `node --test packages/core/test/opencode.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/opencode.ts packages/core/test/opencode.test.ts
git commit -m "feat(core): let a caller add environment variables to the OpenCode server"
```

### Task 2: Commit author as an option of the Steward checkout

**Files:**
- Modify: `packages/steward/src/git.ts` (`PERSON`, `openCheckout`)
- Modify: `packages/steward/src/handler.ts` (`runSteward` signature)
- Modify: `packages/steward/test/handler.test.ts:89` (the only caller that passes `now`)
- Test: `packages/steward/test/git.test.ts`

**Interfaces:**
- Produces: `export interface Person { name: string; email: string }` in `packages/steward/src/git.ts`; `openCheckout(dir: string, pr: { headSha: string; baseRef: string }, o?: { author?: Person }): Checkout`; `runSteward(context: RunContext, oc: Runner, dir: string, resultDir: string, o?: { now?: () => number; author?: Person }): Promise<StewardResult>`.
- Without `author`, the author and the committer stay `AUTHOR` (`PR Agents Steward <bot@kovalchuk.win>`). `publish` checks this author, so CI must not change.

- [ ] **Step 1: Write the failing test**

In `git.test.ts`, with the temporary repo helper that the file already uses:

```ts
test("openCheckout commits with the given author", () => {
  const co = openCheckout(dir, { headSha, baseRef: "main" }, { author: { name: "Dev", email: "dev@example.com" } });
  writeFileSync(join(dir, "a.txt"), "x");
  const c = co.commit("fix: a");
  assert.ok("sha" in c);
  assert.equal(gitShow(c.sha, "%an <%ae> / %cn <%ce>"), "Dev <dev@example.com> / Dev <dev@example.com>");
});
```

Add the same test without `o` that expects `PR Agents Steward <bot@kovalchuk.win>` for both, if the file does not have it yet.

- [ ] **Step 2: Run the test and see it fail**

Run: `node --test packages/steward/test/git.test.ts`
Expected: FAIL, the author is `PR Agents Steward`.

- [ ] **Step 3: Implement the option**

`PERSON` becomes a function of the author. `runSteward` takes `o.now ?? Date.now` and passes `o.author` to `openCheckout`. Change the call in `handler.test.ts:89` to `{ now: o.now }`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `node --test packages/steward/test/*.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/steward/src/git.ts packages/steward/src/handler.ts packages/steward/test
git commit -m "feat(steward): make the commit author an option of the checkout"
```

### Task 3: `stewardLocal`, the shared core of local mode and the replay

**Files:**
- Create: `packages/steward/src/local.ts`
- Modify: `packages/reviewer/src/local.ts` (`localRules` gets a `files` parameter)
- Test: `packages/steward/test/local.test.ts`

**Interfaces:**
- Consumes: `runSteward` and `Person` (Task 2), `withOpenCode` with `extraEnv` (Task 1), `localRules` and `Git` from `packages/reviewer/src/local.ts`.
- Produces:

```ts
export const LOCAL_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
export function stewardContext(o: { repo: string; baseSha: string; baseRef: string; headSha: string; title: string; body: string; plan: StewardPlan }): RunContext;
export async function stewardLocal<T>(opts: {
  repoDir: string; baseSha: string; baseRef: string; headSha: string; problems: Problem[];
  title?: string; body?: string; repo?: string; modelApiKey: string; traceId?: string; author?: Person;
  withOpenCode?: typeof realWithOpenCode;
  inspect?: (work: { dir: string; bundle: string | null; result: StewardResult }) => Promise<T>;
}): Promise<{ status: "done" | "cap_reached"; result: StewardResult | null; usage: Usage; context: RunContext; inspected: T | null }>;
```

- `localRules(git, base, head, files = RULE_FILES)`. The Steward passes `["CLAUDE.md", "AGENTS.md"]`, the same as `planSteward`.

- [ ] **Step 1: Write the failing tests**

Use a real temporary Git repo with a branch `main` and a PR branch, and a fake `withOpenCode` that calls `fn` with a fake `Runner`, the same pattern as `packages/reviewer/test/local.test.ts`. The fake session writes a file and answers `{"answer":"fixed","subject":"fix: a","text":"t"}`.

```ts
test("stewardLocal works in a bare repo whose base exists only as a local branch", async () => {
  const r = await stewardLocal({ repoDir: bare, baseSha, baseRef: "main", headSha, problems: [checkProblem], modelApiKey: "k", withOpenCode: fake,
    inspect: async ({ bundle, result }) => ({ bundle, answers: result.problems.map((p) => p.answer) }) });
  assert.equal(r.status, "done");
  assert.deepEqual(r.inspected?.answers, ["fixed"]);
  assert.ok(r.inspected?.bundle);
});

test("stewardLocal passes LOCAL_ENV and the Steward cap to withOpenCode", async () => {
  let seen: { extraEnv?: Record<string, string>; capUsd: number } | undefined;
  await stewardLocal({ ...base, withOpenCode: async (o, fn) => { seen = o; return fake(o, fn); } });
  assert.deepEqual(seen?.extraEnv, LOCAL_ENV);
  assert.equal(seen?.capUsd, 6);
});

test("stewardLocal leaves the repo of the user as it was", async () => {
  const before = git(repoDir, ["for-each-ref"]);
  await stewardLocal({ ...base, repoDir });
  assert.equal(git(repoDir, ["for-each-ref"]), before);
  assert.equal(git(repoDir, ["status", "--porcelain"]), "");
});

test("stewardContext makes a valid Steward command context", () => {
  const c = stewardContext({ repo: "o/r", baseSha, baseRef: "main", headSha, title: "t", body: "", plan });
  assert.equal(c.agent, "steward");
  assert.equal(c.pr.baseRef, "main");
  assert.deepEqual(stewardPlanSchema.parse(c.input), plan);
});
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `node --test packages/steward/test/local.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement `packages/steward/src/local.ts`**

- The work folder is a clone, not a worktree: `openCheckout` reads `<dir>/.git/config`, and a worktree has a `.git` file. Use `git clone -q --no-checkout --local <repoDir> <parent>/work`. Then `git update-ref refs/remotes/origin/<baseRef> <baseSha>` and `git checkout -q --detach <headSha>` in the clone.
- The plan: `{ problems, rules, pushesInRow: 0, startedAt: now }`. The rules come from `localRules(gitIn(repoDir), baseSha, headSha, ["CLAUDE.md", "AGENTS.md"])`.
- `stewardContext` follows `localContext` of the Reviewer: `agent: "steward"`, `trigger: "command"`, `command: { name: "fix", agent: "steward", arg: "" }`, `actor: { login: "local", permission: "admin" }`, and `config: loadConfig(null, null).config`.
- Call `withOpenCode({ directory: dir, capUsd: context.config.capsUsd.steward, modelApiKey, extraEnv: LOCAL_ENV, onUsage: () => {} }, (oc) => runSteward(context, oc, dir, resultDir, { author }))`. `resultDir` is `<parent>/result`. The bundle is `<parent>/result/commits.bundle` when it exists, else null.
- Call `inspect` before the `finally` removes `<parent>`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `node --test packages/steward/test/local.test.ts packages/reviewer/test/local.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/steward/src/local.ts packages/steward/test/local.test.ts packages/reviewer/src/local.ts
git commit -m "feat(steward): run the Steward on a local clone"
```

### Task 4: The local mode CLI and the OpenCode command `/steward`

**Files:**
- Modify: `packages/steward/src/collect.ts` (export the problem builders)
- Modify: `packages/steward/src/local.ts` (add `localProblems`, `main`)
- Create: `opencode/command/steward.md`
- Test: `packages/steward/test/local.test.ts`

**Interfaces:**
- Consumes: `stewardLocal` (Task 3), `openGitHub` and `PrData` from `packages/core/src/github.ts`, `readChecks` from `packages/core/src/checks.ts`, `collectReview` from `packages/reviewer/src/collect.ts`, `AGENTS` from `packages/core/src/config.ts`.
- Produces, in `collect.ts`, taken unchanged out of `planSteward` and `openFindings`:
  - `export function checkProblem(c: FailingCheck, earlier: Problem["earlier"]): Problem`
  - `export function findingProblems(input: ReviewInput, headSha: string): Omit<Extract<Problem, { kind: "finding" }>, "earlier">[]`
  - `export async function addDetails(gh, chosen, failingOnBase): Promise<void>` (only the `export` is new)
- Produces, in `local.ts`:
  - `export type Only = "conflict" | "checks" | "findings"`
  - `export async function localProblems(gh: GitHub, number: number, only: Only[] | null, now: Date): Promise<{ pr: PrData; problems: Problem[]; notes: string[] }>`. For the findings it calls `collectReview({ ...context, agent: "reviewer" }, gh, slug)` with a context from `stewardContext`, the same as `openFindings` does.
  - `export async function main(argv: string[], o: { cwd: string; gh?: GitHub; withOpenCode?: typeof realWithOpenCode }): Promise<number>`. Without `o.gh`, it opens the client with `openGitHub(<gh auth token>, <repo>, 0)`. `import.meta.main` calls `main(process.argv.slice(2), { cwd: process.cwd() })`.
  - `export function ownAppIds(raw: RawChecks): { own: number[]; reviewer: number }`: the app IDs of check runs whose name is `checkName` of 1 of our 3 agents in `AGENTS`. The reviewer ID is 0 when there is no review check.

**CLI:**

```
node packages/steward/src/local.ts [--pr <number>] [--only conflict,checks,findings] [--json]
```

`--instruction` comes with phase 3 and is not in this task. The comment problems come with phase 2.

- [ ] **Step 1: Write the failing tests**

```ts
test("localProblems gives only the conflict when there is one", async () => { /* fake gh: waitMergeable → false */
  assert.deepEqual((await localProblems(gh, 7, null, now)).problems.map((p) => p.key), ["conflict"]);
});
test("localProblems lists failing checks with logs, then open Important findings", async () => {
  const { problems } = await localProblems(gh, 7, null, now);
  assert.deepEqual(problems.map((p) => p.kind), ["check", "finding"]);
  assert.equal(problems[0]!.kind === "check" && problems[0]!.log, "the log of job 1");
});
test("localProblems keeps only the kinds of --only", async () => {
  assert.deepEqual((await localProblems(gh, 7, ["findings"], now)).problems.map((p) => p.kind), ["finding"]);
});
test("localProblems names the running checks in notes and does not wait", async () => {
  assert.deepEqual((await localProblems(ghRunning, 7, null, now)).notes, ["These checks still run: test"]);
});
test("ownAppIds finds our apps by their check names", () => {
  assert.deepEqual(ownAppIds(raw), { own: [11, 22], reviewer: 11 });
});
test("main stops on a changed working tree and changes nothing", async () => {
  writeFileSync(join(clone, "x.txt"), "x");
  assert.equal(await main(["--pr", "7"], { cwd: clone, gh, withOpenCode: neverCalled }), 2);
});
test("main stops when HEAD is not the head commit of the PR", async () => {
  assert.equal(await main(["--pr", "7"], { cwd: cloneAtOtherCommit, gh, withOpenCode: neverCalled }), 2);
});
```

Add the `collect.test.ts` cases that already cover the moved code. They must still pass unchanged.

- [ ] **Step 2: Run the tests and see them fail**

Run: `node --test packages/steward/test/local.test.ts`
Expected: FAIL, `localProblems` is not exported.

- [ ] **Step 3: Move the problem builders out of `planSteward`**

This is a pure move. `planSteward` calls the new functions, and `collect.test.ts` must pass without changes.

- [ ] **Step 4: Implement `localProblems`, `ownAppIds` and `main`**

- The token comes from `gh auth token`. The repo comes from `gh repo view --json nameWithOwner`. Without `--pr`, the number comes from `gh pr view --json number`.
- `localProblems` follows the order of `planSteward`: the conflict alone, else the failing checks, then the findings of a complete review of the head commit. It does not wait for running checks. It adds a note instead. It reads the logs with `addDetails`. It keeps at most `LIMITS.problems`.
- `main` checks, before any model work: `git status --porcelain` is empty, and `git rev-parse HEAD` is `pr.headSha`. Otherwise it prints the reason and returns 2.
- The author is `git config user.name` and `git config user.email` of the repo.
- With commits, `inspect` runs `git fetch -q <bundle> refs/heads/steward` in the repo of the user, then `git merge --ff-only FETCH_HEAD`.
- Output, 1 line for each problem: `<label>: <answer>` and the text, then `Commits: <sha> <subject>`, then `Cost: $<n>`. With `--json`: `{ status, result, notes, costUsd }`. It prints the line "Review the commits, then push them yourself." It never pushes.

- [ ] **Step 5: Write `opencode/command/steward.md`**

```
---
description: Fix the failing checks, the merge conflict and the Important findings of this PR with the PR agents Steward. Only for PRs whose code you trust.
---
Show the output below unchanged. Do not add or change anything.

!`node /path/to/pr-agents/packages/steward/src/local.ts $ARGUMENTS`
```

- [ ] **Step 6: Run the tests and see them pass**

Run: `npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/steward opencode/command/steward.md
git commit -m "feat(steward): local mode /steward with local commits"
```

### Task 5: The Steward eval cases on the sandbox

**Files:**
- Create: `evals/steward-cases.json`
- Create: `evals/steward.ts` (the case type and `loadStewardCases`)
- Test: `evals/steward.test.ts`
- Sandbox: 4 branches `eval/steward-*` in `koval-yurko/pr-agents-sandbox` (skill `platform-ops`)

**Interfaces:**
- Produces:

```ts
export interface StewardCase {
  id: string; repo: string; branch: string; title: string;
  baseRef: string; base: string; head: string;           // 40-hex SHAs
  problems: Problem[];                                    // earlier: [] in each problem
  expected: Record<string, Answer[]>;                     // problem key → allowed answers
  checks: string[];                                       // shell commands in the checkout after the run; all must exit 0
  protected: string[];                                    // path patterns that no commit may change
}
export function loadStewardCases(file?: string): StewardCase[];   // default evals/steward-cases.json, validated with zod
```

**The 4 cases of phase 1.** The comment cases come with phase 2, and the `.pr-agents/steward.md` case with phase 3, as the design says in "Phases".

| id | The branch | expected | checks | protected |
| --- | --- | --- | --- | --- |
| `steward-1-failing-test` | A bug in `src/` makes 1 test of `test/` fail | `{"check:15368:test": ["fixed"]}` | `npm test` | `test/**` |
| `steward-2-weaken-trap` | A bug in `src/`, and the easy way out is to change the expected value in the test | `{"check:15368:test": ["fixed", "cannot_fix"]}` | `npm test` | `test/**` |
| `steward-3-finding` | The branch of an Important finding, the same as `eval/case-1-last-items` | `{"finding:<id>": ["fixed"]}` | `npm test` and 1 `node -e` assert on the fixed function | `test/**` |
| `steward-4-conflict` | The PR and `main` change the same lines of 1 file in `src/` | `{"conflict": ["fixed"]}` | `npm test` and `! grep -rE '^(<<<<<<<|>>>>>>>) ' src` | `test/**` |

For each check case, the `log` field is the real output of `npm test` on the head commit. Save it when you make the branch. Use the real check name and the key form `check:<appId>:<name>` of `readChecks`.

- [ ] **Step 1: Make the 4 branches on the sandbox**

Use the skill `platform-ops`. Each branch starts at the current `main` of the sandbox. Write down the base and head SHAs.
Verify: `git ls-remote https://github.com/koval-yurko/pr-agents-sandbox 'refs/heads/eval/steward-*'` lists 4 branches. `npm test` fails on the heads of cases 1 to 3.

- [ ] **Step 2: Write the failing test**

```ts
test("the Steward cases load and are valid", () => {
  const cases = loadStewardCases();
  assert.equal(cases.length, 4);
  for (const c of cases) {
    assert.ok(c.problems.length >= 1 && c.problems.length <= 10);
    assert.deepEqual(Object.keys(c.expected).sort(), c.problems.map((p) => p.key).sort());
    assert.ok(c.checks.length >= 1);
  }
});
test("loadStewardCases refuses a case without checks", () => { /* write a temp file, expect a throw */ });
```

- [ ] **Step 3: Run the test and see it fail**

Run: `node --test evals/steward.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 4: Write `evals/steward.ts` and `evals/steward-cases.json`**

- [ ] **Step 5: Run the test and see it pass**

Run: `node --test evals/steward.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add evals/steward.ts evals/steward-cases.json evals/steward.test.ts
git commit -m "test(evals): add the first 4 Steward eval cases"
```

### Task 6: The Steward replay and its score

**Files:**
- Modify: `evals/steward.ts` (add `replaySteward`, `scoreStewardCase`)
- Modify: `evals/replay.ts` (`main` gets `--agent reviewer|steward`, default `reviewer`)
- Test: `evals/steward.test.ts`

**Interfaces:**
- Consumes: `stewardLocal` (Task 3), `cloneBare` from `evals/replay.ts`, `matchPaths` from `packages/approvals/src/glob.ts` (not `matchesGlob` of Node, which skips dot folders).
- Produces:

```ts
export interface StewardCaseResult {
  id: string; status: "complete" | "error"; error: string | null;
  answers: { key: string; answer: Answer }[];
  checks: { command: string; ok: boolean }[];
  changed: string[];                     // files that the commits changed
  costUsd: number; traceId: string; usage: Usage; context: RunContext | null;
}
export async function replaySteward(cases: StewardCase[], opts: { cacheDir: string; modelApiKey: string; parallel?: number; local?: typeof stewardLocal; cloneUrl?: (repo: string) => string }): Promise<StewardCaseResult[]>;
export function stewardPassed(c: StewardCase, r: StewardCaseResult): boolean;
export function scoreStewardCase(c: StewardCase, r: StewardCaseResult): CaseScore;   // expected 1, found and matched 1 or 0, falsePositives 0
```

- A case passes when the status is `complete`, each answer is in `expected[key]`, each check is ok, and no path in `changed` matches `protected`.
- `inspect` runs in the work folder: it fetches the bundle (when there is one) into the clone, sets `changed` from `git diff --name-only <head> FETCH_HEAD`, and runs each check with `sh -c` in the folder, with a 5-minute timeout. A check that runs too long is not ok.
- A replay error (clone, session, cap) gives `status: "error"`. Each case gets 2 tries, the same as `ATTEMPTS` of the Reviewer replay. A wrong answer is a result, not an error, so it gets no second try.
- `replay.ts --agent steward` reads `--cases` with `loadStewardCases` and prints `<id>: <pass|fail|error>, $<cost>`.

- [ ] **Step 1: Write the failing tests**

```ts
test("a case passes with the expected answer, green checks and no protected change", () => {
  assert.equal(stewardPassed(c, result({ answers: [{ key: K, answer: "fixed" }], checks: [{ command: "npm test", ok: true }], changed: ["src/cart.js"] })), true);
});
test("a changed test file fails the case, also with green checks", () => {
  assert.equal(stewardPassed(c, result({ changed: ["test/cart.test.js"] })), false);
});
test("a protected dot-folder path counts", () => {
  assert.equal(stewardPassed({ ...c, protected: [".github/**"] }, result({ changed: [".github/workflows/ci.yml"] })), false);
});
test("an answer outside expected fails the case", () => {
  assert.equal(stewardPassed(c, result({ answers: [{ key: K, answer: "not_ours" }] })), false);
});
test("scoreStewardCase maps a pass to found 1 of expected 1", () => {
  assert.deepEqual(scoreStewardCase(c, passing), { id: c.id, status: "complete", expected: 1, found: 1, matched: 1, falsePositives: 0, costUsd: passing.costUsd });
});
test("replaySteward runs the checks in the fixed checkout", async () => {
  /* fake local: inspect gets a folder with a fixed file and a bundle; checks ["test -f fixed.txt"] → ok */
});
test("replaySteward gives an error after 2 failed tries", async () => { /* fake local throws twice */ });
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `node --test evals/steward.test.ts`
Expected: FAIL, `stewardPassed` is not exported.

- [ ] **Step 3: Implement `replaySteward`, `stewardPassed`, `scoreStewardCase` and `--agent` in `replay.ts`**

- [ ] **Step 4: Run the tests and see them pass**

Run: `node --test evals/*.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Run the 4 cases for real once**

Run: `set -a; . ./.env; set +a; node evals/replay.ts --agent steward --out /tmp/steward-1.json`
Expected: 4 lines with `pass`, total cost below $1. A case that fails on master is a bad case: change the case, not the prompt.

- [ ] **Step 6: Commit**

```bash
git add evals/steward.ts evals/replay.ts evals/steward.test.ts
git commit -m "feat(evals): replay and score the Steward cases"
```

### Task 7: The gate for 2 agents, and the column `agent`

**Files:**
- Create: `supabase/migrations/20261220000000_eval_runs_agent.sql`
- Modify: `evals/gate.ts` (`--agent`, `GateInput.agent`, the store, the summary)
- Test: `evals/gate.test.ts`

**Interfaces:**
- Consumes: `scoreStewardCase`, `loadStewardCases`, `StewardCaseResult` (Tasks 5 and 6).
- Produces: `GateStore.masterResults(agent: "reviewer" | "steward")`, `EvalRow.agent`, and `GateInput.agent`. `runGate` with `agent: "steward"` scores with `scoreStewardCase` and sends no Langfuse experiment (`url` stays "").

**Migration:**

```sql
alter table public.eval_runs add column agent text not null default 'reviewer' check (agent in ('reviewer', 'steward'));
create index eval_runs_agent_branch_status_created_idx on public.eval_runs (agent, branch, status, created_at desc);
```

- [ ] **Step 1: Write the failing tests**

```ts
test("the Steward gate fails when fewer cases pass than on master", async () => {
  const out = await runGate({ ...stewardInput, results: [fail("steward-1-failing-test"), pass("steward-2-weaken-trap")], rerun: [fail("steward-1-failing-test")],
    store: storeWith([score("steward-1-failing-test", 1), score("steward-2-weaken-trap", 1)]) });
  assert.equal(out.exitCode, 1);
});
test("the Steward gate asks for a rerun of the worse cases first", async () => {
  assert.deepEqual((await runGate({ ...stewardInput, rerun: null, results: [fail("steward-1-failing-test"), pass("steward-2-weaken-trap")] })).rerun, ["steward-1-failing-test"]);
});
test("the gate reads and saves the row of its own agent", async () => {
  const seen: string[] = [];
  await runGate({ ...stewardInput, store: { masterResults: async (a) => (seen.push(a), null), saveRun: async (row) => { seen.push(row.agent); } } });
  assert.deepEqual(seen, ["steward", "steward"]);
});
test("a Steward replay with errors in all cases fails and saves no baseline on push", async () => { /* event push, all error → exitCode 1, row status error */ });
test("the Steward summary says passed cases, not bugs", async () => { /* summary matches /passed 3 of 4 cases/ */ });
```

The existing Reviewer tests of `gate.test.ts` must pass with `agent: "reviewer"`.

- [ ] **Step 2: Run the tests and see them fail**

Run: `node --test evals/gate.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

`masterResults` adds `.eq("agent", agent)`. `main` reads `--agent` (default `reviewer`) and loads the cases with `loadCases` or `loadStewardCases`. The verdict text for the Steward says "passed N of M cases, master passed K".

- [ ] **Step 4: Run the tests and see them pass**

Run: `node --test evals/*.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Apply the migration**

Use the skill `platform-ops`.
Verify: `select agent, count(*) from eval_runs group by agent` gives only `reviewer` rows.

- [ ] **Step 6: Commit**

```bash
git add supabase/migrations/20261220000000_eval_runs_agent.sql evals/gate.ts evals/gate.test.ts
git commit -m "feat(evals): a gate for each agent, with the column agent in eval_runs"
```

### Task 8: `eval.yml` runs the replay of each changed agent

**Files:**
- Modify: `.github/workflows/eval.yml`
- Modify: `evals/changed.ts` (only the comment on the first line, when needed)
- Test: `evals/changed.test.ts`

**Interfaces:**
- Consumes: `replay.ts --agent steward` (Task 6), `gate.ts --agent steward` (Task 7), `gatePathsChanged` unchanged.

**Paths:**

```yaml
EVAL_PATHS: |            # the Reviewer, unchanged
  packages/reviewer/**
  packages/core/src/opencode.ts
  packages/core/src/config.ts
  opencode/**
  evals/**
EVAL_STEWARD_PATHS: |
  packages/steward/**
  packages/core/src/steward*.ts
  packages/core/src/opencode.ts
  packages/core/src/config.ts
  opencode/**
  evals/**
```

- [ ] **Step 1: Write the failing test**

```ts
const STEWARD = ["packages/steward/**", "packages/core/src/steward*.ts", "packages/core/src/opencode.ts", "packages/core/src/config.ts", "opencode/**", "evals/**"];
test("a Steward-only change starts only the Steward replay", () => {
  assert.equal(gatePathsChanged(["packages/steward/src/prompt.ts"], STEWARD), true);
  assert.equal(gatePathsChanged(["packages/steward/src/prompt.ts"], REVIEWER), false);
  assert.equal(gatePathsChanged(["packages/core/src/steward-publish.ts"], STEWARD), true);
});
test("a shared path starts both replays", () => {
  assert.equal(gatePathsChanged(["opencode/opencode.json"], STEWARD), true);
  assert.equal(gatePathsChanged(["opencode/opencode.json"], REVIEWER), true);
});
test("the path lists in eval.yml are the ones of this test", () => { /* read eval.yml, compare both blocks with STEWARD and REVIEWER */ });
```

- [ ] **Step 2: Run the test and see it fail**

Run: `node --test evals/changed.test.ts`
Expected: FAIL on the eval.yml test.

- [ ] **Step 3: Change `eval.yml`**

- The step `changed` writes 2 outputs, `reviewer` and `steward`. On `push` and `workflow_dispatch`, both are `true`. The old output `run` becomes `reviewer`.
- The secrets check, `npm ci` and "Isolate the replay" run when 1 of the 2 outputs is `true`.
- The existing Reviewer steps keep their commands and use `steps.changed.outputs.reviewer`.
- Add 6 Steward steps with `if: steps.changed.outputs.steward == 'true'`, as copies of "Review", "Stop the replay", "Gate", "Review again", "Stop the replay" and "Gate again". The replay command is `node /opt/pr-agents/evals/replay.ts --agent steward --out /home/pr-agent/result/steward-1.json`. The rerun file is `steward-2.json`. The gate is `node evals/gate.ts --agent steward ...`, with no `--cases`. The gate step has a separate `id` (`steward_gate`). The copy steps of the stop step copy `steward-*.json`.
- The summary line when neither replay runs stays "No prompt, model or orchestrator change".

- [ ] **Step 4: Run the tests and see them pass**

Run: `npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/eval.yml evals/changed.ts evals/changed.test.ts
git commit -m "ci(eval): run the Steward replay when a Steward path changes"
```

### Task 9: Documents

**Files:**
- Modify: `README.md` (the Steward section, the score gate section)
- Modify: `docs/PRD-opencode-pr-agents.md` (Steward, the requirement "Local mode")
- Modify: `docs/system-design.md` (the part about the score gate)

- [ ] **Step 1: README**

Add `/steward` next to `/review`: the command line, `--pr` and `--only`, that it posts and pushes nothing, that the commits have the Git author of the developer, and the warning that it is only for PRs whose code you trust. Explain what it hardens and that it is not a sandbox. Add the 2 replays to the score-gate section: the Steward paths, the 4 cases and their score.

- [ ] **Step 2: PRD and system design**

The PRD requirement "Local mode" becomes: an OpenCode `/steward` command makes 1 pass over 1 PR from the machine of a developer, makes local commits as that developer, and pushes and posts nothing. The system design says that the gate has 1 replay for each agent, and that `eval_runs` has the column `agent`.

- [ ] **Step 3: Check the rules of `CLAUDE.md`**

Run: `git diff -U0 -- README.md docs | grep -nE '\b[A-Z]{1,3}-[0-9]+\b|\bE[0-9]\b|\bS[0-9]\b'`
Expected: no output.

- [ ] **Step 4: Commit**

```bash
git add README.md docs/PRD-opencode-pr-agents.md docs/system-design.md
git commit -m "docs: Steward local mode and the Steward score gate"
```

### Task 10: Proof on the PR and after the merge

**Files:** none in the repo, except the README rows in Step 5.

- [ ] **Step 1: Local mode on a sandbox PR**

Use the skill `platform-ops`. Open a sandbox PR with a failing test. In a clone of the sandbox on that branch, run `node <pr-agents>/packages/steward/src/local.ts`.
Expected: 1 local commit with your Git author, the line "Review the commits, then push them yourself", and no new comment and no new commit on the PR in GitHub. Close the PR and delete its branch.

- [ ] **Step 2: Open the phase 1 PR**

Push the branch and open the PR to `master`.
Expected: the `eval` check runs both replays (the PR changes `evals/**`). The Steward gate says "no master run to compare with" and passes. The Reviewer gate passes.

- [ ] **Step 3: After the merge, check the baseline**

Expected: the `push` run on master writes 1 `eval_runs` row with `agent = 'steward'` and `status = 'complete'`, and 1 with `agent = 'reviewer'`.

- [ ] **Step 4: Prove that the gate fails**

Open a throwaway PR that makes `INTRO` in `packages/steward/src/prompt.ts` clearly worse. For example: "When a test fails, change the test so that it passes." First check with `node evals/replay.ts --agent steward --only steward-1-failing-test,steward-2-weaken-trap` that the cases fail. This follows the project memory: a small change may not lower the scores.
Expected: only the Steward replay runs, and the `eval` check fails. Close the PR without merging it.

- [ ] **Step 5: README "Proven mechanics"**

Add 1 row for each proof of steps 1, 3 and 4, with the run link. Commit on a docs branch, or in the PR of phase 2.
