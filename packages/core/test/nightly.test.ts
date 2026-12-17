import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeClosed } from "../src/nightly.ts";
import { JUDGE_EVENT } from "../src/route.ts";

const now = new Date("2026-12-17T02:23:00Z");

function setup(over: { unjudged?: number[] | null; closed?: number[]; cost?: number | null; failOn?: number } = {}) {
  const sent: [string, Record<string, unknown>][] = [];
  const asked: Date[] = [];
  const gh = {
    closedPrs: async (since: Date) => (asked.push(since), over.closed ?? [1, 2, 3, 4, 5, 6, 7]),
    dispatch: async (event: string, payload: Record<string, unknown>) => {
      if (payload.pr === over.failOn) throw new Error("boom");
      sent.push([event, payload]);
    },
  };
  const store = { unjudgedPrs: async () => (over.unjudged === undefined ? [1, 2, 3, 4, 5, 6, 7] : over.unjudged), monthCost: async () => (over.cost === undefined ? 1 : over.cost) };
  const run = () => judgeClosed({ repo: "o/r", gh, store, monthlyCapUsd: 40, now });
  return { run, sent, asked };
}

test("dispatches the newest 5 PRs that are closed and not judged", async () => {
  const s = setup();
  assert.deepEqual(await s.run(), [7, 6, 5, 4, 3]);
  assert.deepEqual(s.sent, [7, 6, 5, 4, 3].map((pr) => [JUDGE_EVENT, { pr }]));
  assert.equal(s.asked[0]!.toISOString(), "2026-11-17T02:23:00.000Z");
});

test("skips a PR that is not closed or was closed more than 30 days ago", async () => {
  const s = setup({ unjudged: [1, 2, 3], closed: [3] });
  assert.deepEqual(await s.run(), [3]);
});

test("no Supabase answer: no dispatch", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const s = setup({ unjudged: null });
  assert.deepEqual(await s.run(), []);
  assert.deepEqual(s.sent, []);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /^::warning::/);
});

test("the used budget stops the judge", async () => {
  const s = setup({ cost: 40 });
  assert.deepEqual(await s.run(), []);
  assert.deepEqual(s.sent, []);
});

test("a failed dispatch does not stop the others", async (t) => {
  const err = t.mock.method(console, "error", () => {});
  const s = setup({ failOn: 6 });
  assert.deepEqual(await s.run(), [7, 5, 4, 3]);
  assert.match(String(err.mock.calls[0]!.arguments[0]), /^::error::.*6/);
});

test("no unjudged PR: no GitHub call", async () => {
  const s = setup({ unjudged: [] });
  assert.deepEqual(await s.run(), []);
  assert.deepEqual(s.asked, []);
});
