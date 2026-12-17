// The gate step: scores the replay results, compares them with the last master run, writes eval_runs and a Langfuse experiment run.
// node evals/gate.ts --results <file> [--rerun <file>] [--cases <file>] --event <push|pull_request|workflow_dispatch> --branch <name> --commit <sha>
// Reads SUPABASE_URL, SUPABASE_SERVICE_KEY and the LANGFUSE_* keys. Exit 1: the gate failed or the replay is broken.
import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { sendTrace } from "../packages/core/src/traces.ts";
import { DATASET, ensureDataset, runUrl, sendItemScores, upsertItems } from "./langfuse.ts";
import { type CaseResult, type EvalCase, loadCases } from "./replay.ts";
import { type CaseScore, gate, scoreCase, type Totals, totals } from "./score.ts";

export interface EvalRow {
  commit_sha: string; branch: string; event: string; cases: number; expected: number; found: number; matched: number;
  false_positives: number; recall: number | null; precision: number | null; cost_usd: number; results: CaseScore[]; status: "complete" | "error";
}
/** Both methods throw: without the baseline or the row, the gate must not pass. */
export interface GateStore { masterResults(): Promise<CaseScore[] | null>; saveRun(row: EvalRow): Promise<void> }
export interface GateLangfuse {
  ensureDataset: typeof ensureDataset; upsertItems: typeof upsertItems; sendTrace: typeof sendTrace; sendItemScores: typeof sendItemScores;
  runUrl: typeof runUrl;
}
export interface GateInput {
  results: CaseResult[]; rerun: CaseResult[] | null; event: string; branch: string; commit: string;
  cases: EvalCase[]; store: GateStore; langfuse: GateLangfuse;
}

const missing = (id: string): CaseResult => ({
  id, status: "error", error: "no result", findings: [], costUsd: 0, traceId: "", usage: { costUsd: 0, estimated: false, sessions: [] }, context: null,
});

export async function runGate(o: GateInput): Promise<{ exitCode: number; rerun: string[] | null; summary: string }> {
  const merged = new Map(o.results.map((r) => [r.id, r]));
  for (const r of o.rerun ?? []) merged.set(r.id, r);
  // No result of a known case: the replay itself is broken.
  const broken = !o.cases.some((c) => merged.has(c.id));
  const scores = o.cases.map((c) => scoreCase(c, merged.get(c.id) ?? missing(c.id)));
  const master = await o.store.masterResults();
  const verdict = gate(scores, master);
  const name = `${o.commit} ${o.event}`;
  const push = o.event === "push";
  let url = "";
  const text = (line: string) => summary(name, line, scores, master, url);

  if (!broken && !push && !verdict.pass && !o.rerun && verdict.worse.length) {
    return { exitCode: 0, rerun: verdict.worse, summary: text(`Worse: ${verdict.reason}. Running ${verdict.worse.join(", ")} once more.`) };
  }
  const t = totals(scores);
  await o.store.saveRun({
    commit_sha: o.commit, branch: o.branch, event: o.event, cases: t.cases, expected: t.expected, found: t.found, matched: t.matched,
    false_positives: t.falsePositives, recall: t.recall, precision: t.precision, cost_usd: t.costUsd, results: scores, status: broken ? "error" : t.status,
  });
  url = await sendExperiment(o, merged, scores, name);
  if (broken) return { exitCode: 1, rerun: null, summary: text("Failed: the results have no case of the cases list (evals/cases.json and eval_cases), so the replay is broken.") };
  // An error case never passes, also on a push: the row is not a baseline.
  if (push && t.status === "error") return { exitCode: 1, rerun: null, summary: text(`Not a baseline: ${verdict.reason}.`) };
  if (push) return { exitCode: 0, rerun: null, summary: text(`The new master baseline. ${verdict.pass ? "" : "Drop: "}${verdict.reason}.`) };
  return { exitCode: verdict.pass ? 0 : 1, rerun: null, summary: text(`${verdict.pass ? "Passed" : "Failed"}: ${verdict.reason}.`) };
}

/** 1 trace for each case that has a review, as 1 item of the experiment run, with its scores. Returns the link to the run, or "". */
async function sendExperiment(o: GateInput, merged: Map<string, CaseResult>, scores: CaseScore[], name: string): Promise<string> {
  const lf = o.langfuse;
  const datasetId = await lf.ensureDataset(DATASET);
  if (!datasetId) return "";
  await lf.upsertItems(DATASET, o.cases);
  const id = randomUUID();
  for (const c of o.cases) {
    const r = merged.get(c.id);
    if (!r?.context) continue;
    // The replay uses a UUID as trace ID; without the dashes it is a valid OpenTelemetry trace ID.
    const traceId = r.context.traceId.replaceAll("-", "");
    const rootId = await lf.sendTrace(
      { ...r.context, traceId },
      { schema: 1, status: r.status === "complete" ? "done" : "failed", actions: [], usage: r.usage },
      undefined,
      {
        id, name, datasetId, itemId: c.id, expectedOutput: { bugs: c.bugs, notBugs: c.notBugs },
        input: { repo: c.repo, base: c.base, head: c.head, title: c.title }, output: { status: r.status, error: r.error, findings: r.findings },
      },
    );
    const s = scores.find((x) => x.id === c.id)!;
    // An error case has no scores.
    if (!rootId || s.status === "error") continue;
    await lf.sendItemScores([["found", s.found], ["false_positives", s.falsePositives], ["cost_usd", s.costUsd]]
      .map(([n, value]) => ({ traceId, observationId: rootId, name: n as string, value: value as number })));
  }
  return lf.runUrl(datasetId, id);
}

const num = (n: number | null, digits = 2) => (n === null ? "-" : Number(n).toFixed(digits));
const line = (label: string, t: Totals) =>
  `| ${label} | ${t.cases} | ${t.found} / ${t.expected} | ${t.falsePositives} | ${num(t.recall)} | ${num(t.precision)} | $${num(t.costUsd)} |`;

function summary(name: string, verdict: string, scores: CaseScore[], master: CaseScore[] | null, url: string): string {
  const before = new Map((master ?? []).map((s) => [s.id, s]));
  const changed = scores.flatMap((s) => {
    const m = before.get(s.id);
    if (!m) return [`- ${s.id}: not in master (${s.status}, found ${s.found}, false positives ${s.falsePositives})`];
    if (m.found === s.found && m.falsePositives === s.falsePositives && m.status === s.status) return [];
    return [`- ${s.id}: found ${m.found} → ${s.found}, false positives ${m.falsePositives} → ${s.falsePositives}${s.status === "error" ? " (error)" : ""}`];
  });
  return [
    `### Eval ${name}`, "", verdict, "",
    "| Run | Cases | Found / expected | False positives | Recall | Precision | Cost |", "| --- | --- | --- | --- | --- | --- | --- |",
    line("This change", totals(scores)), master ? line("Master", totals(master)) : "| Master | no complete run | | | | | |", "",
    "**Changed cases**", "", ...(changed.length ? changed : ["None."]), "",
    `Langfuse experiment run ${url ? `[\`${name}\`](${url})` : `\`${name}\``} on the dataset \`${DATASET}\`.`, "",
  ].join("\n");
}

function supabaseStore(url: string, key: string): GateStore {
  const db = createClient<any>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  // Without an answer (status 0) the text of the error can have the key in it.
  const fail = (what: string, status: number, message: string) =>
    new Error(`could not ${what} eval_runs: ${status ? message : "no answer. Check SUPABASE_URL and SUPABASE_SERVICE_KEY"}`);
  return {
    async masterResults() {
      const { data, error, status } = await db.from("eval_runs").select("results").eq("branch", "master").eq("event", "push").eq("status", "complete")
        .order("created_at", { ascending: false }).limit(1).abortSignal(AbortSignal.timeout(10_000));
      if (error) throw fail("read", status, error.message);
      return (data[0]?.results as CaseScore[] | undefined) ?? null;
    },
    async saveRun(row) {
      const { error, status } = await db.from("eval_runs").insert(row).abortSignal(AbortSignal.timeout(10_000));
      if (error) throw fail("write", status, error.message);
    },
  };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

/** A missing or broken file gives no results, so the gate fails. */
function readResults(file: string): CaseResult[] {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(value)) return value as CaseResult[];
    console.error(`${file} is not a list`);
  } catch (e) { console.error(`cannot read ${file}: ${(e as Error).message}`); }
  return [];
}

async function main(): Promise<number> {
  const [results, rerun, casesFile, event, branch, commit] = ["--results", "--rerun", "--cases", "--event", "--branch", "--commit"].map(arg);
  if (!results || !event || !["push", "pull_request", "workflow_dispatch"].includes(event) || !branch || !commit) {
    console.error("usage: node evals/gate.ts --results <file> [--rerun <file>] [--cases <file>] --event <push|pull_request|workflow_dispatch> --branch <name> --commit <sha>");
    return 2;
  }
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY, GITHUB_STEP_SUMMARY, GITHUB_OUTPUT } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) { console.error("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set"); return 2; }
  const out = await runGate({
    results: readResults(results), rerun: rerun ? readResults(rerun) : null, event, branch, commit, cases: loadCases(casesFile),
    store: supabaseStore(SUPABASE_URL, SUPABASE_SERVICE_KEY), langfuse: { ensureDataset, upsertItems, sendTrace, sendItemScores, runUrl },
  });
  console.log(out.summary);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, out.summary);
  if (out.rerun && GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `rerun=${out.rerun.join(",")}\n`);
  return out.exitCode;
}

if (import.meta.main) {
  process.exitCode = await main().catch((e: Error) => { console.error(e.message); return 1; });
}
