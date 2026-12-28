import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AgentResult, readArtifact, type RunContext, writeArtifact } from "../src/artifacts.ts";
import { ConfigError } from "../src/config.ts";
import { type GitHub, InvalidReviewComment, type PrData } from "../src/github.ts";
import type { Collected, CollectTools, Handler } from "../src/handlers.ts";
import { runAgent } from "../src/jobs/agent.ts";
import { collect } from "../src/jobs/collect.ts";
import { prepare, type PrepareInput } from "../src/jobs/prepare.ts";
import { publish, type PublishInput } from "../src/jobs/publish.ts";
import type { withOpenCode } from "../src/opencode.ts";
import type { CloseScores } from "../src/scores.ts";
import type { FailedCaseRow, FeedbackRow, FindingRow, OutcomeRow, Store } from "../src/store.ts";
import { WATCH_LABEL, WORK_LABEL } from "../src/steward.ts";
import { ZERO_SHA } from "../../approvals/src/people.ts";
import { decodeState, encodeState } from "../src/state.ts";
import { STOP_TEXT, TIP_MANUAL, TIP_NO_WRITE } from "../src/subscription.ts";
import { reviewContext, sampleContext, sampleFinding, sampleKnown, samplePlan, sampleResult, sampleReview } from "./samples.ts";

const dir = () => mkdtempSync(join(tmpdir(), "job-"));

/** Records each write in the order of the calls. */
function recorder() {
  const log: [string, ...unknown[]][] = [];
  const add = (name: string) => async (...args: unknown[]) => void log.push([name, ...args]);
  return { log, add, names: () => log.map((l) => l[0]) };
}
const prData = (over: Partial<PrData> = {}): PrData => ({
  number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "", author: { login: "ann", isBot: false },
  headSha: "h", headRef: "feat", baseSha: "b", baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: [], reviewers: [], ...over,
});

function setup(over: Partial<PrepareInput> = {}, gh: Partial<GitHub> = {}, store: Partial<Store> = {}) {
  const r = recorder();
  const input: PrepareInput = {
    agent: "reviewer", eventName: "issue_comment", repo: "o/r", ownAppIds: [1, 2, 3], agentVersion: "v", configVariable: null,
    payload: {
      action: "created", sender: { login: "bob" }, issue: { number: 7, pull_request: {} },
      comment: { id: 5, node_id: "IC_5", body: "@pr-agents ping", user: { login: "bob", type: "User" } },
    },
    contextDir: dir(),
    gh: {
      pr: async () => prData(), prForSha: async () => 7, permission: async () => "write", defaultBranchFile: async () => null,
      readState: async () => ({ last: "x" }), react: r.add("react"), comment: r.add("comment"), checkRun: r.add("checkRun"), ...gh,
    },
    store: { monthCost: async () => 0, startRun: async (run) => { await r.add("startRun")(run); return true; }, ...store },
    ...over,
  };
  return { r, input };
}
const commentEvent = (body: string) => ({
  action: "created", sender: { login: "bob" }, issue: { number: 7, pull_request: {} }, comment: { id: 5, node_id: "IC_5", body, user: { login: "bob", type: "User" } },
});
const noop: Handler = { stage: "reviewer.find", run: async () => ({ actions: [] }) };
const pushEvent = { eventName: "pull_request", payload: { action: "synchronize", sender: { login: "bob" }, pull_request: { number: 7 } } };

test("prepare accepts a command: reaction, context and run row", async () => {
  const { r, input } = setup();
  const out = await prepare(input);
  assert.deepEqual({ ...out, run_id: "" }, { run: "true", run_id: "", concurrency_group: "agent-reviewer-pr-7-info", cancel: "false", collect: "false", pr: "7", head_sha: "h" });
  assert.deepEqual(r.names(), ["react", "startRun"]);
  const context = readArtifact(input.contextDir, "context");
  assert.equal(context.runId, out.run_id);
  assert.deepEqual(context.command, { name: "ping", agent: "reviewer", arg: "" });
  assert.deepEqual(context.actor, { login: "bob", permission: "write" });
  assert.deepEqual([context.commentId, context.pr.createdAt], ["IC_5", "2026-12-01T10:00:00Z"]);
  const row = r.log[1]![1] as Record<string, unknown>;
  assert.deepEqual([row.id, row.trace_id, row.cap_usd, row.model, row.agent_version, row.head_sha], [out.run_id, context.traceId, 3, "claude-haiku-5-5", "v", "h"]);
});

test("an automatic run gets the state and no reaction", async () => {
  const { r, input } = setup({ ...pushEvent, handlers: { "reviewer:pr_pushed": noop } });
  assert.equal((await prepare(input)).run, "true");
  // The check that blocks a required check until publish completes it.
  assert.deepEqual(r.names(), ["startRun", "checkRun"]);
  assert.deepEqual([r.log[1]![1], (r.log[1]![2] as any).name, (r.log[1]![2] as any).conclusion], ["h", "PR Agents Review", "in_progress"]);
  const context = readArtifact(input.contextDir, "context");
  assert.deepEqual([context.state, context.commentId], [{ last: "x" }, null]);
});

test("prepare says if the run needs collect, and then does not read the state", async () => {
  const collecting: Handler = { ...noop, collect: async () => ({ input: {} }) };
  let reads = 0;
  const { input } = setup({ ...pushEvent, handlers: { "reviewer:pr_pushed": collecting } }, { readState: async () => (reads++, null) });
  assert.equal((await prepare(input)).collect, "true");
  assert.equal(readArtifact(input.contextDir, "context").state, null);
  // The only read is the one for the subscription.
  assert.equal(reads, 1);
});

test("an event without a handler makes no API call", async () => {
  const fail = () => assert.fail("API call");
  const { r, input } = setup({ ...pushEvent, handlers: {} }, { pr: fail, permission: fail, defaultBranchFile: fail });
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(r.log, []);
  assert.ok(!existsSync(join(input.contextDir, "context.json")));
});

test("a known command without a handler gets a reply, but only for writers", async () => {
  const payload = commentEvent("@pr-agents review once");
  const writer = setup({ payload, handlers: {} });
  assert.equal((await prepare(writer.input)).run, "false");
  assert.match(String(writer.r.log[0]![2]), /`@pr-agents review once` is not available yet/);
  const stranger = setup({ payload, handlers: {} }, { permission: async () => "read" });
  await prepare(stranger.input);
  assert.deepEqual(stranger.r.log, []);
});

test("a commit without an open PR starts nothing", async () => {
  const { input } = setup(
    { agent: "steward", eventName: "status", payload: { state: "failure", sha: "x" }, handlers: { "steward:ci_completed": noop } },
    { prForSha: async () => null },
  );
  assert.deepEqual(await prepare(input), { run: "false" });
});

test("the budget notice is a comment for commands and a check for automatic runs", async () => {
  const full = { monthCost: async () => 40 };
  const command = setup({}, {}, full);
  await prepare(command.input);
  assert.deepEqual(command.r.names(), ["comment"]);
  const push = setup({ ...pushEvent, handlers: { "reviewer:pr_pushed": noop } }, {}, full);
  await prepare(push.input);
  assert.deepEqual(push.r.names(), ["checkRun"]);
  assert.deepEqual([push.r.log[0]![1], (push.r.log[0]![2] as any).title, (push.r.log[0]![2] as any).conclusion], ["h", "Skipped for budget", "neutral"]);
});

const approvalsNotice = async (action: string, over: Partial<PrData>, store: Partial<Store> = {}) => {
  const [before, after] = ["a".repeat(40), "b".repeat(40)];
  const payload = { action, sender: { login: "Bob" }, pull_request: { number: 7, head: { sha: after } }, before, after };
  const collecting: Handler = { ...noop, collect: async () => null };
  const { r, input } = setup({ eventName: "pull_request", payload, agent: "approvals", handlers: { "approvals:pr_opened": collecting, "approvals:pr_pushed": collecting } },
    // The head of now is newer than the event: a later push has its own run.
    { pr: async () => prData({ headSha: "c".repeat(40), ...over }), readState: () => assert.fail("readState") }, store);
  const out = await prepare(input);
  return { r, out, context: readArtifact(input.contextDir, "context"), before, after };
};

test("a notice of Approvals writes no check in prepare: it runs in the group, with the push and the notice", async () => {
  const optOut = await approvalsNotice("synchronize", { body: "<!-- pr-agents-disable: approvals -->" });
  assert.deepEqual([optOut.out.run, optOut.out.collect, optOut.out.concurrency_group, optOut.out.cancel], ["true", "true", "agent-approvals-pr-7", "false"]);
  assert.deepEqual(optOut.r.names(), ["startRun"]);
  assert.deepEqual(optOut.context.push, { before: optOut.before, after: optOut.after });
  assert.equal(optOut.context.notice!.title, "Turned off by the PR description");
  assert.match(optOut.context.notice!.summary, /pr-agents-disable: approvals/);

  const budget = await approvalsNotice("synchronize", {}, { monthCost: async () => 40 });
  assert.deepEqual([budget.out.run, budget.r.names()], ["true", ["startRun"]]);
  assert.equal(budget.context.notice!.title, "Skipped for budget");
});

test("a draft is a notice of Approvals, and opened records the head of the event", async () => {
  const { out, context, after } = await approvalsNotice("opened", { isDraft: true });
  assert.equal(out.run, "true");
  assert.deepEqual(context.push, { before: ZERO_SHA, after });
  assert.deepEqual(context.notice, { title: "Draft: not evaluated yet", summary: "Approvals did not run: the PR is a draft." });
});

test("reopened adds no push, so it cannot wipe a gap", async () => {
  const { context } = await approvalsNotice("reopened", { isDraft: true });
  assert.equal(context.push, undefined);
});

test("a bot edit before its push run starts no Approvals run; a person's edit and a bot edit at the record head do", async () => {
  const [old, head] = ["a".repeat(40), "c".repeat(40)];
  const edit = async (sender: { login: string; type: string }, recordHead: string) => {
    const payload = { action: "edited", sender, pull_request: { number: 7, head: { sha: head } }, changes: { title: { from: "x" } } };
    const { r, input } = setup({ eventName: "pull_request", payload, agent: "approvals", handlers: { "approvals:pr_edited": { ...noop, collect: async () => null } } },
      { pr: async () => prData({ headSha: head }), readState: async () => ({ v: 1, record: { head: recordHead, pushers: ["bot:dependabot"], gap: false }, diffs: {}, commentId: null }) });
    return { out: await prepare(input), r };
  };
  // A Dependabot rebase also renames the PR: the edit run would see `unknown` and give a wrong failure.
  const race = await edit({ login: "dependabot[bot]", type: "Bot" }, old);
  assert.deepEqual([race.out, race.r.log], [{ run: "false" }, []]);
  assert.equal((await edit({ login: "bob", type: "User" }, old)).out.run, "true");
  assert.equal((await edit({ login: "dependabot[bot]", type: "Bot" }, head)).out.run, "true");
});

test("a config error stops prepare", async () => {
  const { input } = setup({}, { defaultBranchFile: async () => "capUsd: 1" });
  await assert.rejects(prepare(input), ConfigError);
});

test("the nightly event runs the judge and starts no agent job", async () => {
  const dispatched: unknown[] = [];
  const { r, input } = setup({ eventName: "schedule", payload: {} },
    { closedPrs: async () => [7], dispatch: async (type) => void dispatched.push(type), pr: () => assert.fail("pr") }, { unjudgedPrs: async () => [7] });
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(dispatched, ["pr-agents-judge"]);
  assert.deepEqual(r.log, []);
  const fail = () => assert.fail("API call");
  const other = setup({ agent: "approvals", eventName: "schedule", payload: {} }, { closedPrs: fail, dispatch: fail, pr: fail }, { unjudgedPrs: fail });
  assert.deepEqual(await prepare(other.input), { run: "false" });
});

const stewardNight = (configVariable: string | null) => {
  const reads: string[] = [];
  const s = setup({ agent: "steward", eventName: "schedule", payload: {}, configVariable },
    { closedPrs: () => assert.fail("judge"), dispatch: () => assert.fail("dispatch"), pr: () => assert.fail("pr") },
    { candidateRules: async (repo: string) => (reads.push(repo), []) });
  return { ...s, reads };
};

test("a nightly steward run calls learnedRules and starts no agent job", async () => {
  const { input, reads } = stewardNight(null);
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(reads, ["o/r"]);
});

test("the nightly run passes the level and the protection to learnedRules", async () => {
  const old = { id: "abcdef12-0000-4000-8000-000000000000", repo: "o/r", kind: "always_check", text: "Always check Y", status: "active", pr: null,
    active_at: "2026-01-01T00:00:00Z", last_matched_at: null, created_at: "2026-01-01T00:00:00Z", support: [] };
  const run = async (configVariable: string | null, prot: boolean) => {
    const updates: unknown[] = [];
    const { input } = setup({ agent: "steward", eventName: "schedule", payload: {}, configVariable },
      { defaultBranchProtected: async () => prot, defaultBranchFile: async (path: string) => (path === "REVIEW.md" ? "- x <!-- pr-agents-rule:abcdef12 -->\n" : null), openFilePr: async () => 7, prOutcome: async () => "open" as const },
      { candidateRules: async () => [old] as any, updateCandidateRule: async (_id: string, p: any) => (updates.push(p), true) });
    await prepare(input);
    return updates;
  };
  assert.deepEqual(Object.keys((await run("reviewer:\n  level: quick", true))[0] as object), ["last_matched_at"]);
  assert.deepEqual(await run(null, true), [{ status: "removing", pr: 7 }]);
  assert.deepEqual(await run(null, false), [{ status: "removing", pr: 7 }]);
});

test("steward mode off skips learned rules", async () => {
  const { input, reads } = stewardNight("steward:\n  mode: off");
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(reads, []);
});

const reviewerPush = (state: unknown, config: string | null = null) => {
  const reads: unknown[][] = [];
  const s = setup({ ...pushEvent, configVariable: config, handlers: { "reviewer:pr_pushed": noop } },
    { readState: async (...args) => (reads.push(args), state) });
  return { ...s, reads };
};

test("a push without a readable marker follows the repo mode", async () => {
  assert.equal((await prepare(reviewerPush(null).input)).run, "true");
  assert.equal((await prepare(reviewerPush(null, "reviewer:\n  mode: once").input)).run, "false");
});

const reviewState = (subscription: string) => ({ v: 1, reviewed: null, incomplete: 0, openImportant: [], findings: [], subscription });

test("a push whose marker read fails follows the repo mode", async () => {
  // The Reviewer collects, so its context needs no state from prepare.
  const handlers = { "reviewer:pr_pushed": { ...noop, collect: async () => ({ input: {} }) } };
  const fails = { readState: async () => { throw new Error("GitHub 502"); } };
  const { input } = setup({ ...pushEvent, handlers }, fails);
  assert.equal((await prepare(input)).run, "true");
  const once = setup({ ...pushEvent, configVariable: "reviewer:\n  mode: once", handlers }, fails);
  assert.equal((await prepare(once.input)).run, "false");
});

test("a Reviewer push reads the state once and uses it for the subscription and the context", async () => {
  const { input, reads } = reviewerPush(reviewState("always"));
  assert.equal((await prepare(input)).run, "true");
  assert.equal(reads.length, 1);
  assert.equal((readArtifact(input.contextDir, "context").state as { subscription: string }).subscription, "always");
});

test("a push with the subscription stopped does not run", async () => {
  const { r, input } = reviewerPush(reviewState("stopped"));
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(r.log, []);
});

test("a push with the subscription always runs in the mode manual", async () => {
  assert.equal((await prepare(reviewerPush(reviewState("always"), "reviewer:\n  mode: manual").input)).run, "true");
});

test("a Reviewer push reads the marker", async () => {
  const { input, reads } = reviewerPush(null);
  await prepare(input);
  assert.deepEqual(reads[0], ["reviewer", 7]);
});

const opened = (action: string, config: string | null, gh: Partial<GitHub> = {}) => setup({
  eventName: "pull_request", configVariable: config, handlers: { "reviewer:pr_opened": noop },
  payload: { action, sender: { login: "ann" }, pull_request: { number: 7 } },
}, gh);

test("the manual tip is a comment, once", async () => {
  const first = opened("opened", "reviewer:\n  mode: manual");
  assert.deepEqual(await prepare(first.input), { run: "false" });
  assert.deepEqual(first.r.log, [["comment", 7, TIP_MANUAL]]);
  const ready = opened("ready_for_review", "reviewer:\n  mode: manual");
  await prepare(ready.input);
  assert.deepEqual(ready.r.log, [["comment", 7, TIP_MANUAL]]);
  const again = opened("reopened", "reviewer:\n  mode: manual");
  assert.deepEqual(await prepare(again.input), { run: "false" });
  assert.deepEqual(again.r.log, []);
});

test("reviewer.tips false posts no tip", async () => {
  const { r, input } = opened("opened", "reviewer:\n  mode: manual\n  tips: false");
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(r.log, []);
});

test("the tip for no write access", async () => {
  const { r, input } = opened("opened", null, { permission: async () => "read" });
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(r.log, [["comment", 7, TIP_NO_WRITE]]);
});

test("review stop copies the newest check with the new subscription, and starts no agent job", async () => {
  const marker = encodeState({ v: 1, reviewed: null, incomplete: 0, openImportant: [], findings: [] });
  const check = { sha: "aaa", title: "T", summary: "S", text: `Body\n\n${marker}`, conclusion: "success" };
  const { r, input } = setup({ payload: commentEvent("@pr-agents review stop") }, { newestCheck: async () => check });
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(r.names(), ["checkRun", "comment"]);
  const [, sha, written] = r.log[0] as [string, string, any];
  assert.deepEqual([sha, written.title, written.summary, written.conclusion], ["aaa", "T", "S", "success"]);
  assert.equal((decodeState(written.text) as any).subscription, "stopped");
  assert.deepEqual(r.log[1], ["comment", 7, STOP_TEXT]);
  assert.ok(!existsSync(join(input.contextDir, "context.json")));

  const stranger = setup({ payload: commentEvent("@pr-agents review stop") }, { permission: async () => "read", newestCheck: () => assert.fail("newestCheck") });
  assert.deepEqual(await prepare(stranger.input), { run: "false" });
  assert.deepEqual(stranger.r.log, []);
});

for (const [name, over, text] of [
  ["a closed PR", { state: "closed" as const }, "Reviewer did not run: the PR is closed."],
  ["an opted-out PR", { body: "<!-- pr-agents-disable: reviewer -->" }, "Reviewer did not run: the PR description turns reviewer off."],
] as const) {
  test(`review stop on ${name} writes no check and replies`, async () => {
    const { r, input } = setup({ payload: commentEvent("@pr-agents review stop") }, { pr: async () => prData(over), newestCheck: () => assert.fail("newestCheck") });
    assert.deepEqual(await prepare(input), { run: "false" });
    assert.deepEqual(r.log, [["comment", 7, text]]);
  });
}

test("a retry dispatch puts attempt 2 in the context", async () => {
  const payload = { action: "pr-agents-retry", client_payload: { pr: 7, trigger: "pr_pushed" }, sender: { login: "bob" } };
  const { input } = setup({ eventName: "repository_dispatch", payload, handlers: { "reviewer:retry": noop } });
  assert.equal((await prepare(input)).run, "true");
  const context = readArtifact(input.contextDir, "context");
  assert.deepEqual([context.trigger, context.attempt], ["retry", 2]);
});

// --- agent ---

const asWithOpenCode = (fn: (options: any, handler: any) => unknown) => fn as unknown as typeof withOpenCode;
const usage = (costUsd: number) => ({ costUsd, estimated: false, sessions: [] });
async function agentJob(handler: Handler["run"], open = asWithOpenCode(async (_o, fn) => ({ value: await fn({}), status: "done", usage: usage(0.2) }))) {
  const contextDir = dir(), resultDir = dir();
  writeArtifact(contextDir, "context", sampleContext());
  let error: unknown;
  await runAgent({ contextDir, resultDir, prDir: "/pr", modelApiKey: "sk-1", withOpenCode: open, handlers: { "command:ping": { stage: "suggest", run: handler } } })
    .catch((e) => (error = e));
  return { result: readArtifact(resultDir, "result"), error };
}

test("PR_AGENTS_TEST_FAIL fails only the first attempt of its agent", async () => {
  const run = async (testFail: string | undefined, over: Partial<RunContext> = {}) => {
    const contextDir = dir(), resultDir = dir();
    writeArtifact(contextDir, "context", sampleContext(over));
    let ran = false;
    const handlers = { "command:ping": { stage: "suggest" as const, run: async () => ((ran = true), { actions: [] }) } };
    const open = asWithOpenCode(async (_o, fn) => ({ value: await fn({}), status: "done", usage: usage(0) }));
    const error = await runAgent({ contextDir, resultDir, prDir: "/pr", modelApiKey: "k", withOpenCode: open, handlers, testFail }).then(() => undefined, (e) => e);
    return { ran, status: readArtifact(resultDir, "result").status, error };
  };
  const failed = await run("reviewer");
  assert.deepEqual([failed.ran, failed.status], [false, "failed"]);
  assert.match((failed.error as Error).message, /test fault/);
  for (const [testFail, over] of [[undefined, {}], ["", {}], ["steward", {}], ["reviewer", { attempt: 2 as const }]] as const) {
    assert.deepEqual(await run(testFail, over), { ran: true, status: "done", error: undefined });
  }
});

test("agent writes the actions, the state and the cost, without the key", async () => {
  const { result, error } = await agentJob(async () => ({ actions: [{ type: "comment", body: "key sk-1" }], state: { n: 1 } }));
  assert.equal(error, undefined);
  assert.deepEqual(result, { schema: 1, status: "done", actions: [{ type: "comment", body: "key ***" }], state: { n: 1 }, usage: usage(0.2) });
});

test("agent passes the review result on, also at the cap", async () => {
  const review = { kind: "feedback" } as const;
  const { result } = await agentJob(async () => ({ actions: [], review }));
  assert.deepEqual(result.review, review);
  const capped = asWithOpenCode(async () => ({ value: { actions: [], review }, status: "cap_reached", usage: usage(3) }));
  assert.deepEqual((await agentJob(async () => ({ actions: [] }), capped)).result.review, review);
});

test("agent gives the handler the folder of the PR checkout and the result folder", async () => {
  let seen: string[] = [];
  await agentJob(async (_context, _oc, prDir, resultDir) => { seen = [prDir, resultDir]; return { actions: [] }; });
  assert.equal(seen[0], "/pr");
  assert.ok(existsSync(join(seen[1]!, "result.json")));
});

test("agent passes the Steward result on", async () => {
  const steward = { problems: [{ key: "check:test", answer: "fixed" as const, commit: "a".repeat(40), subject: "fix: x", text: "t" }] };
  assert.deepEqual((await agentJob(async () => ({ actions: [], steward }))).result.steward, steward);
});

test("agent reports the cap when the handler has no partial result", async () => {
  const capped = asWithOpenCode(async () => ({ value: null, status: "cap_reached", usage: usage(3) }));
  const { result } = await agentJob(async () => ({ actions: [] }), capped);
  assert.equal(result.status, "cap_reached");
  assert.match((result.actions[0] as { body: string }).body, /cost cap of \$3\b/);
});

test("an error or a kill leaves a failed result with the last cost", async () => {
  const open = asWithOpenCode(async (o) => {
    o.onUsage(usage(0.7));
    throw new Error("boom");
  });
  const { result, error } = await agentJob(async () => ({ actions: [] }), open);
  assert.match(String(error), /boom/);
  assert.deepEqual(result, { schema: 1, status: "failed", actions: [], usage: usage(0.7) });
});

test("a key at the cut point of a long trace text does not stay in part", async () => {
  const key = "sk-0123456789abcdef";
  const contextDir = dir(), resultDir = dir();
  writeArtifact(contextDir, "context", sampleContext());
  const text = "x".repeat(20_000 - 10) + key + "y".repeat(100);
  const open = asWithOpenCode(async () => ({
    value: { actions: [] }, status: "done",
    usage: { ...usage(0.1), sessions: [{ ...sampleResult().usage.sessions[0]!, prompt: text, output: text }] },
  }));
  await runAgent({ contextDir, resultDir, prDir: "/pr", modelApiKey: key, withOpenCode: open });
  assert.ok(!readFileSync(join(resultDir, "result.json"), "utf8").includes("sk-0"));
});

test("the first step of the agent job writes a valid failed result with no cost", () => {
  const file = readFileSync(new URL("../../../.github/workflows/execute.yml", import.meta.url), "utf8");
  const yaml = file.slice(file.indexOf("\n  agent:\n"));
  const json = /echo '(\{"schema".*\})' > result\/result\.json/.exec(yaml)?.[1];
  assert.ok(json, "no initial result in execute.yml");
  const d = dir();
  writeFileSync(join(d, "result.json"), json);
  assert.deepEqual(readArtifact(d, "result"), { schema: 1, status: "failed", actions: [], usage: usage(0) });
  assert.ok(yaml.indexOf(json) < yaml.indexOf("npm ci"));
});

// --- publish ---

const fakeGh = (add: ReturnType<typeof recorder>["add"]): PublishInput["gh"] => ({
  appSlug: "app", reviewThreads: async () => [], comment: add("comment"), checkRun: add("checkRun"), createReview: add("createReview"),
  createReviewComment: add("createReviewComment"), replyToComment: add("replyToComment"), editReviewComment: add("editReviewComment"), resolveThread: add("resolveThread"),
  pr: async () => prData({ headSha: "a".repeat(40), labels: [WATCH_LABEL] }), removeLabel: add("removeLabel"), upsertComment: async () => 1, rerunJob: add("rerunJob"),
  readState: add("readState"), dispatch: add("dispatch"), addLabel: add("addLabel"), repoLabels: async () => [], requestReviewers: add("requestReviewers"),
  removeReviewers: add("removeReviewers"), commitAuthor: async () => null, deleteComment: add("deleteComment"), approveReview: async () => 1, dismissReview: add("dismissReview"),
});

/** A store that records its rows. A name in `down` is a call that Supabase does not answer. */
const fakeStore = (r: ReturnType<typeof recorder>, down: (keyof Store)[] = []): PublishInput["store"] => {
  const save = (name: "saveFindings" | "saveOutcomes" | "saveFeedback") => async (rows: unknown[]) => {
    r.log.push([name, rows]);
    return !down.includes(name);
  };
  return {
    finishRun: r.add("finishRun"), saveFindings: save("saveFindings"), saveOutcomes: save("saveOutcomes"), saveFeedback: save("saveFeedback"),
    latestRuns: async () => [{ agent: "reviewer", trigger: "pr_pushed", status: "done", head_sha: "a".repeat(40), trace_id: "e".repeat(32), started_at: "2026-12-27T00:00:00Z" }],
    prCost: async (...args) => {
      r.log.push(["prCost", ...args]);
      return down.includes("prCost") ? null : 1.5;
    },
    watch: async () => "none", saveWatch: async () => true, history: async () => ({ attempts: [], signals: [] }),
    saveAttempts: async () => true, saveSignals: async () => true, markReverted: async () => true, markDismissed: async () => true,
    saveFailedCases: async (rows) => (r.log.push(["saveFailedCases", rows]), true), unqueuedCases: async () => [], markQueued: async () => true, unjudgedPrs: async () => [], candidateRules: async () => [], updateCandidateRule: async () => true, matchRules: async (...args) => (r.log.push(["matchRules", ...args]), true), saveDecision: async (row) => (r.log.push(["saveDecision", row]), true),
  };
};

function publishJob(result: AgentResult | string | null, over: Partial<PublishInput> = {}, context: RunContext = sampleContext(), down: (keyof Store)[] = []) {
  const r = recorder();
  const contextDir = dir(), resultDir = dir();
  writeArtifact(contextDir, "context", context);
  if (typeof result === "string") writeFileSync(join(resultDir, "result.json"), result);
  else if (result) writeArtifact(resultDir, "result", result);
  const input: PublishInput = {
    contextDir, resultDir, collectJob: "success", agentJob: "success", runUrl: "https://run",
    expected: { agent: "reviewer", runId: context.runId, pr: 7, headSha: context.pr.headSha },
    gh: fakeGh(r.add),
    store: fakeStore(r, down),
    remote: { url: "https://github.com/o/r.git", token: null },
    sendTrace: async (...args) => { await r.add("sendTrace")(...args); return null; },
    sendScores: r.add("sendScores") as PublishInput["sendScores"],
    queueCases: async (rows) => (r.log.push(["queueCases", rows]), rows.length),
    ...over,
  };
  return { r, done: publish(input), runId: context.runId };
}

test("publish writes to GitHub, then Langfuse, then Supabase", async () => {
  const { r, done, runId } = publishJob(sampleResult());
  await done;
  assert.deepEqual(r.names(), ["comment", "sendTrace", "finishRun"]);
  assert.deepEqual(r.log[0], ["comment", 7, "hello"]);
  assert.deepEqual(r.log[2], ["finishRun", runId, { status: "done", cost_usd: 0.5, cost_estimated: false }]);
});

test("a missing or broken result gives a comment and the full cap", async () => {
  for (const result of [null, "{"]) {
    const { r, done } = publishJob(result, { agentJob: "failure" });
    await done;
    assert.match(String(r.log[0]![2]), /run failed.*https:\/\/run/s);
    assert.deepEqual(r.log.at(-1)![2], { status: "invalid_result", cost_usd: 3, cost_estimated: true });
  }
});

test("a result that is not allowed writes nothing from it, but keeps its cost", async () => {
  const { r, done } = publishJob(sampleResult({ actions: [{ type: "comment", body: "ok" }, { type: "check_run", title: "t", summary: "s", conclusion: "success" }] }));
  await done;
  assert.deepEqual(r.names(), ["comment", "sendTrace", "finishRun"]);
  assert.match(String(r.log[0]![2]), /run failed/);
  assert.deepEqual(r.log.at(-1)![2], { status: "invalid_result", cost_usd: 0.5, cost_estimated: false });
});

test("a failed run says so", async () => {
  const { r, done } = publishJob(sampleResult({ status: "failed", actions: [] }), { agentJob: "failure" });
  await done;
  assert.match(String(r.log[0]![2]), /run failed/);
  assert.equal((r.log.at(-1)![2] as any).status, "failed");
});

test("a cancelled run posts nothing, but its cost counts", async () => {
  const { r, done } = publishJob(sampleResult({ status: "failed", actions: [] }), { agentJob: "cancelled" });
  await done;
  assert.deepEqual(r.names(), ["sendTrace", "finishRun"]);
  assert.deepEqual(r.log[1]![2], { status: "cancelled", cost_usd: 0.5, cost_estimated: false });
});

test("a run that was cancelled before its job started costs nothing", async () => {
  const { r, done } = publishJob(null, { agentJob: "cancelled" });
  await done;
  assert.deepEqual(r.names(), ["finishRun"]);
  assert.deepEqual(r.log[0]![2], { status: "cancelled", cost_usd: 0, cost_estimated: true });
});

test("publish counts no cost when collect failed or was cancelled", async () => {
  // GitHub skips the agent job in all these cases. In the last 2, the cancel came between the 2 jobs.
  for (const collectJob of ["failure", "cancelled", "success", "skipped"]) {
    const { r, done } = publishJob(null, { collectJob, agentJob: "skipped" }, reviewContext({}, { input: undefined }));
    await done;
    const failed = collectJob === "failure";
    assert.deepEqual(r.names(), failed ? ["dispatch", "checkRun", "sendTrace", "finishRun"] : ["finishRun"], collectJob);
    if (failed) assert.match((r.log[1]![2] as any).title, /^Review did not finish/);
    const end = r.log.at(-1)![2] as any;
    assert.equal(end.status, failed ? "failed" : "cancelled", collectJob);
    assert.equal(end.cost_usd, 0, collectJob);
  }
});

test("a close run with a failed collect posts nothing and saves no outcomes or scores", async () => {
  const context = reviewContext({}, { trigger: "pr_closed", input: undefined });
  const { r, done } = publishJob(null, { collectJob: "failure", agentJob: "skipped" }, context);
  await done;
  assert.deepEqual(r.names(), ["dispatch", "sendTrace", "finishRun"]);
});

test("a GitHub error still records the run, then fails the job", async () => {
  const gh = { ...fakeGh(() => async () => {}), comment: async () => { throw new Error("403"); } };
  const { r, done } = publishJob(sampleResult(), { gh });
  await assert.rejects(done, /403/);
  assert.deepEqual(r.names(), ["sendTrace", "finishRun"]);
  assert.equal((r.log[1]![2] as any).status, "failed");
});

test("a context that does not match the outputs of prepare is refused", async () => {
  const { r, done } = publishJob(sampleResult(), { expected: { agent: "reviewer", runId: "other", pr: 7, headSha: "a" } });
  await assert.rejects(done, /context/);
  assert.deepEqual(r.log, []);
});

const closedRun = reviewContext({}, { trigger: "pr_closed" });
const commandRun = (name: "review" | "feedback") =>
  reviewContext({}, { trigger: "command", command: { name, agent: "reviewer", arg: "" } });
const reviewed = (review: AgentResult["review"], over: Partial<AgentResult> = {}) => sampleResult({ actions: [], review, ...over });

test("a review writes its comments and its check, then the run is recorded", async () => {
  const { r, done } = publishJob(reviewed(sampleReview({ findings: [sampleFinding()] }), { status: "cap_reached" }), {}, reviewContext());
  await done;
  assert.deepEqual(r.names(), ["createReview", "readState", "checkRun", "saveFindings", "sendTrace", "finishRun"]);
  assert.equal((r.log.at(-1)![2] as any).status, "cap_reached");
});

test("a failed Reviewer review writes a check that blocks, a failed close run writes nothing, a failed ping a comment", async () => {
  const failed = sampleResult({ status: "failed", actions: [] });
  for (const context of [reviewContext(), reviewContext({}, { trigger: "pr_opened" }), commandRun("review")]) {
    const { r, done } = publishJob(failed, { agentJob: "failure" }, context);
    await done;
    assert.deepEqual(r.names(), ["dispatch", "checkRun", "sendTrace", "finishRun"]);
    const check = r.log[1]![2] as any;
    assert.deepEqual([check.name, check.conclusion], ["PR Agents Review", "action_required"]);
    assert.match(check.title, /^Review did not finish/);
    assert.match(check.summary, /https:\/\/run/);
    assert.ok(!JSON.stringify(check).includes("<!--"));
  }
  for (const [context, names] of [[closedRun, ["dispatch"]], [sampleContext(), ["comment"]], [commandRun("feedback"), ["comment"]]] as const) {
    const { r, done } = publishJob(failed, { agentJob: "failure" }, context);
    await done;
    assert.deepEqual(r.names(), [...names, "sendTrace", "finishRun"]);
  }
});

const retryRun = (context: RunContext, over: Partial<PublishInput> = {}, agentJob = "failure") =>
  publishJob(sampleResult({ status: "failed", actions: [] }), { agentJob, ...over }, context);
const FINAL = "Comment `@pr-agents review` to run the review again.";

test("a failed review run sends 1 retry", async () => {
  const { r, done } = retryRun(reviewContext({}, { trigger: "pr_pushed" }));
  await done;
  assert.deepEqual(r.log[0], ["dispatch", "pr-agents-retry", { pr: 7, trigger: "pr_pushed", attempt: 2 }]);
  assert.match((r.log[1]![2] as any).summary, /A second attempt starts now\.$/);
});

test("review always and review once send no retry: the final check asks for a new command", async () => {
  for (const name of ["review always", "review once"] as const) {
    const { r, done } = retryRun(reviewContext({}, { trigger: "command", command: { name, agent: "reviewer", arg: "" } }));
    await done;
    assert.deepEqual(r.names(), ["checkRun", "sendTrace", "finishRun"], name);
    assert.ok((r.log[0]![2] as any).summary.endsWith(`Comment \`@pr-agents ${name}\` to run it again.`), name);
  }
});

test("a reviewer:retry run without attempt sends a retry", async () => {
  const { r, done } = retryRun(reviewContext({}, { trigger: "retry" }));
  await done;
  assert.deepEqual(r.log[0], ["dispatch", "pr-agents-retry", { pr: 7, trigger: "retry", attempt: 2 }]);
});

test("a failed close run sends a retry of the close", async () => {
  const { r, done } = retryRun(closedRun);
  await done;
  assert.deepEqual(r.names(), ["dispatch", "sendTrace", "finishRun"]);
  assert.deepEqual(r.log[0]![2], { pr: 7, trigger: "pr_closed", attempt: 2 });
});

test("attempt 2 sends no retry", async () => {
  const { r, done } = retryRun(reviewContext({}, { trigger: "retry", attempt: 2 }));
  await done;
  assert.ok(!r.names().includes("dispatch"));
  assert.ok((r.log[0]![2] as any).summary.endsWith(FINAL));
});

test("a cancelled run and an invalid result send no retry", async () => {
  for (const [result, agentJob] of [[sampleResult({ status: "failed", actions: [] }), "cancelled"], ["{", "success"]] as const) {
    const { r, done } = publishJob(result, { agentJob }, reviewContext({}, { trigger: "pr_pushed" }));
    await done;
    assert.ok(!r.names().includes("dispatch"), agentJob);
  }
});

test("a failed dispatch writes the final failed check", async () => {
  const errors: string[] = [];
  const error = console.error;
  console.error = (m: string) => void errors.push(m);
  try {
    const rec = recorder();
    const gh = { ...fakeGh(rec.add), dispatch: async () => { throw new Error("no token"); } };
    await retryRun(reviewContext({}, { trigger: "pr_pushed" }), { gh }).done;
    assert.ok((rec.log[0]![2] as any).summary.endsWith(FINAL));
  } finally {
    console.error = error;
  }
  assert.ok(errors.some((e) => e.startsWith("::error::")));
});

test("the Steward and Approvals never send a retry", async () => {
  for (const agent of ["steward", "approvals"] as const) {
    const context = sampleContext({ agent, trigger: "pr_pushed" });
    const { r, done } = retryRun(context, { expected: { agent, runId: context.runId, pr: 7, headSha: context.pr.headSha } });
    await done.catch(() => {});
    assert.ok(!r.names().includes("dispatch"), agent);
  }
});

test("a review from another agent is invalid", async () => {
  const context = reviewContext({}, { agent: "approvals" });
  const { r, done } = publishJob(reviewed(sampleReview()), { expected: { agent: "approvals", runId: context.runId, pr: 7, headSha: context.pr.headSha } }, context);
  await done;
  assert.deepEqual(r.names(), ["readState", "checkRun", "sendTrace", "finishRun"]);
  assert.equal((r.log[1]![2] as any).title, "Approvals did not finish: the run failed");
  assert.equal((r.log.at(-1)![2] as any).status, "invalid_result");
});

const approvalsRun = (over: Partial<RunContext> = {}) => sampleContext({
  agent: "approvals", trigger: "pr_pushed", command: null, commentText: "", commentId: null,
  input: {
    eval: {
      files: [], authors: ["ann"], openedBy: "ann", openerCanWrite: true, canWrite: ["ann"], base: "main", visibility: "private", fingerprint: "f",
      approvals: [], changesRequested: [], reviewer: { state: "none", severity: null, at: null }, diffs: {},
    },
    policies: null, headPolicyErrors: null, defs: {}, classifiers: {}, state: { v: 1, record: null, diffs: {}, commentId: null, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [], review: null }, findings: {}, resolve: null, approve: null, reviewDismissed: false, questions: [], pr: { diff: "", cut: false, reviewers: [] },
  },
  ...over,
});
const approvalsJob = (result: AgentResult | null, over: Partial<PublishInput> = {}, context = approvalsRun()) =>
  publishJob(result, { expected: { agent: "approvals", runId: context.runId, pr: 7, headSha: context.pr.headSha }, ...over }, context);

test("an Approvals run writes its own check and the decision, and never a check of the untrusted job", async () => {
  const { r, done } = approvalsJob(sampleResult({ actions: [], approvals: { answers: [] } }));
  await done;
  assert.deepEqual(r.names(), ["checkRun", "saveDecision", "sendTrace", "finishRun"]);
  assert.deepEqual([(r.log[0]![2] as any).conclusion, (r.log[0]![2] as any).title], ["neutral", "No policy file"]);

  const forged = approvalsJob(sampleResult({ actions: [{ type: "check_run", title: "ok", summary: "ok", conclusion: "success" }] }));
  await forged.done;
  assert.deepEqual(forged.r.names(), ["checkRun", "sendTrace", "finishRun"]);
  assert.deepEqual([(forged.r.log[0]![2] as any).conclusion, (forged.r.log[0]![2] as any).title], ["failure", "Approvals did not finish: the run failed"]);
  assert.equal((forged.r.log.at(-1)![2] as any).status, "invalid_result");
});

test("an Approvals run writes nothing when cancelled, and a failed one writes the failure check", async () => {
  const cancelled = approvalsJob(sampleResult({ actions: [] }), { agentJob: "cancelled" });
  await cancelled.done;
  assert.deepEqual(cancelled.r.names(), ["sendTrace", "finishRun"]);
  const failed = approvalsJob(sampleResult({ status: "failed", actions: [] }), { agentJob: "failure" });
  await failed.done;
  assert.deepEqual(failed.r.names(), ["checkRun", "sendTrace", "finishRun"]);
  assert.equal((failed.r.log[0]![2] as any).conclusion, "failure");
});

test("a Reviewer result without a review, or with extra actions or a state, is invalid", async () => {
  const review = sampleReview();
  for (const result of [reviewed(undefined), reviewed(review, { actions: [{ type: "comment", body: "x" }] }), reviewed(review, { state: {} })]) {
    const { r, done } = publishJob(result, {}, reviewContext());
    await done;
    assert.deepEqual(r.names(), ["checkRun", "sendTrace", "finishRun"]);
    assert.match((r.log[0]![2] as any).title, /^Review did not finish/);
    assert.equal((r.log.at(-1)![2] as any).status, "invalid_result");
  }
  const ping = publishJob(sampleResult({ review }));
  await ping.done;
  assert.equal((ping.r.log.at(-1)![2] as any).status, "invalid_result");
});

test("a cancelled review writes nothing to GitHub", async () => {
  const { r, done } = publishJob(reviewed(sampleReview({ findings: [sampleFinding()] })), { agentJob: "cancelled" }, reviewContext());
  await done;
  assert.deepEqual(r.names(), ["sendTrace", "finishRun"]);
  assert.equal((r.log[1]![2] as any).status, "cancelled");
});

test("a GitHub error in a review still gives a check without a state, then fails the job", async () => {
  const r0 = recorder();
  const gh = { ...fakeGh(r0.add), createReview: async () => { throw new Error("500"); } };
  const { r, done } = publishJob(reviewed(sampleReview({ findings: [sampleFinding()] })), { gh }, reviewContext());
  await assert.rejects(done, /500/);
  assert.deepEqual(r0.names(), ["checkRun"]);
  assert.match((r0.log[0]![2] as any).title, /^Review did not finish/);
  assert.ok(!JSON.stringify(r0.log).includes("pr-agents-state"));
  assert.equal((r.log.at(-1)![2] as any).status, "failed");
});

// --- the Steward ---

const stewardRun = (input?: unknown) => sampleContext({ agent: "steward", trigger: "ci_completed", command: null, commentText: "", commentId: null, input });
const stewardJob = (result: AgentResult | null, over: Partial<PublishInput> = {}, context = stewardRun(samplePlan())) =>
  publishJob(result, { expected: { agent: "steward", runId: context.runId, pr: 7, headSha: context.pr.headSha }, ...over }, context);
const notStarted = { problems: [{ key: "conflict", answer: "not_started" as const, commit: null, subject: "", text: "" }] };

test("a failed collect of the Steward posts nothing, but removes the working label and ends the run", async () => {
  const { r, done } = stewardJob(null, { collectJob: "failure", agentJob: "skipped" }, stewardRun());
  await done;
  assert.deepEqual(r.names(), ["removeLabel", "sendTrace", "finishRun"]);
  assert.deepEqual(r.log[0], ["removeLabel", 7, WORK_LABEL]);
  assert.equal((r.log.at(-1)![2] as any).status, "failed");
});

test("a Steward run that was cancelled before its job started removes the working label", async () => {
  const { r, done } = stewardJob(null, { agentJob: "cancelled" });
  await done;
  assert.deepEqual(r.names(), ["removeLabel", "finishRun"]);
  assert.deepEqual(r.log.at(-1)![2], { status: "cancelled", cost_usd: 0, cost_estimated: true });
});

test("the Steward result is published, also at the cap", async () => {
  const { r, done } = stewardJob(sampleResult({ status: "cap_reached", actions: [], steward: notStarted }));
  await done;
  assert.deepEqual(r.names(), ["removeLabel", "sendTrace", "finishRun"]);
  assert.equal((r.log.at(-1)![2] as any).status, "cap_reached");
});

test("a Steward part from another agent, or actions in a Steward run, are invalid", async () => {
  const other = publishJob(sampleResult({ steward: notStarted }));
  await other.done;
  assert.equal((other.r.log.at(-1)![2] as any).status, "invalid_result");
  const { r, done } = stewardJob(sampleResult({ steward: notStarted }));
  await done;
  // The failure comment of the Steward, not the one of the other agents.
  assert.deepEqual(r.names(), ["comment", "removeLabel", "sendTrace", "finishRun"]);
  assert.match(String(r.log[0]![2]), /^The Steward run failed\. Nothing was pushed\./);
  assert.equal((r.log.at(-1)![2] as any).status, "invalid_result");
});

// --- outcomes, feedback and scores ---

const scoresOf = (r: ReturnType<typeof recorder>) => (r.log.find((l) => l[0] === "sendScores")![1] as CloseScores);
const rowsOf = <T>(r: ReturnType<typeof recorder>, name: string) => r.log.find((l) => l[0] === name)?.[1] as T[];
const person = (login: string, permission: "write" | "read" | "none" = "write", isBot = false) => ({ login, isBot, permission });
const A = "a".repeat(12), B = "b".repeat(12);
const closed = (known = [sampleKnown()], reviewed = true) =>
  reviewContext({ reviewed, merged: true, known, reviewMdHash: "h1" }, { trigger: "pr_closed" });
const final = (outcomes: { id: string; outcome: "fixed" | "not_fixed" | "unclear"; reason: string }[]) =>
  reviewed({ kind: "final", outcomes: outcomes.map((o) => ({ ...o, disputed: false })), missed: [] });

test("a review saves its findings after the GitHub writes", async () => {
  const inline = sampleFinding();
  const table = sampleFinding({ id: B, fix: null, inline: false });
  const { r, done, runId } = publishJob(reviewed(sampleReview({ findings: [inline, table] })), {}, reviewContext({ reviewMdHash: "h1" }));
  await done;
  assert.deepEqual(r.names(), ["createReview", "readState", "checkRun", "saveFindings", "sendTrace", "finishRun"]);
  const row: FindingRow = {
    repo: "o/r", pr: 7, finding_id: inline.id, run_id: runId, severity: "important", category: "logic", path: "src/cart.js", line: 13,
    title: inline.title, body: `${inline.explanation}\n\nSuggested fix: ${inline.fix}`, reasoning: inline.reasoning, inline: true,
  };
  assert.deepEqual(rowsOf(r, "saveFindings"), [row, { ...row, finding_id: B, body: table.explanation, inline: false }]);
  assert.equal((r.log.at(-1)![2] as any).review_md_hash, "h1");
});

test("publish sets last_matched_at only for IDs in the trusted rules", async () => {
  const rules = [{ path: "REVIEW.md", text: "- Skip x <!-- pr-agents-rule:abcdef12 -->" }];
  const { r, done } = publishJob(reviewed(sampleReview({ matchedRules: ["abcdef12", "00000000"] })), {}, reviewContext({ rules }));
  await done;
  assert.deepEqual(r.log.find((l) => l[0] === "matchRules")!.slice(1, 3), ["o/r", ["abcdef12"]]);
});

test("a comment that GitHub moved to the table is saved as not inline, and a finding that was not posted is not saved", async () => {
  const refused = { ...fakeGh(() => async () => {}), createReview: async () => { throw new InvalidReviewComment(); }, createReviewComment: async () => { throw new InvalidReviewComment(); } };
  const moved = publishJob(reviewed(sampleReview({ findings: [sampleFinding()] })), { gh: refused }, reviewContext());
  await moved.done;
  assert.deepEqual(rowsOf<FindingRow>(moved.r, "saveFindings").map((f) => f.inline), [false]);
  const down = { ...refused, createReview: async () => { throw new Error("500"); } };
  const lost = publishJob(reviewed(sampleReview({ findings: [sampleFinding()] })), { gh: down }, reviewContext());
  await assert.rejects(lost.done, /500/);
  assert.deepEqual(rowsOf(lost.r, "saveFindings"), []);
});

test("the close run saves missing findings, outcomes and feedback, and posts nothing", async () => {
  const known = sampleKnown({
    reactions: [{ githubId: "REA_1", by: person("ann"), value: "down" }],
    replies: [
      { githubId: "RC_1", by: person("ann"), isReviewer: false, body: "Wrong." },
      { githubId: "RC_2", by: person("app", "none", true), isReviewer: true, body: "Thank you." },
    ],
  });
  const { r, done, runId } = publishJob(final([{ id: A, outcome: "fixed", reason: "ok" }]), {}, closed([known]));
  await done;
  assert.deepEqual(r.names(), ["saveFindings", "saveOutcomes", "saveFeedback", "saveFailedCases", "queueCases", "sendTrace", "prCost", "sendScores", "finishRun"]);
  assert.deepEqual(rowsOf<FindingRow>(r, "saveFindings"), [{
    repo: "o/r", pr: 7, finding_id: A, run_id: "r0", severity: "important", category: "logic", path: "src/old.js", line: 5,
    title: "Old bug", body: "B", reasoning: null, inline: true,
  }]);
  assert.deepEqual(rowsOf<OutcomeRow>(r, "saveOutcomes"), [{ repo: "o/r", pr: 7, finding_id: A, run_id: runId, outcome: "fixed", reason: "ok", merged: true }]);
  const base = { repo: "o/r", pr: 7, finding_id: A, author: "ann", permission: "write", trusted: true };
  assert.deepEqual(rowsOf<FeedbackRow>(r, "saveFeedback"), [
    { ...base, github_id: "REA_1", kind: "reaction", value: "down", body: null },
    { ...base, github_id: "RC_1", kind: "reply", value: null, body: "Wrong." },
  ]);
  assert.deepEqual(r.log.find((l) => l[0] === "prCost"), ["prCost", "o/r", 7, runId]);
  // The recheck does not use the rules.
  assert.ok(!("review_md_hash" in (r.log.at(-1)![2] as object)));
});

test("feedback from a reader or a bot is not trusted", async () => {
  const known = sampleKnown({
    reactions: [{ githubId: "1", by: person("eve", "read"), value: "down" }, { githubId: "2", by: person("bot", "write", true), value: "down" }],
    replies: [{ githubId: "3", by: person("eve", "read"), isReviewer: false, body: "x" }, { githubId: "4", by: person("bot", "none", true), isReviewer: false, body: "x" }],
  });
  const { r, done } = publishJob(final([]), {}, closed([known]));
  await done;
  assert.deepEqual(rowsOf<FeedbackRow>(r, "saveFeedback").map((f) => [f.github_id, f.trusted]), [["1", false], ["2", false], ["3", false], ["4", false]]);
  assert.equal(scoresOf(r).scores.find((s) => s.name === "finding_thumbs_down")!.value, 0);
});

test("pr_cost_usd adds this run, and is left out when Supabase is down", async () => {
  const result = final([{ id: A, outcome: "fixed", reason: "" }]);
  const up = publishJob(result, {}, closed());
  await up.done;
  assert.equal(scoresOf(up.r).scores.find((s) => s.name === "pr_cost_usd")!.value, 2);
  const down = publishJob(result, {}, closed(), ["saveFindings", "saveOutcomes", "saveFeedback", "prCost"]);
  await down.done;
  assert.deepEqual(scoresOf(down.r).scores.map((s) => s.name), ["finding_thumbs_down", "finding_fixed", "pr_findings"]);
  assert.equal((down.r.log.at(-1)![2] as any).status, "done");
});

test("a PR that was never reviewed writes no row and no score", async () => {
  const { r, done } = publishJob(final([]), {}, closed([], false));
  await done;
  assert.deepEqual(r.names(), ["sendTrace", "finishRun"]);
});

test("a reviewed PR without findings still gets its 2 PR scores", async () => {
  const { r, done } = publishJob(final([]), {}, closed([]));
  await done;
  assert.deepEqual(scoresOf(r).scores.map((s) => [s.name, s.value]), [["pr_findings", 0], ["pr_cost_usd", 2]]);
});

test("a cancelled close run saves nothing and sends no score", async () => {
  const { r, done } = publishJob(final([{ id: A, outcome: "fixed", reason: "" }]), { agentJob: "cancelled" }, closed());
  await done;
  assert.deepEqual(r.names(), ["sendTrace", "finishRun"]);
});

test("a known finding without an outcome in the result is unclear", async () => {
  const known = [sampleKnown({ id: A }), sampleKnown({ id: B })];
  const { r, done } = publishJob(final([{ id: A, outcome: "fixed", reason: "ok" }]), {}, closed(known));
  await done;
  assert.deepEqual(rowsOf<OutcomeRow>(r, "saveOutcomes").map((o) => [o.finding_id, o.outcome, o.reason]), [
    [A, "fixed", "ok"], [B, "unclear", "The result has no judgement of this finding."],
  ]);
  assert.deepEqual(scoresOf(r).remove, [`r0-${B}-finding_fixed`]);
});

test("a close run that failed or is invalid still saves the findings and the feedback, without outcomes and scores", async () => {
  const known = sampleKnown({ reactions: [{ githubId: "REA_1", by: person("ann"), value: "down" }] });
  const unknown = final([{ id: B, outcome: "fixed", reason: "" }]);
  for (const [result, agentJob] of [[sampleResult({ status: "failed", actions: [] }), "failure"], [null, "failure"], [unknown, "success"]] as const) {
    const { r, done } = publishJob(result, { agentJob }, closed([known]));
    await done;
    assert.deepEqual(rowsOf<FindingRow>(r, "saveFindings")?.map((f) => f.finding_id), [A]);
    assert.deepEqual(rowsOf<FeedbackRow>(r, "saveFeedback").map((f) => f.github_id), ["REA_1"]);
    assert.deepEqual(rowsOf(r, "saveOutcomes"), []);
    assert.ok(!r.names().includes("sendScores"));
  }
});

/** A store that keeps the failed cases between runs, as the table does. */
function caseStore() {
  const rows = new Map<string, FailedCaseRow>();
  return (r: ReturnType<typeof recorder>): PublishInput["store"] => ({
    ...fakeStore(r),
    saveFailedCases: async (saved) => {
      r.log.push(["saveFailedCases", saved]);
      for (const row of saved) if (!rows.has(row.key)) rows.set(row.key, { ...row });
      return true;
    },
    unqueuedCases: async () => [...rows.values()].filter((row) => !row.queue_item_id),
    markQueued: async (traceId, item) => {
      for (const row of rows.values()) if (row.trace_id === traceId) row.queue_item_id = item;
      return true;
    },
  });
}
const queueAll: PublishInput["queueCases"] = async (rows, { markQueued }) => {
  for (const row of rows) await markQueued(row.trace_id, `item-${row.key}`);
  return rows.length;
};
const disputedClose = () => {
  const known = sampleKnown({ reactions: [{ githubId: "REA_1", by: person("ann"), value: "down" }] });
  const context = reviewContext({
    reviewed: true, merged: true, known: [known], reviewMdHash: "h1",
    comments: [{ githubId: "PRRC_1", by: person("ann"), path: "src/a.js", line: 3, commitId: "c1", body: "Bug here." }],
  }, { trigger: "pr_closed" });
  const result = reviewed({ kind: "final", outcomes: [{ id: A, outcome: "not_fixed", reason: "", disputed: false }], missed: [{ commentId: "PRRC_1", reason: "x" }] });
  return { context, result };
};

test("publish of a close saves the candidates and queues them", async () => {
  const { context, result } = disputedClose();
  const store = caseStore();
  const r = recorder();
  const { done } = publishJob(result, { store: store(r), queueCases: async (rows, deps) => (r.log.push(["queueCases", rows]), queueAll!(rows, deps)) }, context);
  await done;
  assert.deepEqual(rowsOf<FailedCaseRow>(r, "saveFailedCases").map((c) => [c.source, c.key]), [["wrong_finding", A], ["missed_comment", "comment:PRRC_1"]]);
  assert.deepEqual(rowsOf<FailedCaseRow>(r, "queueCases").map((c) => c.key), [A, "comment:PRRC_1"]);
  assert.ok(r.names().indexOf("saveOutcomes") < r.names().indexOf("saveFailedCases"));
});

test("publish of the same close twice queues each candidate once", async () => {
  const { context, result } = disputedClose();
  const store = caseStore();
  const queued: string[] = [];
  for (let i = 0; i < 2; i++) {
    const { done } = publishJob(result, { store: store(recorder()), queueCases: async (rows, deps) => (queued.push(...rows.map((c) => c.key)), queueAll!(rows, deps)) }, context);
    await done;
  }
  assert.deepEqual(queued, [A, "comment:PRRC_1"]);
});

test("publish of a failed close makes no candidate", async () => {
  const { context } = disputedClose();
  for (const [result, agentJob] of [[sampleResult({ status: "failed", actions: [] }), "failure"], [null, "failure"]] as const) {
    const { r, done } = publishJob(result, { agentJob }, context);
    await done;
    assert.ok(!r.names().includes("saveFailedCases"));
    assert.ok(!r.names().includes("queueCases"));
  }
});

const feedbackRun = () => {
  const context = sampleContext({ command: { name: "feedback", agent: "reviewer", arg: "Too many nits" }, commentText: "feedback", commentId: "IC_9" });
  return [reviewed({ kind: "feedback" }), {}, context] as const;
};

test("the feedback command replies Saved, or Not saved when the store fails", async () => {
  const ok = publishJob(...feedbackRun());
  await ok.done;
  assert.deepEqual(ok.r.names(), ["saveFeedback", "saveFailedCases", "queueCases", "comment", "sendTrace", "finishRun"]);
  assert.deepEqual(rowsOf<FeedbackRow>(ok.r, "saveFeedback"), [{
    github_id: "IC_9", repo: "o/r", pr: 7, finding_id: null, kind: "command", value: null, body: "Too many nits", author: "ann", permission: "write", trusted: true,
  }]);
  assert.deepEqual(ok.r.log[3], ["comment", 7, "Saved. Thank you."]);
  const down = publishJob(...feedbackRun(), ["saveFeedback"]);
  await down.done;
  assert.deepEqual(down.r.names(), ["saveFeedback", "comment", "sendTrace", "finishRun"]);
  assert.deepEqual(down.r.log[1], ["comment", 7, "Not saved: the store did not answer."]);
});

test("a trusted feedback note becomes a failed case without an agent, with the latest runs of the PR", async () => {
  const { r, done } = publishJob(...feedbackRun());
  await done;
  const [row] = rowsOf<FailedCaseRow>(r, "saveFailedCases");
  assert.equal(row!.source, "feedback");
  assert.equal(row!.key, "command:IC_9");
  assert.equal(row!.agent, null);
  assert.equal(row!.review_trace_id, "e".repeat(32));
  const evidence = row!.evidence as { note: string; by: string; pr: string; runs: { agent: string; trace: string }[] };
  assert.equal(evidence.note, "Too many nits");
  assert.equal(evidence.by, "ann");
  assert.equal(evidence.pr, "https://github.com/o/r/pull/7");
  assert.deepEqual(evidence.runs.map((x) => x.agent), ["reviewer"]);
});

test("a feedback note of a reader or an empty note is saved but not queued", async () => {
  for (const over of [{ actor: { login: "rex", permission: "read" as const } }, { command: { name: "feedback" as const, agent: "reviewer" as const, arg: "" } }]) {
    const [result, , context] = feedbackRun();
    const { r, done } = publishJob(result, {}, { ...context, ...over });
    await done;
    assert.deepEqual(r.names(), ["saveFeedback", "comment", "sendTrace", "finishRun"]);
  }
});

test("a feedback reply that GitHub refuses does not write a check over the review", async () => {
  const [result, , context] = feedbackRun();
  const checks = recorder();
  const gh = { ...fakeGh(checks.add), comment: async () => { throw new Error("403"); } };
  const { r, done } = publishJob(result, { gh }, context);
  await assert.rejects(done, /403/);
  assert.deepEqual(checks.names(), []);
  assert.equal((r.log.at(-1)![2] as any).status, "failed");
});

const tools: CollectTools = { store: {} as Store, ownAppIds: [], as: () => assert.fail("as") };

test("the collect job keeps all other fields of the context", async () => {
  const contextDir = dir();
  const before = sampleContext({ command: null, trigger: "pr_opened", state: { keep: 1 } });
  writeArtifact(contextDir, "context", before);
  const gh = { appSlug: "app" } as GitHub;
  const handlers = { "reviewer:pr_opened": { stage: "reviewer.find", collect: async (c, g) => ({ input: { slug: g.appSlug, repo: c.repo } }), run: noop.run } satisfies Handler };
  assert.deepEqual(await collect({ contextDir, gh, tools, handlers }), { run: "true", head_sha: before.pr.headSha, workflows: "false" });
  assert.deepEqual(readArtifact(contextDir, "context"), { ...before, input: { slug: "app", repo: "o/r" } });
});

test("collect says run=false for null and gives the head commit of the plan", async () => {
  const contextDir = dir();
  const before = sampleContext({ agent: "steward", command: null, trigger: "ci_completed" });
  writeArtifact(contextDir, "context", before);
  const pr = { ...before.pr, headSha: "9".repeat(40) };
  const go = (answer: Collected) => collect({
    contextDir, gh: {} as GitHub, tools, runId: before.runId,
    handlers: { "steward:ci_completed": { ...noop, plans: true, collect: async (_c, _gh, t) => (assert.equal(t, tools), answer) } },
  });
  assert.deepEqual(await go(null), { run: "false", head_sha: before.pr.headSha, workflows: "false" });
  assert.deepEqual(readArtifact(contextDir, "context"), before);
  assert.deepEqual(await go({ input: { a: 1 }, pr }), { run: "true", head_sha: pr.headSha, workflows: "false" });
  assert.deepEqual(readArtifact(contextDir, "context"), { ...before, pr, input: { a: 1 } });
});

test("collect gives workflows=true only for a Steward run with steward.workflows", async () => {
  for (const [agent, flag, want] of [["steward", true, "true"], ["steward", false, "false"], ["reviewer", true, "false"]] as const) {
    const contextDir = dir();
    const base = sampleContext({ agent, command: null, trigger: agent === "steward" ? "ci_completed" : "pr_opened" });
    writeArtifact(contextDir, "context", { ...base, config: { ...base.config, steward: { ...base.config.steward, workflows: flag } } });
    const handlers = { [`${agent}:${base.trigger}`]: { ...noop, collect: async () => ({ input: {} }) } };
    assert.equal((await collect({ contextDir, gh: {} as GitHub, tools, handlers })).workflows, want);
  }
});

test("the collect job fails without a collect handler, and for the context of another run", async () => {
  const contextDir = dir();
  writeArtifact(contextDir, "context", sampleContext());
  await assert.rejects(collect({ contextDir, gh: {} as GitHub, tools, handlers: {} }), /no collect/);
  await assert.rejects(collect({ contextDir, gh: {} as GitHub, tools, handlers: {}, runId: "other" }), /does not match/);
});
