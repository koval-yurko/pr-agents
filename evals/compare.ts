// Compares the posted findings of a PR with the expected bugs of a planted case: node evals/compare.ts <case id> <PR number>
// Exit code 0: as expected. 1: a missed bug, or a finding on a clean case. 2: no complete review of the case, or a failed read.
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

export interface Case { id: string; branch: string; title: string; base: string; head: string; bugs: { path: string; line: number; description: string }[] }

export interface Run { trigger: string; head_sha: string; status: string; started_at: string; finished_at: string | null }
export interface Check { completed_at: string; output: { text: string | null } }
interface Finding { path: string; line: number; severity: string; title: string }

const REPO = "koval-yurko/pr-agents-sandbox";
const MAX_DISTANCE = 3;
const TIMEOUT_MS = 10_000;

/** 1 finding covers at most 1 bug. */
function pair<F extends { path: string; line: number }>(bugs: Case["bugs"], findings: F[]) {
  // In the order of the lines, the first match never takes a finding that only a later bug can use.
  const others = findings.toSorted((a, b) => a.line - b.line);
  const pairs = bugs.toSorted((a, b) => a.line - b.line).map((bug) => {
    const match = others.findIndex((f) => f.path === bug.path && Math.abs(f.line - bug.line) <= MAX_DISTANCE);
    return { bug, finding: match < 0 ? undefined : others.splice(match, 1)[0] };
  });
  return { pairs, others };
}

export function compare(bugs: Case["bugs"], findings: { path: string; line: number }[]): { found: number; missed: Case["bugs"]; extra: number } {
  const { pairs, others } = pair(bugs, findings);
  const missed = pairs.filter((p) => !p.finding).map((p) => p.bug);
  return { found: bugs.length - missed.length, missed, extra: others.length };
}

/** Why the rows of `findings` are not the result of 1 complete review of the case. null: they are. */
export function reviewProblem(planted: Case, runs: Run[], checks: Check[], findings: number): string | null {
  const reviews = runs.filter((r) => !["pr_closed", "command", "suggest"].includes(r.trigger));
  const [run] = reviews;
  if (!run) return "the PR has no review";
  if (reviews.length > 1) return `the PR has ${reviews.length} reviews, and the table keeps the findings of all of them. Open a new PR for a second review`;
  if (run.head_sha !== planted.head) return `the review is for commit ${run.head_sha}, not ${planted.head}`;
  if (run.status !== "done" || !run.finished_at) return `the review has the status ${run.status}`;

  // A check does not name its run or PR, but the run writes it between its start and its end.
  const from = Date.parse(run.started_at);
  const to = Date.parse(run.finished_at);
  const own = checks.filter((c) => Date.parse(c.completed_at) >= from && Date.parse(c.completed_at) <= to);
  if (own.length !== 1) return `the commit has ${own.length} checks from the time of the review, not 1`;
  const counts = /<!-- pr-agents-severity: (\{[^}]*\}) -->\s*$/.exec(own[0]!.output.text ?? "")?.[1];
  if (!counts) return "the review is not complete: its check has no severity line";
  const { important, nit, pre_existing } = JSON.parse(counts);
  const posted = important + nit + pre_existing;
  return posted === findings ? null : `the check counts ${posted} findings, but the table has ${findings}`;
}

async function read(pr: number, head: string): Promise<{ runs: Run[]; checks: Check[]; findings: Finding[] }> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY?.trim();
  const token = process.env.GITHUB_TOKEN?.trim();
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set");
  const db = createClient<any>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const rows = async (table: string, columns: string) => {
    const { data, error, status } = await db.from(table).select(columns).match({ repo: REPO, pr, ...(table === "runs" ? { agent: "reviewer" } : {}) })
      .retry(false).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
    // Without an answer (status 0) the text of the error can have the key in it.
    if (error) throw new Error(`could not read ${table}: ${status ? error.message : "no answer. Check SUPABASE_URL and SUPABASE_SERVICE_KEY"}`);
    return data as any[];
  };
  const readChecks = async (): Promise<Check[]> => {
    const query = new URLSearchParams({ check_name: "PR Agents Review", filter: "all", per_page: "100" });
    const response = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}/repos/${REPO}/commits/${head}/check-runs?${query}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(TIMEOUT_MS),
    // The text of this error can have the token in it.
    }).catch(() => { throw new Error("could not read the checks: no answer from GitHub. Check GITHUB_TOKEN"); });
    if (!response.ok) throw new Error(`could not read the checks: GitHub answered ${response.status}`);
    return (await response.json() as { check_runs: Check[] }).check_runs;
  };
  const [runs, checks, findings] = await Promise.all([
    rows("runs", "trigger,head_sha,status,started_at,finished_at"), readChecks(), rows("findings", "path,line,severity,title"),
  ]);
  return { runs, checks, findings };
}

async function main(id: string | undefined, pr: string | undefined): Promise<number> {
  const cases: Case[] = JSON.parse(readFileSync(new URL("cases.json", import.meta.url), "utf8"));
  const planted = cases.find((c) => c.id === id);
  if (!planted || !/^[1-9]\d*$/.test(pr ?? "")) {
    throw new Error(`Usage: node evals/compare.ts <case id> <PR number>\nCases: ${cases.map((c) => c.id).join(", ")}`);
  }
  const { runs, checks, findings } = await read(Number(pr), planted.head);
  const problem = reviewProblem(planted, runs, checks, findings.length);
  if (problem) throw new Error(`Cannot compare PR ${pr} with ${planted.id}: ${problem}`);

  const { pairs, others } = pair(planted.bugs, findings);
  const found = pairs.filter((p) => p.finding).length;
  const posted = (f: Finding) => `${f.path}:${f.line} ${f.severity}: ${f.title}`;
  console.log(`${planted.id}, PR ${pr}: ${found} of ${pairs.length} bugs found, ${others.length} other findings`);
  for (const { bug, finding } of pairs) {
    console.log(`Expected: ${bug.path}:${bug.line} ${bug.description}\n  ${finding ? `Posted: ${posted(finding)}` : "Missed"}`);
  }
  for (const f of others) console.log(`Other finding: ${posted(f)}`);
  return found < pairs.length || (!pairs.length && others.length) ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv[2], process.argv[3]).catch((e: Error) => {
    console.error(e.message);
    return 2;
  });
}
