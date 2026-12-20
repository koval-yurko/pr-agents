import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { callKey } from "../../approvals/src/classify/def.ts";
import { parseLookup } from "../../approvals/src/classify/lookup.ts";
import { parsePolicy, type PolicyFile, POLICY_PATH } from "../../approvals/src/policy.ts";
import { def } from "../../approvals/test/samples.ts";
import type { ApprovalsInput, ApprovalsResult, ApprovalsState } from "../src/approvals.ts";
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
  state: { v: 1, record, diffs: {}, commentId: null, classifiers: {}, tools: {}, findings: {}, closes: {}, ...state }, findings: {}, resolve: null, questions: [], pr: { diff: "", cut: false, reviewers: [] }, ...over,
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
      addLabel: step("addLabel"), removeLabel: step("removeLabel"), repoLabels: step("repoLabels", ["docs", "bug", "pr-agents-x"]),
      deleteComment: step("deleteComment"), requestReviewers: step("requestReviewers"), removeReviewers: step("removeReviewers"), commitAuthor: step("commitAuthor", "Carl"),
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
  assert.deepEqual(s.state(), { v: 1, record, diffs: {}, commentId: 55, classifiers: {}, tools: {}, findings: {}, closes: {} });
});

test("a notice of prepare writes its blocking check with the carried state, also when the agent job failed", async () => {
  const state: ApprovalsState = { v: 1, record: { head: HEAD, pushers: ["ann", "bob"], gap: false }, diffs: {}, commentId: 55, classifiers: {}, tools: {}, findings: {}, closes: {} };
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
    rules: ["Any change"], seats_asked: 1, seats_filled: 1, reviewer: "none", classifiers: {},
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
    assert.deepEqual(s.state(), { v: 1, record, diffs: {}, commentId: null, classifiers: {}, tools: {}, findings: {}, closes: {} });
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
  // a broken policy file: no clean-up
  const s = setup({ input: input({ policies: { errors: ["rules: missing"] } }, { classifiers, tools }) });
  await s.run();
  assert.deepEqual([s.state().classifiers, s.state().tools], [classifiers, tools]);
});

const YESNO = "outputs: { docs: { type: criteria, values: [yes, no] } }";
const DEFS = { "repo/docs_only@": def("docs_only", `${YESNO}\ntools: [comment, labels, reviewers]`), "repo/adv@": def("adv", YESNO) };
const DOCS = callKey({ kind: "repo", name: "docs_only", inputs: {}, output: null }, DEFS["repo/docs_only@"]);
const ADV = callKey({ kind: "repo", name: "adv", inputs: {}, output: null }, DEFS["repo/adv@"]);
const CLASSIFIED = (() => {
  const r = parsePolicy(`version: 1\nrules:\n  - purpose: "Any change"\n    paths: ["**"]\n    verdict: { bot: comments, seats: 2 }\n    advisory: [repo/adv]\n    override:\n      - { if: "repo/docs_only = yes", verdict: { bot: comments, seats: 0 } }\n`, { classifier: parseLookup(DEFS, "") });
  assert.ok(r.ok, !r.ok ? r.errors.join() : "");
  return [{ path: POLICY_PATH, dir: "", kind: "repo" as const, policy: r.policy }];
})();
type Answer = NonNullable<ApprovalsResult["classifiers"]>[number];
const classified = (over: Partial<ApprovalsInput> = {}, state: Partial<ApprovalsState> = {}) => input({ policies: CLASSIFIED, defs: DEFS, ...over }, state);
const said = (...a: Partial<Answer>[]): AgentResult => sampleResult({
  actions: [], approvals: { answers: [], classifiers: a.map((x) => ({ key: DOCS, ref: "repo/docs_only@", status: "ok" as const, outputs: { docs: "yes" }, costUsd: 0.01, ...x })) },
});
const calls = (s: ReturnType<typeof setup>, name: string) => s.log.filter((l) => l[0] === name).map((l) => l.slice(1));

test("a docs_only yes answer passes the check with 0 seats and is kept in the state", async () => {
  const s = setup({ input: classified(), result: said({}) });
  assert.equal((await s.run()).githubError, undefined);
  assert.equal(s.checks().at(-1).conclusion, "success", s.checks().at(-1).summary);
  assert.deepEqual(s.state().classifiers, { [DOCS]: { status: "ok", outputs: { docs: "yes" }, at: NOW.toISOString(), fingerprint: "fp-now" } });
  assert.match(s.checks().at(-1).summary, /repo\/docs\\_only\(\): docs=yes/);
});

test("an answer with a word outside the definition is incomplete", async () => {
  const bads: Partial<Answer>[] = [{ outputs: { docs: "maybe" } }, { outputs: { docs: "yes", more: 1 } }, { ref: "repo/adv@" }, { comment: "x", outputs: { docs: "yes" }, ref: "repo/adv@", key: ADV }];
  for (const bad of bads) {
    const s = setup({ input: classified(), result: said(bad) });
    await s.run();
    assert.equal(s.checks().at(-1).conclusion, "failure", JSON.stringify(bad));
    const key = bad.key ?? DOCS;
    assert.deepEqual(s.state().classifiers[key], { status: "incomplete", outputs: {}, at: NOW.toISOString(), fingerprint: "fp-now" });
  }
  // a key that no policy names is not kept
  const s = setup({ input: classified(), result: said({ key: "repo/docs_only(x=1)#abc" }) });
  await s.run();
  assert.deepEqual(s.state().classifiers, {});
});

test("labels: a pr-agents label and a label that does not exist are refused, others added", async () => {
  const s = setup({ input: classified({}, { tools: { "repo/docs_only": { commentId: null, labels: ["bug"], reviewers: [] } } }), result: said({ labels: { add: ["pr-agents-x", "nope", "docs", "approvals:ok"], remove: ["bug", "help"] }, comment: "hi @octocat" }) });
  await s.run();
  assert.deepEqual(calls(s, "addLabel"), [[7, "docs"]]);
  assert.deepEqual(calls(s, "removeLabel"), [[7, "bug"]]);
  assert.deepEqual(s.state().tools["repo/docs_only"], { commentId: 55, labels: ["docs"], reviewers: [] });
  const summary = s.checks().at(-1).summary;
  assert.match(summary, /pr-agents-x/);
  assert.match(summary, /approvals:ok/);
  assert.match(summary, /nope/);
  const [comment] = calls(s, "upsertComment");
  assert.equal(comment[1], null);
  assert.doesNotMatch(comment[2], /@octocat/);
});

test("labels and reviewers over the limit of 8 are refused", async () => {
  const s = setup({
    input: classified({}, { tools: { "repo/docs_only": { commentId: null, labels: ["a", "b", "c", "d", "e", "f", "g", "h"], reviewers: [] } } }),
    result: said({ labels: { add: ["docs"], remove: [] }, reviewers: { add: Array.from({ length: 9 }, (_, k) => `p${k}`), remove: [] } }),
  });
  await s.run();
  assert.deepEqual(calls(s, "addLabel"), []);
  assert.deepEqual(calls(s, "requestReviewers"), [[7, ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7"]]]);
  assert.match(s.checks().at(-1).summary, /p8/);
});

test("reviewers: the head commit author is never requested", async () => {
  const s = setup({ input: classified(), result: said({ reviewers: { add: ["carl", "dan", "ann"], remove: [] } }) });
  await s.run();
  assert.deepEqual(calls(s, "commitAuthor"), [[HEAD]]);
  assert.deepEqual(calls(s, "requestReviewers"), [[7, ["dan"]]]);
  assert.deepEqual(s.state().tools["repo/docs_only"]!.reviewers, ["dan"]);
  // removes only its own
  const later = setup({ input: classified({}, { tools: { "repo/docs_only": { commentId: null, labels: [], reviewers: ["dan"] } } }), result: said({ reviewers: { add: [], remove: ["dan", "eve"] } }) });
  await later.run();
  assert.deepEqual(calls(later, "removeReviewers"), [[7, ["dan"]]]);
});

test("observe mode and fork PRs apply no tool", async () => {
  const ask = { comment: "c", labels: { add: ["docs"], remove: [] }, reviewers: { add: ["dan"], remove: [] } };
  const observe = CLASSIFIED.map((f) => ({ ...f, policy: { ...f.policy, mode: "observe" as const } }));
  for (const s of [setup({ input: classified({ policies: observe }), result: said(ask) }), setup({ input: classified(), result: said(ask), pr: { isFork: true } })]) {
    await s.run();
    assert.deepEqual(s.names().filter((n) => !["checkRun", "saveDecision"].includes(n)), []);
    assert.equal(s.state().classifiers[DOCS]!.status, "ok");
  }
});

test("clean-up removes the labels and the comment of a classifier no rule names", async () => {
  const tools = { "repo/gone": { commentId: 9, labels: ["docs"], reviewers: ["bob"] }, "repo/docs_only": { commentId: 8, labels: [], reviewers: [] } };
  const s = setup({ input: classified({}, { tools }), result: said({}) });
  await s.run();
  assert.deepEqual(calls(s, "deleteComment"), [[9]]);
  assert.deepEqual(calls(s, "removeLabel"), [[7, "docs"]]);
  assert.deepEqual(calls(s, "removeReviewers"), [[7, ["bob"]]]);
  assert.deepEqual(Object.keys(s.state().tools), ["repo/docs_only"]);
  // changes requested stops the evaluation before the rules are selected: no clean-up
  const held = setup({ input: classified({ eval: { ...input().eval, changesRequested: ["bob"] } }, { tools }), result: said({}) });
  await held.run();
  assert.deepEqual(calls(held, "deleteComment"), []);
});

test("a state over 60,000 characters drops advisory results first", async () => {
  const big = (at: string) => ({ status: "ok" as const, outputs: { docs: "x".repeat(31_000) }, at, fingerprint: "fp-now" });
  const s = setup({ input: classified({}, { classifiers: { [ADV]: big("2026-12-16T11:00:00Z"), [DOCS]: big("2026-12-01T11:00:00Z") } }), result: said() });
  await s.run();
  assert.deepEqual(Object.keys(s.state().classifiers), [DOCS]);
  const old = setup({ input: classified({}, { classifiers: { "repo/a()#1": big("2026-12-02T11:00:00Z"), "repo/b()#2": big("2026-12-01T11:00:00Z") } }), result: said() });
  await old.run();
  assert.deepEqual(Object.keys(old.state().classifiers), ["repo/a()#1"]);
});

test("saveDecision gets the classifier results", async () => {
  const s = setup({ input: classified({ classifiers: { [ADV]: { status: "ok", outputs: { docs: "no" }, at: "2026-12-16T11:00:00Z" } } }), result: said({}) });
  await s.run();
  const row: DecisionRow = calls(s, "saveDecision")[0]![0];
  assert.deepEqual(row.classifiers, { [ADV]: { status: "ok", outputs: { docs: "no" }, at: "2026-12-16T11:00:00Z" }, [DOCS]: { status: "ok", outputs: { docs: "yes" }, at: NOW.toISOString() } });
});

test("the cap note shows for a run that stopped at the cap, also with no answer", async () => {
  const s = setup({ input: classified(), result: { ...said(), status: "cap_reached" } });
  await s.run();
  assert.match(s.checks().at(-1).summary, /The cost cap of the run was reached/);
  const none = setup({ input: classified(), result: said({}) });
  await none.run();
  assert.doesNotMatch(none.checks().at(-1).summary, /cost cap/);
});

test("clean-up runs when the policy file is removed", async () => {
  const tools = { "repo/docs_only": { commentId: 8, labels: ["docs"], reviewers: [] } };
  const s = setup({ input: input({ policies: null }, { tools }), result: said({}) });
  await s.run();
  assert.deepEqual([calls(s, "deleteComment"), calls(s, "removeLabel")], [[[8]], [[7, "docs"]]]);
  assert.deepEqual(s.state().tools, {});
});

test("an answer of a call that no selected rule names applies no tool", async () => {
  // the rule is not selected: it covers only docs/**
  const r = parsePolicy(`version: 1\nrules:\n  - purpose: "Docs"\n    paths: ["docs/**"]\n    verdict: { bot: comments, seats: 1 }\n    override:\n      - { if: "repo/docs_only = yes", verdict: { bot: comments, seats: 0 } }\n  - purpose: "Code"\n    paths: ["src/**"]\n    verdict: { bot: comments, seats: 1 }\n`, { classifier: parseLookup(DEFS, "") });
  assert.ok(r.ok);
  const s = setup({ input: classified({ policies: [{ path: POLICY_PATH, dir: "", kind: "repo", policy: r.policy }] }), result: said({ labels: { add: ["docs"], remove: [] }, comment: "c" }) });
  await s.run();
  assert.deepEqual(s.names().filter((n) => !["checkRun", "saveDecision"].includes(n)), []);
});

test("an upper-case or padded reserved label is refused", async () => {
  const s = setup({ input: classified(), result: said({ labels: { add: ["PR-Agents-x", " approvals:x"], remove: [] } }) });
  await s.run();
  assert.deepEqual(calls(s, "addLabel"), []);
  assert.deepEqual(calls(s, "repoLabels"), []);
  assert.match(s.checks().at(-1).summary, /refused the labels PR-Agents-x, +approvals:x: a label cannot start/);
});

test("labels compare with the repo labels by case and trimmed, and keep the repo spelling", async () => {
  const s = setup({ input: classified({}, { tools: { "repo/docs_only": { commentId: null, labels: ["help"], reviewers: [] } } }), result: said({ labels: { add: [" Docs ", "BUG", "bug"], remove: [" HELP "] } }) });
  await s.run();
  assert.deepEqual(calls(s, "removeLabel"), [[7, "help"]]);
  assert.deepEqual(calls(s, "addLabel"), [[7, "docs"], [7, "bug"]]);
  assert.deepEqual(s.state().tools["repo/docs_only"]?.labels, ["docs", "bug"]);
});

test("budget warnings show only for a classifier that a selected rule names", async () => {
  const defs = { ...DEFS, "repo/docs_only@": def("docs_only", `${YESNO}\nbudget: { cost: 5 }`), "repo/unused@": def("unused", `${YESNO}\nbudget: { cost: 7 }`) };
  const s = setup({ input: classified({ defs }), result: said({}) });
  await s.run();
  const summary = s.checks().at(-1).summary;
  assert.match(summary, /budget\.cost 5 was cut/);
  assert.doesNotMatch(summary, /budget\.cost 7/);
});

test("a failed GitHub tool call is 1 note line and the run goes on", async (t) => {
  quiet(t);
  const s = setup({ input: classified(), result: said({ labels: { add: ["docs"], remove: [] }, reviewers: { add: ["dan"], remove: [] } }), fail: "addLabel" });
  const out = await s.run();
  assert.equal(out.githubError, undefined);
  assert.deepEqual(calls(s, "requestReviewers"), [[7, ["dan"]]]);
  const summary = s.checks().at(-1).summary;
  assert.equal(summary.match(/the tool labels failed: 403/g)?.length, 1);
  assert.equal(s.checks().at(-1).conclusion, "success");
});

test("a carried result that the evaluation read gets a line without a cost", async () => {
  const carried = { [DOCS]: { status: "ok" as const, outputs: { docs: "yes" }, at: "2026-12-16T11:00:00Z" } };
  const s = setup({ input: classified({ classifiers: carried }), result: said() });
  await s.run();
  assert.match(s.checks().at(-1).summary, /docs=yes \(earlier run\)/);
});
