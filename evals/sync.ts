// The nightly sync of the failed cases: applies the scores that people set in the Langfuse queue, makes candidates from bad
// Steward fixes and fix PRs, and queues the rows that are not in the queue yet. Only a confirmed score makes an eval case.
// node evals/sync.ts. Reads SUPABASE_URL, SUPABASE_SERVICE_KEY, the LANGFUSE_* keys and GITHUB_TOKEN (optional). Exit 1 after an error.
import { createClient } from "@supabase/supabase-js";
import { createTraceId } from "@langfuse/tracing";
import { queueCases, queueId } from "../packages/core/src/failed-cases.ts";
import type { SignalRow } from "../packages/core/src/steward.ts";
import type { CandidateRule, FailedCaseRow } from "../packages/core/src/store.ts";
import { type EvalCaseRow, realCases } from "./cases.ts";
import { missedFixes } from "./fixes.ts";
import { archiveItem, DATASET, queueScores, upsertItems } from "./langfuse.ts";
import { learnRules, withLiveAsk } from "./learn.ts";
import { caseReadable } from "./replay.ts";

type Status = "candidate" | "confirmed" | "rejected";
export type FailedCase = FailedCaseRow & { id: string; status: Status };

/** Each method throws: a lost read or write must fail the sync, and the next sync does it again. */
export interface SyncStore {
  cases(traceIds: string[]): Promise<FailedCase[]>;
  /** Also sets decided_at. */
  decide(traceId: string, status: "confirmed" | "rejected"): Promise<void>;
  /** Does not change an existing row. */
  saveEvalCase(row: Omit<EvalCaseRow, "created_at">): Promise<void>;
  /** Returns the number of removed rows. */
  removeEvalCase(failedCaseId: string): Promise<number>;
  unqueued(limit: number): Promise<FailedCaseRow[]>;
  markQueued(traceId: string, queueItemId: string): Promise<boolean>;
  /** Does not change existing rows, so a signal makes 1 candidate. */
  saveFailedCases(rows: FailedCaseRow[]): Promise<void>;
  /** The reverted and still failing Steward commits of the last days. */
  badStewardFixes(sinceDays: number): Promise<SignalRow[]>;
  /** The PRs with a Reviewer run in the last days, each once. */
  reviewerPrs(sinceDays: number): Promise<{ repo: string; pr: number }[]>;
  /** The oldest cases that can teach a rule and are in no support of any candidate rule. */
  learnInputs(limit: number): Promise<FailedCase[]>;
  candidateRules(repo: string): Promise<CandidateRule[]>;
  /** Status `collecting`. */
  addCandidateRule(row: Pick<CandidateRule, "repo" | "kind" | "text" | "support">): Promise<void>;
  setSupport(id: string, support: CandidateRule["support"]): Promise<void>;
}

export interface SyncDeps {
  store: SyncStore;
  langfuse: { queueId: () => Promise<string | null>; queueScores: typeof queueScores; upsertItems: typeof upsertItems; archiveItem: typeof archiveItem };
  queueCases: typeof queueCases;
  /** Saves the candidates of the fix PRs. */
  missedFixes: (store: SyncStore) => Promise<void>;
  /** Whether the replay can fetch the PR head without a token. */
  canReadCase: (repo: string, pr: number, shas: string[]) => Promise<boolean>;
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

export async function sync({ store, langfuse, queueCases, missedFixes, canReadCase }: SyncDeps): Promise<{ confirmed: number; rejected: number; queued: number; failed: number }> {
  // The scores go first, so a slow or failed fix-PR step does not hold them back.
  const id = await langfuse.queueId();
  if (!id) throw new Error("the Langfuse queue is missing or did not answer");
  // shortcut: reads all scores of the queue each night; read only new ones when the queue has thousands.
  const latest = new Map<string, { value: "confirmed" | "rejected"; at: string }>();
  for (const s of await langfuse.queueScores(id)) {
    const seen = latest.get(s.traceId);
    if (!seen || Date.parse(s.at) > Date.parse(seen.at)) latest.set(s.traceId, s);
  }
  let confirmed = 0, rejected = 0, failed = 0;
  for (const row of await store.cases([...latest.keys()])) {
    const { value } = latest.get(row.trace_id)!;
    if (row.status === value) continue;
    const caseId = `fc-${row.id.slice(0, 8)}`;
    // The row changes last, so a failure before it is done again by the next sync.
    if (value === "confirmed" && row.agent === "reviewer") {
      // The insert would fail on each night and stop all later confirmations.
      if (!row.base_sha || !row.head_sha) {
        console.error(`::error::failed case ${row.id} has no base or head SHA, so it cannot become an eval case`);
        failed++;
        continue;
      }
      // A private or deleted repo, or a commit that a force push removed, would turn the eval check red for every PR.
      // A later sync tries again; a person rejects the case when the commit is gone for good.
      if (!await canReadCase(row.repo, row.pr, [row.base_sha, row.head_sha])) {
        console.error(`::error::failed case ${row.id} cannot become an eval case: ${row.repo} pull/${row.pr} without a token does not reach base ${row.base_sha} and head ${row.head_sha}`);
        failed++;
        continue;
      }
      const expected = row.expected as { bugs: EvalCaseRow["bugs"]; notBugs: EvalCaseRow["not_bugs"] };
      const evalCase = {
        id: caseId, failed_case_id: row.id, agent: row.agent, repo: row.repo, pr: row.pr, base_sha: row.base_sha, head_sha: row.head_sha,
        title: row.title, bugs: expected.bugs, not_bugs: expected.notBugs,
      };
      await store.saveEvalCase(evalCase);
      await langfuse.upsertItems(DATASET, realCases([{ ...evalCase, created_at: "" }]));
    }
    // Also for a candidate: an earlier sync can have saved the eval case and then failed before decide.
    if (value === "rejected" && row.agent === "reviewer") {
      const removed = await store.removeEvalCase(row.id);
      if (row.status === "confirmed" || removed) await langfuse.archiveItem(DATASET, caseId);
    }
    await store.decide(row.trace_id, value);
    if (value === "confirmed") confirmed++; else rejected++;
  }
  // 2 days, so 1 failed night loses no signal. The unique key keeps a second save out.
  await store.saveFailedCases(await stewardCandidates(await store.badStewardFixes(2)));
  await missedFixes(store);
  const queued = await queueCases(await store.unqueued(50), { markQueued: store.markQueued });
  return { confirmed, rejected, queued, failed };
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
      return (check("delete eval_cases", await db.from("eval_cases").delete().eq("failed_case_id", failedCaseId).select("id").abortSignal(limit())) as unknown[]).length;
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
    async reviewerPrs(sinceDays) {
      const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
      // shortcut: reads at most 1000 runs (the PostgREST limit); use a distinct view when the runs of 30 days pass that.
      const rows = check("read runs", await db.from("runs").select("repo,pr").eq("agent", "reviewer").gte("started_at", since)
        .abortSignal(limit())) as { repo: string; pr: number }[];
      return [...new Map(rows.map((r) => [`${r.repo}#${r.pr}`, { repo: r.repo, pr: r.pr }])).values()];
    },
    async learnInputs(n) {
      // shortcut: the read gets at most 1000 rows (PostgREST), and a case whose answer never validates is asked again each night and keeps 1 of the 20 places; use a SQL anti-join and an attempt count when that bites.
      const rows = check("read failed_cases", await db.from("failed_cases").select("*").in("source", ["wrong_finding", "missed_comment", "missed_fix"])
        .neq("status", "rejected").order("created_at").abortSignal(limit())) as FailedCase[];
      const used = new Set((check("read candidate_rules", await db.from("candidate_rules").select("support").abortSignal(limit())) as Pick<CandidateRule, "support">[])
        .flatMap((r) => r.support.map((s) => s.failedCaseId)));
      const ok = (r: FailedCase) => r.source === "wrong_finding" ? ((r.evidence as { replies?: unknown[] }).replies?.length ?? 0) > 0 : r.status === "confirmed";
      return rows.filter((r) => !used.has(r.id) && ok(r)).slice(0, n);
    },
    async candidateRules(repo) {
      return check("read candidate_rules", await db.from("candidate_rules").select("*").eq("repo", repo).order("created_at").abortSignal(limit())) as CandidateRule[];
    },
    async addCandidateRule(row) {
      check("write candidate_rules", await db.from("candidate_rules").insert({ ...row, status: "collecting" }).abortSignal(limit()));
    },
    async setSupport(id, support) {
      check("update candidate_rules", await db.from("candidate_rules").update({ support, updated_at: new Date().toISOString() }).eq("id", id).abortSignal(limit()));
    },
  };
}

async function main(): Promise<number> {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) { console.error("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set"); return 1; }
  const out = await sync({
    store: supabaseStore(SUPABASE_URL, SUPABASE_SERVICE_KEY), langfuse: { queueId: () => queueId(), queueScores, upsertItems, archiveItem }, queueCases,
    missedFixes: (store) => missedFixes(store, { token: process.env.GITHUB_TOKEN ?? "" }), canReadCase: (repo, pr, shas) => caseReadable(repo, pr, shas),
  });
  console.log(`queued ${out.queued}, confirmed ${out.confirmed}, rejected ${out.rejected}`);
  const key = process.env.MODEL_API_KEY;
  if (!key) console.log("The candidate step needs MODEL_API_KEY");
  else {
    // A failed candidate step must not hide the result of the sync.
    try {
      const store = supabaseStore(SUPABASE_URL, SUPABASE_SERVICE_KEY);
      const learned = await withLiveAsk(key, (ask) => learnRules({ store, ask }));
      console.log(`learned: added ${learned.added}, supported ${learned.supported}`);
    } catch (e) { console.error(`::warning::The candidate step failed: ${(e as Error).message}`); }
  }
  return out.failed ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await main().catch((e: Error) => { console.error(e.message); return 1; });
}
