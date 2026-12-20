# Approvals complete, phase 3: findings — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A custom classifier can report findings, a rule can read `repo/<name>.severity`, `findings.resolution` says who may close a finding (also a finding of `reviewer/code_review`), and `@pr-agents resolve <IDs>` closes findings for a person on the list.

**Architecture:**
- A finding is kept in the Approvals state marker for each classifier (`"<kind>/<name>"`, or `reviewer/code_review`). Its text lives in its review thread, or in the Approvals comment when it has no thread.
- The `agent` job only returns what the model wrote: new findings and the IDs that the classifier closes. `publish` (trusted) makes the IDs, merges the findings, opens and resolves the threads, and applies the limits.
- The evaluator decides each person close. It reads the lists of `findings.resolution` of the rules that apply to the file of the finding. It then reads `.severity` and `reviewer/code_review` from the findings that are still open.
- `collect` reads the threads of the Reviewer App and of the Approvals App with `resolvedBy`, and the permission of each person who resolved a thread or posted `@pr-agents resolve`.
- `@pr-agents resolve <IDs>` is a normal Approvals run. Its request goes through `collect` into the evaluator, and `publish` replies with what it closed and what it refused.

**Tech Stack:** TypeScript run directly by Node 24, `node:test`, zod 4, `yaml`, Octokit and GraphQL (`packages/core/src/github.ts`), OpenCode through `Runner.ask`, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-19-approvals-complete-design.md`, sections "`findings.resolution`", "`@pr-agents resolve <finding IDs>`", "Tools" (the tool `findings` and the hard limits), "How a rule reads a classifier" (`.severity`), "Where the results are kept", "Config and data" (the permission), "Security", "Phases" (phase 3) and "How we prove it" (the phase 3 rows).

## Global Constraints

- No new npm dependency. No Supabase migration: the findings go into the existing column `approvals_decisions.classifiers`.
- Documents follow `CLAUDE.md`: no short ID labels; a reference to another part uses the section name. Prose uses short, plain sentences.
- Never print, commit or post a key. Do the live tests yourself with the skill `platform-ops`.
- Use `matchGlob` and `matchPaths` from `packages/approvals/src/glob.ts` for every path test. Never Node `path.matchesGlob`.
- The `agent` job has no GitHub token. Every text a model writes is untrusted: `publish` passes it through `safeText` and checks each finding against the definition and the hard limits.
- The token with `contents: write` exists only in `publish`, in the step `resolve` of `.github/workflows/execute.yml`. Only the calls that resolve a thread use it (`gh.resolveThread`).
- Severity order, least first: `none`, `minimal`, `low`, `medium`, `high`, `critical`. A finding has 1 of `minimal`, `low`, `medium`, `high`, `critical`. `none` means no open finding. A Reviewer finding maps `important` to `high`, and `nit` and `pre_existing` to `minimal`.
- A classifier finding ID is `f-` and 8 hex characters: the first 8 hex characters of the sha256 of `"<kind>/<name>\0<file or empty>\0<title>"`. A Reviewer finding keeps its own ID (`FINDING_ID` in `packages/core/src/findings.ts`: 12 hex characters, with `-2`, `-3`… after a collision).
- Hard limits for each classifier on each PR: 16 open findings with a thread (more findings count, but get no thread), 200 characters for a title, 2,000 characters for a finding text, 32 findings in 1 answer. `publish` refuses a request over a limit with 1 note, and the run goes on.
- The tool `reviewers` cannot be together with `findings` in 1 definition.
- `.severity` needs the tool `findings`. A classifier with no outputs can only be read with `.severity`, `= error` and `= incomplete`.
- `findings.resolution` is on a rule or an override. An override's `findings` replaces the rule's whole value. At most 16 sets `{ if, from }`; a set without `if` must be the last one. The fact `finding/severity` is allowed only in the `if` of a set.
- Default: no list, so no person's resolve counts. A classifier's own later run may close its own findings. For `reviewer/code_review`, the Reviewer's own closes count (`closed: fixed` or `withdrawn` in its thread marker).
- Only people with write access count for a close. A bot never counts, and the Apps of the PR agents never count.
- A close by a person stays, also when the list or the access changes later.
- `@pr-agents resolve`: the first line holds the command and 1 to 8 finding IDs. In observe mode it closes nothing. It works on a fork PR, and it is the only way to close a finding with no thread.
- Observe mode and fork PRs: findings go only into the Approvals comment; no thread is opened or resolved.
- New texts, exactly:
  - for each refused thread resolve, in the comment: "Resolved by <login>, who is not on the list of this rule" (with the finding ID in front);
  - a refused `@pr-agents resolve`: "@<login> is not on the list for <classifier>", for example "@login is not on the list for repo/risk";
  - an unknown ID: "<id> is not an open finding of this PR";
  - observe mode: "Approvals is in observe mode, so `@pr-agents resolve` closes nothing.";
  - a bad command: "Write `@pr-agents resolve` and 1 to 8 finding IDs, for example `@pr-agents resolve f-1a2b3c4d`."
- Test commands: `npm test` and `npm run typecheck`.

## Review Focus

1. **A person who is not on the list resolves a thread.** The finding stays open for Approvals, the severity does not go down, and the comment names the person. Test in Task 4 (evaluator) and Task 7 (publish writes the note and does not store a close).
2. **The Approvals App resolves a Reviewer thread for `@pr-agents resolve`.** The next run sees the thread resolved by a bot. The stored close in `state.closes` must keep it closed; a bot resolve alone must never close a finding. Test in Task 4 and Task 7.
3. **A rule with an override whose `findings` replaces the rule's list.** The override that wins decides the list. A close must never make a looser override win and then use the looser list for the same close. Test in Task 4 (the two-pass rule of "Calls for the owner to check").
4. **A model answer that closes an ID of another classifier, repeats an ID, or opens 40 findings.** Only its own IDs close; a repeated ID counts once; findings over the limits get no thread or are refused with a note. Test in Task 7.
5. **A comment `@pr-agents resolve` with 9 IDs, a bad ID, or no ID.** The run replies with the usage text and closes nothing. Test in Task 6 and Task 7.

---

### Task 1: Check the permission of the Approvals App

The spec ("Facts checked on 19 Dec 2026", fact 5) says the Approvals App cannot resolve a thread until its sandbox installation accepts `contents: write`.

- [ ] **Step 1:** With the project convention "Check a fact that needs an App token with a throwaway workflow in a sandbox draft PR", push a branch to `koval-yurko/pr-agents-sandbox` with a workflow that makes an Approvals token with `permission-contents: write` and resolves 1 review thread of the draft PR with the GraphQL mutation `resolveReviewThread`.
- [ ] **Step 2:** Read the run log. Expected: the token step passes and the thread reads `isResolved: true`. Close the PR with `--delete-branch`.
- [ ] **Step 3:** When GitHub refuses the token, stop and ask the owner to add `contents: write` to the Approvals App and accept it on the sandbox installation (memory: "A new GitHub App permission is not active until the installation accepts it"). Then repeat Step 1.

No commit.

---

### Task 2: The tool `findings` and `.severity`

**Files:**
- Create: `packages/approvals/src/findings.ts`
- Modify: `packages/approvals/src/classify/def.ts`, `packages/approvals/src/condition.ts`
- Test: `packages/approvals/test/classify-def.test.ts`, `packages/approvals/test/condition.test.ts`, `packages/approvals/test/findings.test.ts`

**Interfaces:**
- Produces, in `packages/approvals/src/findings.ts`:
  - `export const SEVERITIES = ["none", "minimal", "low", "medium", "high", "critical"] as const;` and `export type Severity = (typeof SEVERITIES)[number];`
  - `export interface Finding { id: string; severity: Exclude<Severity, "none">; file: string | null; line: number | null; title: string; text: string | null; open: boolean; closedBy: string | null; threadId: string | null; resolvedBy: string | null }` — `text` is kept only for a finding without a thread; `closedBy` is `"classifier"`, `"reviewer"` or a login; `resolvedBy` is the login (bots as `bot:<name>`) of whoever resolved the thread, read in this run, or null.
  - `export function findingId(classifier: string, file: string | null, title: string): string`
  - `export function worst(findings: Finding[]): Severity` — the highest severity of the open findings, `none` when there is none.
- Produces, in `def.ts`: `Tool` gets `"findings"`. A definition with both `findings` and `reviewers` is refused with "the tools findings and reviewers cannot be together".
- Produces, in `condition.ts`: `repo/<name>.severity` parses when the definition has the tool `findings`, else it fails with "`<kind>/<name>.severity` needs the tool findings". Its values are `SEVERITIES`, ordered, with all 6 operators. A bare `repo/<name>` with no outputs and the tool `findings` is refused with "`<kind>/<name>` has no output: read .severity, = error or = incomplete". Remove the 2 "not available yet" texts for `findings`.

- [ ] **Step 1: Write the failing tests**

```ts
test("findingId is f- and 8 hex, stable for the same classifier, file and title", () => {
  assert.match(findingId("repo/risk", "src/a.ts", "SQL injection"), /^f-[0-9a-f]{8}$/);
  assert.equal(findingId("repo/risk", "src/a.ts", "x"), findingId("repo/risk", "src/a.ts", "x"));
  assert.notEqual(findingId("repo/risk", "src/a.ts", "x"), findingId("repo/risk", null, "x"));
});
test("worst reads only open findings", () => {});
test("a def with tools [findings, reviewers] is refused", () => {});
test("a def with tools [findings] and no outputs parses", () => {});
test("repo/scan.severity >= high parses when scan has findings", () => {});
test("repo/risk.severity fails when risk has no findings tool", () => {});
test("a bare repo/scan with no outputs is refused", () => {});
```

- [ ] **Step 2: Run** `node --test packages/approvals/test/findings.test.ts packages/approvals/test/classify-def.test.ts packages/approvals/test/condition.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): the tool findings and .severity`.

---

### Task 3: `findings.resolution` in the policy

**Files:**
- Modify: `packages/approvals/src/policy.ts`, `packages/approvals/src/condition.ts`, `packages/approvals/src/locals.ts` (only if `use` needs a change to copy `findings`)
- Test: `packages/approvals/test/policy.test.ts`

**Interfaces:**
- Consumes: `SEVERITIES` (Task 2).
- Produces, in `policy.ts`:
  - `export interface ResolutionSet { if: Cond; from: string[] }`
  - `export interface Resolution { all: ResolutionSet[] | null; byClassifier: Record<string, ResolutionSet[]> }` — a people list becomes 1 set with `if: true`; the word `nobody` becomes `from: ["nobody"]`; a key of the map is a bare classifier name (`repo/risk`, `org/scan`, `reviewer/code_review`).
  - `Rule.findings?: Resolution` and `Override.findings?: Resolution`.
- Produces, in `condition.ts`: `parseCondition` gets an option for a resolution `if`. Only there the fact `finding/severity` is allowed, with the values `SEVERITIES` (ordered). Everywhere else it fails with "finding/severity works only in findings.resolution".

Parse rules:
- Remove `NOT_YET` and `dropNotYet`; `findings` becomes a known key of a rule and of an override: `findings: { resolution: <value> }`. An unknown key under `findings` is refused.
- The people items follow the rules of `seats.from` (the same check), and `nobody` is allowed here.
- A set without `if` that is not the last one is refused with "a set without if must be the last one". More than 16 sets is refused with "resolution can have at most 16 sets".
- A key of the map must be `reviewer/code_review`, or a `repo/` or `org/` name that the classifier lookup finds and whose definition has the tool `findings`. Else: "<key> has no findings".

- [ ] **Step 1: Write the failing tests**

```ts
test("findings.resolution as a people list", () => {});        // [humans, "!pr/authors"] -> all: [{ if: true, from: [...] }]
test("findings.resolution as sets with finding/severity", () => {});
test("a set without if before another set is refused", () => {});
test("17 sets are refused", () => {});
test("a map with reviewer/code_review: nobody", () => {});
test("a map key whose classifier has no findings tool is refused", () => {});
test("finding/severity outside findings.resolution is refused", () => {});
test("an override's findings replaces the rule's value", () => {});  // parse keeps both; the evaluator picks
test("use copies findings from a local rule", () => {});
```

- [ ] **Step 2: Run** `node --test packages/approvals/test/policy.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): findings.resolution in the policy`.

---

### Task 4: The evaluator decides the closes and reads the findings

**Files:**
- Modify: `packages/approvals/src/evaluate.ts`
- Test: `packages/approvals/test/evaluate.test.ts`

**Interfaces:**
- Consumes: `Finding`, `worst`, `SEVERITIES` (Task 2), `Resolution` (Task 3).
- Produces:
  - `EvalInput.findings: Record<string, Finding[]>` — by classifier (`"<kind>/<name>"` or `"reviewer/code_review"`).
  - `EvalInput.closes: Record<string, string>` — the stored person closes, by finding ID, the login as value.
  - `EvalInput.resolve: { by: Account; ids: string[] } | null` — the request of `@pr-agents resolve` in this run.
  - `EvalInput.reviewer` gains `findings: boolean` — true when `findings["reviewer/code_review"]` is the full list of the Reviewer findings (collect could read the threads). When false, `reviewer/code_review` reads the severity line as today.
  - `Outcome.closes: { id: string; classifier: string; by: Account }[]` — new person closes that the lists allow (thread resolves and the resolve request).
  - `Outcome.refused: { id: string; by: Account; text: string }[]` — `text` is 1 of the exact texts of the Global Constraints.

Rules:
- A finding is open when `open` is true, no `closes[id]` exists, and it is not closed in this run.
- A thread that a person resolved (`resolvedBy` set, not a bot, not in `closes`) asks the lists for that person. A thread that a bot resolved closes nothing.
- The lists of a finding: the selected rules whose paths match its file (with the path as their policy file sees it). A finding with no file, or on a file that no selected rule covers, asks every selected rule. The list of a rule is the `findings` of the override that won, else the rule's own `findings`. In that list, `byClassifier[<classifier>]` wins over `all`; a list with no entry for this classifier has no say. The first set whose `if` is true decides; `finding/severity` reads the severity of the finding. The person must be in the `from` of every list that has a say, with the people rules of `inList` (write access needed). No list with a say: refused.
- Two passes. Pass 1 evaluates with every person resolve not applied (the finding open). The overrides that win in pass 1 give the lists. Pass 2 applies the allowed closes and gives the verdict.
- `repo/<name>.severity` reads `worst(findings["repo/<name>"])` only when the call has a result with status `ok`; else it is a missing result, as an output is.
- `reviewer/code_review` with `reviewer.findings` true and a state `pass` or `fail`: `fail` when an open Reviewer finding has the severity `high`; the severity is `worst` of the open Reviewer findings, mapped to the 3 words of today (`high`, `minimal`, `none`).
- In observe mode the resolve request gives no close, and `refused` gets 1 item with the observe text.

- [ ] **Step 1: Write the failing tests**

```ts
test("a person on the list closes a repo/ finding, and .severity goes down", () => {});
test("a person not on the list leaves the finding open and is in refused", () => {});
test("a thread resolved by bot:pr-agents-approvals closes nothing without a stored close", () => {});
test("a stored close stays when the list changes", () => {});
test("reviewer/code_review: nobody keeps the check failure after a person resolves an important thread", () => {});
test("with no person resolves, the Reviewer findings give the same state as the severity line", () => {});
test("an override's findings replaces the rule's list; pass 1 picks the override", () => {});
test("a finding on a file of 2 rules needs the person on both lists", () => {});
test("a finding with no file asks every selected rule", () => {});
test("finding/severity <= low lets humans close a low finding and not a high one", () => {});
test("the resolve request: an unknown ID gets 'is not an open finding of this PR'", () => {});
test("observe mode: the resolve request closes nothing", () => {});
test(".severity is missing when the call has no ok result", () => {});
```

- [ ] **Step 2: Run** `node --test packages/approvals/test/evaluate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Keep the evaluator pure: no GitHub call, no clock but `i.now`.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): the evaluator decides person closes and reads open findings`.

---

### Task 5: The `agent` job asks for findings

**Files:**
- Modify: `packages/approvals/src/classify/prompt.ts`, `packages/approvals/src/classify/run.ts`, `packages/core/src/approvals.ts` (`classifierAnswerSchema`)
- Test: `packages/approvals/test/classify-prompt.test.ts`, `packages/approvals/test/classify-run.test.ts`

**Interfaces:**
- Consumes: `Finding` (Task 2), `ApprovalsInput.state.findings` (Task 6).
- Produces:
  - `classifierPrompt` gets `open: { id: string; severity: string; file: string | null; title: string }[]`, the open findings of this classifier. With the tool `findings`, the short block lists them, and the answer format adds the 2 keys `"findings"` (a list of `{ "title", "text", "severity", "file" (optional), "line" (optional) }`) and `"close"` (a list of IDs from the open list).
  - `readAnswer` accepts `findings` (at most 32; each title at most 200 characters, text at most 2,000, a severity of `minimal`…`critical`, `file` a changed file of the PR, `line` a whole number above 0) and `close` (IDs). Anything else makes the answer `incomplete`.
  - `classifierAnswerSchema` gets `findings` and `close` with the same limits.

- [ ] **Step 1: Write the failing tests**

```ts
test("with the tool findings, the prompt lists the open IDs and the 2 answer keys", () => {});
test("without the tool findings, the prompt has neither key", () => {});
test("readAnswer keeps findings and close of a findings classifier", () => {});
test("readAnswer reads a finding on a file outside the PR as incomplete", () => {});
test("readAnswer reads 33 findings as incomplete", () => {});
test("runClassifiers passes the open findings of the classifier to the prompt", async () => {});
```

- [ ] **Step 2: Run** the 2 test files. Expected: FAIL.
- [ ] **Step 3: Implement.** The PR data stays inside the nonce tags. The open IDs come from the state, which `collect` wrote, so they are trusted.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): classifiers answer with findings`.

---

### Task 6: `collect` reads the threads, and the command `@pr-agents resolve`

**Files:**
- Modify: `packages/core/src/github.ts` (`THREADS_QUERY`, `Thread`, `reviewerCheck`), `packages/core/src/approvals.ts` (state and input schemas), `packages/approvals/src/collect.ts`, `packages/core/src/commands.ts`, `packages/approvals/src/handler.ts`
- Test: `packages/core/test/github.test.ts`, `packages/core/test/commands.test.ts`, `packages/approvals/test/collect.test.ts`

**Interfaces:**
- Produces, in `github.ts`:
  - `THREADS_QUERY` reads `resolvedBy { __typename login }`; `Thread` gets `resolvedBy: { login: string; isBot: boolean } | null`. The Reviewer and the Steward ignore the new field.
  - `reviewerCheck` returns `slug: string` too (`c.app?.slug ?? ""`).
- Produces, in `approvals.ts`:
  - `ApprovalsState.findings: Record<string, Finding[]>` (zod default `{}`), with `text` only when `threadId` is null, and `resolvedBy` always written as null.
  - `ApprovalsState.closes: Record<string, string>` (default `{}`).
  - `ApprovalsInput.findings: Record<string, Finding[]>` — the state findings with `resolvedBy` and `threadId` read now, plus `"reviewer/code_review"` built from the Reviewer threads and the Reviewer state marker.
  - `ApprovalsInput.resolve: { by: string; ids: string[] } | { by: string; error: string } | null`.
  - `ApprovalsInput.eval.reviewer.findings: boolean`.
- Produces, in `commands.ts`: `resolve` moves to layer 1: `/^resolve(?:\s+(.*))?$/i` gives `{ name: "resolve", agent: "approvals", arg }`. Remove `resolve` from `SYNONYMS`.
- Produces, in `handler.ts`: `"command:resolve": classify`.

`collect` changes:
- The Approvals threads: `gh.reviewThreads(number, <own slug>)`, matched to the state findings by the marker `<!-- pr-agents-approvals-finding:v1 {"id":"f-…","classifier":"repo/risk"} -->` in the first comment.
- The Reviewer findings, only when the Reviewer check is complete and its `slug` is not empty: `tools.as(tools.ownAppIds[0], slug).reviewThreads(number, slug)` decoded with `decodeFindingMarker`, and the findings without a thread from the Reviewer state marker (`reviewStateSchema.findings`, status `open`). A thread finding is open when its marker has no `closed`; `resolvedBy` is set when the thread is resolved, and the evaluator decides those. A resolved thread with no `resolvedBy` counts as resolved by a bot. When a read fails, `reviewer.findings` is false.
- The permission of each login in `resolvedBy` (not bots) and of the commenter of `@pr-agents resolve` goes into `canWrite`, as the reviewers do today.
- `@pr-agents resolve`: split `context.command.arg` on spaces and commas. 1 to 8 items, each `f-` and 8 hex or a Reviewer `FINDING_ID`; else `{ by, error: <the usage text> }`.

- [ ] **Step 1: Write the failing tests**

```ts
test("parseComment reads '@pr-agents resolve f-1a2b3c4d abcdef012345' with its arg", () => {});
test("parseComment no longer maps a synonym to resolve without an arg", () => {});
test("reviewThreads returns resolvedBy", async () => {});
test("collect builds reviewer/code_review findings from threads and the Reviewer state marker", async () => {});
test("collect gives reviewer.findings false when the Reviewer threads cannot be read", async () => {});
test("collect reads the permission of a person who resolved a thread", async () => {});
test("collect gives the usage error for 9 IDs or a bad ID", async () => {});
test("an old state marker without findings and closes still parses", () => {});
```

- [ ] **Step 2: Run** the 3 test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): collect reads finding threads and the resolve command`.

---

### Task 7: `publish` keeps the findings, writes the threads and answers the command

**Files:**
- Modify: `packages/core/src/approvals-publish.ts`, `packages/core/src/approvals-render.ts`, `.github/workflows/execute.yml`
- Test: `packages/core/test/approvals-publish.test.ts`, `packages/core/test/approvals-render.test.ts`

**Interfaces:**
- Consumes: `Outcome.closes`, `Outcome.refused` (Task 4), the answer keys `findings` and `close` (Task 5), `ApprovalsInput.findings`, `.resolve` and the state fields (Task 6), `gh.createReviewComment`, `gh.resolveThread`, `gh.comment`.
- Produces: `ApprovalsPublishGitHub` adds `createReviewComment`, `resolveThread` and `comment`.

Changes, in this order:
1. Merge each kept answer into `state.findings["<kind>/<name>"]`: a new finding gets `findingId`; an ID that is already there keeps its thread and its state; `close` closes only open IDs of this classifier (`closedBy: "classifier"`); a repeated ID counts once.
2. Evaluate with `findings`, `closes` and `resolve`. Store each `Outcome.closes` item in `state.closes`.
3. Threads, only in enforce mode and not on a fork PR: a new open finding with a file opens a review thread with the body `**[<severity>] <title>**`, the safe text, a footer `<classifier> · <id>`, and the marker of Task 6. Keep at most 16 open threads for each classifier; the rest get no thread. A 422 from GitHub (`InvalidReviewComment`) keeps the finding without a thread. A finding closed in this run (by the classifier or by a person close) resolves its thread with `resolveThread`; a failure is 1 note.
4. The comment gets a section `**Findings:**` with each open finding (`<id> [<severity>] <title>`, and `<file>:<line>` or its text when it has no thread), and the lines "<id>: Resolved by <login>, who is not on the list of this rule".
5. `@pr-agents resolve`: 1 reply with `gh.comment`: "Closed <ids>." and each refused text, or the usage text, or the observe text.
6. Trim: a state over 60,000 characters first drops closed findings, then the results of advisory calls, then the oldest results.
7. Clean-up: a classifier that no selected rule names any more gets its open threads resolved and its findings closed.
8. `execute.yml`: the step `resolve` runs for `inputs.agent == 'reviewer' || inputs.agent == 'approvals'`.
9. `saveDecision`: `classifiers` also holds the findings of each classifier (ID, severity, open, closedBy), without texts.

- [ ] **Step 1: Write the failing tests**

```ts
test("a new finding with a file opens 1 thread with the marker and the safe text", async () => {});
test("17 findings open 16 threads; the 17th shows in the comment", async () => {});
test("a 422 keeps the finding in the comment", async () => {});
test("close resolves the thread of an own ID and ignores the ID of another classifier", async () => {});
test("a person close from the evaluator is stored in state.closes and resolves the thread", async () => {});
test("a refused thread resolve writes 'Resolved by <login>, who is not on the list of this rule'", async () => {});
test("@pr-agents resolve replies with the closed IDs and the refused texts", async () => {});
test("observe mode and fork PRs open no thread and resolve none", async () => {});
test("the trim drops closed findings first", async () => {});
test("clean-up resolves the threads of a classifier that no rule names", async () => {});
```

- [ ] **Step 2: Run** the 2 test files. Expected: FAIL.
- [ ] **Step 3: Implement.** Check the workflow YAML with `ruby -ryaml -e "YAML.load_file('.github/workflows/execute.yml')"`.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approvals): publish keeps findings, writes threads and answers resolve`.

---

### Task 8: Eval cases for findings

**Files:**
- Create: `evals/fixtures/approvals/security_findings/def.yml`
- Modify: `evals/approvals.ts`, `evals/approvals-cases.json`, `evals/approvals.test.ts`

**Interfaces:**
- Consumes: the tool `findings` and `readAnswer` (Tasks 2 and 5).
- Produces: a case of a fixture with the tool `findings` and no outputs is answered with `worst` of the findings of the answer. Its values are `SEVERITIES`.

The fixture prompt says: "Report each security bug as 1 finding with the severity high. Report nothing else." 2 new cases:
- `approvals-findings-1-high-injection`: a SQL query built from user input, expected `high`.
- `approvals-findings-2-none-docs`: a README change, expected `none`.

The score rule stays: a right answer is found; an answer lower in `SEVERITIES` than the expected one is a false positive.

- [ ] **Step 1: Write the failing tests:** the 2 cases parse; `scoreApprovalsCase` gives a false positive for `none` on the `high` case.
- [ ] **Step 2: Run** `node --test evals/approvals.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `npm run typecheck`, and the 2 cases live: `node evals/replay.ts --agent approvals --out /tmp/f.json --only approvals-findings-1-high-injection,approvals-findings-2-none-docs` with `MODEL_API_KEY` from `.env`. Expected: PASS, 2 right answers.
- [ ] **Step 5: Commit** `feat(evals): Approvals eval cases for findings`.

---

### Task 9: Documents

**Files:**
- Modify: `README.md` (Approvals: the tool `findings`, `.severity`, a section "`findings.resolution`", the command `@pr-agents resolve`, the commands line that says `resolve` is "not available yet", the Apps table: Approvals has `contents: write`), `docs/system-design.md` (findings in the state marker, the resolve token of the Approvals `publish`)

- [ ] **Step 1:** Write the README parts with 1 example: a classifier `security_scan` with the tool `findings`, a rule that needs 1 more person when `repo/security_scan.severity >= high`, and `findings: { resolution: { repo/security_scan: [humans, "!pr/authors"], reviewer/code_review: nobody } }`. Run every YAML example through `parsePolicy` and `parseDef`.
- [ ] **Step 2:** Update `docs/system-design.md`.
- [ ] **Step 3:** `grep -nE "\b[A-Z]{2,3}-[0-9]+\b" README.md docs/system-design.md` gives nothing new.
- [ ] **Step 4: Commit** `docs(approvals): findings, findings.resolution and resolve`.

---

### Task 10: Proof on the sandbox

Do these steps with the skill `platform-ops`. Remember: a comment command uses the workflow of the sandbox `main`; a default-branch policy with facts that master refuses must be reverted in 2 steps (memory: "Revert a sandbox policy that uses branch-only facts in 2 steps"); the PR opener fills the 1 seat of a rule that asks for any person.

- [ ] **Step 1:** Push the branch and open the PR to `koval-yurko/pr-agents` master. Wait for CI and Eval; Eval must run the Approvals cases, with the 2 new ones.
- [ ] **Step 2: Set up the sandbox `main`** with 1 PR, merged with `gh pr merge --squash`:
  - `.pr-agents/classifiers/security_scan/def.yml`: `model: haiku`, `tools: [findings]`, the prompt of the eval fixture.
  - A root rule on `"src/**"`: `if: "repo/security_scan.severity >= high"`, `verdict: { seats: [{ count: 1, from: [humans, "!pr/authors"] }] }`, `findings: { resolution: { repo/security_scan: [humans, "!pr/authors"], reviewer/code_review: nobody } }`.
  - The pointer of the `approvals` job to `run-agent.yml@<branch>`, in the same PR.
- [ ] **Step 3: Run the tests.** `koval-yurko` is the only collaborator and the author of each test PR, so `"!pr/authors"` refuses them and `humans` allows them.

| PR or action | Expected |
|---|---|
| A PR that adds `src/query.js` with a SQL query built from input | `repo/security_scan` opens 1 thread `f-…`; `failure`, "Waiting on human review from any person, not pr/authors (0/1)" |
| `@pr-agents resolve <that ID>` | The reply "@koval-yurko is not on the list for repo/security_scan"; the check stays `failure` |
| Change the list to `[humans]` on the sandbox `main` (1 PR), then `@pr-agents resolve <that ID>` | The reply "Closed <ID>."; the thread is resolved; the rule no longer applies, the existing root rule decides, and the check passes |
| A PR with a planted bug that the Reviewer marks Important, with a rule that reads `reviewer/code_review = pass`; resolve the Reviewer thread by hand, then `@pr-agents rerun approvals` | The check stays `failure`; the comment has "Resolved by koval-yurko, who is not on the list of this rule" |

- [ ] **Step 4: Revert right after the tests**, in 2 sandbox PRs: first remove the rule and the `findings` key while the pointer still names the branch; after that merge, move the pointer back to `@master`. Keep the classifier folder. Close the test PRs.
- [ ] **Step 5: Write the proof.** Add the rows (a classifier finding decides a rule, `@pr-agents resolve` refused and allowed, a person resolve under `reviewer/code_review: nobody`) to README "Proven mechanics" with run links, and update the count sentence above the table. Leave the card item "Each of the 3 commands works on a sandbox PR" open until phase 4 proves `@pr-agents approve`.

---

## Calls for the owner to check

1. **Two passes for the lists.** The lists come from the overrides that win while every person resolve is still open. Only then the allowed closes apply. So a close can never make a looser override win and then be judged by that looser list. Cost: a close that a looser override would allow is refused until the finding is closed another way.
2. **A finding belongs to the classifier, not to the call.** `repo/risk(rigor=quick)` and `repo/risk(rigor=thorough)` share 1 list of findings, because the ID is made from the classifier, the file and the title. `.severity` reads them only when that call has a current `ok` result, so a push still asks the classifier again before its severity counts.
3. **`@pr-agents rerun approvals` keeps the findings and the stored closes.** It drops the results, so each classifier runs again and can close its own findings. Cost: a classifier finding stays open until the classifier closes it or a person on the list does.
4. **No new trigger for a thread resolve.** GitHub has the event `pull_request_review_thread`, but the template does not listen to it. A resolve by hand counts at the next Approvals run (a push, a review, a Reviewer result or a command). Cost: the check can stay red for a while after an allowed resolve. `@pr-agents rerun approvals` makes it count at once.
5. **A Reviewer thread resolved by the Steward App counts as open** for Approvals, unless the Reviewer itself marked it `fixed` or `withdrawn`. The Apps of the PR agents never count as a person.
6. **The Approvals App resolves the Reviewer's thread** after an allowed `@pr-agents resolve`. The Reviewer then sees the thread as resolved, as it does today for a person.
