// The nightly sync of the failed cases: makes candidates from bad Steward fixes, queues the rows that are not in the
// Langfuse queue yet, and applies the scores that people set in the queue. Only a confirmed score makes an eval case.
// node evals/sync.ts. Reads SUPABASE_URL, SUPABASE_SERVICE_KEY and the LANGFUSE_* keys. Exit 1 after an error.
import { createClient } from "@supabase/supabase-js";
import { createTraceId } from "@langfuse/tracing";
import { queueCases, queueId } from "../packages/core/src/failed-cases.ts";
import type { SignalRow } from "../packages/core/src/steward.ts";
import type { FailedCaseRow } from "../packages/core/src/store.ts";
import { type EvalCaseRow, realCases } from "./cases.ts";
import { archiveItem, DATASET, queueScores, upsertItems } from "./langfuse.ts";

type Status = "candidate" | "confirmed" | "rejected";
export type FailedCase = FailedCaseRow & { id: string; status: Status };

/** Each method throws: a lost read or write must fail the sync, and the next sync does it again. */
export interface SyncStore {
  cases(traceIds: string[]): Promise<FailedCase[]>;
  /** Also sets decided_at. */
  decide(traceId: string, status: "confirmed" | "rejected"): Promise<void>;
  /** Does not change an existing row. */
  saveEvalCase(row: Omit<EvalCaseRow, "created_at">): Promise<void>;
  removeEvalCase(failedCaseId: string): Promise<void>;
  unqueued(limit: number): Promise<FailedCaseRow[]>;
  markQueued(traceId: string, queueItemId: string): Promise<boolean>;
  /** Does not change existing rows, so a signal makes 1 candidate. */
  saveFailedCases(rows: FailedCaseRow[]): Promise<void>;
  /** The reverted and still failing Steward commits of the last days. */
  badStewardFixes(sinceDays: number): Promise<SignalRow[]>;
}

export interface SyncDeps {
  store: SyncStore;
  langfuse: { queueId: () => Promise<string | null>; queueScores: typeof queueScores; upsertItems: typeof upsertItems; archiveItem: typeof archiveItem };
  queueCases: typeof queueCases;
}

export async function stewardCandidates(signals: SignalRow[]): Promise<FailedCaseRow[]> {
  return Promise.all(signals.map(async (s) => {
    const key = `${s.commit_sha}:${s.kind}`;
    return {
      repo: s.repo, pr: s.pr, source: "steward_fix" as const, key, agent: "steward" as const, finding_id: null, base_sha: null, head_sha: null,
      title: `Steward commit ${s.commit_sha.slice(0, 7)}: ${s.kind}`, expected: { commitSha: s.commit_sha, kind: s.kind }, evidence: { at: s.at },
      review_trace_id: null, trace_id: await createTraceId(`failed-case:${s.repo}#${s.pr}:steward_fix:${key}`), queue_item_id: null,
    };
  }));
}

export async function sync({ store, langfuse, queueCases }: SyncDeps): Promise<{ confirmed: number; rejected: number; queued: number }> {
  // 2 days, so 1 failed night loses no signal. The unique key keeps a second save out.
  await store.saveFailedCases(await stewardCandidates(await store.badStewardFixes(2)));
  const queued = await queueCases(await store.unqueued(50), { markQueued: store.markQueued });
  const id = await langfuse.queueId();
  if (!id) throw new Error("the Langfuse queue is missing or did not answer");
  // shortcut: reads all scores of the queue each night; read only new ones when the queue has thousands.
  const latest = new Map<string, { value: "confirmed" | "rejected"; at: string }>();
  for (const s of await langfuse.queueScores(id)) {
    const seen = latest.get(s.traceId);
    if (!seen || Date.parse(s.at) > Date.parse(seen.at)) latest.set(s.traceId, s);
  }
  let confirmed = 0, rejected = 0;
  for (const row of await store.cases([...latest.keys()])) {
    const { value } = latest.get(row.trace_id)!;
    if (row.status === value) continue;
    const caseId = `fc-${row.id.slice(0, 8)}`;
    // The row changes last, so a failure before it is done again by the next sync.
    if (value === "confirmed" && row.agent === "reviewer") {
      const expected = row.expected as { bugs: EvalCaseRow["bugs"]; notBugs: EvalCaseRow["not_bugs"] };
      const evalCase = {
        id: caseId, failed_case_id: row.id, agent: row.agent, repo: row.repo, pr: row.pr, base_sha: row.base_sha!, head_sha: row.head_sha!,
        title: row.title, bugs: expected.bugs, not_bugs: expected.notBugs,
      };
      await store.saveEvalCase(evalCase);
      await langfuse.upsertItems(DATASET, realCases([{ ...evalCase, created_at: "" }]));
    }
    if (value === "rejected" && row.status === "confirmed" && row.agent === "reviewer") {
      await store.removeEvalCase(row.id);
      await langfuse.archiveItem(DATASET, caseId);
    }
    await store.decide(row.trace_id, value);
    if (value === "confirmed") confirmed++; else rejected++;
  }
  return { confirmed, rejected, queued };
}

export function supabaseStore(url: string, key: string): SyncStore {
  const db = createClient<any>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const limit = () => AbortSignal.timeout(10_000);
  // Without an answer (status 0) the text of the error can have the key in it.
  const check = <T>(what: string, { data, error, status }: { data: T; error: { message: string } | null; status: number }): T => {
    if (error) throw new Error(`could not ${what}: ${status ? error.message : "no answer. Check SUPABASE_URL and SUPABASE_SERVICE_KEY"}`);
    return data;
  };
  return {
    async cases(traceIds) {
      const out: FailedCase[] = [];
      // 100 IDs for each read keep the URL short.
      for (let i = 0; i < traceIds.length; i += 100) {
        out.push(...check("read failed_cases", await db.from("failed_cases").select("*").in("trace_id", traceIds.slice(i, i + 100)).abortSignal(limit())) as FailedCase[]);
      }
      return out;
    },
    async decide(traceId, status) {
      check("update failed_cases", await db.from("failed_cases").update({ status, decided_at: new Date().toISOString() }).eq("trace_id", traceId).abortSignal(limit()));
    },
    async saveEvalCase(row) {
      // Do nothing on a conflict: the table has no update grant.
      check("write eval_cases", await db.from("eval_cases").upsert(row, { onConflict: "id", ignoreDuplicates: true }).abortSignal(limit()));
    },
    async removeEvalCase(failedCaseId) {
      check("delete eval_cases", await db.from("eval_cases").delete().eq("failed_case_id", failedCaseId).abortSignal(limit()));
    },
    async unqueued(n) {
      return check("read failed_cases", await db.from("failed_cases").select("*").is("queue_item_id", null).order("created_at").limit(n).abortSignal(limit())) as FailedCaseRow[];
    },
    async markQueued(traceId, queueItemId) {
      check("update failed_cases", await db.from("failed_cases").update({ queue_item_id: queueItemId }).eq("trace_id", traceId).abortSignal(limit()));
      return true;
    },
    async saveFailedCases(rows) {
      if (!rows.length) return;
      check("write failed_cases", await db.from("failed_cases").upsert(rows, { onConflict: "repo,pr,source,key", ignoreDuplicates: true }).abortSignal(limit()));
    },
    async badStewardFixes(sinceDays) {
      const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
      return check("read steward_signals", await db.from("steward_signals").select("repo,pr,commit_sha,kind,at").in("kind", ["reverted", "still_failing"])
        .gte("at", since).abortSignal(limit())) as SignalRow[];
    },
  };
}

async function main(): Promise<number> {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) { console.error("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set"); return 1; }
  const out = await sync({
    store: supabaseStore(SUPABASE_URL, SUPABASE_SERVICE_KEY), langfuse: { queueId: () => queueId(), queueScores, upsertItems, archiveItem }, queueCases,
  });
  console.log(`queued ${out.queued}, confirmed ${out.confirmed}, rejected ${out.rejected}`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main().catch((e: Error) => { console.error(e.message); return 1; });
}
