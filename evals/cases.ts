// The cases of the replay: the planted cases and the confirmed Reviewer cases of eval_cases, in 1 file.
// node evals/cases.ts --out <file>. A trusted step runs it before the replay, with SUPABASE_URL and SUPABASE_SERVICE_KEY.
// Exit 1 when Supabase does not answer: the gate must fail, not run fewer cases.
import { writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import type { Case } from "./compare.ts";
import { type EvalCase, loadCases } from "./replay.ts";

/** A row of the table eval_cases. */
export interface EvalCaseRow {
  id: string; failed_case_id: string; agent: string; repo: string; pr: number; base_sha: string; head_sha: string; title: string;
  bugs: Case["bugs"]; not_bugs: { path: string; line: number }[]; created_at: string;
}

export function realCases(rows: EvalCaseRow[]): EvalCase[] {
  return rows.filter((r) => r.agent === "reviewer").map((r) => ({
    id: r.id, repo: r.repo, pr: r.pr, branch: `pull/${r.pr}/head`, base: r.base_sha, head: r.head_sha, title: r.title,
    bugs: r.bugs, notBugs: r.not_bugs,
  }));
}

async function readRows(url: string, key: string): Promise<EvalCaseRow[]> {
  const db = createClient<any>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error, status } = await db.from("eval_cases").select("*").eq("agent", "reviewer").order("created_at")
    .abortSignal(AbortSignal.timeout(10_000));
  // Without an answer (status 0) the text of the error can have the key in it.
  if (error) throw new Error(`could not read eval_cases: ${status ? error.message : "no answer. Check SUPABASE_URL and SUPABASE_SERVICE_KEY"}`);
  return data as EvalCaseRow[];
}

async function main(): Promise<number> {
  const i = process.argv.indexOf("--out");
  const out = i < 0 ? undefined : process.argv[i + 1];
  if (!out) { console.error("usage: node evals/cases.ts --out <file>"); return 2; }
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) { console.error("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set"); return 1; }
  const planted = loadCases();
  const real = realCases(await readRows(SUPABASE_URL, SUPABASE_SERVICE_KEY));
  writeFileSync(out, JSON.stringify([...planted, ...real], null, 2));
  console.log(`${planted.length} planted cases, ${real.length} confirmed cases`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main().catch((e: Error) => { console.error(e.message); return 1; });
}
