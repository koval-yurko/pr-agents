import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createTraceId } from "@langfuse/tracing";
import type { SignalRow } from "../packages/core/src/steward.ts";
import type { FailedCaseRow } from "../packages/core/src/store.ts";
import type { EvalCaseRow } from "./cases.ts";
import { queueScores } from "./langfuse.ts";
import type { EvalCase } from "./replay.ts";
import { type FailedCase, stewardCandidates, sync, type SyncStore } from "./sync.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/queue-scores.json", import.meta.url), "utf8"));
const score = (traceId: string, value: string, at: string) => ({ ...fixture.data[0], subject: { kind: "trace", id: traceId }, value, timestamp: at });

/** Serves the pages of the score read in the shape of the fixture, and keeps the URLs. */
function serve(pages: unknown[][]): string[] {
  process.env.LANGFUSE_BASE_URL = "https://lf.example";
  const urls: string[] = [];
  globalThis.fetch = (async (input: URL) => {
    urls.push(input.href);
    const i = Number(input.searchParams.get("cursor") ?? 0);
    return Response.json({ data: pages[i], meta: { limit: 100, ...(i + 1 < pages.length ? { cursor: String(i + 1) } : {}) } });
  }) as typeof fetch;
  return urls;
}

const reviewerRow = (o: Partial<FailedCase> = {}): FailedCase => ({
  id: "1234abcd-0000-4000-8000-000000000001", status: "candidate", repo: "o/r", pr: 7, source: "wrong_finding", key: "f1", agent: "reviewer",
  finding_id: "f1", base_sha: "b".repeat(40), head_sha: "h".repeat(40), title: "feat: x",
  expected: { bugs: [{ path: "a.js", line: 3, description: "d" }], notBugs: [{ path: "a.js", line: 9 }] },
  evidence: {}, review_trace_id: null, trace_id: "t1", queue_item_id: "q1", ...o,
});

function fakes(rows: FailedCase[], signals: SignalRow[] = []) {
  const evalCases = new Map<string, Omit<EvalCaseRow, "created_at">>();
  const items: EvalCase[] = [];
  const archived: string[] = [];
  const queued: string[] = [];
  const store: SyncStore = {
    cases: async (ids) => rows.filter((r) => ids.includes(r.trace_id)),
    decide: async (traceId, status) => { rows.find((r) => r.trace_id === traceId)!.status = status; },
    saveEvalCase: async (row) => { evalCases.set(row.id, row); },
    removeEvalCase: async (id) => { for (const [k, v] of evalCases) if (v.failed_case_id === id) evalCases.delete(k); },
    unqueued: async (limit) => rows.filter((r) => !r.queue_item_id).slice(0, limit),
    markQueued: async (traceId, id) => { rows.find((r) => r.trace_id === traceId)!.queue_item_id = id; return true; },
    saveFailedCases: async (add) => {
      for (const r of add) {
        if (rows.some((x) => x.repo === r.repo && x.pr === r.pr && x.source === r.source && x.key === r.key)) continue;
        rows.push({ ...r, id: `${rows.length}`.padStart(8, "0") + "-new", status: "candidate" });
      }
    },
    badStewardFixes: async () => signals,
  };
  const deps = {
    store,
    langfuse: {
      queueId: async () => "queue-fixture",
      queueScores,
      upsertItems: async (_name: string, cases: EvalCase[]) => { items.push(...cases); },
      archiveItem: async (_name: string, id: string) => { archived.push(id); },
    },
    queueCases: async (add: FailedCaseRow[], d: { markQueued: SyncStore["markQueued"] }) => {
      for (const r of add) { queued.push(r.trace_id); await d.markQueued(r.trace_id, `item-${r.trace_id}`); }
      return add.length;
    },
  };
  return { rows, evalCases, items, archived, queued, deps };
}

test("queueScores reads all pages of the queue scores", async () => {
  const urls = serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z"), score("t2", "skip", "2026-12-17T01:00:00Z")], [score("t3", "rejected", "2026-12-16T00:00:00Z")]]);
  assert.deepEqual(await queueScores("queue-fixture"), [
    { traceId: "t1", value: "confirmed", at: "2026-12-17T02:00:00Z" },
    { traceId: "t3", value: "rejected", at: "2026-12-16T00:00:00Z" },
  ]);
  assert.equal(urls.length, 2);
  const first = new URL(urls[0]!);
  assert.equal(first.pathname, "/api/public/v3/scores");
  assert.equal(first.searchParams.get("queueId"), "queue-fixture");
  assert.equal(first.searchParams.get("name"), "failed_case");
  assert.equal(first.searchParams.get("fields"), "details,subject,annotation");
  assert.equal(new URL(urls[1]!).searchParams.get("cursor"), "1");
});

test("queueScores throws when the read fails", async () => {
  process.env.LANGFUSE_BASE_URL = "https://lf.example";
  globalThis.fetch = (async () => new Response("down", { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(queueScores("queue-fixture"), /HTTP 500/);
});

test("a confirmed score adds an eval case and a dataset item", async () => {
  serve([fixture.data.map((s: object) => ({ ...s, subject: { kind: "trace", id: "t1" } }))]);
  const f = fakes([reviewerRow()]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 1, rejected: 0 });
  assert.equal(f.rows[0]!.status, "confirmed");
  assert.deepEqual([...f.evalCases.values()], [{
    id: "fc-1234abcd", failed_case_id: "1234abcd-0000-4000-8000-000000000001", agent: "reviewer", repo: "o/r", pr: 7,
    base_sha: "b".repeat(40), head_sha: "h".repeat(40), title: "feat: x",
    bugs: [{ path: "a.js", line: 3, description: "d" }], not_bugs: [{ path: "a.js", line: 9 }],
  }]);
  assert.deepEqual(f.items, [{
    id: "fc-1234abcd", repo: "o/r", pr: 7, branch: "pull/7/head", base: "b".repeat(40), head: "h".repeat(40), title: "feat: x",
    bugs: [{ path: "a.js", line: 3, description: "d" }], notBugs: [{ path: "a.js", line: 9 }],
  }]);
});

test("a rejected score sets the row and adds nothing", async () => {
  serve([[score("t1", "rejected", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 0, rejected: 1 });
  assert.equal(f.rows[0]!.status, "rejected");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.items, []);
  assert.deepEqual(f.archived, []);
});

test("a second sync of the same scores changes nothing", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  await sync(f.deps);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 0, rejected: 0 });
  assert.equal(f.evalCases.size, 1);
  assert.equal(f.items.length, 1);
});

test("rejected after confirmed removes the eval case and archives the item", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  await sync(f.deps);
  // Newest first, as Langfuse sends them. The latest score decides.
  serve([[score("t1", "rejected", "2026-12-17T05:00:00Z"), score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 0, rejected: 1 });
  assert.equal(f.rows[0]!.status, "rejected");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.archived, ["fc-1234abcd"]);
});

test("a Steward fix is confirmed without an eval case of the Reviewer", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow({ agent: "steward", source: "steward_fix", base_sha: null, head_sha: null, expected: { commitSha: "c", kind: "reverted" } })]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 1, rejected: 0 });
  assert.equal(f.rows[0]!.status, "confirmed");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.items, []);
});

test("the sync queues a row that the close could not queue", async () => {
  serve([[]]);
  const f = fakes([reviewerRow({ queue_item_id: null }), reviewerRow({ trace_id: "t2" })]);
  assert.deepEqual(await sync(f.deps), { queued: 1, confirmed: 0, rejected: 0 });
  assert.deepEqual(f.queued, ["t1"]);
  assert.equal(f.rows[0]!.queue_item_id, "item-t1");
});

test("the sync fails when the queue is missing", async () => {
  serve([[]]);
  const f = fakes([]);
  await assert.rejects(sync({ ...f.deps, langfuse: { ...f.deps.langfuse, queueId: async () => null } }), /queue/);
});

const signal: SignalRow = { repo: "o/r", pr: 5, commit_sha: "abcdef0123456789abcdef0123456789abcdef01", kind: "reverted", at: "2026-12-16T10:00:00Z" };

test("stewardCandidates makes a row for each bad Steward fix", async () => {
  assert.deepEqual(await stewardCandidates([signal]), [{
    repo: "o/r", pr: 5, source: "steward_fix", key: `${signal.commit_sha}:reverted`, agent: "steward", finding_id: null, base_sha: null, head_sha: null,
    title: "Steward commit abcdef0: reverted", expected: { commitSha: signal.commit_sha, kind: "reverted" }, evidence: { at: signal.at },
    review_trace_id: null, trace_id: await createTraceId(`failed-case:o/r#5:steward_fix:${signal.commit_sha}:reverted`), queue_item_id: null,
  }]);
});

test("a reverted Steward commit becomes a candidate once", async () => {
  serve([[]]);
  const f = fakes([], [signal]);
  assert.equal((await sync(f.deps)).queued, 1);
  assert.equal((await sync(f.deps)).queued, 0);
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0]!.source, "steward_fix");
  assert.equal(f.rows[0]!.status, "candidate");
});
