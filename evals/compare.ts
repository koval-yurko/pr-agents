// Compares the posted findings of a PR with the expected bugs of a planted case: node evals/compare.ts <case id> <PR number>
// Exit code 0: as expected. 1: a missed bug, or a finding on a clean case. 2: the script could not compare.
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

export interface Case { id: string; branch: string; title: string; base: string; head: string; bugs: { path: string; line: number; description: string }[] }

const REPO = "koval-yurko/pr-agents-sandbox";
const MAX_DISTANCE = 3;

/** 1 finding covers at most 1 bug. */
export function compare(bugs: Case["bugs"], findings: { path: string; line: number }[]): { found: number; missed: Case["bugs"]; extra: number } {
  // In the order of the lines, the first match never takes a finding that only a later bug can use.
  const left = findings.toSorted((a, b) => a.line - b.line);
  const missed = bugs.toSorted((a, b) => a.line - b.line).filter((bug) => {
    const match = left.findIndex((f) => f.path === bug.path && Math.abs(f.line - bug.line) <= MAX_DISTANCE);
    if (match >= 0) left.splice(match, 1);
    return match < 0;
  });
  return { found: bugs.length - missed.length, missed, extra: left.length };
}

async function main(id: string | undefined, pr: string | undefined): Promise<number> {
  const cases: Case[] = JSON.parse(readFileSync(new URL("cases.json", import.meta.url), "utf8"));
  const planted = cases.find((c) => c.id === id);
  if (!planted || !/^[1-9]\d*$/.test(pr ?? "")) {
    throw new Error(`Usage: node evals/compare.ts <case id> <PR number>\nCases: ${cases.map((c) => c.id).join(", ")}`);
  }
  const { SUPABASE_URL: url, SUPABASE_SERVICE_KEY: key } = process.env;
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set");
  const { data, error } = await createClient<any>(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    .from("findings").select("path,line,severity,title").eq("repo", REPO).eq("pr", Number(pr)).abortSignal(AbortSignal.timeout(10_000));
  // The text of a network error can have the key in it.
  if (error) throw new Error(`Supabase did not return the findings: ${error.message.replaceAll(key, "***")}`);

  const { found, missed, extra } = compare(planted.bugs, data);
  console.log(`${planted.id}, PR ${pr}: ${found} of ${planted.bugs.length} bugs found, ${extra} other findings`);
  for (const bug of missed) console.log(`Missed: ${bug.path}:${bug.line} ${bug.description}`);
  for (const f of data) console.log(`Posted: ${f.path}:${f.line} ${f.severity}: ${f.title}`);
  return missed.length || (!planted.bugs.length && extra) ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv[2], process.argv[3]).catch((e: Error) => {
    console.error(e.message);
    return 2;
  });
}
