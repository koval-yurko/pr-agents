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
const score = (traceId: string, value: string, at: string, updatedAt = at) => ({ ...fixture.data[0], subject: { kind: "trace", id: traceId }, value, timestamp: at, updatedAt });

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

function fakes(rows: FailedCase[], signals: SignalRow[] = [], failDecides = 0) {
  const evalCases = new Map<string, Omit<EvalCaseRow, "created_at">>();
  const items: EvalCase[] = [];
  const archived: string[] = [];
  const queued: string[] = [];
  const steps: string[] = [];
  const pulls: string[] = [];
  const store: SyncStore = {
    cases: async (ids) => rows.filter((r) => ids.includes(r.trace_id)),
    decide: async (traceId, status) => {
      if (failDecides-- > 0) throw new Error("could not update failed_cases: down");
      rows.find((r) => r.trace_id === traceId)!.status = status;
      steps.push("decide");
    },
    saveEvalCase: async (row) => { if (!evalCases.has(row.id)) evalCases.set(row.id, row); },
    removeEvalCase: async (id) => {
      let n = 0;
      for (const [k, v] of evalCases) if (v.failed_case_id === id) { evalCases.delete(k); n++; }
      return n;
    },
    unqueued: async (limit) => rows.filter((r) => !r.queue_item_id).slice(0, limit),
    markQueued: async (traceId, id) => { rows.find((r) => r.trace_id === traceId)!.queue_item_id = id; return true; },
    saveFailedCases: async (add) => {
      for (const r of add) {
        if (rows.some((x) => x.repo === r.repo && x.pr === r.pr && x.source === r.source && x.key === r.key)) continue;
        rows.push({ ...r, id: `${rows.length}`.padStart(8, "0") + "-new", status: "candidate" });
      }
    },
    badStewardFixes: async () => (steps.push("steward"), signals),
    reviewerPrs: async () => [],
    learnInputs: async () => [],
    candidateRules: async () => [],
    addCandidateRule: async () => {},
    setSupport: async () => {},
  };
  const deps = {
    store,
    langfuse: {
      queueId: async () => "queue-fixture",
      queueScores,
      upsertItems: async (_name: string, cases: EvalCase[]) => { items.push(...cases); },
      archiveItem: async (_name: string, id: string) => { archived.push(id); },
    },
    missedFixes: async (_store: SyncStore) => { steps.push("fixes"); },
    canReadCase: async (repo: string, pr: number, shas: string[]) => (pulls.push(`${repo}#${pr} ${shas.join(" ")}`), true),
    queueCases: async (add: FailedCaseRow[], d: { markQueued: SyncStore["markQueued"] }) => {
      steps.push("queue");
      for (const r of add) { queued.push(r.trace_id); await d.markQueued(r.trace_id, `item-${r.trace_id}`); }
      return add.length;
    },
  };
  return { rows, evalCases, items, archived, queued, steps, pulls, deps };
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
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 1, rejected: 0, failed: 0 });
  assert.equal(f.rows[0]!.status, "confirmed");
  assert.deepEqual(f.pulls, [`o/r#7 ${"b".repeat(40)} ${"h".repeat(40)}`]);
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

test("a confirmed feedback note is decided but adds no eval case, because it has no expected bugs", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow({ source: "feedback", key: "command:IC_9", agent: null, finding_id: null, expected: {} })]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 1, rejected: 0, failed: 0 });
  assert.equal(f.rows[0]!.status, "confirmed");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.items, []);
});

test("a rejected score sets the row and adds nothing", async () => {
  serve([[score("t1", "rejected", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 0, rejected: 1, failed: 0 });
  assert.equal(f.rows[0]!.status, "rejected");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.items, []);
  assert.deepEqual(f.archived, []);
});

test("a second sync of the same scores changes nothing", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  await sync(f.deps);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 0, rejected: 0, failed: 0 });
  assert.equal(f.evalCases.size, 1);
  assert.equal(f.items.length, 1);
});

test("rejected after confirmed removes the eval case and archives the item", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  await sync(f.deps);
  // Newest first, as Langfuse sends them. The latest score decides.
  serve([[score("t1", "rejected", "2026-12-17T05:00:00Z"), score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 0, rejected: 1, failed: 0 });
  assert.equal(f.rows[0]!.status, "rejected");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.archived, ["fc-1234abcd"]);
});

test("a Steward fix is confirmed without an eval case of the Reviewer", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow({ agent: "steward", source: "steward_fix", base_sha: null, head_sha: null, expected: { commitSha: "c", kind: "reverted" } })]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 1, rejected: 0, failed: 0 });
  assert.equal(f.rows[0]!.status, "confirmed");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.items, []);
});

test("the sync queues a row that the close could not queue", async () => {
  serve([[]]);
  const f = fakes([reviewerRow({ queue_item_id: null }), reviewerRow({ trace_id: "t2" })]);
  assert.deepEqual(await sync(f.deps), { queued: 1, confirmed: 0, rejected: 0, failed: 0 });
  assert.deepEqual(f.queued, ["t1"]);
  assert.equal(f.rows[0]!.queue_item_id, "item-t1");
});

test("the sync queues the candidates of fix PRs in the same night", async () => {
  serve([[]]);
  const f = fakes([]);
  const deps = { ...f.deps, missedFixes: async (store: SyncStore) => store.saveFailedCases([{ ...reviewerRow({ trace_id: "t9", queue_item_id: null }), source: "missed_fix" }]) };
  assert.equal((await sync(deps)).queued, 1);
  assert.deepEqual(f.queued, ["t9"]);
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

test("queueScores takes the later of updatedAt and timestamp, because an edit can keep the timestamp", async () => {
  serve([[score("t1", "rejected", "2026-12-17T02:00:00Z", "2026-12-17T06:00:00Z")]]);
  assert.deepEqual(await queueScores("queue-fixture"), [{ traceId: "t1", value: "rejected", at: "2026-12-17T06:00:00Z" }]);
});

test("a failure before decide is done again by the next sync", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()], [], 1);
  await assert.rejects(sync(f.deps), /could not update/);
  assert.equal(f.rows[0]!.status, "candidate");
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 1, rejected: 0, failed: 0 });
  assert.equal(f.rows[0]!.status, "confirmed");
  assert.deepEqual([...f.evalCases.keys()], ["fc-1234abcd"]);
});

test("rejected after a confirm whose decide failed removes the eval case and archives the item", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()], [], 1);
  await assert.rejects(sync(f.deps), /could not update/);
  assert.equal(f.evalCases.size, 1);
  serve([[score("t1", "rejected", "2026-12-17T05:00:00Z"), score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 0, rejected: 1, failed: 0 });
  assert.equal(f.rows[0]!.status, "rejected");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.archived, ["fc-1234abcd"]);
});

test("a confirmed Reviewer row without SHAs is skipped with an error, and the others go on", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z"), score("t2", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow({ head_sha: null }), reviewerRow({ id: "5678abcd-0000-4000-8000-000000000002", trace_id: "t2", key: "f2" })]);
  const errors: string[] = [];
  const original = console.error;
  console.error = (m: string) => { errors.push(m); };
  try {
    assert.deepEqual(await sync(f.deps), { queued: 0, confirmed: 1, rejected: 0, failed: 1 });
  } finally { console.error = original; }
  assert.match(errors.join("\n"), /^::error::failed case 1234abcd-0000-4000-8000-000000000001 /);
  assert.deepEqual(f.rows.map((r) => r.status), ["candidate", "confirmed"]);
  assert.deepEqual([...f.evalCases.keys()], ["fc-5678abcd"]);
});

test("the sync applies the scores first, then makes the candidates, then queues", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  await sync(f.deps);
  assert.deepEqual(f.steps, ["decide", "steward", "fixes", "queue"]);
});

test("the scores are applied when the fix-PR step throws", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  await assert.rejects(sync({ ...f.deps, missedFixes: async () => { throw new Error("could not write failed_cases: down"); } }), /down/);
  assert.equal(f.rows[0]!.status, "confirmed");
  assert.deepEqual([...f.evalCases.keys()], ["fc-1234abcd"]);
});

test("a confirmed Reviewer row whose PR head cannot be read without a token stays a candidate", async () => {
  serve([[score("t1", "confirmed", "2026-12-17T02:00:00Z")]]);
  const f = fakes([reviewerRow()]);
  const errors: string[] = [];
  const original = console.error;
  console.error = (m: string) => { errors.push(m); };
  try {
    assert.deepEqual(await sync({ ...f.deps, canReadCase: async () => false }), { queued: 0, confirmed: 0, rejected: 0, failed: 1 });
  } finally { console.error = original; }
  assert.match(errors.join("\n"), /^::error::failed case 1234abcd-0000-4000-8000-000000000001 .*o\/r/);
  assert.equal(f.rows[0]!.status, "candidate");
  assert.equal(f.evalCases.size, 0);
  assert.deepEqual(f.items, []);
});
