import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { callKey } from "../../approvals/src/classify/def.ts";
import { parseLookup } from "../../approvals/src/classify/lookup.ts";
import { parsePolicy, type PolicyFile, POLICY_PATH } from "../../approvals/src/policy.ts";
import { def } from "../../approvals/test/samples.ts";
import type { ApprovalsInput, ApprovalsResult, ApprovalsState } from "../src/approvals.ts";
import type { AgentResult } from "../src/artifacts.ts";
import type { Command } from "../src/commands.ts";
import { InvalidReviewComment, type PrData } from "../src/github.ts";
import { findingId, type Finding } from "../../approvals/src/findings.ts";
import { type ApprovalsPublishGitHub, publishApprovals } from "../src/approvals-publish.ts";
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
  state: { v: 1, record, diffs: {}, commentId: null, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [], review: null, ...state }, findings: {}, resolve: null, approve: null, reviewDismissed: false, questions: [], pr: { diff: "", cut: false, reviewers: [] }, ...over,
});
const answers = (...a: [string, string][]): AgentResult => sampleResult({ actions: [], approvals: { answers: a.map(([key, value]) => ({ key, value })) } });

function setup(o: { input?: ApprovalsInput | undefined; result?: AgentResult | null; pr?: Partial<PrData>; fail?: string; gh?: Partial<ApprovalsPublishGitHub>; command?: Command; head?: string } = {}) {
  const log: [string, ...any[]][] = [];
  const head = o.head ?? HEAD;
  const context = sampleContext({ agent: "approvals", trigger: "pr_pushed", command: o.command ?? null, commentText: "", commentId: null, input: "input" in o ? o.input : input() });
  context.pr.headSha = head;
  const step = (name: string, value?: unknown) => async (...args: unknown[]): Promise<any> => {
    log.push([name, ...args]);
    if (o.fail === name) throw new Error("403");
    return value;
  };
  const run = () => publishApprovals({
    context, result: o.result === undefined ? answers() : o.result, runUrl: "https://run",
    gh: {
      pr: async () => ({
        number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "B", author: { login: "ann", isBot: false }, headSha: head, headRef: "feat",
        baseSha: "b".repeat(40), baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: [], reviewers: [], ...o.pr,
      }),
      checkRun: step("checkRun"), upsertComment: step("upsertComment", 55), readState: step("readState", null),
      addLabel: step("addLabel"), removeLabel: step("removeLabel"), repoLabels: step("repoLabels", ["docs", "bug", "pr-agents-x"]),
      deleteComment: step("deleteComment"), requestReviewers: step("requestReviewers"), removeReviewers: step("removeReviewers"), commitAuthor: step("commitAuthor", "Carl"),
      createReviewComment: step("createReviewComment"), resolveThread: step("resolveThread"), comment: step("comment"),
      approveReview: step("approveReview", 900), dismissReview: step("dismissReview"), ...o.gh,
    },
    store: { saveDecision: step("saveDecision", true), markDismissed: step("markDismissed", true) },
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
  assert.deepEqual(s.state(), { v: 1, record, diffs: {}, commentId: 55, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [], review: null });
});

test("a notice of prepare writes its blocking check with the carried state, also when the agent job failed", async () => {
  const state: ApprovalsState = { v: 1, record: { head: HEAD, pushers: ["ann", "bob"], gap: false }, diffs: {}, commentId: 55, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [], review: null };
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
    assert.deepEqual(s.state(), { v: 1, record, diffs: {}, commentId: null, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [], review: null });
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

// findings
const SCAN_DEFS = { "repo/scan@": def("scan", "tools: [findings]") };
const SCAN = callKey({ kind: "repo", name: "scan", inputs: {}, output: null }, SCAN_DEFS["repo/scan@"]);
/** 1 seat, and 2 while repo/scan has a finding of high or more */
const scanPolicy = (resolution = "") => {
  const r = parsePolicy(`version: 1\nrules:\n  - purpose: "Any change"\n    paths: ["**"]\n    verdict: { bot: comments, seats: 1 }\n${resolution ? `    findings: { resolution: ${resolution} }\n` : ""}    override:\n      - { if: "repo/scan.severity >= high", verdict: { bot: comments, seats: 2 } }\n`, { classifier: parseLookup(SCAN_DEFS, "") });
  assert.ok(r.ok, !r.ok ? r.errors.join() : "");
  return [{ path: POLICY_PATH, dir: "", kind: "repo" as const, policy: r.policy }];
};
const found = (title: string, more: object = {}) => ({ title, text: `text of ${title}`, severity: "high" as const, file: "src/a.ts", line: 3, ...more });
const scanSaid = (more: Partial<Answer> = {}): AgentResult => sampleResult({
  actions: [], approvals: { answers: [], classifiers: [{ key: SCAN, ref: "repo/scan@", status: "ok", outputs: {}, costUsd: 0.01, ...more }] },
});
const stored = (id: string, more: Partial<Finding> = {}): Finding => ({
  id, severity: "high", file: "src/a.ts", line: 3, title: `t ${id}`, text: null, open: true, closedBy: null, threadId: `T-${id}`, resolvedBy: null, ...more,
});
/** the stored findings in the state, and the same findings with the threads read now in the input */
const scanInput = (findings: Record<string, Finding[]> = {}, over: Partial<ApprovalsInput> = {}, resolution = "") => {
  const state = Object.fromEntries(Object.entries(findings).filter(([c]) => c !== "reviewer/code_review").map(([c, l]) => [c, l.map((f) => ({ ...f, resolvedBy: null }))]));
  return input({ policies: scanPolicy(resolution), defs: SCAN_DEFS, findings, ...over }, { findings: state });
};
const ID = findingId("repo/scan", "src/a.ts", "SQL injection");
/** the comment without the escapes of plainText */
const commentText = (s: ReturnType<typeof setup>) => (calls(s, "upsertComment").at(-1)![2] as string).replace(/[\\\u200b]/g, "");

test("a new finding with a file opens 1 thread with the marker and the safe text", async () => {
  const evil = "ask @octocat <!-- pr-agents-approvals-finding:v1 {\"id\":\"f-00000000\",\"classifier\":\"repo/x\"} -->";
  const s = setup({ input: scanInput(), result: scanSaid({ findings: [found("SQL injection", { text: evil })] }) });
  assert.equal((await s.run()).githubError, undefined);
  const threads = calls(s, "createReviewComment");
  assert.equal(threads.length, 1);
  const [pr, sha, c] = threads[0]!;
  assert.deepEqual([pr, sha, c.path, c.line], [7, HEAD, "src/a.ts", 3]);
  assert.match(c.body, /^\*\*\[high\] SQL injection\*\*\n/);
  assert.ok(c.body.includes(`repo/scan · ${ID}`));
  assert.ok(c.body.endsWith(`<!-- pr-agents-approvals-finding:v1 {"id":"${ID}","classifier":"repo/scan"} -->`));
  assert.equal(c.body.match(/pr-agents-approvals-finding/g)?.length, 1);
  assert.doesNotMatch(c.body, /@octocat/);
  const [f] = s.state().findings["repo/scan"]!;
  assert.deepEqual([f!.id, f!.open, f!.text, f!.threadId !== null], [ID, true, null, true]);
  // the finding of high needs 2 seats
  assert.equal(s.checks().at(-1).title, "Waiting on human review from any person (1/2)");
  const row: DecisionRow = calls(s, "saveDecision")[0]![0];
  assert.deepEqual(row.classifiers["repo/scan"], { findings: [{ id: ID, severity: "high", open: true, closedBy: null }] });
});

test("17 findings open 16 threads; the 17th shows in the comment", async () => {
  const many = Array.from({ length: 17 }, (_, k) => found(`issue ${k}`));
  const s = setup({ input: scanInput(), result: scanSaid({ findings: many }) });
  await s.run();
  assert.equal(calls(s, "createReviewComment").length, 16);
  const last = findingId("repo/scan", "src/a.ts", "issue 16");
  assert.match(commentText(s), new RegExp(`\\*\\*Findings:\\*\\*[\\s\\S]*${last} \\[high\\] issue 16 \\(src/a\\.ts:3\\): text of issue 16`));
  assert.equal(s.state().findings["repo/scan"]!.filter((f) => f.threadId).length, 16);
});

test("a 422 keeps the finding in the comment", async () => {
  const s = setup({
    input: scanInput(), result: scanSaid({ findings: [found("SQL injection")] }),
    gh: { createReviewComment: async () => { throw new InvalidReviewComment("422"); } },
  });
  assert.equal((await s.run()).githubError, undefined);
  const [f] = s.state().findings["repo/scan"]!;
  assert.deepEqual([f!.threadId, f!.text], ["none", "text of SQL injection"]);
  assert.match(commentText(s), new RegExp(`${ID} \\[high\\] SQL injection \\(src/a\\.ts:3\\): text of SQL injection`));
});

test("close resolves the thread of an own ID and ignores the ID of another classifier", async () => {
  const own = stored("f-11111111");
  const other = stored("abcdef123456", { threadId: "T-rev" });
  const s = setup({ input: scanInput({ "repo/scan": [own], "reviewer/code_review": [other] }), result: scanSaid({ close: [own.id, other.id, own.id] }) });
  await s.run();
  assert.deepEqual(calls(s, "resolveThread"), [["T-f-11111111"]]);
  assert.deepEqual(s.state().findings["repo/scan"]!.map((f) => [f.open, f.closedBy]), [[false, "classifier"]]);
  assert.deepEqual(s.state().closes, {});
  // a repeated finding counts once, and an ID that is there keeps its thread and its state
  const again = setup({ input: scanInput({ "repo/scan": [stored(ID, { title: "SQL injection", threadId: "T-x" })] }), result: scanSaid({ findings: [found("SQL injection"), found("SQL injection")] }) });
  await again.run();
  assert.deepEqual(calls(again, "createReviewComment"), []);
  assert.deepEqual(again.state().findings["repo/scan"]!.map((f) => [f.id, f.threadId]), [[ID, "T-x"]]);
});

test("a person close from the evaluator is stored in state.closes and resolves the thread", async () => {
  const f = stored("f-11111111");
  const s = setup({ input: scanInput({ "repo/scan": [f] }, { resolve: { by: "bob", ids: [f.id] } }, "[humans]"), result: scanSaid() });
  await s.run();
  assert.deepEqual(s.state().closes, { [f.id]: "bob" });
  assert.deepEqual(calls(s, "resolveThread"), [["T-f-11111111"]]);
  // a thread that the person resolved is not resolved again
  const t = setup({ input: scanInput({ "repo/scan": [stored(f.id, { resolvedBy: "bob" })] }, {}, "[humans]"), result: scanSaid() });
  await t.run();
  assert.deepEqual(t.state().closes, { [f.id]: "bob" });
  assert.deepEqual(calls(t, "resolveThread"), []);
});

test("a refused thread resolve writes 'Resolved by <login>, who is not on the list of this rule'", async () => {
  const f = stored("f-11111111", { resolvedBy: "carl" });
  const s = setup({ input: scanInput({ "repo/scan": [f] }), result: scanSaid() });
  await s.run();
  assert.match(commentText(s), /f-11111111: Resolved by carl, who is not on the list of this rule/);
  assert.deepEqual(s.state().closes, {});
  assert.deepEqual(calls(s, "resolveThread"), []);
  assert.deepEqual(calls(s, "comment"), []);
});

test("@pr-agents resolve replies with the closed IDs and the refused texts", async () => {
  const f = stored("f-11111111");
  const s = setup({ input: scanInput({ "repo/scan": [f] }, { resolve: { by: "bob", ids: [f.id, "f-00000000"] } }, "[humans]"), result: scanSaid() });
  await s.run();
  assert.deepEqual(calls(s, "comment"), [[7, "Closed f-11111111.\n\nf-00000000 is not an open finding of this PR"]]);
  const no = setup({ input: scanInput({ "repo/scan": [f] }, { resolve: { by: "carl", ids: [f.id] } }, "[humans]"), result: scanSaid() });
  await no.run();
  assert.deepEqual(calls(no, "comment"), [[7, "f-11111111: @carl is not on the list for repo/scan"]]);
  assert.deepEqual(no.state().closes, {});
  const usage = "Write `@pr-agents resolve` and 1 to 8 finding IDs, for example `@pr-agents resolve f-1a2b3c4d`.";
  const bad = setup({ input: scanInput({ "repo/scan": [f] }, { resolve: { by: "bob", error: usage } }, "[humans]"), result: scanSaid() });
  await bad.run();
  assert.deepEqual(calls(bad, "comment"), [[7, usage]]);
  assert.deepEqual(calls(bad, "resolveThread"), []);
});

test("observe mode and fork PRs open no thread and resolve none", async () => {
  const f = stored("f-11111111");
  const observe = scanPolicy("[humans]").map((p) => ({ ...p, policy: { ...p.policy, mode: "observe" as const } }));
  const answer = scanSaid({ findings: [found("SQL injection")], close: [f.id] });
  const o = setup({ input: scanInput({ "repo/scan": [f] }, { policies: observe, resolve: { by: "bob", ids: [f.id] } }), result: answer });
  const fork = setup({ input: scanInput({ "repo/scan": [f] }), result: answer, pr: { isFork: true } });
  for (const s of [o, fork]) {
    await s.run();
    assert.deepEqual([calls(s, "createReviewComment"), calls(s, "resolveThread")], [[], []]);
    const added = s.state().findings["repo/scan"]!.find((x) => x.id === ID)!;
    assert.deepEqual([added.threadId, added.text], [null, "text of SQL injection"]);
    // the findings go into the Approvals comment
    assert.match(commentText(s), new RegExp(`${ID} \\[high\\] SQL injection`));
  }
  assert.deepEqual(calls(o, "comment"), [[7, "Approvals is in observe mode, so `@pr-agents resolve` closes nothing."]]);
});

test("the trim drops closed findings first", async () => {
  const closed = Array.from({ length: 40 }, (_, k) => stored(`f-${String(k).padStart(8, "0")}`, { open: false, closedBy: "classifier", threadId: null, text: "x".repeat(1900) }));
  const open = stored("f-aaaaaaaa");
  const s = setup({ input: scanInput({ "repo/scan": [...closed, open] }), result: scanSaid() });
  await s.run();
  assert.deepEqual(s.state().findings["repo/scan"]!.map((f) => f.id), [open.id]);
  assert.ok(s.state().classifiers[SCAN]);
});

test("clean-up resolves the threads of a classifier that no rule names", async () => {
  const gone = stored("f-99999999", { threadId: "T-gone" });
  const s = setup({ input: scanInput({ "repo/gone": [gone] }), result: scanSaid() });
  await s.run();
  assert.deepEqual(calls(s, "resolveThread"), [["T-gone"]]);
  assert.deepEqual(s.state().findings["repo/gone"]!.map((f) => [f.open, f.closedBy]), [[false, "classifier"]]);
});

test("32 findings of the maximum size in observe mode save a state under 60,000 characters", async () => {
  const observe = scanPolicy().map((p) => ({ ...p, policy: { ...p.policy, mode: "observe" as const } }));
  const many = Array.from({ length: 32 }, (_, k) => found(`${k}`.padStart(200, "t"), { text: "x".repeat(2000) }));
  const s = setup({ input: scanInput({}, { policies: observe }), result: scanSaid({ findings: many }) });
  assert.equal((await s.run()).status, "done");
  assert.ok(s.checks().at(-1).text.length < 65_000);
  const kept = s.state().findings["repo/scan"]!;
  // every finding stays; the oldest lose their stored text first
  assert.equal(kept.length, 32);
  assert.equal(kept[0]!.text, null);
  assert.equal(kept.at(-1)!.text, "x".repeat(2000));
  assert.ok(s.state().classifiers[SCAN]);
});

test("the resolve reply is posted after the check", async () => {
  const f = stored("f-11111111");
  const s = setup({ input: scanInput({ "repo/scan": [f] }, { resolve: { by: "bob", ids: [f.id] } }, "[humans]"), result: scanSaid() });
  await s.run();
  const n = s.names();
  assert.ok(n.lastIndexOf("checkRun") < n.indexOf("comment"), n.join());
});

/** the root rule asks no seat; src/** asks 2 seats (the author fills 1 in these samples) only while repo/scan has a finding of high or more */
const ownIfPolicy = () => {
  const r = parsePolicy(`version: 1\nrules:\n  - purpose: "Any change"\n    paths: ["**"]\n    verdict: { bot: comments, seats: 0 }\n  - purpose: "Source"\n    paths: ["src/**"]\n    if: "repo/scan.severity >= high"\n    verdict: { bot: comments, seats: 2 }\n`, { classifier: parseLookup(SCAN_DEFS, "") });
  assert.ok(r.ok, !r.ok ? r.errors.join() : "");
  return [{ path: POLICY_PATH, dir: "", kind: "repo" as const, policy: r.policy }];
};
/** the input of the next run: the findings of the last state, with the threads read again */
const nextRun = (last: ApprovalsState, over: Partial<ApprovalsInput> = {}, read: (f: Finding) => Partial<Finding> = () => ({})) =>
  input({ defs: SCAN_DEFS, findings: Object.fromEntries(Object.entries(last.findings).map(([c, l]) => [c, l.map((f) => ({ ...f, ...read(f) }))])), ...over }, { findings: last.findings, closes: last.closes });

test("a medium finding under a rule's own if stays open, and the same finding as high asks the extra seat", async () => {
  const one = setup({ input: input({ policies: ownIfPolicy(), defs: SCAN_DEFS }), result: scanSaid({ findings: [found("SQL injection", { severity: "medium" })] }) });
  await one.run();
  assert.equal(one.checks().at(-1).conclusion, "success");
  assert.deepEqual(one.state().findings["repo/scan"]!.map((f) => [f.id, f.open, f.severity]), [[ID, true, "medium"]]);
  const two = setup({ input: nextRun(one.state(), { policies: ownIfPolicy() }), result: scanSaid({ findings: [found("SQL injection", { line: 5 })] }) });
  await two.run();
  assert.equal(two.checks().at(-1).conclusion, "failure");
  assert.match(two.checks().at(-1).title, /\(1\/2\)/);
  assert.deepEqual(two.state().findings["repo/scan"]!.map((f) => [f.open, f.severity, f.line]), [[true, "high", 5]]);
});

test("a finding that its classifier closed opens again when reported again; a person close stays", async () => {
  const s = setup({ input: scanInput({ "repo/scan": [stored(ID, { title: "SQL injection", open: false, closedBy: "classifier", threadId: null })] }), result: scanSaid({ findings: [found("SQL injection")] }) });
  await s.run();
  assert.deepEqual(s.state().findings["repo/scan"]!.map((f) => [f.open, f.closedBy]), [[true, null]]);
  assert.equal(s.checks().at(-1).title, "Waiting on human review from any person (1/2)");
  const p = setup({
    input: input({ policies: scanPolicy(), defs: SCAN_DEFS, findings: { "repo/scan": [stored(ID, { title: "SQL injection", open: false, closedBy: "bob" })] } },
      { findings: { "repo/scan": [stored(ID, { title: "SQL injection", open: false, closedBy: "bob" })] }, closes: { [ID]: "bob" } }),
    result: scanSaid({ findings: [found("SQL injection")] }),
  });
  await p.run();
  assert.deepEqual(p.state().findings["repo/scan"]!.map((f) => [f.open, f.closedBy]), [[false, "bob"]]);
});

test("a failed resolveThread is tried again on the next run", async () => {
  const s = setup({ input: scanInput({ "repo/scan": [stored("f-11111111")] }), result: scanSaid({ close: ["f-11111111"] }), gh: { resolveThread: async () => { throw new Error("403"); } } });
  await s.run();
  const again = setup({ input: nextRun(s.state(), { policies: scanPolicy() }), result: scanSaid() });
  await again.run();
  assert.deepEqual(calls(again, "resolveThread"), [["T-f-11111111"]]);
  // a thread that is resolved now is not resolved again
  const done = setup({ input: nextRun(s.state(), { policies: scanPolicy() }, () => ({ resolvedBy: "bot:approvals" })), result: scanSaid() });
  await done.run();
  assert.deepEqual(calls(done, "resolveThread"), []);
});

test("a finding saved in a superseded run gets its thread on the next run, and the resolve request gets a reply", async () => {
  const s = setup({ input: scanInput({}, { resolve: { by: "bob", ids: ["f-11111111"] } }), result: scanSaid({ findings: [found("SQL injection")] }), pr: { headSha: "c".repeat(40) } });
  await s.run();
  assert.deepEqual(calls(s, "createReviewComment"), []);
  assert.equal(calls(s, "comment").length, 1);
  const next = setup({ input: nextRun(s.state(), { policies: scanPolicy() }), result: scanSaid() });
  await next.run();
  assert.equal(calls(next, "createReviewComment").length, 1);
  assert.equal(next.state().findings["repo/scan"]![0]!.threadId, "new");
  const opted = setup({ input: scanInput({}, { resolve: { by: "bob", ids: ["f-11111111"] } }), result: scanSaid(), pr: { body: "<!-- pr-agents-disable: approvals -->" } });
  await opted.run();
  assert.equal(calls(opted, "comment").length, 1);
});

test("a 422 finding never gets a second try", async () => {
  const s = setup({
    input: scanInput(), result: scanSaid({ findings: [found("SQL injection")] }),
    gh: { createReviewComment: async () => { throw new InvalidReviewComment("422"); } },
  });
  await s.run();
  // marked, so no later run opens a thread for it
  assert.equal(s.state().findings["repo/scan"]![0]!.threadId, "none");
  const again = setup({ input: nextRun(s.state(), { policies: scanPolicy() }), result: scanSaid() });
  await again.run();
  assert.deepEqual(calls(again, "createReviewComment"), []);
  assert.match(commentText(again), new RegExp(`${ID} \\[high\\] SQL injection \\(src/a\\.ts:3\\): text of SQL injection`));
});

/** the root rule passes with 0 seats and says bot: approves */
const APPROVES = (() => {
  const p = parsePolicy(`version: 1\nrules:\n  - purpose: "Any change"\n    paths: ["**"]\n    verdict: { bot: approves, seats: 0 }\n`);
  assert.ok(p.ok, !p.ok ? p.errors.join() : "");
  return [{ path: POLICY_PATH, dir: "", kind: "repo" as const, policy: p.policy }];
})();
const LIVE = { id: 900, runId: "r-old", heldKey: null };
const approveBody = (title: string) => `Approvals approves this PR: ${title}. This review is information only. The required check \`PR Agents Approvals\` is the merge gate.`;

test("an approve run replies with the error of collect after the check", async () => {
  const s = setup({ input: input({ approve: { by: "ann", error: "The author of a PR cannot approve it.", older: false } }) });
  await s.run();
  const n = s.names();
  assert.ok(n.lastIndexOf("checkRun") < n.indexOf("comment"), n.join());
  assert.deepEqual(calls(s, "comment"), [[7, "The author of a PR cannot approve it."]]);
});

test("a valid approve run posts no reply", async () => {
  const s = setup({ input: input({ approve: { by: "bob", error: null, older: false } }) });
  await s.run();
  assert.deepEqual(calls(s, "comment"), []);
});

test("posts an approving review when the check passes in enforce mode and every rule approves", async () => {
  const s = setup({ input: input({ policies: APPROVES }) });
  await s.run();
  const check = s.checks()[0];
  assert.equal(check.conclusion, "success");
  assert.deepEqual(calls(s, "approveReview"), [[7, HEAD, approveBody(check.title)]]);
  assert.ok(s.names().indexOf("approveReview") < s.names().indexOf("checkRun"));
  assert.deepEqual(s.state().review, { id: 900, runId: sampleContext().runId, heldKey: null });
});

test("posts no approving review in observe mode, with a protected file, on a fork, when a rule does not approve, or with a live review", async () => {
  const base = input().eval;
  for (const [name, o] of [
    ["observe", { input: input({ policies: APPROVES.map((f) => ({ ...f, policy: { ...f.policy, mode: "observe" as const } })) }) }],
    ["protected", { input: input({ policies: APPROVES, eval: { ...base, files: base.files.map((f) => ({ ...f, protected: true })) } }) }],
    ["fork", { input: input({ policies: APPROVES }), pr: { isFork: true } }],
    ["comments", { input: input() }],
    ["live", { input: input({ policies: APPROVES }, { review: LIVE }) }],
  ] as const) {
    const s = setup(o);
    await s.run();
    assert.deepEqual(calls(s, "approveReview"), [], name);
  }
  const live = setup({ input: input({ policies: APPROVES }, { review: LIVE }) });
  await live.run();
  assert.deepEqual(live.state().review, LIVE);
  assert.deepEqual(calls(live, "dismissReview"), []);
});

test("dismisses the live review when the check fails", async () => {
  const s = setup({ input: input({ policies: policy(2) }, { review: LIVE }) });
  await s.run();
  const check = s.checks()[0];
  assert.equal(check.conclusion, "failure");
  assert.deepEqual(calls(s, "dismissReview"), [[7, 900, `The check is now failure: ${check.title}.`]]);
  assert.equal(s.state().review, null);
});

test("dismisses the live review when a rule stops approving and the check still passes", async () => {
  const s = setup({ input: input({}, { review: LIVE }) });
  await s.run();
  assert.equal(s.checks()[0].conclusion, "success");
  assert.deepEqual(calls(s, "dismissReview"), [[7, 900, "A rule that decides no longer says `bot: approves`."]]);
  assert.equal(s.state().review, null);
});

test("the dismissal names its reason: a protected file, observe mode or a fork, and the check when it does not pass", async () => {
  const base = input().eval;
  const locked = { ...base, files: base.files.map((f) => ({ ...f, protected: true })) };
  const observe = APPROVES.map((f) => ({ ...f, policy: { ...f.policy, mode: "observe" as const } }));
  const PROTECTED = "This PR now changes a protected file, so a person must approve it.";
  const OBSERVE = "The policy is now in observe mode, and Approvals posts no approving review in observe mode.";
  const FORK = "This PR comes from a fork, and Approvals posts no approving review on a fork PR.";
  for (const [name, o, conclusion, reason] of [
    ["protected, the check passes", { input: input({ policies: APPROVES, eval: { ...locked, approvals: [{ by: "bob", fingerprint: "fp-now" }] } }, { review: LIVE }) }, "success", PROTECTED],
    ["protected, the check fails", { input: input({ policies: APPROVES, eval: { ...locked, openerCanWrite: false } }, { review: LIVE }) }, "failure", PROTECTED],
    ["observe", { input: input({ policies: observe }, { review: LIVE }) }, "neutral", OBSERVE],
    ["fork, the check passes", { input: input({ policies: APPROVES }, { review: LIVE }), pr: { isFork: true } }, "success", FORK],
  ] as const) {
    const s = setup(o);
    await s.run();
    const check = s.checks()[0];
    assert.equal(check.conclusion, conclusion, name);
    const text = conclusion === "success" ? reason : `${reason} The check is now ${conclusion}: ${check.title}.`;
    assert.deepEqual(calls(s, "dismissReview"), [[7, 900, text]], name);
    assert.equal(s.state().review, null, name);
  }
});

test("the reply to an approve of an older diff respects reuse", async () => {
  const STALE = "This approval came before the newest push. Post `@pr-agents approve` again.";
  const OPEN = "This approval came before the newest push. If a rule has `reuse`, the approval can still count, but this run did not decide that. To approve the newest commit, post `@pr-agents approve` again.";
  const approve = { by: "bob", error: STALE, older: true };
  const old = { ...input().eval, approvals: [{ by: "bob", fingerprint: "fp-old" }] };
  const diffs = (value: "same_intent" | "different") => ({ ...old, diffs: { "fp-old:fp-now": { value, at: NOW.toISOString() } } });
  const run = (over: Partial<ApprovalsInput>, pr: Partial<PrData> = {}) => {
    const s = setup({ input: input({ approve, ...over }, "eval" in over ? { diffs: over.eval!.diffs } : {}), pr });
    return s.run().then(() => calls(s, "comment").map((c) => c[1]));
  };
  assert.deepEqual(await run({ policies: REUSE, eval: diffs("same_intent") }), [], "reuse keeps it");
  assert.deepEqual(await run({ policies: REUSE, eval: diffs("different") }), [STALE], "reuse drops it");
  assert.deepEqual(await run({ policies: policy(2), eval: old }), [STALE], "no reuse");
  assert.deepEqual(await run({ policies: REUSE, eval: { ...old, changesRequested: ["carl"] } }), [OPEN], "an early stop");
  assert.deepEqual(await run({ policies: REUSE, eval: old }, { headSha: "c".repeat(40) }), [OPEN], "superseded");
});

test("dismisses the live review when the run fails; a failed dismissal is a log line and the check is still written", async (t) => {
  const s = setup({ input: input({}, { review: LIVE }), result: null });
  await s.run();
  assert.deepEqual(s.names(), ["dismissReview", "checkRun"]);
  assert.deepEqual(calls(s, "dismissReview"), [[7, 900, "The check is now failure: Approvals did not finish: the run failed."]]);
  assert.equal(s.state().review, null);

  quiet(t);
  t.mock.method(console, "log", () => {});
  const failed = setup({ input: input({}, { review: LIVE }), result: null, fail: "dismissReview" });
  assert.equal((await failed.run()).githubError, undefined);
  assert.equal(failed.checks()[0].conclusion, "failure");
  // kept, so a later run dismisses it again
  assert.deepEqual(failed.state().review, LIVE);
});

test("dismisses the live review when the PR opts out", async (t) => {
  const s = setup({ input: input({}, { review: LIVE }), pr: { body: "<!-- pr-agents-disable: approvals -->" } });
  await s.run();
  assert.deepEqual(s.names(), ["dismissReview", "checkRun"]);
  assert.deepEqual(calls(s, "dismissReview"), [[7, 900, "The check is now action_required: Turned off by the PR description."]]);
  assert.equal(s.state().review, null);

  t.mock.method(console, "log", () => {});
  const failed = setup({ input: input({ policies: policy(2) }, { review: LIVE }), fail: "dismissReview" });
  assert.equal((await failed.run()).status, "done");
  assert.equal(failed.checks()[0].conclusion, "failure");
});

test("a person's dismissal sets dismissed_at and posts no new review on the same inputs", async () => {
  const s = setup({ input: input({ policies: APPROVES, reviewDismissed: true }, { review: LIVE }) });
  await s.run();
  assert.deepEqual(calls(s, "markDismissed"), [["r-old", NOW.toISOString()]]);
  assert.deepEqual(calls(s, "approveReview"), []);
  const held = s.state().review!;
  assert.deepEqual([held.id, held.runId, typeof held.heldKey], [null, "r-old", "string"]);

  const same = setup({ input: input({ policies: APPROVES }, { review: held }) });
  await same.run();
  assert.deepEqual(calls(same, "approveReview"), []);
  assert.deepEqual(same.state().review, held);

  const approval = { ...input().eval, approvals: [{ by: "bob", fingerprint: "fp-now" }] };
  for (const [name, o] of [
    ["new head", { head: "e".repeat(40) }],
    ["new approval", { input: input({ policies: APPROVES, eval: approval }, { review: held }) }],
    ["rerun", { command: { name: "rerun approvals", agent: "approvals", arg: "" } }],
  ] as const) {
    const again = setup({ input: input({ policies: APPROVES }, { review: held }), ...o });
    await again.run();
    assert.equal(calls(again, "approveReview").length, 1, name);
    assert.equal(again.state().review!.heldKey, null, name);
  }
});

test("a notice of prepare dismisses the live review before its check", async () => {
  const state: ApprovalsState = { v: 1, record, diffs: {}, commentId: null, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [], review: LIVE };
  const s = setup({ input: { notice: { title: "Draft: not evaluated yet", summary: "S" }, state } as any });
  await s.run();
  assert.deepEqual(s.names(), ["dismissReview", "checkRun"]);
  assert.deepEqual(calls(s, "dismissReview"), [[7, 900, "The check is now action_required: Draft: not evaluated yet."]]);
  assert.equal(s.state().review, null);
});

test("a check that fails to write after the approving review: the failure path dismisses the new review", async (t) => {
  quiet(t);
  let first = true;
  const s = setup({ input: input({ policies: APPROVES }), gh: { checkRun: async (...args: unknown[]) => {
    s.log.push(["checkRun", ...args]);
    if (first) {
      first = false;
      throw new Error("500");
    }
  } } });
  assert.match(String((await s.run()).githubError), /500/);
  assert.deepEqual(s.names().filter((n) => n !== "saveDecision"), ["approveReview", "checkRun", "dismissReview", "checkRun"]);
  assert.deepEqual(calls(s, "dismissReview"), [[7, 900, "The check is now failure: Approvals did not finish: the run failed."]]);
  assert.equal(s.state().review, null);
});

test("the review key does not change with the order of the approvals", async () => {
  const a = [{ by: "bob", fingerprint: "fp-now" }, { by: "carl", fingerprint: "fp-now" }];
  const s = setup({ input: input({ policies: APPROVES, reviewDismissed: true, eval: { ...input().eval, approvals: a } }, { review: LIVE }) });
  await s.run();
  const again = setup({ input: input({ policies: APPROVES, eval: { ...input().eval, approvals: [...a].reverse() } }, { review: s.state().review }) });
  await again.run();
  assert.deepEqual(calls(again, "approveReview"), []);
});
