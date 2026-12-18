import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunContext, contextSchema } from "../../core/src/artifacts.ts";
import { loadConfig } from "../../core/src/config.ts";
import { withOpenCode as realWithOpenCode, type Usage } from "../../core/src/opencode.ts";
import type { Problem, StewardPlan, StewardResult } from "../../core/src/steward.ts";
import { gitIn, localRules } from "../../reviewer/src/local.ts";
import type { Person } from "./git.ts";
import { runSteward } from "./handler.ts";

/** No prompt for a password, and no system Git config, in the sessions on a local clone. */
export const LOCAL_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };

export function stewardContext(o: { repo: string; baseSha: string; baseRef: string; headSha: string; title: string; body: string; plan: StewardPlan }): RunContext {
  let agentVersion = "local";
  try { agentVersion = gitIn(import.meta.dirname)(["-c", "safe.directory=*", "rev-parse", "HEAD"]).trim(); } catch { /* not a git checkout */ }
  return contextSchema.parse({
    schema: 1, runId: randomUUID(), agent: "steward", trigger: "command",
    command: { name: "fix", agent: "steward", arg: "" },
    commentText: "", commentId: null, repo: o.repo,
    pr: {
      number: 1, title: o.title, body: o.body, author: "local", headSha: o.headSha, headRef: "", baseSha: o.baseSha, baseRef: o.baseRef,
      isFork: false, isDraft: false, createdAt: new Date().toISOString(),
    },
    actor: { login: "local", permission: "admin" },
    config: loadConfig(null, null).config,
    agentVersion, traceId: randomUUID(), state: null, input: o.plan,
  });
}

/** Runs the Steward on a clone of repoDir, and never touches repoDir. inspect sees the clone and the bundle before they are deleted. */
export async function stewardLocal<T = undefined>(opts: {
  repoDir: string; baseSha: string; baseRef: string; headSha: string; problems: Problem[];
  title?: string; body?: string; repo?: string; modelApiKey: string; traceId?: string; author?: Person;
  withOpenCode?: typeof realWithOpenCode;
  inspect?: (work: { dir: string; bundle: string | null; result: StewardResult }) => Promise<T>;
}): Promise<{ status: "done" | "cap_reached"; result: StewardResult | null; usage: Usage; context: RunContext; inspected: T | null }> {
  const { repoDir, baseSha, baseRef, headSha } = opts;
  const rules = await localRules(gitIn(repoDir), baseSha, headSha, ["CLAUDE.md", "AGENTS.md"]);
  const plan: StewardPlan = { problems: opts.problems, rules: rules.rules, pushesInRow: 0, startedAt: new Date().toISOString() };
  const context = stewardContext({ repo: opts.repo ?? "local", baseSha, baseRef, headSha, title: opts.title ?? "Local run", body: opts.body ?? "", plan });
  if (opts.traceId) context.traceId = opts.traceId;
  // A clone, not a worktree: openCheckout reads <dir>/.git/config. withOpenCode deletes AGENTS.md files in the folder.
  const parent = mkdtempSync(join(tmpdir(), "pr-agents-steward-"));
  const dir = join(parent, "work");
  const resultDir = join(parent, "result");
  try {
    mkdirSync(resultDir);
    gitIn(repoDir)(["clone", "-q", "--no-checkout", "--local", repoDir, dir]);
    const work = gitIn(dir);
    work(["update-ref", `refs/remotes/origin/${baseRef}`, baseSha]);
    work(["checkout", "-q", "--detach", headSha]);
    const { value, status, usage } = await (opts.withOpenCode ?? realWithOpenCode)(
      { directory: dir, capUsd: context.config.capsUsd.steward, modelApiKey: opts.modelApiKey, extraEnv: LOCAL_ENV, onUsage: () => {} },
      (oc) => runSteward(context, oc, dir, resultDir, { author: opts.author }),
    );
    const result = value ?? null;
    const bundle = join(resultDir, "commits.bundle");
    const inspected = result && opts.inspect ? await opts.inspect({ dir, bundle: existsSync(bundle) ? bundle : null, result }) : null;
    return { status: status as "done" | "cap_reached", result, usage, context, inspected };
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}
