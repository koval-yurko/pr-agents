import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunContext, contextSchema } from "../../core/src/artifacts.ts";
import { type RawChecks, readChecks } from "../../core/src/checks.ts";
import { loadConfig } from "../../core/src/config.ts";
import { contextPr, type GitHub, openGitHub, type PrData } from "../../core/src/github.ts";
import { withOpenCode as realWithOpenCode, type Usage } from "../../core/src/opencode.ts";
import { cutStewardRules, LIMITS, type Problem, STEWARD_RULES, type StewardPlan, type StewardResult } from "../../core/src/steward.ts";
import { AGENTS } from "../../core/src/types.ts";
import { collectReview } from "../../reviewer/src/collect.ts";
import { gitIn, localRules } from "../../reviewer/src/local.ts";
import { canWrite } from "../../core/src/route.ts";
import { renderCommentReply } from "../../core/src/steward-render.ts";
import { addDetails, checkProblem, findingProblems } from "./collect.ts";
import { commentProblems } from "./comments.ts";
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

/**
 * Runs the Steward on a clone of repoDir, and never touches repoDir. inspect sees the clone and the bundle before they are deleted.
 * inspect also runs without a result (a stop at the cost cap), so the commits of the run stay.
 */
export async function stewardLocal<T = undefined>(opts: {
  repoDir: string; baseSha: string; baseRef: string; headSha: string; problems: Problem[];
  title?: string; body?: string; repo?: string; modelApiKey: string; traceId?: string; author?: Person;
  /** For the eval cases: the rules and the steering that local mode has no way to read. */
  stewardRules?: string | null; steering?: StewardPlan["steering"];
  withOpenCode?: typeof realWithOpenCode;
  inspect?: (work: { dir: string; bundle: string | null; result: StewardResult | null }) => Promise<T>;
}): Promise<{ status: "done" | "cap_reached"; result: StewardResult | null; usage: Usage; context: RunContext; inspected: T | null }> {
  const { repoDir, baseSha, baseRef, headSha } = opts;
  const rules = await localRules(gitIn(repoDir), baseSha, headSha, ["CLAUDE.md", "AGENTS.md"]);
  // .pr-agents/steward.md comes from the base commit, as publish reads it from the default branch. Cut at the limit like collect.ts.
  let file: string | null = null;
  try { file = gitIn(repoDir)(["show", `${baseSha}:${STEWARD_RULES}`]); } catch { /* no such file */ }
  const stewardRules = opts.stewardRules !== undefined ? opts.stewardRules : cutStewardRules(file);
  const plan: StewardPlan = { problems: opts.problems, rules: rules.rules, stewardRules, steering: opts.steering ?? null, pushesInRow: 0, startedAt: new Date().toISOString() };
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
    // A session must not push into the repo of the user. `git remote remove` would also delete the ref above.
    work(["config", "--remove-section", "remote.origin"]);
    work(["checkout", "-q", "--detach", headSha]);
    const { value, status, usage } = await (opts.withOpenCode ?? realWithOpenCode)(
      { directory: dir, capUsd: context.config.capsUsd.steward, modelApiKey: opts.modelApiKey, extraEnv: LOCAL_ENV, onUsage: () => {} },
      (oc) => runSteward(context, oc, dir, resultDir, { author: opts.author }),
    );
    const result = value ?? null;
    const bundle = join(resultDir, "commits.bundle");
    const inspected = opts.inspect ? await opts.inspect({ dir, bundle: existsSync(bundle) ? bundle : null, result }) : null;
    return { status, result, usage, context, inspected };
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

export type Only = "conflict" | "checks" | "findings" | "comments";
const ONLY: Only[] = ["conflict", "checks", "findings", "comments"];

/** The app IDs of the check runs that our agents write. reviewer: 0 when there is no review check. */
export function ownAppIds(raw: RawChecks): { own: number[]; reviewer: number } {
  const names = Object.values(AGENTS).map((a) => a.checkName).filter(Boolean);
  const own = [...new Set(raw.checkRuns.filter((c) => names.includes(c.name)).map((c) => c.appId))];
  return { own, reviewer: raw.checkRuns.find((c) => c.name === AGENTS.reviewer.checkName)?.appId ?? 0 };
}

/**
 * The problems of the PR of now, in the order of planSteward, but without the store and without a wait for running checks.
 * `as` opens the same client as a given App: the state of the Reviewer is in its own checks.
 */
export async function localProblems(
  gh: GitHub, number: number, only: Only[] | null, now: Date, as: (appId: number, slug: string) => GitHub,
  commentsOn = loadConfig(null, null).config.steward.comments,
): Promise<{ pr: PrData; problems: Problem[]; notes: string[] }> {
  const want = (kind: Only) => !only || only.includes(kind);
  const pr = await gh.pr(number);
  if (want("conflict") && (await gh.waitMergeable(number)) === false) {
    return { pr, problems: [{ kind: "conflict", key: "conflict", label: "merge conflict", earlier: [] }], notes: [] };
  }
  const raw = await gh.rawChecks(pr.headSha);
  const ids = ownAppIds(raw);
  const read = (r: RawChecks) => readChecks(r, { ownAppIds: ids.own, reviewerAppId: ids.reviewer, now });
  const checks = read(raw);
  const notes: string[] = [];
  if (checks.running.length) notes.push(`These checks still run: ${checks.running.map((k) => k.replace(/^(check:\d+|status):/, "")).join(", ")}`);
  if (checks.review.state === "pending") notes.push("The review of the head commit still runs.");
  const problems: Problem[] = want("checks") ? checks.failing.map((c) => checkProblem(c, [])) : [];
  const { review } = checks;
  if (want("findings") && review.state === "done" && review.slug) {
    const context = stewardContext({ repo: "local", baseSha: pr.baseSha, baseRef: pr.baseRef, headSha: pr.headSha, title: pr.title, body: pr.body, plan: { problems: [], rules: [], pushesInRow: 0, startedAt: now.toISOString() } });
    const input = await collectReview({ ...context, agent: "reviewer", pr: contextPr(pr) }, as(ids.reviewer, review.slug), review.slug);
    problems.push(...findingProblems(input, pr.headSha).map((f): Problem => ({ ...f, earlier: [] })));
  }
  // No guard in local mode: each open thread of a writer is planned.
  // The default plan honours steward.comments; --only comments asks for threads.
  if (only ? only.includes("comments") : commentsOn) problems.push(...(await commentProblems(await gh.humanThreads(number), async (l) => canWrite(await gh.permission(l)))).map((p): Problem => ({ ...p, earlier: [] })));
  const chosen = problems.slice(0, LIMITS.problems);
  await addDetails(gh, chosen, async () => read(await gh.rawChecks(pr.baseSha)).failing);
  return { pr, problems: chosen, notes };
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
}

/** /steward: fixes the PR of this branch in a temporary clone, then fast-forwards the branch. It never pushes and posts nothing. */
export async function main(argv: string[], o: { cwd: string; gh?: GitHub; withOpenCode?: typeof realWithOpenCode }): Promise<number> {
  for (const name of ["--only", "--pr"]) {
    const i = argv.indexOf(name);
    if (i >= 0 && (argv[i + 1] === undefined || argv[i + 1].startsWith("--"))) { console.error(`${name} needs a value`); return 2; }
  }
  const only = flag(argv, "--only")?.split(",") ?? null;
  if (only?.some((k) => !ONLY.includes(k as Only))) { console.error(`--only takes ${ONLY.join(", ")}`); return 2; }
  const git = gitIn(o.cwd);
  const changed = git(["status", "--porcelain"]).trim();
  if (changed) { console.error(`Stopped: your working tree has changed files. Commit or remove them first:\n${changed}`); return 2; }

  const ghCli = (args: string[]) => execFileSync("gh", args, { cwd: o.cwd, encoding: "utf8" }).trim();
  let as = (_appId: number, _slug: string) => o.gh!;
  if (!o.gh) {
    const token = ghCli(["auth", "token"]);
    const repo = ghCli(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
    as = (appId, slug) => openGitHub(token, repo, appId, undefined, undefined, slug);
  }
  const gh = as(0, "");
  const number = Number(flag(argv, "--pr") ?? ghCli(["pr", "view", "--json", "number", "--jq", ".number"]));
  if (!Number.isInteger(number) || number <= 0) { console.error("--pr takes the number of a PR"); return 2; }
  const pr = await gh.pr(number);
  const head = git(["rev-parse", "HEAD"]).trim();
  if (head !== pr.headSha) {
    console.error(`Stopped: HEAD is ${head.slice(0, 7)}, but the head commit of PR #${number} is ${pr.headSha.slice(0, 7)}: pull or push first.`);
    return 2;
  }
  try { git(["cat-file", "-e", `${pr.baseSha}^{commit}`]); } catch {
    console.error(`The base commit ${pr.baseSha.slice(0, 7)} is not in this repo. Run \`git fetch origin ${pr.baseRef}\` first.`);
    return 2;
  }
  const key = process.env.MODEL_API_KEY;
  if (!key) { console.error("MODEL_API_KEY is not set"); return 2; }

  const { problems, notes } = await localProblems(gh, number, only as Only[] | null, new Date(), as);
  if (!problems.length) {
    if (argv.includes("--json")) { console.log(JSON.stringify({ status: "done", result: null, notes, costUsd: 0 })); return 0; }
    for (const n of notes) console.log(n);
    console.log("Nothing to fix: no merge conflict, no failing check and no open Important finding.");
    return 0;
  }
  const config = (name: string) => { try { return git(["config", name]).trim(); } catch { return ""; } };
  const author = { name: config("user.name"), email: config("user.email") };
  if (!author.name || !author.email) {
    console.error("Stopped: the commits need your name and email. Run `git config user.name \"Your Name\"` and `git config user.email you@example.com` first.");
    return 2;
  }
  const repoDir = git(["rev-parse", "--show-toplevel"]).trim();
  const saved = `steward/pr-${number}`;
  const exists = (ref: string) => { try { git(["show-ref", "--verify", "-q", ref]); return true; } catch { return false; } };
  if (exists("refs/heads/steward")) {
    console.error(`Stopped: a branch \`steward\` exists, so Git cannot make the branch \`${saved}\` for the commits. Rename it first.`);
    return 2;
  }
  if (exists(`refs/heads/${saved}`)) {
    const on = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim() === saved;
    console.error(on
      ? `Stopped: you are on the branch \`${saved}\`, and local mode keeps its commits there. Switch to the branch of the PR first.`
      : `Stopped: the branch \`${saved}\` of an earlier run exists. Look at its commits, then delete it with \`git branch -D ${saved}\`.`);
    return 2;
  }
  const { status, result, usage, inspected } = await stewardLocal({
    repoDir, baseSha: pr.baseSha, baseRef: pr.baseRef, headSha: pr.headSha, problems, title: pr.title, body: pr.body,
    modelApiKey: key, author, withOpenCode: o.withOpenCode,
    inspect: async ({ bundle }) => {
      if (!bundle) return { commits: [], moved: false };
      // A named ref first, so the commits stay when the branch moved during the run. main checked that the ref is new.
      git(["fetch", "-q", bundle, `refs/heads/steward:refs/heads/${saved}`]);
      const commits = git(["log", "--reverse", "--format=%h %s", `${pr.headSha}..${saved}`]).split("\n").filter(Boolean);
      const moved = git(["rev-parse", "HEAD"]).trim() !== pr.headSha || git(["status", "--porcelain"]).trim() !== "";
      if (!moved) {
        git(["merge", "-q", "--ff-only", saved]);
        git(["branch", "-q", "-D", saved]);
      }
      return { commits, moved };
    },
  });
  const movedText = `Your branch moved during the run, so I did not change it. The commits are on the branch \`${saved}\`.`;
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ status, result, notes, costUsd: usage.costUsd, ...(inspected?.moved ? { branch: saved } : {}) }));
    return inspected?.moved ? 2 : 0;
  }
  const label = new Map(problems.map((p) => [p.key, p.label]));
  for (const p of result?.problems ?? []) {
    console.log(`${label.get(p.key) ?? p.key}: ${p.answer}${p.text ? `\n${p.text}` : ""}`);
    // The reply that publish would post in the thread.
    const reply = !p.key.startsWith("comment:") ? null
      : p.answer === "fixed" ? (p.commit ? renderCommentReply({ answer: "fixed", sha: p.commit, text: p.text }) : null)
      : p.answer === "too_large" || p.answer === "no_change" || p.answer === "cannot_fix" ? renderCommentReply({ answer: p.answer, text: p.text }) : null;
    console.log(reply ? `Reply in the thread:\n${reply}\n` : "");
  }
  for (const n of notes) console.log(n);
  if (status === "cap_reached") {
    console.log(result ? "The Steward stopped at its cost cap."
      : inspected?.commits.length ? "The Steward stopped at its cost cap before its result. It has no answer for the problems, but it made the commits below."
      : "The Steward stopped at its cost cap before its result, and it made no commits.");
  }
  if (inspected?.commits.length) console.log(`Commits:\n${inspected.commits.join("\n")}\n${inspected.moved ? movedText : "Review the commits, then push them yourself."}`);
  console.log(`Cost: $${usage.costUsd.toFixed(4)}`);
  console.log("Nothing was posted.");
  return inspected?.moved ? 2 : 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), { cwd: process.cwd() }).catch((e: Error) => { console.error(e.message); return 1; });
}
