import { createClient } from "@supabase/supabase-js";
import type { Permission, RunContext, Trigger } from "./artifacts.ts";
import type { Stage } from "./config.ts";
import type { Category, Severity } from "./findings.ts";
import type { AttemptRow, SignalRow, Watch } from "./steward.ts";
import type { AgentName } from "./types.ts";
import type { ClassifierResult } from "../../approvals/src/evaluate.ts";
import type { Finding } from "../../approvals/src/findings.ts";

export interface RunStart {
  id: string;
  repo: string;
  pr: number;
  agent: AgentName;
  trigger: Trigger;
  head_sha: string;
  agent_version: string;
  model: string;
  level: string | null;
  review_md_hash: string | null;
  cap_usd: number;
  trace_id: string;
}

/** The row of a run that starts now. */
export const runStart = (c: RunContext, stage: Stage): RunStart => ({
  id: c.runId, repo: c.repo, pr: c.pr.number, agent: c.agent, trigger: c.trigger, head_sha: c.pr.headSha, agent_version: c.agentVersion,
  model: c.config.models[stage].model, level: c.agent === "reviewer" ? c.config.reviewer.level : null, review_md_hash: null, cap_usd: c.config.capsUsd[c.agent], trace_id: c.traceId,
});

export interface RunEnd {
  status: "done" | "cap_reached" | "failed" | "cancelled" | "invalid_result";
  cost_usd: number;
  /** true: the real cost is not known, so this is the full cap. */
  cost_estimated: boolean;
  /** Only for a run that used the rules. */
  review_md_hash?: string | null;
}

export interface FindingRow {
  repo: string;
  pr: number;
  finding_id: string;
  /** The run that found it. */
  run_id: string;
  severity: Severity;
  category: Category;
  path: string;
  line: number;
  title: string;
  body: string;
  /** null: the row comes from the thread, which does not show it. */
  reasoning: string | null;
  inline: boolean;
}

export interface OutcomeRow {
  repo: string;
  pr: number;
  finding_id: string;
  /** The close run. */
  run_id: string;
  outcome: "fixed" | "not_fixed" | "unclear";
  reason: string;
  merged: boolean;
}

export interface FeedbackRow {
  github_id: string;
  repo: string;
  pr: number;
  /** null: a command. */
  finding_id: string | null;
  kind: "reaction" | "reply" | "command";
  value: "up" | "down" | null;
  body: string | null;
  author: string;
  permission: Permission;
  trusted: boolean;
}

/** 1 completed Approvals evaluation. */
export interface DecisionRow {
  run_id: string;
  repo: string;
  pr: number;
  head_sha: string;
  mode: "enforce" | "observe";
  conclusion: string;
  title: string;
  /** The purposes of the rules that decided. */
  rules: string[];
  seats_asked: number;
  seats_filled: number;
  /** The result of reviewer/code_review that the evaluation read. */
  reviewer: string;
  /** The classifier results that the evaluation read, by call key; and by classifier ("<kind>/<name>") its findings without their texts. */
  classifiers: Record<string, ClassifierResult | { findings: Pick<Finding, "id" | "severity" | "open" | "closedBy">[] }>;
}

export interface LatestRun { agent: string; trigger: string; status: string; head_sha: string; trace_id: string; started_at: string }

/** A mistake that a trusted person showed. The database sets id, status and the times. */
export interface FailedCaseRow {
  repo: string;
  pr: number;
  source: "wrong_finding" | "missed_comment" | "missed_fix" | "steward_fix" | "feedback";
  /** Names the mistake inside the PR. */
  key: string;
  /** null: a `feedback` note, whose agent the person in the queue decides. */
  agent: "reviewer" | "steward" | null;
  finding_id: string | null;
  base_sha: string | null;
  head_sha: string | null;
  title: string;
  expected: unknown;
  evidence: unknown;
  review_trace_id: string | null;
  trace_id: string;
  /** null: not in the Langfuse queue yet. */
  queue_item_id: string | null;
}

export type CandidateStatus = "collecting" | "proposed" | "active" | "rejected" | "removing" | "removed";

/** A rule for the root REVIEW.md that waits for a person. */
export interface CandidateRule {
  id: string;
  repo: string;
  kind: "skip" | "always_check";
  text: string;
  support: { failedCaseId: string; pr: number; url: string }[];
  status: CandidateStatus;
  pr: number | null;
  active_at: string | null;
  last_matched_at: string | null;
  created_at: string;
}

/** The number of different PRs behind the rule. */
export const supportCount = (c: Pick<CandidateRule, "support">): number => new Set(c.support.map((s) => s.pr)).size;

export interface Store {
  /** Cost of the repo in this UTC month. null: Supabase did not answer. */
  monthCost(repo: string): Promise<number | null>;
  /** false: not saved. */
  startRun(run: RunStart): Promise<boolean>;
  finishRun(id: string, end: RunEnd): Promise<void>;
  /** Does not change existing rows. false, here and below: not saved. */
  saveFindings(rows: FindingRow[]): Promise<boolean>;
  /** Replaces the outcomes of an earlier close. */
  saveOutcomes(rows: OutcomeRow[]): Promise<boolean>;
  /** Replaces the rows with the same github_id. */
  saveFeedback(rows: FeedbackRow[]): Promise<boolean>;
  /** The newest run of each agent on the PR, without `exceptRun`. null: Supabase did not answer. */
  latestRuns(repo: string, pr: number, exceptRun: string): Promise<LatestRun[] | null>;
  /** Cost of all finished Reviewer runs of the PR without `exceptRun`. null: Supabase did not answer. */
  prCost(repo: string, pr: number, exceptRun: string): Promise<number | null>;
  /** "none": Supabase answered and has no row. null: Supabase did not answer. */
  watch(repo: string, pr: number): Promise<Watch | "none" | null>;
  /** Creates the row, or changes only the given fields. With `unlessStopped`, a row with the status `stopped` stays as it is. */
  saveWatch(repo: string, pr: number, change: Partial<Watch>, unlessStopped?: true): Promise<boolean>;
  /** The newest 1000 rows of each table, oldest first. */
  history(repo: string, pr: number): Promise<{ attempts: AttemptRow[]; signals: SignalRow[] } | null>;
  /** Replaces the rows with the same run and key. */
  saveAttempts(rows: AttemptRow[]): Promise<boolean>;
  /** Keeps existing rows, so `at` stays the first time. */
  saveSignals(rows: SignalRow[]): Promise<boolean>;
  /** Replaces the row of the same run. */
  saveDecision(row: DecisionRow): Promise<boolean>;
  /** Sets `reverted_at` on the newest decision of the PR with the conclusion `success`, once for the PR. false: no such row, the newest is already marked, or not saved, or not saved. */
  markReverted(repo: string, pr: number): Promise<boolean>;
  /** Sets `dismissed_at` on the decision of the run, only when it is null. false: no row, already set, or not saved. */
  markDismissed(runId: string, at: string): Promise<boolean>;
  /** Does not change existing rows, so a second close adds nothing. */
  saveFailedCases(rows: FailedCaseRow[]): Promise<boolean>;
  /** The rows of the PR that are not in the Langfuse queue yet. null: Supabase did not answer. */
  unqueuedCases(repo: string, pr: number): Promise<FailedCaseRow[] | null>;
  markQueued(traceId: string, queueItemId: string): Promise<boolean>;
  /** null: Supabase did not answer. */
  candidateRules(repo: string): Promise<CandidateRule[] | null>;
  /** Also sets `updated_at`. false: not saved. */
  updateCandidateRule(id: string, patch: Partial<Pick<CandidateRule, "status" | "pr" | "active_at" | "last_matched_at">>): Promise<boolean>;
  /** Sets `last_matched_at` of the active rows of the repo whose ID starts with one of the short IDs (the first 8 characters). false: not saved. */
  matchRules(repo: string, shortIds: string[], at: Date): Promise<boolean>;
  /** PRs with a Reviewer run in the last 90 days, and no close run that is done or started in the last 6 hours. null: Supabase did not answer. */
  unjudgedPrs(repo: string, now: Date): Promise<number[] | null>;
}

/** The default limit of PostgREST. Without an order, it could cut the newest rows. */
const HISTORY_ROWS = 1000;
const DAY_MS = 86_400_000;

/** No method throws: without Supabase the agents still run, and the caps per run and per key stay. */
export function openStore(url: string, key: string, timeoutMs = 5_000): Store {
  const call = async <T>(what: string, fn: (db: ReturnType<typeof createClient<any>>) => PromiseLike<{ data: T; error: unknown }>): Promise<T | null> => {
    try {
      const db = createClient<any>(url, key, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) }) },
      });
      const { data, error } = await fn(db);
      if (error) throw new Error(JSON.stringify(error));
      return data;
    } catch (e) {
      console.warn(`::warning::Supabase ${what} failed: ${(e as Error).message.slice(0, 300).replaceAll("\n", " ")}`);
      return null;
    }
  };
  const save = async (table: string, rows: object[], onConflict: string, ignoreDuplicates = false): Promise<boolean> => {
    if (!rows.length) return true;
    return await call(`save of ${table}`, async (db) => {
      const { error } = await db.from(table).upsert(rows.map(storable), { onConflict, ignoreDuplicates });
      return { data: true, error };
    }) ?? false;
  };
  return {
    async monthCost(repo) {
      const cost = await call<unknown>("budget check", (db) => db.rpc("month_cost", { p_repo: repo }));
      return typeof cost === "number" ? cost : null;
    },
    async startRun(run) {
      return await call("run start", async (db) => {
        const { error } = await db.from("runs").insert(run);
        return { data: true, error };
      }) ?? false;
    },
    async finishRun(id, end) {
      await call("run end", (db) => db.from("runs").update({ ...end, finished_at: new Date().toISOString() }).eq("id", id));
    },
    saveFindings: (rows) => save("findings", rows, "repo,pr,finding_id", true),
    saveOutcomes: (rows) => save("finding_outcomes", rows.map((r) => ({ ...r, judged_at: new Date().toISOString() })), "repo,pr,finding_id"),
    saveFeedback: (rows) => save("feedback_events", rows, "github_id"),
    async latestRuns(repo, pr, exceptRun) {
      const rows = await call<LatestRun[]>("latest runs", (db) => db.from("runs").select("agent,trigger,status,head_sha,trace_id,started_at")
        .eq("repo", repo).eq("pr", pr).neq("id", exceptRun).order("started_at", { ascending: false }).limit(100) as PromiseLike<{ data: LatestRun[]; error: unknown }>);
      return rows && [...new Map(rows.reverse().map((r) => [r.agent, r])).values()];
    },
    async prCost(repo, pr, exceptRun) {
      const rows = await call<{ cost_usd: number }[] | null>("cost of the PR", (db) => db.from("runs").select("cost_usd")
        .eq("repo", repo).eq("pr", pr).eq("agent", "reviewer").neq("id", exceptRun).not("cost_usd", "is", null));
      return rows && rows.reduce((sum, r) => sum + r.cost_usd, 0);
    },
    async watch(repo, pr) {
      const rows = await call<Watch[]>("watch read", (db) => db.from("steward_watches")
        .select("status,by_person,person_at,person_sha,fix_at,comment_id,instruction,instruction_id").eq("repo", repo).eq("pr", pr) as PromiseLike<{ data: Watch[]; error: unknown }>);
      return rows && (rows[0] ?? "none");
    },
    // A merge upsert writes only the given columns, so the other fields of an existing row stay.
    async saveWatch(repo, pr, change, unlessStopped) {
      if (!unlessStopped) return save("steward_watches", [{ repo, pr, ...change }], "repo,pr");
      // The database decides, so a stop that another job saved a moment ago cannot be overwritten.
      const inserted = await save("steward_watches", [{ repo, pr, ...change }], "repo,pr", true);
      return inserted && await call("watch update", async (db) => {
        const { error } = await db.from("steward_watches").update(storable(change)).eq("repo", repo).eq("pr", pr).neq("status", "stopped");
        return { data: true, error };
      }) === true;
    },
    async history(repo, pr) {
      const read = <T>(table: string, time: string) => call<T[]>(`${table} read`, (db) => db.from(table).select("*").eq("repo", repo).eq("pr", pr)
        .order(time, { ascending: false }).limit(HISTORY_ROWS) as PromiseLike<{ data: T[]; error: unknown }>);
      const [attempts, signals] = await Promise.all([read<AttemptRow>("steward_attempts", "created_at"), read<SignalRow>("steward_signals", "at")]);
      return attempts && signals && { attempts: attempts.reverse(), signals: signals.reverse() };
    },
    saveAttempts: (rows) => save("steward_attempts", rows, "repo,pr,run_id,key"),
    saveSignals: (rows) => save("steward_signals", rows, "repo,pr,commit_sha,kind", true),
    saveDecision: (row) => save("approvals_decisions", [row], "run_id"),
    saveFailedCases: (rows) => save("failed_cases", rows, "repo,pr,source,key", true),
    unqueuedCases: (repo, pr) => call<FailedCaseRow[]>("failed cases read", (db) => db.from("failed_cases").select("repo,pr,source,key,agent,finding_id,base_sha,head_sha,title,expected,evidence,review_trace_id,trace_id,queue_item_id")
      .is("queue_item_id", null).eq("repo", repo).eq("pr", pr) as PromiseLike<{ data: FailedCaseRow[]; error: unknown }>),
    candidateRules: (repo) => call<CandidateRule[]>("candidate rules read", (db) => db.from("candidate_rules").select("*").eq("repo", repo)
      .order("created_at", { ascending: true }) as PromiseLike<{ data: CandidateRule[]; error: unknown }>),
    async updateCandidateRule(id, patch) {
      return await call("candidate rule update", async (db) => {
        const { error } = await db.from("candidate_rules").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
        return { data: true, error };
      }) === true;
    },
    async matchRules(repo, shortIds, at) {
      if (!shortIds.length) return true;
      // A uuid column has no `like` in PostgREST, so the prefix is checked here.
      const rows = await call<{ id: string }[]>("candidate rules read", (db) => db.from("candidate_rules").select("id")
        .eq("repo", repo).eq("status", "active") as PromiseLike<{ data: { id: string }[]; error: unknown }>);
      if (!rows) return false;
      const ids = rows.map((r) => r.id).filter((id) => shortIds.some((s) => id.startsWith(s)));
      if (!ids.length) return true;
      return await call("candidate rules update", async (db) => {
        const { error } = await db.from("candidate_rules").update({ last_matched_at: at.toISOString() }).in("id", ids);
        return { data: true, error };
      }) === true;
    },
    async markQueued(traceId, queueItemId) {
      return await call("failed case update", async (db) => {
        const { error } = await db.from("failed_cases").update({ queue_item_id: queueItemId }).eq("trace_id", traceId);
        return { data: true, error };
      }) === true;
    },
    async unjudgedPrs(repo, now) {
      const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
      // Newest first, so a cut at the 1000 rows of PostgREST keeps the newest runs.
      const runs = await call<{ pr: number }[]>("review runs read", (db) => db.from("runs").select("pr").eq("repo", repo).eq("agent", "reviewer")
        .in("trigger", ["pr_opened", "pr_pushed", "command", "retry"]).gte("started_at", ago(90 * DAY_MS))
        .order("started_at", { ascending: false }).limit(HISTORY_ROWS) as PromiseLike<{ data: { pr: number }[]; error: unknown }>);
      if (!runs) return null;
      const candidates = [...new Set(runs.map((r) => r.pr))];
      if (!candidates.length) return [];
      const closes = await call<{ pr: number }[]>("close runs read", (db) => db.from("runs").select("pr").eq("repo", repo).eq("agent", "reviewer").eq("trigger", "pr_closed")
        .in("pr", candidates).or(`status.eq.done,started_at.gte.${ago(6 * 3_600_000)}`) as PromiseLike<{ data: { pr: number }[]; error: unknown }>);
      if (!closes) return null;
      const judged = new Set(closes.map((r) => r.pr));
      return candidates.filter((pr) => !judged.has(pr));
    },
    async markReverted(repo, pr) {
      const rows = await call<{ run_id: string; reverted_at: string | null }[]>("decision read", (db) => db.from("approvals_decisions").select("run_id,reverted_at")
        .eq("repo", repo).eq("pr", pr).eq("conclusion", "success").order("created_at", { ascending: false }).limit(1) as PromiseLike<{ data: { run_id: string; reverted_at: string | null }[]; error: unknown }>);
      // Only the newest success row counts, and once marked it stays as it is.
      if (!rows?.[0] || rows[0].reverted_at) return false;
      return await call("decision update", async (db) => {
        const { error } = await db.from("approvals_decisions").update({ reverted_at: new Date().toISOString() }).eq("run_id", rows[0]!.run_id);
        return { data: true, error };
      }) === true;
    },
    async markDismissed(runId, at) {
      const rows = await call<{ run_id: string }[]>("decision dismiss", (db) => db.from("approvals_decisions").update({ dismissed_at: at })
        .eq("run_id", runId).is("dismissed_at", null).select("run_id") as PromiseLike<{ data: { run_id: string }[]; error: unknown }>);
      return !!rows?.length;
    },
  };
}

/** Postgres refuses a zero character and half of a character pair, and 1 of them would lose all rows. */
const storable = (row: object) => Object.fromEntries(
  Object.entries(row).map(([k, v]) => [k, typeof v === "string" ? v.replaceAll("\0", "").toWellFormed() : v]));
