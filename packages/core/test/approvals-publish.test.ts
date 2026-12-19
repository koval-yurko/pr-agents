import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { parsePolicy, type PolicyFile, POLICY_PATH } from "../../approvals/src/policy.ts";
import type { ApprovalsInput, ApprovalsState } from "../src/approvals.ts";
import type { AgentResult } from "../src/artifacts.ts";
import type { PrData } from "../src/github.ts";
import { publishApprovals } from "../src/approvals-publish.ts";
import { decodeState } from "../src/state.ts";
import type { DecisionRow } from "../src/store.ts";
import { sampleContext, sampleResult } from "./samples.ts";

const HEAD = "a".repeat(40);
const NOW = new Date("2026-12-16T12:00:00Z");
const KEY = "old:fp-now";
const quiet = (t: TestContext) => t.mock.method(console, "error", () => {});

/** The root file alone. */
const policy = (seats: number, extra = ""): PolicyFile[] => {
  const p = parsePolicy(`version: 1\nrules:\n  - purpose: "Any change"\n    paths: ["**"]\n    verdict: { bot: comments, seats: ${seats} }\n${extra}`);
  assert.ok(p.ok);
  return [{ path: POLICY_PATH, dir: "", kind: "repo", policy: p.policy }];
};
const REUSE = policy(2, `    reuse: "reviewer/diff <= same_intent"\n`);
const record = { head: HEAD, pushers: ["ann"], gap: false };

const input = (over: Partial<ApprovalsInput> = {}, state: Partial<ApprovalsState> = {}): ApprovalsInput => ({
  eval: {
    files: [{ path: "src/a.ts", previous: null, status: "modified", additions: 1, deletions: 0, binary: false, protected: false }],
    authors: ["ann"], openedBy: "ann", openerCanWrite: true, canWrite: ["ann", "bob"], base: "main", visibility: "private",
    fingerprint: "fp-now", approvals: [], changesRequested: [], reviewer: { state: "none", severity: null, at: null }, diffs: {},
  },
  policies: policy(1), headPolicyErrors: null, defs: {}, classifiers: {},
  state: { v: 1, record, diffs: {}, commentId: null, classifiers: {}, tools: {}, ...state }, questions: [], pr: { diff: "", cut: false, reviewers: [] }, ...over,
});
const answers = (...a: [string, string][]): AgentResult => sampleResult({ actions: [], approvals: { answers: a.map(([key, value]) => ({ key, value })) } });

function setup(o: { input?: ApprovalsInput | undefined; result?: AgentResult | null; pr?: Partial<PrData>; fail?: string } = {}) {
  const log: [string, ...any[]][] = [];
  const context = sampleContext({ agent: "approvals", trigger: "pr_pushed", command: null, commentText: "", commentId: null, input: "input" in o ? o.input : input() });
  const step = (name: string, value?: unknown) => async (...args: unknown[]): Promise<any> => {
    log.push([name, ...args]);
    if (o.fail === name) throw new Error("403");
    return value;
  };
  const run = () => publishApprovals({
    context, result: o.result === undefined ? answers() : o.result, runUrl: "https://run",
    gh: {
      pr: async () => ({
        number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "B", author: { login: "ann", isBot: false }, headSha: HEAD, headRef: "feat",
        baseSha: "b".repeat(40), baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: [], reviewers: [], ...o.pr,
      }),
      checkRun: step("checkRun"), upsertComment: step("upsertComment", 55), readState: step("readState", null),
    },
    store: { saveDecision: step("saveDecision", true) },
    now: () => NOW,
  });
  const names = () => log.map((l) => l[0]);
  const checks = () => log.filter((l) => l[0] === "checkRun").map((l) => l[2]);
  const state = () => decodeState(checks().at(-1).text) as ApprovalsState;
  return { log, names, checks, state, run };
}

test("the head moved during the run: a blocking check on the old head keeps the push, with no verdict", async () => {
  const s = setup({ input: input({}, { commentId: 55 }), pr: { headSha: "c".repeat(40) } });
  assert.deepEqual(await s.run(), { status: "skipped", githubError: undefined });
  assert.deepEqual(s.names(), ["checkRun"]);
  assert.equal(s.log[0]![1], HEAD);
  assert.deepEqual([s.checks()[0].conclusion, s.checks()[0].title], ["action_required", "Superseded by a newer push"]);
  assert.deepEqual(s.state(), { v: 1, record, diffs: {}, commentId: 55, classifiers: {}, tools: {} });
});

test("a notice of prepare writes its blocking check with the carried state, also when the agent job failed", async () => {
  const state: ApprovalsState = { v: 1, record: { head: HEAD, pushers: ["ann", "bob"], gap: false }, diffs: {}, commentId: 55, classifiers: {}, tools: {} };
  for (const result of [answers(), null]) {
    const s = setup({ input: { notice: { title: "Draft: not evaluated yet", summary: "S" }, state } as any, result });
    assert.equal((await s.run()).status, "skipped");
    assert.deepEqual(s.names(), ["checkRun"]);
    assert.deepEqual([s.log[0]![1], s.checks()[0].conclusion, s.checks()[0].title, s.checks()[0].summary], [HEAD, "action_required", "Draft: not evaluated yet", "S"]);
    assert.deepEqual(s.state(), state);
  }
});

test("the opt-out marker appeared during the run: 1 action_required check and no verdict", async () => {
  const s = setup({ pr: { body: "x <!-- pr-agents-disable: approvals --> y" } });
  assert.equal((await s.run()).status, "skipped");
  assert.deepEqual(s.names(), ["checkRun"]);
  assert.equal(s.checks()[0].conclusion, "action_required");
  assert.equal(s.checks()[0].title, "Turned off by the PR description");
  assert.deepEqual(s.state().record, record);
});

test("a pass with no comment yet writes no comment, and saves the decision", async () => {
  const s = setup();
  assert.equal((await s.run()).status, "done");
  assert.deepEqual(s.names(), ["checkRun", "saveDecision"]);
  const check = s.checks()[0];
  assert.deepEqual([check.name, check.conclusion, check.title], ["PR Agents Approvals", "success", "Approved: 1 of 1 seats filled"]);
  assert.equal(s.log[0]![1], HEAD);
  const row: DecisionRow = s.log[1]![1];
  assert.deepEqual(row, {
    run_id: sampleContext().runId, repo: "o/r", pr: 7, head_sha: HEAD, mode: "enforce", conclusion: "success", title: "Approved: 1 of 1 seats filled",
    rules: ["Any change"], seats_asked: 1, seats_filled: 1, reviewer: "none",
  });
});

test("a failure creates the comment first and keeps its ID in the check state; a later pass edits it", async () => {
  const s = setup({ input: input({ policies: policy(2) }) });
  await s.run();
  assert.deepEqual(s.names(), ["upsertComment", "checkRun", "saveDecision"]);
  assert.deepEqual(s.log[0]!.slice(1, 3), [7, null]);
  assert.match(s.log[0]![3], /Waiting on human review/);
  assert.equal(s.checks()[0].conclusion, "failure");
  assert.equal(s.state().commentId, 55);

  const later = setup({ input: input({}, { commentId: 55 }) });
  await later.run();
  assert.deepEqual(later.names(), ["upsertComment", "checkRun", "saveDecision"]);
  assert.deepEqual(later.log[0]!.slice(1, 3), [7, 55]);
  assert.match(later.log[0]![3], /Approved/);
  assert.equal(later.checks()[0].conclusion, "success");
});

test("a known answer with 1 of the 3 words counts; an unknown key and the word yes are ignored", async () => {
  const asked = input({
    policies: REUSE, questions: [{ key: KEY, from: "old", to: "fp-now", fromDiff: "a", toDiff: "b" }],
    eval: { ...input().eval, approvals: [{ by: "bob", fingerprint: "old" }] },
  });
  const good = setup({ input: asked, result: answers([KEY, "same_intent"], ["x:y", "trivial"]) });
  await good.run();
  assert.equal(good.checks()[0].conclusion, "success");
  assert.deepEqual(good.state().diffs, { [KEY]: { value: "same_intent", at: NOW.toISOString() } });

  const bad = setup({ input: asked, result: answers([KEY, "yes"], ["x:y", "trivial"]) });
  await bad.run();
  assert.equal(bad.checks()[0].conclusion, "failure");
  assert.deepEqual(bad.state().diffs, {});
});

test("no policy is neutral; a broken policy on the default branch fails; a broken policy in the change fails a pass", async () => {
  const none = setup({ input: input({ policies: null }) });
  await none.run();
  assert.deepEqual([none.checks()[0].conclusion, none.checks()[0].title], ["neutral", "No policy file"]);

  const broken = setup({ input: input({ policies: { errors: ["rules: missing", "two"] } }) });
  await broken.run();
  const check = broken.checks().at(-1);
  assert.deepEqual([check.conclusion, check.title], ["failure", "The policy file cannot be used"]);
  assert.match(check.summary, /rules: missing/);
  assert.doesNotMatch(check.summary, /two/);

  const head = setup({ input: input({ headPolicyErrors: ["bad seat"] }) });
  await head.run();
  assert.deepEqual([head.checks().at(-1).conclusion, head.checks().at(-1).title], ["failure", "This change breaks the policy file"]);
  assert.match(head.log[0]![3], /Policy files in this change[\s\S]*bad seat/);

  const observe = setup({ input: input({ policies: policy(1).map((f) => ({ ...f, policy: { ...f.policy, mode: "observe" as const } })), headPolicyErrors: ["bad seat"] }) });
  await observe.run();
  assert.equal(observe.checks().at(-1).conclusion, "neutral");
});

test("a failed agent job writes failure with the push record of the input state and adds no push", async () => {
  for (const result of [null, sampleResult({ status: "failed", actions: [] })]) {
    const s = setup({ result });
    assert.equal((await s.run()).status, "done");
    assert.deepEqual(s.names(), ["checkRun"]);
    const check = s.checks()[0];
    assert.deepEqual([check.conclusion, check.title], ["failure", "Approvals did not finish: the run failed"]);
    assert.match(check.summary, /https:\/\/run/);
    assert.deepEqual(s.state(), { v: 1, record, diffs: {}, commentId: null, classifiers: {}, tools: {} });
  }
});

test("a result with actions or a state is invalid and writes the failure check", async () => {
  for (const result of [sampleResult(), sampleResult({ actions: [], state: {} })]) {
    const s = setup({ result });
    assert.equal((await s.run()).status, "invalid_result");
    assert.deepEqual(s.checks().map((c) => c.title), ["Approvals did not finish: the run failed"]);
  }
});

test("a failed collect reads the state of the PR and adds the push of this run", async () => {
  const s = setup({ input: undefined });
  await s.run();
  assert.deepEqual(s.names(), ["readState", "checkRun"]);
  assert.equal(s.checks()[0].conclusion, "failure");
});

test("a GitHub write that throws gives the failure check and returns the error", async (t) => {
  quiet(t);
  const s = setup({ input: input({ policies: policy(2) }), fail: "upsertComment" });
  const out = await s.run();
  assert.match(String(out.githubError), /403/);
  assert.deepEqual(s.names(), ["upsertComment", "checkRun"]);
  assert.equal(s.checks()[0].title, "Approvals did not finish: the run failed");
});

test("Waiting for the Reviewer is in_progress and creates no comment", async () => {
  const p = policy(1, `    if: "reviewer/code_review = pass"\n`);
  const s = setup({ input: input({ policies: p, eval: { ...input().eval, reviewer: { state: "wait", severity: null, at: null } } }) });
  await s.run();
  assert.deepEqual(s.names(), ["checkRun", "saveDecision"]);
  assert.equal(s.checks()[0].conclusion, "in_progress");
});

test("the account title reaches the check", async () => {
  const s = setup({ input: input({ policies: { title: "The account policy did not load", errors: ["acct/x: missing"] } }) });
  await s.run();
  assert.deepEqual([s.checks().at(-1).conclusion, s.checks().at(-1).title], ["failure", "The account policy did not load"]);
  assert.match(s.checks().at(-1).summary, /acct\/x: missing/);
});

test("a list with an observing root and an enforcing directory file saves mode enforce", async () => {
  const [root] = policy(1);
  const dir: PolicyFile = { ...root, path: `src/${POLICY_PATH}`, dir: "src" };
  const s = setup({ input: input({ policies: [{ ...root, policy: { ...root.policy, mode: "observe" as const } }, dir] }) });
  await s.run();
  assert.equal(s.log.find((l) => l[0] === "saveDecision")![1].mode, "enforce");
});

test("the classifier results and the tool records of the state are written again", async () => {
  const classifiers = { "repo/x()#abc": { status: "ok" as const, outputs: { x: "yes" }, at: "2026-12-16T11:00:00Z", fingerprint: "fp-now" } };
  const tools = { "repo/x": { commentId: 9, labels: ["docs"], reviewers: ["bob"] } };
  const s = setup({ input: input({}, { classifiers, tools }) });
  await s.run();
  assert.deepEqual([s.state().classifiers, s.state().tools], [classifiers, tools]);
});
