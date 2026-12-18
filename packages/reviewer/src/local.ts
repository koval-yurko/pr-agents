import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunContext, contextSchema } from "../../core/src/artifacts.ts";
import { LEVELS, type Level, loadConfig } from "../../core/src/config.ts";
import type { ReviewInput, ReviewResult } from "../../core/src/findings.ts";
import { withOpenCode as realWithOpenCode, type Usage } from "../../core/src/opencode.ts";
import { runReview } from "./handler.ts";
import { RULE_FILES, readRules } from "./rules.ts";

export type Git = (args: string[]) => string;
export const gitIn = (cwd: string): Git => (args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

/** The rules come from the base, as in a PR. */
export function localRules(git: Git, base: string, head: string, files = RULE_FILES): Promise<Pick<ReviewInput, "rules" | "rulesLeftOut" | "reviewMdHash" | "includesMissing">> {
  const lines = (args: string[]) => git(args).split("\n").filter(Boolean);
  return readRules({
    changedPaths: async () => lines(["diff", "--name-only", base, head]),
    defaultBranchPaths: async () => lines(["ls-tree", "-r", "--name-only", base]),
    defaultBranchFile: async (p) => { try { return git(["show", `${base}:${p}`]); } catch { return null; } },
  }, 1, files);
}

export function localContext(opts: { repo: string; base: string; head: string; title: string; input: ReviewInput; level?: Level }): RunContext {
  let agentVersion = "local";
  try { agentVersion = gitIn(import.meta.dirname)(["-c", "safe.directory=*", "rev-parse", "HEAD"]).trim(); } catch { /* not a git checkout */ }
  return contextSchema.parse({
    schema: 1, runId: randomUUID(), agent: "reviewer", trigger: "command",
    command: { name: "review", agent: "reviewer", arg: "" },
    commentText: "", commentId: null, repo: opts.repo,
    // An empty baseRef makes readDiff use baseSha.
    pr: {
      number: 1, title: opts.title, body: "", author: "local", headSha: opts.head, headRef: "", baseSha: opts.base, baseRef: "",
      isFork: false, isDraft: false, createdAt: new Date().toISOString(),
    },
    actor: { login: "local", permission: "admin" },
    config: loadConfig(null, opts.level ? `reviewer: { level: ${opts.level} }` : null).config,
    agentVersion, traceId: randomUUID(), state: null, input: opts.input,
  });
}

export async function reviewLocal(opts: {
  repoDir: string; base: string; head: string; title?: string; repo?: string; modelApiKey: string; traceId?: string; level?: Level;
  withOpenCode?: typeof realWithOpenCode;
}): Promise<{ status: "done" | "cap_reached"; review: ReviewResult | null; usage: Usage; context: RunContext }> {
  const git = gitIn(opts.repoDir);
  // SHAs, so that branch names work, also in a bare clone.
  const sha = (ref: string) => git(["rev-parse", `${ref}^{commit}`]).trim();
  const base = sha(opts.base);
  const head = sha(opts.head);
  const input: ReviewInput = { reviewed: false, merged: false, state: null, known: [], comments: [], rulesProtected: true, ...(await localRules(git, base, head)) };
  const context = localContext({ repo: opts.repo ?? "local", base, head, title: opts.title ?? "Local review", input, level: opts.level });
  if (opts.traceId) context.traceId = opts.traceId;
  // withOpenCode deletes AGENTS.md files in its directory, so it never gets the checkout of the user.
  const parent = mkdtempSync(join(tmpdir(), "pr-agents-local-"));
  const dir = join(parent, "work");
  try {
    git(["worktree", "add", "--detach", dir, head]);
    const { value, status, usage } = await (opts.withOpenCode ?? realWithOpenCode)(
      { directory: dir, capUsd: context.config.capsUsd.reviewer, modelApiKey: opts.modelApiKey, onUsage: () => {} },
      (oc) => runReview(context, oc, dir),
    );
    return { status: status as "done" | "cap_reached", review: value ?? null, usage, context };
  } finally {
    rmSync(parent, { recursive: true, force: true });
    try { git(["worktree", "prune"]); } catch { /* nothing to prune */ }
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

async function main(): Promise<number> {
  const key = process.env.MODEL_API_KEY;
  if (!key) { console.error("MODEL_API_KEY is not set"); return 2; }
  const level = arg("--level");
  if (level !== undefined && !(LEVELS as readonly string[]).includes(level)) { console.error(`--level must be one of ${LEVELS.join(", ")}`); return 2; }
  const git = gitIn(process.cwd());
  const head = arg("--head") ?? "HEAD";
  const base = arg("--base") ?? git(["merge-base", "HEAD", "origin/HEAD"]).trim();
  const { status, review, usage } = await reviewLocal({ repoDir: process.cwd(), base, head, modelApiKey: key, level: level as Level | undefined });
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ status, review, costUsd: usage.costUsd }));
    return 0;
  }
  if (review?.kind === "review") {
    const order: Record<string, number> = { important: 0, pre_existing: 1, nit: 2 };
    for (const f of [...review.findings].sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9))) {
      console.log(`${f.path}:${f.line} ${f.severity}: ${f.title}\n${f.explanation}\n`);
    }
    if (!review.findings.length) console.log("No findings.");
    if (review.incomplete) console.log(`The review is incomplete (${review.incomplete}).`);
    for (const n of review.notes) console.log(n);
  }
  if (status === "cap_reached") console.log("The review stopped at its cost cap.");
  console.log(`Cost: $${usage.costUsd.toFixed(4)}`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main().catch((e: Error) => { console.error(e.message); return 1; });
}
