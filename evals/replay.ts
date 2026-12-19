// Offline replay: runs the Reviewer (or the Steward, or the Approvals questions) in local mode on each eval case and writes the results as JSON.
// node evals/replay.ts --out <file> [--agent reviewer|steward|approvals] [--cases <file>] [--only <id,id>]. It reads only MODEL_API_KEY.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RunContext } from "../packages/core/src/artifacts.ts";
import type { Usage } from "../packages/core/src/opencode.ts";
import { reviewLocal } from "../packages/reviewer/src/local.ts";
import type { Case } from "./compare.ts";
import { loadApprovalsCases, replayApprovals, scoreApprovalsCase } from "./approvals.ts";
import { loadStewardCases, replaySteward, stewardPassed } from "./steward.ts";

/** `pr` is null for a planted case. */
export type EvalCase = Case & { repo: string; pr: number | null; notBugs: { path: string; line: number }[] | null };
export interface CaseResult {
  id: string; status: "complete" | "error"; error: string | null;
  findings: { path: string; line: number; severity: string; title: string }[];
  costUsd: number; traceId: string; usage: Usage; context: RunContext | null;
}

const run = promisify(execFile);
export const ATTEMPTS = 2;
export const noUsage =(): Usage => ({ costUsd: 0, estimated: false, sessions: [] });

/** Without `file`, the planted cases of cases.json. With `file`, the list that evals/cases.ts wrote. */
export function loadCases(file?: string): EvalCase[] {
  if (file) return JSON.parse(readFileSync(file, "utf8"));
  const cases: Case[] = JSON.parse(readFileSync(join(import.meta.dirname, "cases.json"), "utf8"));
  return cases.map((c) => ({ ...c, repo: "koval-yurko/pr-agents-sandbox", pr: null, notBugs: null }));
}

/** Runs `job` once more after a failure. The error of the second try is thrown. */
export async function twice<T>(job: () => Promise<T>): Promise<T> {
  try { return await job(); } catch { return job(); }
}

// No prompt, so a wrong URL or a private repo fails instead of waiting for a password.
const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" });

/** partial: no blobs until a command needs one. A clone of this clone without its remote cannot get them, so the Steward needs false. */
export async function cloneBare(url: string, dir: string, timeout = 10 * 60_000, partial = true): Promise<void> {
  const filter = partial ? ["--filter=blob:none"] : [];
  await run("git", ["clone", "--quiet", "--bare", ...filter, url, dir], { env: gitEnv(), maxBuffer: 64 * 1024 * 1024, timeout });
}

/**
 * Whether the replay can check out these commits: they must be reachable from the branches or the pull ref, which is what the
 * replay fetches. A commit that a force push removed is not. No token is used, so a private repo answers false.
 */
export async function caseReadable(repo: string, pr: number, shas: string[], url = `https://github.com/${repo}`): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "case-check-"));
  // No lazy fetch: a missing commit must count as missing, not be asked from the remote 1 by 1.
  const env = { ...gitEnv(), GIT_NO_LAZY_FETCH: "1" };
  try {
    await run("git", ["clone", "--quiet", "--bare", "--filter=tree:0", url, dir], { env, cwd: tmpdir(), timeout: 2 * 60_000 });
    await run("git", ["-C", dir, "fetch", "--quiet", "origin", `+refs/pull/${pr}/head:refs/pull/${pr}/head`], { env, timeout: 2 * 60_000 });
    for (const sha of shas) await run("git", ["-C", dir, "cat-file", "-e", `${sha}^{commit}`], { env, timeout: 30_000 });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 1 fetch for all PRs of a repo: the branch of a merged PR is often deleted, its pull ref stays. */
async function fetchPulls(dir: string, prs: number[]): Promise<void> {
  const refs = prs.map((n) => `+refs/pull/${n}/head:refs/pull/${n}/head`);
  await run("git", ["-C", dir, "fetch", "--quiet", "origin", ...refs], { env: gitEnv(), maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000 });
}

export async function replay(cases: EvalCase[], opts: {
  cacheDir: string; modelApiKey: string; parallel?: number; review?: typeof reviewLocal; cloneUrl?: (repo: string) => string;
}): Promise<CaseResult[]> {
  const review = opts.review ?? reviewLocal;
  const url = opts.cloneUrl ?? ((repo: string) => `https://github.com/${repo}`);
  const prs = new Map<string, number[]>();
  for (const c of cases) if (c.pr !== null) prs.set(c.repo, [...new Set([...(prs.get(c.repo) ?? []), c.pr])]);
  // The folder of the clone, and whether its pull refs are there. A failed fetch fails only the cases with a PR.
  const clones = new Map<string, Promise<{ dir: string; pullError: string | null }>>();
  const clone = (repo: string) => {
    let p = clones.get(repo);
    if (!p) {
      const dir = join(opts.cacheDir, repo.replaceAll("/", "__"));
      // A failed first try may leave a partial folder, so the second try starts in a fresh one.
      let n = 0;
      p = twice(async () => { const d = n++ ? `${dir}-retry` : dir; await cloneBare(url(repo), d); return d; }).then(async (d) => {
        const numbers = prs.get(repo);
        if (!numbers) return { dir: d, pullError: null };
        // The first line of the git error, so the case names why.
        return twice(() => fetchPulls(d, numbers)).then(() => ({ dir: d, pullError: null }),
          (e: { stderr?: string; message: string }) => ({ dir: d, pullError: (e.stderr || e.message).trim().split("\n")[0]! }));
      });
      clones.set(repo, p);
    }
    return p;
  };

  const one = async (c: EvalCase): Promise<CaseResult> => {
    let traceId = randomUUID();
    let costUsd = 0;
    let last: { usage: Usage; context: RunContext | null } = { usage: noUsage(), context: null };
    let error = "";
    let repoDir = "";
    try {
      const cloned = await clone(c.repo);
      repoDir = cloned.dir;
      if (c.pr !== null && cloned.pullError !== null) error = `cannot fetch pull/${c.pr}/head of ${c.repo}: ${cloned.pullError}`;
    } catch (e) { error = `cannot clone ${c.repo}: ${(e as Error).message}`; }
    if (!error) {
      for (let i = 0; i < ATTEMPTS; i++) {
        traceId = randomUUID();
        try {
          const r = await review({ repoDir, base: c.base, head: c.head, title: c.title, repo: c.repo, modelApiKey: opts.modelApiKey, traceId });
          costUsd += r.usage.costUsd;
          last = { usage: r.usage, context: r.context };
          if (r.status !== "done") error = `the review ended with the status ${r.status}`;
          else if (r.review?.kind !== "review") error = "the review has no result";
          else if (r.review.incomplete !== null) error = `the review is incomplete (${r.review.incomplete})`;
          else {
            const findings = r.review.findings.map(({ path, line, severity, title }) => ({ path, line, severity, title }));
            return { id: c.id, status: "complete", error: null, findings, costUsd, traceId, ...last };
          }
        } catch (e) { error = (e as Error).message; last = { usage: noUsage(), context: null }; }
      }
    }
    return { id: c.id, status: "error", error, findings: [], costUsd, traceId, ...last };
  };

  // Up to `parallel` cases at a time, results in the order of the input.
  const results: CaseResult[] = new Array(cases.length);
  let next = 0;
  const worker = async () => { while (next < cases.length) { const i = next++; results[i] = await one(cases[i]!); } };
  await Promise.all(Array.from({ length: Math.min(opts.parallel ?? 3, cases.length) }, worker));
  return results;
}

export function selectCases(cases: EvalCase[], only?: string[]): EvalCase[] {
  return cases.filter((c) => !only || only.includes(c.id));
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

async function main(): Promise<number> {
  const key = process.env.MODEL_API_KEY;
  if (!key) { console.error("MODEL_API_KEY is not set"); return 2; }
  const out = arg("--out");
  const agent = arg("--agent") ?? "reviewer";
  if (!out || !["reviewer", "steward", "approvals"].includes(agent)) {
    console.error("usage: node evals/replay.ts --out <file> [--agent reviewer|steward|approvals] [--cases <file>] [--only <id,id>]");
    return 2;
  }
  const only = arg("--only")?.split(",");
  if (agent === "approvals") {
    const cases = loadApprovalsCases(arg("--cases"));
    const results = await replayApprovals(cases, { only, modelApiKey: key });
    writeFileSync(out, JSON.stringify(results, null, 2));
    for (const r of results) {
      const verdict = r.status === "error" ? "error" : scoreApprovalsCase(cases.find((c) => c.id === r.id)!, r).found ? "right" : "wrong";
      console.log(`${r.id}: ${verdict} (${r.answer ?? "no answer"}), $${r.costUsd.toFixed(4)}${r.error ? ` (${r.error})` : ""}`);
    }
    return 0;
  }
  if (agent === "steward") {
    const cases = loadStewardCases(arg("--cases")).filter((c) => !only || only.includes(c.id));
    const results = await replaySteward(cases, { cacheDir: mkdtempSync(join(tmpdir(), "pr-agents-replay-")), modelApiKey: key });
    writeFileSync(out, JSON.stringify(results, null, 2));
    results.forEach((r, i) => {
      const verdict = r.status === "error" ? "error" : stewardPassed(cases[i]!, r) ? "pass" : "fail";
      console.log(`${r.id}: ${verdict}, $${r.costUsd.toFixed(4)}${r.error ? ` (${r.error})` : ""}`);
    });
    return 0;
  }
  const cases = selectCases(loadCases(arg("--cases")), only);
  const results = await replay(cases, { cacheDir: mkdtempSync(join(tmpdir(), "pr-agents-replay-")), modelApiKey: key });
  writeFileSync(out, JSON.stringify(results, null, 2));
  for (const r of results) console.log(`${r.id}: ${r.status}, ${r.findings.length} findings, $${r.costUsd.toFixed(4)}${r.error ? ` (${r.error})` : ""}`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main().catch((e: Error) => { console.error(e.message); return 1; });
}
