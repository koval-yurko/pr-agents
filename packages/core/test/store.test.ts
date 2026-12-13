import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { openStore, type RunStart } from "../src/store.ts";

async function fakeSupabase(t: TestContext, handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => handler(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const json = (res: ServerResponse, status: number, value: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

const run: RunStart = {
  id: "0b6f3c9e-5f0e-4b51-9a55-6d1f5c0a1b2c", repo: "o/r", pr: 7, agent: "reviewer", trigger: "command", head_sha: "a",
  agent_version: "c", model: "claude-haiku-5-5", level: null, review_md_hash: null, cap_usd: 3, trace_id: "d",
};

test("monthCost returns the sum from the database function", async (t) => {
  const url = await fakeSupabase(t, (req, body, res) => {
    assert.equal(req.url, "/rest/v1/rpc/month_cost");
    assert.deepEqual(JSON.parse(body), { p_repo: "o/r" });
    json(res, 200, 12.5);
  });
  assert.equal(await openStore(url, "key").monthCost("o/r"), 12.5);
});

test("startRun inserts the row and finishRun updates that row", async (t) => {
  const seen: unknown[] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    const { finished_at, ...value } = JSON.parse(body);
    seen.push([req.method, req.url, value, typeof finished_at]);
    res.writeHead(req.method === "POST" ? 201 : 204).end();
  });
  const store = openStore(url, "key");
  await store.startRun(run);
  const end = { status: "done", cost_usd: 0.1, cost_estimated: false } as const;
  await store.finishRun(run.id, end);
  assert.deepEqual(seen, [
    ["POST", "/rest/v1/runs", run, "undefined"],
    ["PATCH", `/rest/v1/runs?id=eq.${run.id}`, end, "string"],
  ]);
});

test("a Supabase error gives null and never throws", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "down" }));
  const store = openStore(url, "key");
  assert.equal(await store.monthCost("o/r"), null);
  await store.startRun(run);
  await store.finishRun(run.id, { status: "done", cost_usd: 0, cost_estimated: false });
});

test("a Supabase that does not answer gives null after the time limit", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, () => {});
  assert.equal(await openStore(url, "key", 50).monthCost("o/r"), null);
});

test("a wrong answer, an empty or a broken URL gives null", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, (_req, _body, res) => json(res, 200, "many"));
  assert.equal(await openStore(url, "key").monthCost("o/r"), null);
  for (const bad of ["", "not a url", "http://127.0.0.1:1"]) assert.equal(await openStore(bad, "").monthCost("o/r"), null);
});
