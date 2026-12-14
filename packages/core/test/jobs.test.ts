import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AgentResult, readArtifact, type RunContext, writeArtifact } from "../src/artifacts.ts";
import { ConfigError } from "../src/config.ts";
import type { GitHub, PrData } from "../src/github.ts";
import type { Handler } from "../src/handlers.ts";
import { runAgent } from "../src/jobs/agent.ts";
import { collect } from "../src/jobs/collect.ts";
import { prepare, type PrepareInput } from "../src/jobs/prepare.ts";
import { publish, type PublishInput } from "../src/jobs/publish.ts";
import type { withOpenCode } from "../src/opencode.ts";
import type { Store } from "../src/store.ts";
import { reviewContext, sampleContext, sampleFinding, sampleResult, sampleReview } from "./samples.ts";

const dir = () => mkdtempSync(join(tmpdir(), "job-"));

/** Records each write in the order of the calls. */
function recorder() {
  const log: [string, ...unknown[]][] = [];
  const add = (name: string) => async (...args: unknown[]) => void log.push([name, ...args]);
  return { log, add, names: () => log.map((l) => l[0]) };
}
const prData = (over: Partial<PrData> = {}): PrData => ({
  number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "", author: { login: "ann", isBot: false },
  headSha: "h", baseSha: "b", baseRef: "main", merged: false, ...over,
});

function setup(over: Partial<PrepareInput> = {}, gh: Partial<GitHub> = {}, store: Partial<Store> = {}) {
  const r = recorder();
  const input: PrepareInput = {
    agent: "reviewer", eventName: "issue_comment", repo: "o/r", ownAppIds: [1, 2, 3], agentVersion: "v", configVariable: null,
    payload: {
      action: "created", sender: { login: "bob" }, issue: { number: 7, pull_request: {} },
      comment: { id: 5, body: "@pr-agents ping", user: { login: "bob", type: "User" } },
    },
    contextDir: dir(),
    gh: {
      pr: async () => prData(), prForSha: async () => 7, permission: async () => "write", defaultBranchFile: async () => null,
      readState: async () => ({ last: "x" }), react: r.add("react"), comment: r.add("comment"), checkRun: r.add("checkRun"), ...gh,
    },
    store: { monthCost: async () => 0, startRun: r.add("startRun"), finishRun: r.add("finishRun"), ...store },
    ...over,
  };
  return { r, input };
}
const commentEvent = (body: string) => ({
  action: "created", sender: { login: "bob" }, issue: { number: 7, pull_request: {} }, comment: { id: 5, body, user: { login: "bob", type: "User" } },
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
  const row = r.log[1]![1] as Record<string, unknown>;
  assert.deepEqual([row.id, row.trace_id, row.cap_usd, row.model, row.agent_version, row.head_sha], [out.run_id, context.traceId, 3, "claude-haiku-5-5", "v", "h"]);
});

test("an automatic run gets the state and no reaction", async () => {
  const { r, input } = setup({ ...pushEvent, handlers: { "reviewer:pr_pushed": noop } });
  assert.equal((await prepare(input)).run, "true");
  assert.deepEqual(r.names(), ["startRun"]);
  assert.deepEqual(readArtifact(input.contextDir, "context").state, { last: "x" });
});

test("prepare says if the run needs collect, and then does not read the state", async () => {
  const collecting: Handler = { ...noop, collect: async () => ({}) };
  const { input } = setup({ ...pushEvent, handlers: { "reviewer:pr_pushed": collecting } }, { readState: () => assert.fail("readState") });
  assert.equal((await prepare(input)).collect, "true");
  assert.equal(readArtifact(input.contextDir, "context").state, null);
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
  const writer = setup({ payload });
  assert.equal((await prepare(writer.input)).run, "false");
  assert.match(String(writer.r.log[0]![2]), /`@pr-agents review once` is not available yet/);
  const stranger = setup({ payload }, { permission: async () => "read" });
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

test("the budget notice of Approvals does not open the merge gate", async () => {
  const { r, input } = setup({ ...pushEvent, agent: "approvals", handlers: { "approvals:pr_pushed": noop } }, {}, { monthCost: async () => 40 });
  await prepare(input);
  assert.equal((r.log[0]![2] as any).conclusion, "action_required");
});

test("Steward has no check, so it comments about the budget only when a PR opens", async () => {
  const full = { monthCost: async () => 40 };
  const handlers = { "steward:pr_opened": noop, "steward:pr_pushed": noop };
  const opened = setup({ ...pushEvent, agent: "steward", handlers, payload: { ...pushEvent.payload, action: "opened" } }, {}, full);
  await prepare(opened.input);
  assert.deepEqual(opened.r.names(), ["comment"]);
  const pushed = setup({ ...pushEvent, agent: "steward", handlers }, {}, full);
  await prepare(pushed.input);
  assert.deepEqual(pushed.r.names(), []);
});

test("a config error stops prepare", async () => {
  const { input } = setup({}, { defaultBranchFile: async () => "capUsd: 1" });
  await assert.rejects(prepare(input), ConfigError);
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

test("agent gives the handler the folder of the PR checkout", async () => {
  let seen = "";
  await agentJob(async (_context, _oc, prDir) => { seen = prDir; return { actions: [] }; });
  assert.equal(seen, "/pr");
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
  const yaml = readFileSync(new URL("../../../.github/workflows/execute.yml", import.meta.url), "utf8");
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
});

function publishJob(result: AgentResult | string | null, over: Partial<PublishInput> = {}, context: RunContext = sampleContext()) {
  const r = recorder();
  const contextDir = dir(), resultDir = dir();
  writeArtifact(contextDir, "context", context);
  if (typeof result === "string") writeFileSync(join(resultDir, "result.json"), result);
  else if (result) writeArtifact(resultDir, "result", result);
  const input: PublishInput = {
    contextDir, resultDir, agentJob: "success", runUrl: "https://run",
    expected: { agent: "reviewer", runId: context.runId, pr: 7, headSha: context.pr.headSha },
    gh: fakeGh(r.add),
    store: { finishRun: r.add("finishRun") },
    sendTrace: r.add("sendTrace") as PublishInput["sendTrace"],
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
  assert.deepEqual(r.names(), ["createReview", "checkRun", "sendTrace", "finishRun"]);
  assert.equal((r.log.at(-1)![2] as any).status, "cap_reached");
});

test("a failed Reviewer review writes a neutral check, a failed close run writes nothing, a failed ping a comment", async () => {
  const failed = sampleResult({ status: "failed", actions: [] });
  for (const context of [reviewContext(), reviewContext({}, { trigger: "pr_opened" }), commandRun("review")]) {
    const { r, done } = publishJob(failed, { agentJob: "failure" }, context);
    await done;
    assert.deepEqual(r.names(), ["checkRun", "sendTrace", "finishRun"]);
    const check = r.log[0]![2] as any;
    assert.deepEqual([check.name, check.conclusion], ["PR Agents Review", "neutral"]);
    assert.match(check.title, /^Review did not finish/);
    assert.match(check.summary, /https:\/\/run/);
    assert.ok(!JSON.stringify(check).includes("<!--"));
  }
  for (const [context, names] of [[closedRun, []], [sampleContext(), ["comment"]], [commandRun("feedback"), ["comment"]]] as const) {
    const { r, done } = publishJob(failed, { agentJob: "failure" }, context);
    await done;
    assert.deepEqual(r.names(), [...names, "sendTrace", "finishRun"]);
  }
});

test("a review from another agent is invalid", async () => {
  const context = reviewContext({}, { agent: "approvals" });
  const { r, done } = publishJob(reviewed(sampleReview()), { expected: { agent: "approvals", runId: context.runId, pr: 7, headSha: context.pr.headSha } }, context);
  await done;
  assert.deepEqual(r.names(), ["comment", "sendTrace", "finishRun"]);
  assert.equal((r.log.at(-1)![2] as any).status, "invalid_result");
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

test("the collect job keeps all other fields of the context", async () => {
  const contextDir = dir();
  const before = sampleContext({ command: null, trigger: "pr_opened", state: { keep: 1 } });
  writeArtifact(contextDir, "context", before);
  const gh = { appSlug: "app" } as GitHub;
  const handlers = { "reviewer:pr_opened": { stage: "reviewer.find", collect: async (c, g) => ({ slug: g.appSlug, repo: c.repo }), run: noop.run } satisfies Handler };
  await collect({ contextDir, gh, handlers });
  assert.deepEqual(readArtifact(contextDir, "context"), { ...before, input: { slug: "app", repo: "o/r" } });
});

test("the collect job fails without a collect handler", async () => {
  const contextDir = dir();
  writeArtifact(contextDir, "context", sampleContext());
  await assert.rejects(collect({ contextDir, gh: {} as GitHub, handlers: {} }), /no collect/);
});
