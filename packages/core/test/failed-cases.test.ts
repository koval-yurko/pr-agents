import assert from "node:assert/strict";
import { test } from "node:test";
import { closeCandidates, feedbackCase, type FinalOutcome, projectId, queueCases, QUEUE } from "../src/failed-cases.ts";
import type { Person, ReviewInput } from "../src/findings.ts";
import type { FailedCaseRow } from "../src/store.ts";
import { reviewContext, sampleKnown } from "./samples.ts";

const row = (n: number) => ({ repo: "o/r", pr: 1, source: "wrong_finding", key: `k${n}`, trace_id: String(n).repeat(32).slice(0, 32) }) as FailedCaseRow;
process.env.LANGFUSE_BASE_URL = "http://lf.test";
process.env.LANGFUSE_PUBLIC_KEY = "pk";
process.env.LANGFUSE_SECRET_KEY = "sk";

function fake(opts: { queues?: { id: string; name: string }[]; itemStatus?: number } = {}) {
  const posts: { url: string; body: any }[] = [];
  const fetch = (async (url: URL, init?: RequestInit) => {
    if (!init?.method) return Response.json({ data: opts.queues ?? [{ id: "q1", name: QUEUE }], meta: {} });
    posts.push({ url: url.pathname, body: JSON.parse(String(init.body)) });
    return opts.itemStatus ? new Response("no", { status: opts.itemStatus }) : Response.json({ id: `item${posts.length}` });
  }) as typeof globalThis.fetch;
  return { fetch, posts };
}

test("queueCases adds 1 queue item for each row and marks it", async () => {
  const { fetch, posts } = fake();
  const marked: string[][] = [];
  const n = await queueCases([row(1), row(2)], { fetch, sendCaseTrace: async () => true, markQueued: async (t, i) => (marked.push([t, i]), true) });
  assert.equal(n, 2);
  assert.equal(posts[0]!.url, "/api/public/annotation-queues/q1/items");
  assert.deepEqual(posts[0]!.body, { objectId: row(1).trace_id, objectType: "TRACE" });
  assert.deepEqual(marked, [[row(1).trace_id, "item1"], [row(2).trace_id, "item2"]]);
});

test("queueCases leaves a row without a queue item when the item call fails", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { fetch } = fake({ itemStatus: 500 });
  let marked = 0;
  const n = await queueCases([row(1)], { fetch, sendCaseTrace: async () => true, markQueued: async () => (marked++, true) });
  assert.equal(n, 0);
  assert.equal(marked, 0);
});

test("queueCases does nothing when the queue is missing", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { fetch, posts } = fake({ queues: [{ id: "x", name: "other" }] });
  let sent = 0;
  const n = await queueCases([row(1)], { fetch, sendCaseTrace: async () => (sent++, true), markQueued: async () => true });
  assert.equal(n, 0);
  assert.equal(sent + posts.length, 0);
});

// --- candidates of the close run ---

const ID = "a".repeat(12);
const writer: Person = { login: "ann", isBot: false, permission: "write" };
const reader: Person = { login: "eve", isBot: false, permission: "read" };
const bot: Person = { login: "bot", isBot: true, permission: "write" };
const outcome = (over: Partial<FinalOutcome> = {}): FinalOutcome => ({ id: ID, outcome: "not_fixed", reason: "r", disputed: false, ...over });
const closeOf = (input: Partial<ReviewInput>) => {
  const context = reviewContext({ reviewed: true, merged: true, ...input }, { trigger: "pr_closed" });
  return { context, input: context.input as ReviewInput };
};
const down = (by: Person) => sampleKnown({ reactions: [{ githubId: "R1", by, value: "down" }] });
const comment = (body = "This breaks the cart.") => ({ githubId: "PRRC_1", by: writer, path: "src/cart.js", line: 9, commitId: "c".repeat(40), body });

test("a writer thumbs down on a not_fixed finding makes a wrong-finding candidate", async () => {
  const { context, input } = closeOf({ known: [down(writer)] });
  const rows = await closeCandidates(context, input, [outcome()], []);
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], trace_id: "" }, {
    repo: "o/r", pr: 7, source: "wrong_finding", key: ID, agent: "reviewer", finding_id: ID, base_sha: "b".repeat(40), head_sha: "a".repeat(40),
    title: "T", expected: { bugs: [], notBugs: [{ path: "src/old.js", line: 5 }] }, evidence: { finding: "Old bug", replies: [] },
    review_trace_id: context.traceId, trace_id: "", queue_item_id: null,
  });
  assert.match(rows[0]!.trace_id, /^[0-9a-f]{32}$/);
});

test("a thumbs down by a bot or a reader makes no candidate", async () => {
  for (const by of [bot, reader]) {
    const { context, input } = closeOf({ known: [down(by)] });
    assert.deepEqual(await closeCandidates(context, input, [outcome()], []), []);
  }
});

test("disputed without a writer reply makes no candidate", async () => {
  const known = sampleKnown({ replies: [{ githubId: "C1", by: reader, isReviewer: false, body: "Not a bug." }] });
  const { context, input } = closeOf({ known: [known] });
  assert.deepEqual(await closeCandidates(context, input, [outcome({ disputed: true })], []), []);
  const withWriter = closeOf({ known: [sampleKnown({ replies: [{ githubId: "C2", by: writer, isReviewer: false, body: "Not a bug." }] })] });
  const rows = await closeCandidates(withWriter.context, withWriter.input, [outcome({ disputed: true })], []);
  assert.deepEqual(rows.map((r) => r.evidence), [{ finding: "Old bug", replies: ["Not a bug."] }]);
});

test("a fixed finding with a thumbs down makes no candidate", async () => {
  const { context, input } = closeOf({ known: [down(writer)] });
  assert.deepEqual(await closeCandidates(context, input, [outcome({ outcome: "fixed" })], []), []);
});

test("a missed comment makes a missed-bug candidate", async () => {
  const { context, input } = closeOf({ comments: [comment()] });
  const rows = await closeCandidates(context, input, [], [{ commentId: "PRRC_1", reason: "No finding covers it." }]);
  assert.deepEqual(rows.map(({ source, key, finding_id, head_sha, expected, evidence }) => ({ source, key, finding_id, head_sha, expected, evidence })), [{
    source: "missed_comment", key: "comment:PRRC_1", finding_id: null, head_sha: "c".repeat(40),
    expected: { bugs: [{ path: "src/cart.js", line: 9, description: "This breaks the cart." }], notBugs: [] },
    evidence: { comment: "This breaks the cart.", reason: "No finding covers it." },
  }]);
});

test("a missed ID that is not in the comments makes no candidate", async () => {
  const { context, input } = closeOf({ comments: [comment()] });
  assert.deepEqual(await closeCandidates(context, input, [], [{ commentId: "PRRC_9", reason: "x" }]), []);
});

test("the trace ID is the same for the same candidate", async () => {
  const { context, input } = closeOf({ known: [down(writer)], comments: [comment()] });
  const missed = [{ commentId: "PRRC_1", reason: "x" }];
  const first = await closeCandidates(context, input, [outcome()], missed);
  const second = await closeCandidates(context, input, [outcome()], missed);
  assert.equal(first.length, 2);
  assert.deepEqual(second.map((r) => r.trace_id), first.map((r) => r.trace_id));
  assert.notEqual(first[0]!.trace_id, first[1]!.trace_id);
});

test("a long comment is cut in the evidence", async () => {
  const long = "x".repeat(1500);
  const { context, input } = closeOf({ comments: [comment(long)] });
  const [row] = await closeCandidates({ ...context, pr: { ...context.pr, title: "t".repeat(300) } }, input, [], [{ commentId: "PRRC_1", reason: "x" }]);
  assert.equal((row!.evidence as any).comment.length, 1000);
  assert.equal((row!.expected as any).bugs[0].description.length, 300);
  assert.equal(row!.title.length, 200);
});

test("a feedback case links each run to its trace in the Langfuse project, or shows the trace ID without a project", async () => {
  const context = reviewContext({}, { command: { name: "feedback", agent: "reviewer", arg: "Too many nits" }, commentId: "IC_9" });
  const runs = [{ agent: "steward", trigger: "conflict", status: "done", head_sha: "h", trace_id: "t".repeat(32), started_at: "2026-12-27T00:00:00Z" }];
  const fetch = (async () => Response.json({ data: [{ id: "p1" }] })) as unknown as typeof globalThis.fetch;
  const row = await feedbackCase(context, "ann", runs, await projectId(fetch));
  assert.equal((row.evidence as any).runs[0].trace, `http://lf.test/project/p1/traces/${"t".repeat(32)}`);
  assert.equal(row.review_trace_id, null);
  const down = (async () => new Response("no", { status: 500 })) as unknown as typeof globalThis.fetch;
  const bare = await feedbackCase(context, "ann", runs, await projectId(down));
  assert.equal((bare.evidence as any).runs[0].trace, "t".repeat(32));
});
