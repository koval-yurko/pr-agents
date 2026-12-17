import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createTraceId } from "@langfuse/tracing";
import type { KnownFinding } from "../src/findings.ts";
import { closeScores, type Score, sendScores } from "../src/scores.ts";
import { reviewContext, sampleKnown } from "./samples.ts";

const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(12)) as [string, string, string];
const close = (known: KnownFinding[], runId?: string) =>
  reviewContext({ reviewed: true, known }, { trigger: "pr_closed", ...(runId ? { runId, traceId: "e".repeat(32) } : {}) });
const down = (permission: "write" | "read") => ({ githubId: "1", by: { login: "x", isBot: false, permission }, value: "down" as const });

test("finding_fixed: 1, 0, and no score for unclear; finding_thumbs_down is 0 without a reaction", async () => {
  const known = [
    sampleKnown({ id: A, reactions: [down("write"), { ...down("write"), githubId: "2" }] }),
    sampleKnown({ id: B, reactions: [down("read"), { ...down("write"), value: "up" }] }),
    sampleKnown({ id: C }),
  ];
  const { scores } = await closeScores(close(known), [
    { id: A, outcome: "fixed", reason: "", disputed: false }, { id: B, outcome: "not_fixed", reason: "", disputed: false }, { id: C, outcome: "unclear", reason: "", disputed: false },
  ], 1.5);
  const values = (name: Score["name"]) => scores.filter((s) => s.name === name).map((s) => [s.value, s.dataType]);
  assert.deepEqual(values("finding_fixed"), [[1, "BOOLEAN"], [0, "BOOLEAN"]]);
  assert.deepEqual(values("finding_thumbs_down"), [[1, "BOOLEAN"], [0, "BOOLEAN"], [0, "BOOLEAN"]]);
  assert.deepEqual(values("pr_findings"), [[3, "NUMERIC"]]);
  assert.deepEqual(values("pr_cost_usd"), [[1.5, "NUMERIC"]]);
  for (const s of scores) assert.deepEqual(s.metadata, { repo: "o/r", model: "claude-sonnet-5-5" });
});

test("finding scores use the trace of the run that found them, PR scores the close run", async () => {
  const context = close([sampleKnown({ run: "r1" })]);
  const { scores } = await closeScores(context, [{ id: A, outcome: "fixed", reason: "", disputed: false }], 0);
  const found = await createTraceId("r1");
  assert.deepEqual(scores.map((s) => [s.name, s.traceId]), [
    ["finding_thumbs_down", found], ["finding_fixed", found], ["pr_findings", context.traceId], ["pr_cost_usd", context.traceId],
  ]);
});

test("a second close, also on a later day, replaces the scores of the first one", async () => {
  // Langfuse replaces a score only when the ID, the name and the day are the same.
  const keys = async (runId?: string) =>
    (await closeScores(close([sampleKnown({ id: A }), sampleKnown({ id: B })], runId), [{ id: A, outcome: "fixed", reason: "", disputed: false }], 1)).scores.map((s) => [s.id, s.name, s.timestamp]);
  const first = await keys();
  assert.deepEqual(first, await keys("1b6f3c9e-5f0e-4b51-9a55-6d1f5c0a1b2c"));
  assert.equal(new Set(first.map(([id]) => id)).size, 5);
  assert.deepEqual(new Set(first.map((k) => k[2])), new Set(["2026-12-01T10:00:00Z"]));
});

test("a close names the scores that it leaves out: fixed, then unclear, and a cost that is not known", async () => {
  const context = close([sampleKnown()]);
  const first = await closeScores(context, [{ id: A, outcome: "fixed", reason: "", disputed: false }], 1);
  assert.deepEqual(first.remove, []);
  const second = await closeScores(context, [{ id: A, outcome: "unclear", reason: "", disputed: false }], null);
  assert.deepEqual(second.scores.map((s) => s.name), ["finding_thumbs_down", "pr_findings"]);
  assert.deepEqual(second.remove, first.scores.filter((s) => ["finding_fixed", "pr_cost_usd"].includes(s.name)).map((s) => s.id));
});

const score: Score = {
  id: "i", traceId: "t", name: "pr_findings", value: 1, dataType: "NUMERIC", timestamp: "2026-12-01T10:00:00Z", metadata: { repo: "o/r", model: "m" },
};
function langfuse(t: TestContext) {
  const old = { ...process.env };
  Object.assign(process.env, { LANGFUSE_BASE_URL: "https://lf.test", LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" });
  t.after(() => { process.env = old; });
  return t.mock.method(console, "warn", () => {});
}

test("sendScores sends lists of at most 100 scores with basic auth", async (t) => {
  const warn = langfuse(t);
  const sizes: number[] = [];
  await sendScores({ scores: Array.from({ length: 150 }, () => score), remove: [] }, async (url, init) => {
    assert.equal(String(url), "https://lf.test/api/public/scores");
    assert.equal(init!.method, "POST");
    const headers = new Headers(init!.headers);
    assert.deepEqual([headers.get("authorization"), headers.get("content-type")], [`Basic ${btoa("pk:sk")}`, "application/json"]);
    const body = JSON.parse(String(init!.body));
    assert.deepEqual(body[0], score);
    sizes.push(body.length);
    return Response.json({ message: "Accepted" }, { status: 202 });
  });
  assert.deepEqual(sizes, [100, 50]);
  assert.equal(warn.mock.callCount(), 0);
});

test("sendScores does not throw on an error or a time-out", async (t) => {
  const warn = langfuse(t);
  const answers: (typeof globalThis.fetch)[] = [
    async () => { throw new DOMException("The operation timed out", "TimeoutError"); },
    async () => new Response("wrong key", { status: 401 }),
    // Langfuse refused a part of the list.
    async () => Response.json({ accepted: 0, rejected: 1, errors: [{ message: "bad" }] }, { status: 207 }),
  ];
  for (const answer of answers) await sendScores({ scores: [score], remove: [] }, answer);
  process.env.LANGFUSE_BASE_URL = "";
  await sendScores({ scores: [score], remove: [] }, async () => assert.fail("no URL"));
  assert.equal(warn.mock.callCount(), 4);
  assert.ok(!JSON.stringify(warn.mock.calls.map((c) => c.arguments)).includes("sk"));
});

test("sendScores removes scores: a 404 is silent, another error only warns", async (t) => {
  const warn = langfuse(t);
  const calls: string[] = [];
  const signals = new Set<unknown>();
  const answer = (status: number): typeof globalThis.fetch => async (url, init) => {
    calls.push(`${init!.method} ${url}`);
    signals.add(init!.signal);
    assert.equal(new Headers(init!.headers).get("authorization"), `Basic ${btoa("pk:sk")}`);
    return new Response(null, { status: init!.method === "POST" ? 202 : status });
  };
  const remove = ["o/r#7-pr_cost_usd", "r1-a-finding_fixed"];
  for (const status of [200, 404]) await sendScores({ scores: [score], remove }, answer(status));
  assert.deepEqual(calls.slice(0, 3), [
    "POST https://lf.test/api/public/scores",
    "DELETE https://lf.test/api/public/scores/o%2Fr%237-pr_cost_usd", "DELETE https://lf.test/api/public/scores/r1-a-finding_fixed",
  ]);
  // 1 time limit for each run, not for each call.
  assert.equal(signals.size, 2);
  assert.equal(warn.mock.callCount(), 0);
  await sendScores({ scores: [], remove: ["x"] }, answer(500));
  assert.equal(warn.mock.callCount(), 1);
});
