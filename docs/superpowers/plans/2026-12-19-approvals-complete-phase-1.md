# Approvals complete, phase 1: the policy language — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Approvals reads policy files in subdirectories, applies `nested`, the mode of each file and the account policy, and expands `locals` and `use`.

**Architecture:** `collect` finds every policy file in the git tree of the default branch, reads the account policy when the config names it, and parses the files from the top down, so each file sees the locals of the files above it. The evaluator gets an ordered list of policy files in place of 1 policy. For each changed file it picks the rules that count, with the rules of the design section "Which file decides", and then combines the verdicts as the MVP does. `locals` and `use` are expanded on the raw YAML object before the strict schema runs, so the schema of the MVP stays the same. Locals in conditions go through a lookup in `parseCondition`.

**Tech Stack:** TypeScript run directly by Node 24, `node:test`, zod 4, `yaml`, Octokit (`packages/core/src/github.ts`), GitHub Actions on the sandbox.

**Spec:** `docs/superpowers/specs/2026-12-19-approvals-complete-design.md`, sections "Policy files in subdirectories and `nested`", "The account policy", "`locals` and `use`", "Config and data" (the config key only), "Phases" (phase 1) and "How we prove it" (the phase 1 rows).

## Global Constraints

- No new npm dependency.
- Documents follow `CLAUDE.md`: no short ID labels; a reference to another part uses the section name. Prose uses short, plain sentences.
- Never print, commit or post a key. Do the live tests yourself with the skill `platform-ops`.
- Use `matchGlob` and `matchPaths` from `packages/approvals/src/glob.ts` for every path test. Never use Node `path.matchesGlob`: it skips dot folders.
- The policy comes from the default branch only. A PR version of a policy file is only validated.
- Limits: at most 64 policy files in a repo; a chain of locals has at most 8 steps; `use` has at most 8 names; 16 overrides for each rule and 128 for each file, counted after `use`.
- In this phase `findings` is still refused with "`findings` is not available yet", and a `repo/` or `org/` fact with "custom classifiers are not available yet". `run` is parsed and has no effect yet. `advisory` is accepted and has no effect yet.
- `nested` takes only `overwrite`, `inherit` or `bypass`. `run` takes only `sequential` or `parallel`. Both default to the value at the top of the file, and the file defaults are `overwrite` and `sequential`.
- The config key is `approvals.account`, a text `"<owner>/<repo>/<folder>"`, default `null`. The account policy file is `<folder>/approvals.yml` on the default branch of `<owner>/<repo>`.
- New check titles, exactly: "Too many policy files to read", "The account policy did not load". The comment heading "Policy file in this change" becomes "Policy files in this change".
- Test commands: `npm test` and `npm run typecheck`.

## Review Focus

1. **A local that names itself, a circle of locals, a chain of 9 steps or an unknown name.** The parser must return an error for the file, and never loop or throw. Test in Task 3.
2. **A policy path with `.pr-agents` twice, for example `.pr-agents/x/.pr-agents/approvals.yml`, or a file named `approvals.yml` outside a `.pr-agents` folder.** The first is an error, the second is not a policy file. Test in Task 2.
3. **A file renamed from one directory with a policy file to another one.** Both paths get their chains, and the rules of both count. Test in Task 5.
4. **An account policy whose `org:` items all name other repos.** Its rules drop out for this repo, and the check is the same as without the account policy. Test in Task 4.
5. **The sandbox policy of today (1 root file, no `nested`).** Every MVP evaluator test must pass unchanged with `policies: [root]`. Test in Task 5.

---

### Task 1: The config key `approvals.account`

**Files:**
- Modify: `packages/core/src/config.ts` (`configSchema`, `overrideSchema`, `DEFAULTS`, `loadConfig`)
- Test: `packages/core/test/config.test.ts`

**Interfaces:**
- Produces: `Config["approvals"]` = `{ account: string | null }`.

- [ ] **Step 1: Write the failing tests**

```ts
test("approvals.account defaults to null and takes owner/repo/folder", () => {
  assert.equal(loadConfig(null, null).config.approvals.account, null);
  assert.equal(loadConfig("approvals: { account: koval-yurko/pr-agents/account }", null).config.approvals.account, "koval-yurko/pr-agents/account");
  assert.throws(() => loadConfig("approvals: { account: koval-yurko/pr-agents }", null), ConfigError);
  assert.throws(() => loadConfig("approvals: { account: a/b/../c }", null), ConfigError);
  assert.throws(() => loadConfig("approvals: { other: 1 }", null), ConfigError);
});
```

- [ ] **Step 2: Run** `node --test packages/core/test/config.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** `approvals: z.strictObject({ account: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+$/).refine((s) => !s.split("/").includes("..")).nullable() })`. The override takes `configSchema.shape.approvals.partial().optional()`, and `loadConfig` merges it with `Object.assign` as for `steward`.

- [ ] **Step 4: Run** the test and `npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(approvals): config key approvals.account`.

---

### Task 2: Policy paths, `nested`, `run` and the new keys of the schema

**Files:**
- Modify: `packages/approvals/src/policy.ts`
- Test: `packages/approvals/test/policy.test.ts`

**Interfaces:**
- Produces:
  - `export type Nested = "overwrite" | "inherit" | "bypass"; export type RunOrder = "sequential" | "parallel";`
  - `Rule` gets `nested: Nested; run: RunOrder`.
  - `Policy` gets `locals: Locals` (filled in Task 3; `{}` here).
  - `export interface PolicyFile { path: string; dir: string; kind: "account" | "repo"; policy: Policy }`. `path` is the repo path of the file, or `"<owner>/<repo>/<folder>/approvals.yml"` for the account. `dir` is `""` for the root file and the account, and `"web"` for `web/.pr-agents/approvals.yml`.
  - `export function isPolicyPath(path: string): boolean` — true for `.pr-agents/approvals.yml` and `<dir>/.pr-agents/approvals.yml`.
  - `export function policyDir(path: string): string` — the `<dir>` part, `""` for the root file.
  - `export function policyPathError(path: string): string | null` — `"<path>: a policy file cannot be inside a .pr-agents folder"` when `<dir>` has a `.pr-agents` segment, else `null`.
  - `parsePolicy(text: string, opts?: { above?: Locals; account?: boolean })` — same result type as today.

- [ ] **Step 1: Write the failing tests**

```ts
test("policy paths", () => {
  assert.ok(isPolicyPath(".pr-agents/approvals.yml"));
  assert.ok(isPolicyPath("web/app/.pr-agents/approvals.yml"));
  assert.ok(!isPolicyPath("web/approvals.yml"));
  assert.ok(!isPolicyPath(".pr-agents/approvals.yaml"));
  assert.equal(policyDir("web/app/.pr-agents/approvals.yml"), "web/app");
  assert.equal(policyDir(".pr-agents/approvals.yml"), "");
  assert.equal(policyPathError(".pr-agents/x/.pr-agents/approvals.yml"), ".pr-agents/x/.pr-agents/approvals.yml: a policy file cannot be inside a .pr-agents folder");
  assert.equal(policyPathError("web/.pr-agents/approvals.yml"), null);
});

test("nested and run default to the top of the file, and take only their words", () => {
  const r = parsePolicy(file(rule() + rule('    nested: bypass\n    run: parallel\n'), "version: 1\nnested: inherit\n"));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.policy.rules.map((x) => [x.nested, x.run]), [["inherit", "sequential"], ["bypass", "parallel"]]);
  assert.match(errorsOf(file(rule("    nested: deep\n"))).join(), /nested/);
  assert.match(errorsOf(file(rule("    run: fast\n"))).join(), /run/);
});

test("findings is still not available, use, locals and run are", () => {
  assert.deepEqual(errorsOf(file(rule("    findings: { resolution: humans }\n"))), ['rule 1: findings is not available yet']);
});
```

Also change the expectations of the existing tests that list `use`, `locals` or `run` as "not available yet".

- [ ] **Step 2: Run** `node --test packages/approvals/test/policy.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** `NOT_YET = ["findings"]`. The file schema gets `nested`, `run` and `locals: z.record(z.string().regex(/^[a-z_][a-z0-9_]*$/, "a local name has lower-case letters, digits and _"), z.unknown()).optional()`. The rule schema gets `run`, and `nested` becomes the enum. `use` is removed by Task 3 before the schema runs, so the schema does not list it.

- [ ] **Step 4: Run** the test file. Expected: PASS.

- [ ] **Step 5: Commit** `feat(approvals): policy paths, nested and run in the policy schema`.

---

### Task 3: `locals` and `use`

**Files:**
- Create: `packages/approvals/src/locals.ts`
- Modify: `packages/approvals/src/policy.ts` (call it before `dropNotYet`), `packages/approvals/src/condition.ts`
- Test: `packages/approvals/test/locals.test.ts`, `packages/approvals/test/condition.test.ts`

**Interfaces:**
- Consumes: `Policy.locals`, `parsePolicy(text, { above })` from Task 2.
- Produces:
  - `export type Locals = Record<string, { value: unknown; scope: Locals }>` — `scope` is the set of locals visible in the file that wrote the local, so a condition in a local resolves its own locals there.
  - `export function expandLocals(raw: Record<string, unknown>, above: Locals): { raw: Record<string, unknown>; locals: Locals; errors: string[] }` — `locals` is `above` plus the own locals of the file, the own ones win.
  - `parseCondition(text: string | boolean, inReuse?: boolean, local?: (ref: string) => { value: unknown; scope: Locals } | undefined): Cond`. `ref` is the name after `@`, with its `^` when there is one.

The positions of `"@name"`, from the design section "`locals` and `use`":
- an item of `paths` (a list local is spliced in), or the whole `paths`; `"!@name"` puts `!` before each item;
- a whole `verdict`, a whole `seats`, a whole `override`, an item of `from` in a seat set, or the whole `from`;
- in a condition: a number, a people list (an item of a YAML list such as `ann` becomes the login `ann`), a list of branch patterns after `pr/base`, or a whole condition (a text local, read as a condition in parentheses, with the scope of its own file);
- `"@^name"` reads only the locals above the file; `'\@x'` is the plain text `@x`;
- a `"@..."` text in `mode`, `nested`, `run`, `version` or `purpose` gives the error `"<where>: a local cannot be used in <key>"`.

`use: ["@a", "@b"]` on a rule copies `verdict`, `override`, `if`, `paths`, `reuse`, `advisory` and `findings`; on an override it copies `verdict` and `findings`. A later name wins over an earlier one, and a key written in place wins over all. A map local that starts with `use` is expanded first, and then may hold only keys that `use` copies.

- [ ] **Step 1: Write the failing tests** in `packages/approvals/test/locals.test.ts`, through `parsePolicy`:

```ts
test("valid locals give the same rules as the written form", () => {
  // LOCALS_FILE: locals web: ["web/**", "app/**"], skip: ["web/old/**"], owners: [ann, bob],
  // light: { verdict: { bot: comments, seats: 0 } }; rule 1 paths ["@web", "!@skip"] with use ["@light"];
  // rule 2 paths ["**"] with seats [{ count: 1, from: "@owners" }]. WRITTEN_FILE writes the same values out.
  const withLocals = parsePolicy(LOCALS_FILE);
  const written = parsePolicy(WRITTEN_FILE);
  assert.ok(withLocals.ok && written.ok);
  assert.deepEqual(withLocals.policy.rules, written.policy.rules);
});

test("errors: a circle, 9 steps, an unknown name, a local in mode, a use of a list", () => {
  assert.match(errors(`locals: { a: "@b", b: "@a" }`), /circle/);
  assert.match(errors(chainOf(9)), /at most 8 steps/);
  assert.match(errors(`rules: [{ purpose: "X", paths: ["@nope"], verdict: { bot: blocks } }]`), /unknown local "nope"/);
  assert.match(errors(`rules: [{ purpose: "X", paths: ["**"], mode: "@m", verdict: { bot: blocks } }]`), /a local cannot be used in mode/);
  assert.match(errors(`locals: { l: [1] }\nrules: [{ purpose: "X", paths: ["**"], use: ["@l"] }]`), /use needs a map local/);
});

test("@^name reads the file above, and the own local wins over the one above", () => {
  const root = parsePolicy(ROOT_WITH_LOCAL_OWNERS_ANN);
  assert.ok(root.ok);
  if (!root.ok) return;
  const sub = parsePolicy(SUB_WITH_OWNERS_BOB_AND_CARETS, { above: root.policy.locals });
  assert.ok(sub.ok);
  if (!sub.ok) return;
  assert.deepEqual(sub.policy.rules[0].verdict.seats, [{ count: 1, from: ["bob"] }]); // "@owners"
  assert.deepEqual(sub.policy.rules[1].verdict.seats, [{ count: 1, from: ["ann"] }]); // "@^owners"
});

test("use: a written key wins, a later name wins, override: [] drops the used overrides", () => {
  // locals a: { verdict: { bot: comments, seats: 1 }, override: [OVR] }, b: { verdict: { bot: comments, seats: 2 } }
  const [r1, r2, r3] = rulesOf(USE_FILE);
  assert.deepEqual(r1.verdict.seats, [{ count: 2, from: ["humans"] }]); // use ["@a", "@b"]: b wins
  assert.deepEqual(r2.verdict.seats, [{ count: 3, from: ["humans"] }]); // use ["@a"] with seats 3 written
  assert.equal(r1.override.length, 1);
  assert.equal(r3.override.length, 0);                                  // use ["@a"] with override: []
});

test("a condition local: a number, a people list, a whole condition with its own scope", () => {
  // locals: { big: 20, team: [ann, "bot:steward"], risky: "pr/files_changed > @big" }
  const [r] = rulesOf(COND_FILE); // if: "@risky AND ANY pr/authors = @team"
  assert.deepEqual(r.if, parseCondition("pr/files_changed > 20 AND ANY pr/authors = ['ann', bot:steward]"));
});
```

Write the constants `LOCALS_FILE`, `WRITTEN_FILE`, `USE_FILE`, `COND_FILE`, `chainOf(n)`, the two root and sub files and `rulesOf(yaml)` (asserts `ok` and returns the rules) in the test file. `errors(body)` prefixes `version: 1\n` and, when the body has no `rules:`, 1 valid rule.

- [ ] **Step 2: Run** `node --test packages/approvals/test/locals.test.ts packages/approvals/test/condition.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `expandLocals` in `locals.ts` and the `local` lookup in `parseCondition`.** Resolve a local lazily with a stack of names: a name already on the stack is a circle, a stack of more than 8 is too long. `parsePolicy` calls `expandLocals` on `doc.toJS()` before `dropNotYet`, passes a lookup into each `parseCondition` call, and returns the own-plus-above locals as `policy.locals`. The override limit check runs on the expanded object.

- [ ] **Step 4: Run** the 2 test files, then `npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(approvals): locals and use`.

---

### Task 4: The account policy for 1 repo

**Files:**
- Create: `packages/approvals/src/account.ts`
- Modify: `packages/approvals/src/policy.ts` (the check of `org:` paths when `opts.account`)
- Test: `packages/approvals/test/account.test.ts`

**Interfaces:**
- Consumes: `parsePolicy(text, { account: true })`.
- Produces: `export function localizeAccount(policy: Policy, repoName: string): Policy`. `repoName` is the name without the owner, for example `pr-agents-sandbox`.

Rules, from the design section "The account policy": an `org:<repo-glob>/<path-glob>` item whose repo glob matches `repoName` (with `matchGlob`) becomes `<path-glob>`, and keeps its `!`. An item for another repo drops out. An item without `org:` drops out, because it covers only the account repo. A rule with no item without `!` left drops out. In the account file, `org:<repo>` without a path part is the error `"rule <n>: \"org:<repo>\" needs a path after the repo name"`, and `*` is the only wildcard allowed in the repo part.

- [ ] **Step 1: Write the failing tests**

```ts
test("org: items of this repo stay, others drop out", () => {
  const p = account(`  - purpose: "Migrations"
    paths: ["org:*/migrations/**", "!org:sandbox-*/migrations/old/**", "docs/**"]
    nested: inherit
    verdict: { bot: comments, seats: 1 }
  - purpose: "Only web"
    paths: ["org:web-*/**"]
    verdict: { bot: comments, seats: 2 }
`);
  const local = localizeAccount(p, "sandbox-a");
  assert.deepEqual(local.rules.map((r) => r.paths), [["migrations/**", "!migrations/old/**"]]);
  assert.equal(localizeAccount(p, "web-shop").rules.length, 2);
});

test("org: without a path part, or another wildcard in the repo part, refuses the file", () => {
  assert.match(accountErrors(`paths: ["org:web"]`), /needs a path after the repo name/);
  assert.match(accountErrors(`paths: ["org:web?/x"]`), /only wildcard/);
});
```

- [ ] **Step 2: Run** `node --test packages/approvals/test/account.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `localizeAccount` and the `org:` path check.

- [ ] **Step 4: Run** the test. Expected: PASS.

- [ ] **Step 5: Commit** `feat(approvals): the account policy for 1 repo`.

---

### Task 5: The evaluator over a list of policy files

**Files:**
- Create: `packages/approvals/src/nested.ts`
- Modify: `packages/approvals/src/evaluate.ts`
- Test: `packages/approvals/test/nested.test.ts`, `packages/approvals/test/evaluate.test.ts`

**Interfaces:**
- Consumes: `PolicyFile`, `Rule.nested` from Task 2.
- Produces:
  - `EvalInput.policies: PolicyFile[]` in place of `policy`. The order is the account, the root file, then the directory files by depth (fewest `/` first, then by path).
  - `export function isObserve(policies: PolicyFile[]): boolean` in `evaluate.ts` — true when every file observes: its `mode` is `observe`, or all its rules are `mode: observe`.
  - `export function selectRules(levels: { rule: Rule; applies: boolean }[][]): Rule[]` in `nested.ts`. `levels` is top-down: the account, the root, then each directory file above the changed file, the deepest last. Only enforcing files are in it.
  - `Outcome.rules` entries: the purpose for a root rule, `"<purpose> (<path>)"` for a directory rule, `"<purpose> (account policy)"` for an account rule.

`selectRules`, from the design section "Which file decides":
1. Find the highest level with an applying rule whose `nested` is `bypass`. If there is one, return its applying `bypass` and `inherit` rules, and the applying `inherit` rules of the levels above it.
2. Else find the deepest level with an applying rule. Return all its applying rules, and the applying `inherit` rules of the levels above it.
3. Else return `[]`.

In `decide`: a rule of a file at `dir` sees the changed paths under `dir/` with the prefix removed (the root and the account see all paths). Its files and its own `if` are computed once, as today (`rule/files_changed` counts all files that its `paths` match). For each changed file, and for each of its 2 paths when it is renamed, build the levels of the files above that path and call `selectRules`. A file is covered when a rule of an enforcing file above it matches it; it is settled when `selectRules` gives at least 1 rule. Only the rules that some file selects go on to the overrides and the seats. When `isObserve(policies)` is true, evaluate every file as enforcing (rules with `mode: observe` still drop out) and write the observe title, as today. Else the files that observe drop out.

- [ ] **Step 1: Write the failing tests**

`nested.test.ts`, with small rules `r(name, nested)`:

```ts
test("the deepest file with an applying rule decides, inherit rules above still count", () => {
  assert.deepEqual(names(selectRules([[a("root", "overwrite"), a("rootInherit", "inherit")], [a("web", "overwrite")]])), ["web", "rootInherit"]);
});
test("a level with no applying rule does not decide", () => {
  assert.deepEqual(names(selectRules([[a("root")], [no("web")]])), ["root"]);
});
test("bypass skips the levels below and the overwrite rules of its own level", () => {
  assert.deepEqual(names(selectRules([[a("acct", "inherit")], [a("root"), a("rootBypass", "bypass"), a("rootInherit", "inherit")], [a("web")]])), ["rootBypass", "rootInherit", "acct"]);
});
test("nothing applies", () => assert.deepEqual(selectRules([[no("root")]]), []));
```

`evaluate.test.ts`: change `run()` to wrap its policy as `[{ path: ".pr-agents/approvals.yml", dir: "", kind: "repo", policy }]`, so every MVP test runs unchanged. Add:

```ts
test("a directory file decides for its files: 0 of 0 seats in place of the root 1 of 1", () => {
  const o = runFiles([root(seats(1)), sub("web", seats(0))], [file("web/a.txt")]);
  assert.equal(o.conclusion, "success");
  assert.equal(o.title, "Approved: 0 of 0 seats filled");
  assert.deepEqual(o.rules, ["Any change (web/.pr-agents/approvals.yml)"]);
});
test("a root inherit rule still asks its seats under a directory file", () => { /* title "Waiting on human review from any person, not pr/authors (0/1)" */ });
test("the root rule still decides for a file outside the directory", () => { /* src/a.ts gives "Approved: 1 of 1 seats filled" */ });
test("a renamed file from web/ to api/ gets the rules of both directories", () => { /* both labels in o.rules */ });
test("a directory file that observes drops out while the root enforces", () => { /* the root decides web/a.txt */ });
test("the account rule with nested: inherit counts under the repo root", () => { /* label "(account policy)" */ });
test("all files observe: the observe title and neutral", () => { /* "(observe mode) Would ..." */ });
```

Write the helpers `root(yaml)`, `sub(dir, yaml)`, `acct(yaml)` and `runFiles(files, changed, over?)` in the test file, with the existing `one()` and `seats()` builders.

- [ ] **Step 2: Run** `node --test packages/approvals/test/nested.test.ts packages/approvals/test/evaluate.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `selectRules`, `isObserve` and the changes in `decide` and `evaluate`.

- [ ] **Step 4: Run** the 2 files, then `npm test` and `npm run typecheck`. Expected: PASS. `collect.ts` and `approvals-publish.ts` may fail the typecheck until Tasks 6 and 7; finish those before the commit if so, or commit Tasks 5 to 7 together.

- [ ] **Step 5: Commit** `feat(approvals): nested policy files in the evaluator`.

---

### Task 6: `collect` reads every policy file and the account policy

**Files:**
- Modify: `packages/core/src/github.ts` (2 new methods), `packages/approvals/src/collect.ts`, `packages/core/src/approvals.ts` (the input schema)
- Test: `packages/approvals/test/collect.test.ts`

**Interfaces:**
- Consumes: `isPolicyPath`, `policyDir`, `policyPathError`, `parsePolicy(text, { above, account })`, `localizeAccount`, `PolicyFile`, `context.config.approvals.account`.
- Produces:
  - `gh.defaultBranchTree(): Promise<{ paths: string[]; truncated: boolean }>` — the blob paths of the recursive tree of the default branch. `defaultBranchPaths()` keeps its signature and uses it.
  - `gh.otherRepoFile(fullName: string, path: string): Promise<string | null>` — the file on the default branch of another repo (`owner/repo`), `null` on 404. The Approvals token reads a public repo without an installation (design section "Facts checked on 19 Dec 2026").
  - `ApprovalsInput.policies`: `{ errors: string[]; title?: string } | PolicyFile[] | null`, in place of `policy`. `headPolicyErrors` keeps its type; each error starts with the path of its file.

Steps of `collectApprovals` for the policy, in this order:
1. Read the tree. When `truncated` is true or more than 64 paths pass `isPolicyPath`, `policies = { title: "Too many policy files to read", errors: ["<n> policy files; the limit is 64."] }` (or "The tree of the default branch is cut").
2. A path with `policyPathError` adds its error, and the file is not read.
3. When `config.approvals.account` is set, read `<folder>/approvals.yml` with `otherRepoFile`. `null`, or a file that does not parse, gives `{ title: "The account policy did not load", errors: [...] }`. A good file is localized with the repo name of `context.repo`.
4. Read the repo files in parallel. Parse them from the top down: each file gets as `above` the locals of the nearest file above it (the account for the root file, the root file or the nearest directory file for a directory file). Each error gets the prefix `"<path>: "`. Any error gives `{ errors }` with the default title of publish.
5. No repo file and no account policy gives `policies = null`.
6. For each changed file whose path or previous path passes `isPolicyPath`, read the head version with `gh.fileAt` and parse it with the locals of the default-branch files above it. `headPolicyErrors` is `null` when no policy file changed, else the list of all errors (empty when all are valid).
7. `PROTECTED` gets `/(^|\/)\.pr-agents\//` in place of `/^\.pr-agents\//`.

- [ ] **Step 1: Write the failing tests** (extend `setup()` with `tree?: string[]`, `truncated?: boolean`, `texts?: Record<string, string>`, `account?: string | null`, `config?: { approvals: { account: string | null } }`):

```ts
test("a directory policy file is read, ordered after the root, and protected", async () => {
  const input = await setup({ tree: [POLICY_PATH, "web/.pr-agents/approvals.yml", "web/a.txt"], texts: { "web/.pr-agents/approvals.yml": POLICY } }).run();
  assert.deepEqual((input.policies as PolicyFile[]).map((p) => [p.path, p.dir]), [[POLICY_PATH, ""], ["web/.pr-agents/approvals.yml", "web"]]);
  assert.ok(isProtected("web/.pr-agents/approvals.yml", "100644"));
});
test("65 policy files, or a cut tree, give Too many policy files to read", async () => { /* title */ });
test("a policy file inside a .pr-agents folder is an error", async () => { /* errors[0] starts with the path */ });
test("the account policy is read first, localized, and gives its locals to the root", async () => { /* kind "account", root uses "@^x" */ });
test("an account policy that is missing gives The account policy did not load", async () => { /* title */ });
test("a PR that changes a directory policy file validates it with the locals above, and prefixes its errors", async () => { /* headPolicyErrors[0] starts with "web/.pr-agents/approvals.yml: " */ });
test("no policy file and no account gives policies null", async () => { /* null */ });
```

Change the existing tests from `input.policy` to `input.policies`.

- [ ] **Step 2: Run** `node --test packages/approvals/test/collect.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the 2 GitHub methods, the input schema change and the steps above.

- [ ] **Step 4: Run** the test file, then `npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(approvals): collect reads every policy file and the account policy`.

---

### Task 7: `publish` and the render with a list of policy files

**Files:**
- Modify: `packages/core/src/approvals-publish.ts`, `packages/core/src/approvals-render.ts`
- Test: `packages/core/test/approvals-publish.test.ts`, `packages/core/test/approvals-render.test.ts`

**Interfaces:**
- Consumes: `ApprovalsInput.policies`, `isObserve`, `evaluate` with `policies`.

Changes:
- `null` gives neutral "No policy file", as today.
- `{ errors, title }` gives `failure` with `title ?? "The policy file cannot be used"` and the first error as its line.
- A list is evaluated. "This change breaks the policy file" applies when `headPolicyErrors` is not empty and `isObserve(policies)` is false.
- `saveDecision` gets `mode: isObserve(policies) ? "observe" : "enforce"` for a list, else `"enforce"`.
- The render heading becomes "Policy files in this change".

- [ ] **Step 1: Write the failing tests**

```ts
test("the account title reaches the check", async () => { /* policies { title: "The account policy did not load", errors: ["x"] } gives that title, failure */ });
test("a list with an observing root and an enforcing directory file saves mode enforce", async () => { /* saveDecision mode */ });
test("the comment heading is Policy files in this change", () => { /* renderComment */ });
```

Change the existing tests from `policy` to `policies: [root]`.

- [ ] **Step 2: Run** the 2 test files. Expected: FAIL.

- [ ] **Step 3: Implement** the changes.

- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(approvals): publish with a list of policy files`.

---

### Task 8: Documents and the account policy file

**Files:**
- Create: `account/approvals.yml`
- Modify: `README.md` (sections "The policy file" and "Configuration"), `docs/PRD-opencode-pr-agents.md` (Approvals, item "Account policy")

- [ ] **Step 1: Write `account/approvals.yml`:**

```yaml
# The account policy of koval-yurko. It applies only to a repo whose config names it:
# approvals: { account: koval-yurko/pr-agents/account }
version: 1
rules:
  - purpose: "Each migration in any repo needs 1 person who did not write it."
    paths: ["org:*/migrations/**"]
    nested: inherit
    verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/authors"] }] }
```

Check it: `node -e` with `parsePolicy(text, { account: true })` gives `ok: true`.

- [ ] **Step 2: Update the README.** In "The policy file": replace "Only the root file ... counts" with the rule for directory files; replace the bullet "Keys for later" with the keys that are still for later (`findings`, custom classifiers; `advisory` and `run` are accepted and have no effect yet). Add 3 short subsections after it: "Policy files in subdirectories and `nested`", "The account policy" and "`locals` and `use"`, each with 1 small example and the rules of the design sections of the same names. In "Configuration", add `approvals: { account: koval-yurko/pr-agents/account } # off when not set` to the example.

- [ ] **Step 3: Update the PRD.** The item "Account policy": the file is `account/approvals.yml` in `koval-yurko/pr-agents`, turned on by `approvals.account`, not a `pr-agents-config` repo. Name the date of the decision (19 Dec 2026).

- [ ] **Step 4: Check** the 3 files against `CLAUDE.md`: `grep -nE "\b[A-Z]{2,3}-[0-9]+\b" README.md docs/PRD-opencode-pr-agents.md` gives nothing new.

- [ ] **Step 5: Commit** `docs(approvals): policy files in subdirectories, nested, the account policy, locals and use`.

---

### Task 9: Proof on the sandbox

Do these steps with the skill `platform-ops`. Remember the pitfalls in project memory: a comment command uses the workflow of the sandbox `main`; a new key in `PR_AGENTS_CONFIG` breaks the agents of master until the merge.

- [ ] **Step 1: Push the branch and open the PR** to `koval-yurko/pr-agents` master. Wait for CI and Eval. Eval runs no Approvals cases in this phase.

- [ ] **Step 2: Set up the sandbox `main`** with 1 PR, merged with `gh pr merge --squash`:
  - `web/.pr-agents/approvals.yml`:

    ```yaml
    version: 1
    locals:
      light: { verdict: { bot: comments, seats: 0 } }
      not_author: [humans, "!pr/authors"]
    rules:
      - purpose: "Web files need no seat."
        paths: ["**", "!strict/**"]
        use: ["@light"]
      - purpose: "Strict web files need a person who did not write them."
        paths: ["strict/**"]
        verdict: { bot: comments, seats: [{ count: 1, from: "@not_author" }] }
    ```
  - In the root `.pr-agents/approvals.yml`, a new rule: purpose "Inherit test: web/inherit needs a person who did not write it.", `paths: ["web/inherit/**"]`, `nested: inherit`, `verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/authors"] }] }`. Master ignores directory files and accepts `nested`, so the agents of master still work.
  - Point the `approvals` job of `.github/workflows/pr-agents.yml` to `run-agent.yml@<branch>`.

- [ ] **Step 3: Run 3 test PRs** on the sandbox, each with 1 new file and `<!-- pr-agents-disable: reviewer, steward -->` in the body. Expected checks `PR Agents Approvals`:

| PR changes | Expected |
|---|---|
| `web/a.txt` | `success`, "Approved: 0 of 0 seats filled" (master would give "1 of 1") |
| `web/strict/a.txt` | `failure`, "Waiting on human review from any person, not pr/authors (0/1)" |
| `web/inherit/a.txt` | `failure`, the same title; the comment lists "Web files need no seat. (web/.pr-agents/approvals.yml)" and the inherit rule |

- [ ] **Step 4: Revert the pointer** to `@master` with a second sandbox PR, and close the 3 test PRs. Keep the `web/` set-up for the next phases.

- [ ] **Step 5: After the merge of the phase 1 PR**, test the account policy: set the sandbox variable `PR_AGENTS_CONFIG` to `approvals: { account: koval-yurko/pr-agents/account }`, open a PR that adds `migrations/001.sql`, and expect `failure` "Waiting on human review from any person, not pr/authors (0/1)" with "(account policy)" in the comment. Then delete the variable and close the PR.

- [ ] **Step 6: Write the proof.** Add 4 rows to README "Proven mechanics" (directory file decides, `locals` and `use`, `nested: inherit`, account policy) with the PR numbers and run links, and update the count sentence above the table. Commit `docs: proof of Approvals complete phase 1`, and push it to the PR (or to a follow-up PR after the merge, for the account row).
