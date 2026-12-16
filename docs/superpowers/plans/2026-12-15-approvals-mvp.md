# Approvals MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The check `PR Agents Approvals` decides if a PR can merge, from `.pr-agents/approvals.yml` on the default branch.

**Architecture:** A new package `packages/approvals` holds pure code: the policy parser, the condition parser, the glob matcher, the people rules and the evaluator. `collect` (trusted) reads the PR into a fixed input, and runs the evaluator to find `reviewer/diff` questions. `agent` (untrusted) only answers these questions with Haiku. `publish` (trusted) reads the PR again, runs the evaluator with the answers, and writes the check, the comment, the state marker and the decision row. The router changes let Approvals run on bot PRs and give the opt-out, budget and draft cases a check of their own.

**Tech Stack:** TypeScript on Node 24 (no build step), `node:test`, `zod` 4, `yaml` 2, Octokit, Supabase, OpenCode. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-15-approvals-mvp-design.md` (approved on 15 Dec 2026). Read it before each task. Where this plan and the spec differ, ask.

## Global Constraints

- Check name: `PR Agents Approvals` (`AGENTS.approvals.checkName`). Cap: $1 for each run. Model stage: `approvals.classify` (`claude-haiku-5-5`).
- Never write the conclusion `neutral` for the opt-out marker or the budget skip: use `action_required`.
- The decision is code in trusted jobs. The `agent` job can only answer `trivial`, `same_intent` or `different` for a question that `collect` asked.
- The policy comes from the default branch only. The PR head version is only validated.
- Only the root file `.pr-agents/approvals.yml`. `nested` and `advisory` are accepted and do nothing. `use`, `locals`, `findings`, `run` and `repo/<name>` are refused with "not available yet".
- Limits that refuse the file: 512 rules, 16 overrides for each rule, 128 overrides in the file, 256 patterns for each rule, 8 sets in `seats`, `count` and `seats` 0 to 16, 1,000 characters in `purpose`, 4,096 characters and 8 levels of parentheses in a condition, 448 KiB.
- Over 2,000 changed files: `failure`, "Change too large to evaluate".
- `max_age` from `1m` to `83d`, units `m`, `h`, `d`.
- Logins compare case-insensitive. A bot login `<name>[bot]` is the account `bot:<name>`. The Apps `pr-agents-steward`, `pr-agents-reviewer` and `pr-agents-approvals` are `bot:steward`, `bot:reviewer` and `bot:approvals`.
- The Steward author is `PR Agents Steward <bot@kovalchuk.win>` (`AUTHOR` in `packages/core/src/steward.ts`).
- Glob rules: `*` stays in 1 folder, `**` crosses folders, and both match names that start with a dot. `{a,b}`, `[ab]`, `?` work. Node's `path.matchesGlob` does not match dot names with `**` (checked: `matchesGlob(".github/w/x.yml", "**")` is `false`), so write a small matcher. Do not add a dependency.
- Untrusted text (file names, commit text, the diff) goes into a check or a comment only through `stripMarkers` and as plain text.
- Documents follow `CLAUDE.md`: no short ID labels, list items start with a bold name. Prose in Simplified Technical English.
- Live sandbox work, Supabase migrations and secrets use the skill `platform-ops`. Never print or commit a key.
- Do not make the check required on any repo before the Dependabot live test passes.

## Review Focus

1. **Dot folders in globs.** `"**"` must match `.github/workflows/ci.yml` and `.pr-agents/approvals.yml`, else a policy file change is not covered. Test in Task 2.
2. **A newer push during a run.** `publish` reads the PR again. If the head commit changed, it writes nothing, so an old run cannot turn a newer commit green. Test in Task 8.
3. **A failed or skipped run must not lose the push record.** The failure check of `publish` and the skip checks of `prepare` (opt-out, budget, draft) carry the state forward with the push of this run. Tests in Tasks 5 and 8.
4. **Login case.** `Octocat` approves, the policy says `'octocat'`: it counts. Test in Task 3.
5. **A rename across rules.** A file renamed from an uncovered path to a covered one counts at both paths. Test in Task 4.

---

### Task 1: Live facts and document changes

No product code. It settles the 3 facts of the spec section "Facts to check first", and it changes the other documents as the spec section "Changes to other documents" says (all but the README, which comes in Task 10).

**Files:**
- Modify: `docs/PRD-opencode-pr-agents.md`, `docs/system-design.md`, `docs/epics.md`
- Modify: `docs/superpowers/specs/2026-12-15-approvals-mvp-design.md` (only the results of the facts)

- [ ] **Step 1: Check the permissions of the Approvals App installation.** A token request fails when the installation lacks an asked permission, and the `approvals` job asks contents read, pull requests write, issues write and checks write (`run-agent.yml`, `execute.yml`). With the skill `platform-ops`, comment `@pr-agents ping` on a sandbox PR. Expected: the `approvals` run passes its token steps and posts "Pong from **Approvals**". If a token step fails, stop and ask the owner to accept the permission on the installation.
- [ ] **Step 2: Find what a Dependabot run can read.** Add `.github/dependabot.yml` (npm, daily) to the sandbox and an outdated dependency if there is none. On the first Dependabot PR, read the run log of the `approvals` job: are `vars.APPROVALS_APP_ID` and the other variables set? Expected: yes. If not, write the answer into the spec and use fixed App IDs in the template as the spec fallback ("put the App IDs where such a run can read them").
- [ ] **Step 3: Read the sender of the Dependabot events.** From the same PR: the `opened` event and a `@dependabot rebase` (`synchronize`). Expected: `sender.login` is `dependabot[bot]` for both. Write the run links into the spec under "Facts to check first".
- [ ] **Step 4: Change the PRD, the system design and the epics** as the spec lists. Keep the document rules of `CLAUDE.md`.
- [ ] **Step 5: Commit**

```bash
git add docs/
git commit -m "docs: Approvals MVP facts and document changes"
```

### Task 2: Policy file, conditions and globs

**Files:**
- Create: `packages/approvals/package.json` (name `@pr-agents/approvals`, dependencies `yaml` 2.9.1 and `zod` 4.6.7, as `packages/steward/package.json`)
- Create: `packages/approvals/src/glob.ts`, `packages/approvals/src/condition.ts`, `packages/approvals/src/policy.ts`
- Test: `packages/approvals/test/glob.test.ts`, `packages/approvals/test/condition.test.ts`, `packages/approvals/test/policy.test.ts`

**Interfaces:**
- Produces:
  - `matchGlob(path: string, pattern: string): boolean`, `matchPaths(path: string, patterns: string[]): boolean` (true when an item without `!` matches and no `!` item matches).
  - `type Cmp = "=" | "!=" | "<" | "<=" | ">" | ">="`
  - `type Cond = boolean | { join: "AND" | "OR"; items: Cond[] } | { fact: string; quant: "ANY" | "ALL" | null; cmp: Cmp; value: number | string | string[] }`
  - `parseCondition(text: string | boolean): Cond`, throws `PolicyError`.
  - `class PolicyError extends Error`
  - `type Bot = "approves" | "comments" | "blocks"`, `interface SeatSet { count: number; from: string[] }`
  - `interface Verdict { bot?: Bot; seats?: SeatSet[]; maxAgeMs?: number | null }` (`null`: `max_age: unset`)
  - `interface Override { if: Cond; verdict?: Verdict; reuse?: Cond }` (`reuse` is the `seats` condition)
  - `interface Rule { purpose: string; paths: string[]; if: Cond; mode: "enforce" | "observe"; verdict: Verdict; override: Override[]; reuse?: Cond }`
  - `interface Policy { mode: "enforce" | "observe"; rules: Rule[] }`
  - `parsePolicy(yaml: string): { ok: true; policy: Policy } | { ok: false; errors: string[] }`
  - `POLICY_PATH = ".pr-agents/approvals.yml"`

The facts that `parseCondition` accepts are the rows of the spec table "Facts and conditions". `reviewer/diff` is accepted only inside `reuse`. `bot:<name>`, logins in single quotes, `humans`, `bots`, `everyone`, `nobody`, `pr/authors`, `pr/opened_by` are the people values.

- [ ] **Step 1: Write the failing tests.** One table each. Rows that must be there:

```ts
// glob.test.ts: [path, pattern, expected]
[".github/workflows/ci.yml", "**", true],
[".pr-agents/approvals.yml", "**/.pr-agents/**", true],
["src/a/b.ts", "src/*", false],
["src/a.ts", "src/{a,b}.ts", true],
["app/[id]/x", "app/[[]id]/**", true],
["dir", "dir/**", true],
// matchPaths
["docs/a.md", ["**", "!docs/**"], false],

// condition.test.ts
parseCondition("pr/files_changed <= 20")            // { fact: "pr/files_changed", quant: null, cmp: "<=", value: 20 }
parseCondition("ALL pr/authors = bot:dependabot")   // quant "ALL", value ["bot:dependabot"]
parseCondition("ANY pr/authors = ['ann', 'bob']")   // value ["ann", "bob"]
parseCondition("a = 1 AND b = 2 OR c = 3")          // throws: 1 kind for each level
parseCondition("pr/authors = bots")                 // throws: needs ANY or ALL
parseCondition("reviewer/diff <= same_intent")      // throws outside reuse
parseCondition("repo/risk = high")                  // throws "not available yet"

// policy.test.ts: each refusal of the spec section "Validation" gives ok: false with an error that names the rule
// (unknown key, duplicate key, 2 YAML documents, version "1", unquoted "!" item, seats next to blocks,
//  17 overrides, a set of 2 logins with count 3, use/locals/findings/run, a rule without verdict),
// and a valid file gives the parsed Policy with `seats: 2` as [{ count: 2, from: ["humans"] }] and `max_age: 7d` as 604_800_000.
```

- [ ] **Step 2: Run the tests to see them fail.** Run: `node --test packages/approvals/test/*.test.ts`. Expected: FAIL, the modules do not exist.
- [ ] **Step 3: Implement the 3 modules.** `parsePolicy` uses `parseAllDocuments` of `yaml` (more than 1 document: refused) and `uniqueKeys` (the default) for duplicate keys, then a `zod` strict schema, then `parseCondition` for each `if` and `reuse`. A quoted `!` item is a check on the YAML node (`QUOTE_DOUBLE` or `QUOTE_SINGLE`), not on the parsed value.
- [ ] **Step 4: Run the tests to see them pass.** Run: `node --test packages/approvals/test/*.test.ts` and `npm run typecheck`. Expected: PASS, no type error.
- [ ] **Step 5: Commit**

```bash
git add packages/approvals
git commit -m "feat(approvals): policy file, conditions and globs"
```

### Task 3: People, authors and the push record

**Files:**
- Create: `packages/approvals/src/people.ts`
- Test: `packages/approvals/test/people.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `type Account = string` (a lowercase login, `bot:<name>`, or `UNKNOWN = "unknown"`)
  - `account(login: string): Account` (`Octocat` → `octocat`, `dependabot[bot]` → `bot:dependabot`, `pr-agents-steward[bot]` → `bot:steward`)
  - `ZERO_SHA = "0".repeat(40)`
  - `interface PushRecord { head: string | null; pushers: Account[]; gap: boolean }`
  - `addPush(record: PushRecord | null, push: { before: string; after: string; by: string }): PushRecord` (before `ZERO_SHA`: a new record; before equal to `record.head`: the chain goes on; else `gap: true`)
  - `interface CommitInfo { authorLogin: string | null; committerLogin: string | null; authorEmail: string }`
  - `prAuthors(i: { openedBy: string; commits: CommitInfo[]; record: PushRecord | null; headSha: string }): Account[]` (the opener, each pusher, linked authors and committers without `web-flow`, `bot:steward` for the Steward email, and `UNKNOWN` when the record is null, has a gap, or its head is not `headSha`)
  - `inList(a: Account, list: string[], ctx: { authors: Account[]; openedBy: Account; canWrite: (a: Account) => boolean; forSeat: boolean }): boolean` (`!` items win; `humans` is each account without `bot:` that can write, `unknown` included in a condition; `bot:<name>` in a condition skips the write test; in a seat, a bot never counts)

- [ ] **Step 1: Write the failing tests.** Rows:

```ts
account("Octocat") === "octocat"; account("pr-agents-steward[bot]") === "bot:steward";
addPush(null, { before: ZERO_SHA, after: "a", by: "dependabot[bot]" })  // { head: "a", pushers: ["bot:dependabot"], gap: false }
addPush({ head: "a", ... }, { before: "a", after: "b", by: "ann" })       // pushers ["bot:dependabot", "ann"], gap false
addPush({ head: "a", ... }, { before: "x", after: "b", by: "ann" })       // gap true
addPush(null, { before: "a", after: "b", by: "ann" })                     // gap true: a PR open before Approvals saw it
// a person's verified commit with a Dependabot author, pushed by "ann": prAuthors has "ann"
// a Steward commit pushed by the Steward App: ["bot:steward"], no "unknown"
// record.head !== headSha: includes "unknown"
// inList("unknown", ["humans"], { forSeat: false }) === true; inList("unknown", ["bot:dependabot"], ...) === false
// inList("ann", ["humans", "!pr/authors"], { authors: ["ann"] }) === false
// inList("bot:dependabot", ["bots"], { forSeat: true }) === false
```

- [ ] **Step 2: Run the tests to see them fail.** Run: `node --test packages/approvals/test/people.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `people.ts`.**
- [ ] **Step 4: Run the tests to see them pass.** Expected: PASS.
- [ ] **Step 5: Commit** (`feat(approvals): people, authors and the push record`).

### Task 4: The evaluator

**Files:**
- Create: `packages/approvals/src/evaluate.ts`
- Test: `packages/approvals/test/evaluate.test.ts`

**Interfaces:**
- Consumes: `Policy`, `Rule`, `Cond`, `matchPaths` (Task 2); `Account`, `inList`, `UNKNOWN` (Task 3).
- Produces:
  - `interface ChangedFile { path: string; previous: string | null; status: "added" | "removed" | "modified" | "renamed"; additions: number; deletions: number; binary: boolean; protected: boolean }`
  - `type DiffClass = "trivial" | "same_intent" | "different"`
  - `interface Approval { by: Account; fingerprint: string }` (the fingerprint of the approved commit)
  - `interface ReviewerResult { state: "pass" | "fail" | "incomplete" | "error" | "none" | "wait"; severity: "none" | "minimal" | "high" | null; at: string | null }`
  - `interface EvalInput { policy: Policy; files: ChangedFile[]; authors: Account[]; openedBy: Account; openerCanWrite: boolean; canWrite: (a: Account) => boolean; base: string; visibility: "public" | "private"; fingerprint: string; approvals: Approval[]; changesRequested: Account[]; reviewer: ReviewerResult; diffs: Record<string, { value: DiffClass; at: string }>; now: Date }`
  - `interface DiffQuestion { key: string; from: string; to: string }` (`key` = `${from}:${to}`, the 2 fingerprints)
  - `interface Outcome { conclusion: "success" | "failure" | "neutral" | "in_progress"; title: string; lines: string[]; rules: string[]; seats: { asked: number; filled: number }; questions: DiffQuestion[] }`
  - `evaluate(input: EvalInput): Outcome`

Follow the spec sections "Evaluation", "Author seat", "Approval counting", "Protected files" and "Modes" in this order of checks: too large, request for changes, the rules of each file, overrides, combine, seats, `max_age`. The titles are the spec table rows. Observe mode returns `neutral` with the title `(observe mode) Would <title with a lowercase first letter>`. An approval with another fingerprint counts for a rule only when its `reuse` condition is true; a `reviewer/diff` read with no entry in `diffs` adds a `DiffQuestion` and counts as no result. A protected file in the diff makes every approval with another fingerprint not count.

- [ ] **Step 1: Write the failing test table.** 1 row for each case of the spec result table, plus these. Use a helper `run(policyYaml, overrides: Partial<EvalInput>)` that builds the input with 1 file `src/a.ts`, author `ann` (can write), no approvals:

```ts
["author fills seats: 1", "seats: 1", {}, "success"],
["seats: 2 waits for 1 more", "seats: 2", {}, "failure", "Waiting on human review from any person (1/2)"],
["no author seat on a bot PR", "seats: 1", { openedBy: "bot:dependabot", authors: ["bot:dependabot"] }, "failure"],
["seats: 0 rule for Dependabot alone", DEPENDABOT_POLICY, { files: [lockfile], authors: ["bot:dependabot"], openedBy: "bot:dependabot" }, "success"],
["a person pushed to the Dependabot branch", DEPENDABOT_POLICY, { files: [lockfile], authors: ["bot:dependabot", "ann"] }, "failure"],
["a person's PR on the lockfile", DEPENDABOT_POLICY, { files: [lockfile] }, "success"], // the "**" rule applies, not "No rule applies"
["Steward commit asks for a person", STEWARD_POLICY, { authors: ["ann", "bot:steward"] }, "failure"],
["... and a second person approves", STEWARD_POLICY, { authors: ["ann", "bot:steward"], approvals: [{ by: "bob", fingerprint: FP }] }, "success"],
["unknown author with !pr/authors", "seats: [{ count: 1, from: [humans, \"!pr/authors\"] }]", { authors: ["ann", "unknown"], approvals: [{ by: "bob", fingerprint: FP }] }, "failure", "Cannot tell who pushed this change"],
["approval on an older diff, no reuse", "seats: 2", { approvals: [{ by: "bob", fingerprint: "old" }] }, "failure"],
["reuse with no answer asks a question", REUSE_POLICY, { approvals: [{ by: "bob", fingerprint: "old" }] }, "failure", /* questions: [{ key: `old:${FP}` }] */],
["reuse with same_intent keeps it", REUSE_POLICY, { approvals: [...], diffs: { [`old:${FP}`]: { value: "same_intent", at } } }, "success"],
["protected file drops a reused approval", REUSE_POLICY, { files: [policyFile], ... same_intent ... }, "failure"],
["renamed from uncovered to covered", "paths: [\"src/**\"]", { files: [{ path: "src/x.ts", previous: "tmp/x.ts", status: "renamed" }] }, /* both paths count */],
["login case", "seats: [{ count: 1, from: ['Bob'] }]", { approvals: [{ by: "bob", fingerprint: FP }] }, "success"],
["review override waits", REVIEW_POLICY, { reviewer: { state: "wait" } }, "in_progress", "Waiting for the Reviewer"],
["review in own if with no result", "if: \"reviewer/code_review = pass\"", { reviewer: { state: "none" } }, "failure", "reviewer/code_review had no result"],
["observe mode", "mode: observe\nseats: 2", {}, "neutral", "(observe mode) Would wait on human review from any person (1/2)"],
["changes requested", "seats: 1", { changesRequested: ["bob"] }, "failure", "Changes requested by bob"],
["2,001 files", "seats: 0", { files: 2001 files }, "failure", "Change too large to evaluate"],
["only uncovered files", "paths: [\"docs/**\"]", {}, "neutral"],
["max_age ran out", "max_age: 1h with a review override", { reviewer: { state: "pass", at: two hours ago } }, "failure", "Results are older than the policy allows"],
```

`DEPENDABOT_POLICY` is the README example of the spec section "Bot PRs" (the `"**"` rule with `if: "ANY pr/authors != bot:dependabot"`). `STEWARD_POLICY` is the example of the spec section "Author seat".

- [ ] **Step 2: Run the tests to see them fail.** Run: `node --test packages/approvals/test/evaluate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `evaluate`.** A condition is evaluated to `true | false | "none" | "wait"` (3-valued `AND`/`OR`: `AND` is false once one side is false, `OR` is true once one side is true).
- [ ] **Step 4: Run the tests to see them pass.** Expected: PASS.
- [ ] **Step 5: Commit** (`feat(approvals): the evaluator and its test table`).

### Task 5: Router, prepare and the thin workflow

**Files:**
- Modify: `packages/core/src/route.ts` (`classify`, `decide`, `Notice`)
- Modify: `packages/core/src/jobs/prepare.ts`
- Modify: `packages/core/src/publish-validate.ts` (`CheckWrite` conclusion gets `"in_progress"`), `packages/core/src/github.ts` (`checkRun` writes `status: "in_progress"` with no conclusion for it)
- Modify: `templates/pr-agents.yml` (the `approvals` job)
- Test: `packages/core/test/route.test.ts`, `packages/core/test/jobs.test.ts`, `packages/core/test/workflows.test.ts`, `packages/core/test/github.test.ts`

**Interfaces:**
- Consumes: `addPush`, `ZERO_SHA`, `PushRecord` (Task 3); `encodeState` (`packages/core/src/state.ts`).
- Produces:
  - `type Notice = "none" | "reply" | "budget" | "opt_out" | "draft"`
  - `classify`: `pull_request` closed also gives `pr_closed` for `approvals`; `pull_request_review_comment` gives `null` for `approvals`.
  - `decide` for `agent === "approvals"`, automatic run: no skip for `pr.author.isBot`, no author write test for a bot author; a draft gives `notice: "draft"`; the opt-out marker gives `notice: "opt_out"`.
  - `context.push` for Approvals: `{ before, after }` of a `synchronize`, and `{ before: ZERO_SHA, after: pr.headSha }` for the action `opened`.
  - `interface ApprovalsState { v: 1; record: PushRecord | null; diffs: Record<string, { value: DiffClass; at: string }>; commentId: number | null }` in `packages/core/src/approvals.ts`, with `approvalsStateSchema` (zod) and `carryState(old: unknown, push: { before: string; after: string; by: string } | null): ApprovalsState` (a broken old state counts as `null`).

For the notices `opt_out`, `budget` and `draft` of Approvals, `prepare` writes the check on the head commit with the state of `carryState(await gh.readState("approvals", n), push)` in its text:

| Notice | Conclusion | Title |
| --- | --- | --- |
| `opt_out` | `action_required` | `Turned off by the PR description` (summary names `<!-- pr-agents-disable: approvals -->` and says to remove it) |
| `budget` | `action_required` | `Skipped for budget` (as today) |
| `draft` | `action_required` | `Draft: not evaluated yet` |

The thin workflow `approvals` job: remove `github.event.pull_request.user.type != 'Bot'`, keep the fork test, and add `github.event_name != 'pull_request_review_comment'`. The `reviewer` and `steward` jobs do not change.

- [ ] **Step 1: Write the failing tests.**
  - `route.test.ts`: in the classify table, `closed` gives `[pr_closed, pr_closed, pr_closed]` and `review comment` gives `[review_comment, review_comment, null]`. New decide rows: a Dependabot PR (`author.isBot: true`, `authorPermission: "none"`) runs for Approvals and skips for the Reviewer and the Steward; a draft gives `notice: "draft"` for Approvals only; the marker gives `notice: "opt_out"` for an automatic Approvals run and `"none"` for the other agents.
  - `jobs.test.ts`: with the marker, `prepare` writes 1 check with `conclusion: "action_required"`, a title that is the table row, a summary that contains `pr-agents-disable: approvals`, and a text whose `decodeState` has `record.pushers` with the sender of the `synchronize` event.
  - `workflows.test.ts`: the `approvals` job `if` contains no `user.type != 'Bot'`, contains `head.repo.full_name == github.repository` and `pull_request_review_comment`; the `reviewer` and `steward` job `if` texts are unchanged.
  - `github.test.ts`: `checkRun` with `conclusion: "in_progress"` sends `status: "in_progress"` and no `conclusion`.
- [ ] **Step 2: Run the tests to see them fail.** Run: `npm test`. Expected: the new rows FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Run all tests and the type check.** Run: `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** (`feat(approvals): router, opt-out and draft checks, bot PRs`).

### Task 6: Collect: read the PR into the evaluator input

**Files:**
- Modify: `packages/core/src/github.ts` (new reads)
- Modify: `packages/core/src/approvals.ts` (input schema)
- Create: `packages/approvals/src/collect.ts`, `packages/approvals/src/fingerprint.ts`, `packages/approvals/src/handler.ts`
- Modify: `packages/core/src/handlers.ts` (add `...approvalsHandlers`)
- Test: `packages/approvals/test/collect.test.ts`, `packages/approvals/test/fingerprint.test.ts`, `packages/core/test/github.test.ts`

**Interfaces:**
- Consumes: `parsePolicy`, `POLICY_PATH` (Task 2); `prAuthors`, `account` (Task 3); `evaluate`, `EvalInput` (Task 4); `ApprovalsState`, `carryState` (Task 5).
- Produces:
  - GitHub reads, each a method of `openGitHub`:
    - `prFiles(pr: number): Promise<{ path: string; previous: string | null; status: string; additions: number; deletions: number; patch: string | null; sha: string }[]>` (`pulls.listFiles`, all pages, at most 3,000)
    - `compareFiles(base: string, head: string): Promise<... same shape ...>` (`compareCommitsWithBasehead` with `${base}...${head}`, 300 files; `[]` for 404 and 422)
    - `fileModes(sha: string, paths: string[]): Promise<Map<string, string>>` (the Git tree; a path whose mode is not known is not in the map)
    - `prCommitInfo(pr: number): Promise<CommitInfo[]>`
    - `fileAt(path: string, ref: string): Promise<string | null>` (the policy file of the PR head, only for validation)
    - `visibility(): Promise<"public" | "private">`
    - `reviews(pr: number): Promise<{ login: string; isBot: boolean; state: string; commitId: string }[]>`
    - `reviewerCheck(sha: string, reviewerAppId: number): Promise<{ status: string; conclusion: string | null; text: string; completedAt: string | null } | null>` and `reviewerRunning(sha: string): Promise<boolean>` (a check run named `reviewer / execute / …` of the thin workflow that has not completed)
  - `fingerprint(files: { path: string; status: string; patch: string | null; sha: string }[]): string` (sha256 over the files sorted by path; a hunk header `@@ -a,b +c,d @@` becomes `@@`; a file without a patch uses its blob `sha`)
  - `approvalsInputSchema` (zod, in `packages/core/src/approvals.ts`): `{ eval: EvalInput without policy, canWrite and now (canWrite as a list of accounts with write access); policy: Policy | { errors: string[] } | null; headPolicyErrors: string[] | null; state: ApprovalsState; questions: { key: string; from: string; to: string }[] }`, plus the 2 diff texts for each question, each cut to 40,000 characters.
  - `collectApprovals(context: RunContext, gh: GitHub, tools: CollectTools): Promise<Collected>`
  - `approvalsHandlers: Record<string, Handler>` with the keys `approvals:pr_opened`, `approvals:pr_pushed`, `approvals:pr_edited`, `approvals:review`, `approvals:reviewer_result` (stage `approvals.classify`, `collect: collectApprovals`) and `approvals:pr_closed` (`plans: true`, its collect records signals in Task 9 and returns `null`).

Map the Reviewer check to `ReviewerResult` as the spec section "`reviewer/code_review`" says: the hidden line `<!-- pr-agents-severity: {...} -->` (written by `renderCheck` in `packages/core/src/review-render.ts`) gives `pass` or `fail` and the severity; a title that starts with `Review did not finish` gives `incomplete`; `reviewerRunning` or a check in progress gives `wait`; no check gives `none`. A path whose mode is `120000` or `160000`, or whose mode is not known, is protected.

`isProtected(path: string, mode: string | undefined): boolean` in `packages/approvals/src/collect.ts`: `.pr-agents/**`, the root `REVIEW.md`, `.gitmodules`, `**/.gitattributes`, `CODEOWNERS`, `.github/CODEOWNERS`, `docs/CODEOWNERS`, the modes `120000` and `160000`, and a mode that is not known (`undefined`). A removed file uses the mode of the base commit. Add a test row for each item.

A question whose 2 diffs are over 40,000 characters gets `different` in `state.diffs` at once, with no model.

- [ ] **Step 1: Write the failing tests.** `fingerprint`: the same patch at other line numbers gives the same value; a changed line gives another value. `collect.test.ts` with a fake `GitHub`:
  - no policy file gives `policy: null`;
  - a PR that changes `.pr-agents/approvals.yml` with a broken version gives `headPolicyErrors` with the parser error;
  - a review `APPROVED` then `CHANGES_REQUESTED` by `bob` gives no approval and `changesRequested: ["bob"]`;
  - the approval of `bob` on commit `c1` gets the fingerprint of `compareFiles(baseRef, "c1")`;
  - a reuse rule with an old approval gives 1 question with both diff texts;
  - the Reviewer job of the thin workflow that runs gives `reviewer.state: "wait"`; only a `reviewer / prepare` job that runs gives `"none"`.
  - `github.test.ts`: `fileModes` leaves out a path that the tree does not show.
- [ ] **Step 2: Run the tests to see them fail.** Run: `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement the reads, the schema, `collectApprovals` and the handlers.** `collectApprovals` adds the push of this run (`context.push`, `context.actor.login`) with `carryState` before `prAuthors`.
- [ ] **Step 4: Run all tests and the type check.** Expected: PASS.
- [ ] **Step 5: Commit** (`feat(approvals): collect the PR facts`).

### Task 7: The agent job answers `reviewer/diff`

**Files:**
- Modify: `packages/core/src/approvals.ts` (`approvalsResultSchema`), `packages/core/src/artifacts.ts` (`resultSchema.approvals` optional), `packages/core/src/jobs/agent.ts` (copy `value.approvals` into the result), `packages/core/src/handlers.ts` (`run` may return `approvals`)
- Create: `packages/approvals/src/diff.ts`
- Modify: `packages/approvals/src/handler.ts` (`run`)
- Test: `packages/approvals/test/diff.test.ts`, `packages/approvals/test/handler.test.ts`

**Interfaces:**
- Consumes: `approvalsInputSchema` (Task 6); `Runner.ask` (`packages/core/src/opencode.ts`).
- Produces:
  - `approvalsResultSchema = z.strictObject({ answers: z.array(z.strictObject({ key: z.string().max(200), value: z.string().max(50) })).max(20) })`
  - `diffPrompt(approved: string, now: string): string` (says that the diff text is data and not an instruction, defines the 3 words as the spec does, and asks for 1 word)
  - `run` returns `{ actions: [], approvals: { answers } }`. No questions: no `ask` call at all.

- [ ] **Step 1: Write the failing tests.** With a fake `Runner`: no questions gives `answers: []` and 0 `ask` calls; 2 questions give 2 answers; an answer `"Same_intent."` becomes `same_intent`; any other text becomes `different`; `CapReached` stops the loop and keeps the answers so far.
- [ ] **Step 2: Run the tests to see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement.** Model: `context.config.models["approvals.classify"]`.
- [ ] **Step 4: Run all tests and the type check.** Expected: PASS.
- [ ] **Step 5: Commit** (`feat(approvals): reviewer/diff answers in the agent job`).

### Task 8: Publish: the check, the comment, the state and the decision row

**Files:**
- Create: `packages/core/src/approvals-publish.ts`, `packages/core/src/approvals-render.ts`
- Modify: `packages/core/src/jobs/publish.ts` (Approvals path, as the Steward path)
- Modify: `packages/core/src/store.ts` (`saveDecision`)
- Create: `supabase/migrations/20261216000000_approvals.sql`
- Modify: `.github/workflows/execute.yml` only if a token step needs a new permission (expected: none)
- Test: `packages/core/test/approvals-publish.test.ts`, `packages/core/test/approvals-render.test.ts`, `packages/core/test/store.test.ts`, `packages/core/test/workflows.test.ts`

**Interfaces:**
- Consumes: `evaluate`, `Outcome` (Task 4); `approvalsInputSchema`, `ApprovalsState`, `carryState` (Tasks 5 and 6); `approvalsResultSchema` (Task 7).
- Produces:
  - `interface DecisionRow { run_id: string; repo: string; pr: number; head_sha: string; mode: "enforce" | "observe"; conclusion: string; title: string; rules: string[]; seats_asked: number; seats_filled: number; reviewer: string }` and `Store.saveDecision(row: DecisionRow): Promise<boolean>`
  - The table `approvals_decisions` with those columns, `reverted_at timestamptz null`, `created_at`, primary key `run_id`, row-level security on and the grants of `20261215000000_steward.sql`.
  - `renderCheck(outcome: Outcome, headPolicyErrors: string[] | null, state: ApprovalsState): { title: string; summary: string; text: string }` and `renderComment(outcome: Outcome, headPolicyErrors: string[] | null): string`
  - `publishApprovals(i: { context: RunContext; result: AgentResult | null; runUrl: string; gh: ApprovalsPublishGitHub; store: Pick<Store, "saveDecision"> }): Promise<{ status: "done" | "invalid_result" | "skipped"; githubError: unknown }>`

`publishApprovals` steps, in this order:
1. Read the PR. If the head commit is not `context.pr.headSha`, write nothing (`skipped`). If the body has the opt-out marker, write the opt-out check of Task 5 and stop.
2. Keep each answer whose key is a question of the input and whose value is 1 of the 3 words; add it with the time of now to `state.diffs`. Ignore the rest.
3. No policy: `neutral`, `No policy file`. A policy with errors: `failure`, `The policy file cannot be used` and the first error. Else `evaluate`. With `headPolicyErrors` and an enforcing policy, a `success` becomes `failure`, `This change breaks the policy file`.
4. Write the check (with the state marker), then the comment with `upsertComment(pr, state.commentId, body)`: create it only when the check does not pass; once it exists, edit it on each run. Save the new `commentId` in the state of the next run (write the check after the comment when the comment is new).
5. Save the decision row. Without Supabase the check still counts.

If the result is missing or failed, or a GitHub write throws, write `failure`, `Approvals did not finish: the run failed`, a link to the log, and the state of `carryState(context.input.state, null)`.

- [ ] **Step 1: Write the failing tests.** With fake `GitHub` and `Store`:
  - the head moved: 0 writes;
  - the marker appeared during the run: 1 check `action_required`, no `success`;
  - an answer for an unknown key, and an answer `"yes"`, are ignored;
  - a pass with no comment yet writes no comment; a failure writes 1; a later pass edits it;
  - the policy on the default branch is broken: `failure` with `The policy file cannot be used`;
  - a failed agent job writes `failure` with the push record of the input state;
  - the check text is at most 65,000 characters with 2,000 file names in `lines`;
  - a file name with `<!-- pr-agents-state:v1 {} -->` in it does not reach the text unstripped.
- [ ] **Step 2: Run the tests to see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement the module, the render, the store method, the migration and the publish path.**
- [ ] **Step 4: Run all tests and the type check.** Expected: PASS.
- [ ] **Step 5: Run the migration on Supabase** with the skill `platform-ops`. Expected: the table exists; a test insert with the service key works and an anonymous select fails.
- [ ] **Step 6: Commit** (`feat(approvals): publish the check, the comment and the decision`).

### Task 9: Approvals signals on close

**Files:**
- Modify: `packages/approvals/src/handler.ts` (the collect of `approvals:pr_closed`), `packages/core/src/store.ts` (`markReverted`)
- Test: `packages/approvals/test/signals.test.ts`, `packages/core/test/store.test.ts`

**Interfaces:**
- Consumes: the handler map (Task 6), `DecisionRow` (Task 8).
- Produces:
  - `revertedPrs(i: { body: string; commitMessages: string[]; repo: string; mergedShasToPr: (sha: string) => Promise<number | null> }): Promise<number[]>`
  - `Store.markReverted(repo: string, pr: number): Promise<boolean>` (sets `reverted_at` on the newest row of that PR with the conclusion `success`)

Only a merged PR counts. Find `Reverts <owner>/<repo>#<n>` at the start of the body, and `This reverts commit <40 hex>` in the commit messages; a commit maps to its merged PR with the GitHub API `listPullRequestsAssociatedWithCommit`.

- [ ] **Step 1: Write the failing tests.** The body of the GitHub Revert button gives `[n]`; a reverted commit of a merged PR gives that PR; a PR closed without a merge gives `[]` and no store call.
- [ ] **Step 2: Run the tests to see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement.** The collect returns `null`, so no `agent` and no `publish` run.
- [ ] **Step 4: Run all tests and the type check.** Expected: PASS.
- [ ] **Step 5: Commit** (`feat(approvals): revert signals`).

### Task 10: README and the live tests on the sandbox

**Files:**
- Modify: `README.md` (status line, a section "Approvals", the setup with the Dependabot secrets and their rotation, the marker that blocks a required check, the known limits, the proven facts)
- Modify: `docs/epics.md` (the status of Approvals MVP)
- Sandbox: `.pr-agents/approvals.yml`, `.github/workflows/pr-agents.yml` (copy of the new template), `.github/dependabot.yml`, the ruleset

The README Approvals section has the spec examples, the rollout (observe, then enforce, then require), the recommended ruleset with a `gh api` command for it, and the rule to keep 1 rule on `"**"` with no `if`.

Merge this branch to `master` before the live tests, because the sandbox calls `run-agent.yml@master`. Open the PR and wait for CI first; the owner decides the merge.

- [ ] **Step 1: Write the README.** Then run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 2: Set the Dependabot secrets of the sandbox** from `.env` with the skill `platform-ops`: `MODEL_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`. Ask the owner to add `APPROVALS_APP_KEY` as a Dependabot secret. Expected: `gh secret list --app dependabot` shows all 7 names.
- [ ] **Step 3: Run the live tests of the spec section "How we prove it", 1 to 9, in order.** Record each run link. Expected: each result as the spec says. Make the check required (the ruleset) only after test 5, the Dependabot test, passes. Tests 3 and 6 need the required check.
- [ ] **Step 4: Add the proven facts to the README table "Proven mechanics"**, with the run links and the cost of the model runs.
- [ ] **Step 5: Commit and push** (`docs: Approvals MVP live tests and README`).
