import assert from "node:assert/strict";
import { test } from "node:test";
import { queueCases, QUEUE } from "../src/failed-cases.ts";
import type { FailedCaseRow } from "../src/store.ts";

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
