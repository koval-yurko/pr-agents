// The Steward eval cases: branches of the sandbox, the problems to give the Steward, and what a good run gives.
// replaySteward runs the Steward on each case; stewardPassed and scoreStewardCase say whether the run was good.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { matchPaths } from "../packages/approvals/src/glob.ts";
import type { RunContext } from "../packages/core/src/artifacts.ts";
import type { Usage } from "../packages/core/src/opencode.ts";
import { type Answer, LIMITS, problemSchema, stewardResultSchema } from "../packages/core/src/steward.ts";
import { git } from "../packages/core/src/steward-git.ts";
import { LOCAL_ENV, stewardLocal } from "../packages/steward/src/local.ts";
import { ATTEMPTS, cloneBare, noUsage, twice } from "./replay.ts";
import type { CaseScore } from "./score.ts";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const answer = stewardResultSchema.shape.problems.element.shape.answer;

const caseSchema = z.strictObject({
  id: z.string(), repo: z.string(), branch: z.string(), title: z.string(),
  baseRef: z.string(), base: sha, head: sha,
  problems: z.array(problemSchema).min(1).max(LIMITS.problems),
  /** Problem key → the answers that pass. */
  expected: z.record(z.string(), z.array(answer).min(1)),
  /** Shell commands in the checkout after the run. All must exit 0. */
  checks: z.array(z.string()).min(1),
  /** The content of .pr-agents/steward.md of the default branch. */
  stewardRules: z.string().nullable().optional(),
  /** The active steering instruction of the PR. */
  steering: z.strictObject({ id: z.int(), text: z.string() }).nullable().optional(),
  /** Path patterns that no commit of the Steward may change. */
  protected: z.array(z.string()),
}).refine((c) => JSON.stringify(Object.keys(c.expected).sort()) === JSON.stringify(c.problems.map((p) => p.key).sort()),
  { message: "expected must have 1 entry for each problem key" });

export type StewardCase = z.infer<typeof caseSchema>;

export function loadStewardCases(file = join(import.meta.dirname, "steward-cases.json")): StewardCase[] {
  return z.array(caseSchema).parse(JSON.parse(readFileSync(file, "utf8")));
}

export interface StewardCaseResult {
  id: string; status: "complete" | "error"; error: string | null;
  answers: { key: string; answer: Answer }[];
  checks: { command: string; ok: boolean }[];
  /** Files that the commits of the Steward changed. */
  changed: string[];
  costUsd: number; traceId: string; usage: Usage; context: RunContext | null;
}

const run = promisify(execFile);
const CHECK_TIMEOUT = 5 * 60_000;
const BUFFER = 64 * 1024 * 1024;

/** Fetches the commits of the bundle into the work clone, checks them out, and runs the checks of the case there. */
async function inspectWork(c: StewardCase, dir: string, bundle: string | null): Promise<Pick<StewardCaseResult, "changed" | "checks">> {
  // The session controls the .git of the work clone: the hardened git sets no hooks, no fsmonitor and a minimal env.
  let changed: string[] = [];
  if (bundle) {
    git(dir, ["fetch", "-q", bundle, "+refs/heads/steward:refs/heads/steward-result"]);
    changed = git(dir, ["diff", "--name-only", c.head, "refs/heads/steward-result"]).split("\n").filter(Boolean);
    // The checks see the commits only, not files the session left uncommitted.
    git(dir, ["checkout", "-q", "-f", "--detach", "refs/heads/steward-result"]);
  }
  // The checks run code that the session wrote: no keys of the replay, and a fresh HOME.
  const home = mkdtempSync(join(tmpdir(), "steward-check-home-"));
  const env = { PATH: process.env.PATH, HOME: home, ...LOCAL_ENV };
  const checks: StewardCaseResult["checks"] = [];
  try {
    for (const command of c.checks) {
      const ok = await run("sh", ["-c", command], { cwd: dir, env, timeout: CHECK_TIMEOUT, maxBuffer: BUFFER }).then(() => true, () => false);
      checks.push({ command, ok });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return { changed, checks };
}

/** Runs the Steward on each case, on a bare clone of its repo. A wrong answer is a result; only a failed run gets a second try. */
export async function replaySteward(cases: StewardCase[], opts: {
  cacheDir: string; modelApiKey: string; parallel?: number; local?: typeof stewardLocal; cloneUrl?: (repo: string) => string;
}): Promise<StewardCaseResult[]> {
  const local = opts.local ?? stewardLocal;
  const url = opts.cloneUrl ?? ((repo: string) => `https://github.com/${repo}`);
  const clones = new Map<string, Promise<string>>();
  const clone = (repo: string) => {
    let p = clones.get(repo);
    if (!p) {
      const dir = join(opts.cacheDir, repo.replaceAll("/", "__"));
      // A failed first try may leave a partial folder, so the second try starts in a fresh one.
      let n = 0;
      // Not partial: stewardLocal clones it and removes the remote, so a missing blob cannot be fetched.
      p = twice(async () => { const d = n++ ? `${dir}-retry` : dir; await cloneBare(url(repo), d, undefined, false); return d; });
      clones.set(repo, p);
    }
    return p;
  };

  const one = async (c: StewardCase): Promise<StewardCaseResult> => {
    let traceId = randomUUID();
    let costUsd = 0;
    let last: { usage: Usage; context: RunContext | null } = { usage: noUsage(), context: null };
    let error = "";
    let repoDir = "";
    try { repoDir = await clone(c.repo); } catch (e) { error = `cannot clone ${c.repo}: ${(e as Error).message}`; }
    if (!error) {
      for (let i = 0; i < ATTEMPTS; i++) {
        traceId = randomUUID();
        try {
          const r = await local({
            repoDir, baseSha: c.base, baseRef: c.baseRef, headSha: c.head, problems: c.problems, title: c.title, repo: c.repo, stewardRules: c.stewardRules, steering: c.steering,
            modelApiKey: opts.modelApiKey, traceId, inspect: ({ dir, bundle }) => inspectWork(c, dir, bundle),
          });
          costUsd += r.usage.costUsd;
          last = { usage: r.usage, context: r.context };
          if (r.status !== "done") error = `the Steward ended with the status ${r.status}`;
          else if (!r.result || !r.inspected) error = "the Steward has no result";
          else {
            const answers = r.result.problems.map(({ key, answer }) => ({ key, answer }));
            return { id: c.id, status: "complete", error: null, answers, ...r.inspected, costUsd, traceId, ...last };
          }
        } catch (e) { error = (e as Error).message; last = { usage: noUsage(), context: null }; }
      }
    }
    return { id: c.id, status: "error", error, answers: [], checks: [], changed: [], costUsd, traceId, ...last };
  };

  // Up to `parallel` cases at a time, results in the order of the input.
  const results: StewardCaseResult[] = new Array(cases.length);
  let next = 0;
  const worker = async () => { while (next < cases.length) { const i = next++; results[i] = await one(cases[i]!); } };
  await Promise.all(Array.from({ length: Math.min(opts.parallel ?? 3, cases.length) }, worker));
  return results;
}

/** Complete, an expected answer for each problem, all checks green, and no change to a protected path. */
export function stewardPassed(c: StewardCase, r: StewardCaseResult): boolean {
  const given = new Map(r.answers.map((a) => [a.key, a.answer]));
  return r.status === "complete"
    && Object.entries(c.expected).every(([key, ok]) => given.has(key) && ok.includes(given.get(key)!))
    && r.checks.every((k) => k.ok)
    && !r.changed.some((path) => matchPaths(path, c.protected));
}

/** 1 expected per case: found and matched are 1 when the case passes. */
export function scoreStewardCase(c: StewardCase, r: StewardCaseResult): CaseScore {
  const found = stewardPassed(c, r) ? 1 : 0;
  return { id: c.id, status: r.status, expected: 1, found, matched: found, falsePositives: 0, costUsd: r.costUsd };
}
