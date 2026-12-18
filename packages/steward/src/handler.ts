import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { RunContext } from "../../core/src/artifacts.ts";
import type { Handler } from "../../core/src/handlers.ts";
import { CapReached, type PermissionRule, type Runner, TimeReached } from "../../core/src/opencode.ts";
import { type Answer, CLOSES, LIMITS, MAX_SUBJECT, type Problem, SKIP_CI, stewardPlanSchema, type StewardResult } from "../../core/src/steward.ts";
import { readJson } from "../../reviewer/src/ask.ts";
import { cut } from "../../reviewer/src/prompt.ts";
import { planSteward } from "./collect.ts";
import { type Committed, MARKER, mergeSubject, openCheckout, type Person } from "./git.ts";
import { type ConflictFiles, fixPrompt, type RunCommit } from "./prompt.ts";

const WORK_MS = 20 * 60_000;
/** A session with less time than this cannot do much, and its cost would be lost. */
const MIN_LEFT_MS = 2 * 60_000;
const MAX_TEXT = 2000;
const CONVENTIONAL = /^[a-z]+(\([^)]+\))?!?: .+/;

/** Over the default "deny all" of opencode.json. A later rule wins, so the denials come last. */
export const PERMISSIONS: PermissionRule[] = [
  ...["shell", "edit", "write"].map((action) => ({ action, resource: "*", effect: "allow" as const })),
  ...["git push*", "git * push*", "* git push*"].map((resource) => ({ action: "shell", resource, effect: "deny" as const })),
  { action: "shell", resource: "gh *", effect: "deny" },
];

const replySchema = z.object({
  answer: z.enum(["fixed", "already_fixed", "flaky", "not_ours", "cannot_fix", "too_large", "no_change", "steering", "skipped"]),
  subject: z.string(),
  text: z.string(),
});
type Row = StewardResult["problems"][number];

/** 1 line without an instruction that makes GitHub skip CI or close an issue. */
function cleanSubject(subject: string): string {
  let line = subject.replace(/\s+/g, " ");
  // A removed token can join the parts around it into a new token.
  // The spaces are joined in the loop too: "[skip [skip ci] ci]" leaves "[skip  ci]".
  for (let before = ""; before !== line;) {
    before = line;
    line = line.replace(SKIP_CI, "").replace(CLOSES, (m) => `${m.slice(0, -1)} `).replace(/ {2,}/g, " ");
  }
  return cut(line.trim(), MAX_SUBJECT).trim();
}

const hasMarker = (path: string): boolean => {
  try {
    return MARKER.test(readFileSync(path, "latin1"));
  } catch {
    return false; // deleted, or a folder
  }
};

/**
 * Runs 1 session for each problem of the plan, one after the other, and commits each fix.
 * Never throws CapReached or TimeReached, so the complete fixes stay.
 */
export async function runSteward(context: RunContext, oc: Runner, dir: string, resultDir: string, o: { now?: () => number; author?: Person } = {}): Promise<StewardResult> {
  const now = o.now ?? Date.now;
  const deadline = now() + WORK_MS;
  const plan = stewardPlanSchema.parse(context.input);
  const { pr, config } = context;
  // No PR code ran before this point: withOpenCode cleaned the checkout and no session started.
  const checkout = openCheckout(dir, { headSha: pr.headSha, baseRef: pr.baseRef }, { author: o.author, workflows: config.steward.workflows });
  const row = (problem: Problem, answer: Answer, o: Partial<Row> = {}): Row =>
    ({ key: problem.key, answer, commit: null, subject: "", ...o, text: cut(o.text ?? "", MAX_TEXT) });

  const saved = (problem: Problem, committed: Committed, subject: string, text: string): Row => {
    if ("sha" in committed) {
      checkout.bundle(join(resultDir, "commits.bundle"));
      return row(problem, "fixed", { commit: committed.sha, subject, text });
    }
    checkout.reset();
    if (committed.refused === "workflow") {
      const why = config.steward.workflows
        ? "The fix needs a change in a protected workflow path (the workflow `.github/workflows/pr-agents.yml` that starts the Steward, or its folders), and I never change it"
        : "The fix needs a change in a workflow file, and I do not change these files";
      return row(problem, "cannot_fix", { subject, text: `${why}: ${committed.detail}. ${text}` });
    }
    if (committed.refused === "too_large") return row(problem, "too_large", { subject, text: committed.detail });
    const reason = committed.refused === "markers" ? `The conflict is not solved in these files: ${committed.detail}` : committed.detail;
    return row(problem, "failed", { subject, text: reason });
  };

  let stopped = false;
  /** The steering of the PR. An instruction that answers steering in this run sets it for the later sessions. */
  let steering = plan.steering;
  const fix = async (problem: Problem): Promise<Row> => {
    let conflict: ConflictFiles | undefined;
    if (problem.kind === "conflict") {
      const merge = checkout.startMerge();
      if (merge.state === "up_to_date") return row(problem, "already_fixed");
      if (merge.state === "clean") return saved(problem, checkout.commitMerge(), mergeSubject(pr.baseRef), "");
      conflict = { files: merge.files, withoutMarkers: merge.files.filter((f) => !hasMarker(join(dir, f))) };
    }
    let answer: string;
    try {
      answer = await oc.ask({
        name: `fix ${problem.key}`, model: config.models.steward, prompt: fixPrompt(context, { ...plan, steering }, problem, conflict, runCommits()), permissions: PERMISSIONS, deadline,
      });
    } catch (e) {
      checkout.reset();
      if (e instanceof CapReached || e instanceof TimeReached) stopped = true;
      const text = e instanceof CapReached ? "The run reached its cost cap." : e instanceof TimeReached ? "The run reached its work time." : "The session failed.";
      return row(problem, "failed", { text });
    }
    // No second session for a wrong format: this one already changed files.
    const parsed = replySchema.safeParse((() => { try { return readJson(answer); } catch { return null; } })());
    if (!parsed.success) {
      checkout.reset();
      return row(problem, "failed", { text: "The answer of the session had a wrong format." });
    }
    const reply = parsed.data;
    const cleaned = cleanSubject(reply.subject);
    const subject = CONVENTIONAL.test(cleaned) ? cleaned : cleanSubject(`fix: ${problem.label}`);
    const { text } = reply;
    if (reply.answer === "fixed") {
      return conflict ? saved(problem, checkout.commitMerge(), mergeSubject(pr.baseRef), text) : saved(problem, checkout.commit(subject, problem.kind === "comment" || problem.kind === "instruction" ? { files: LIMITS.commentFiles, lines: LIMITS.commentLines } : undefined), subject, text);
    }
    checkout.reset();
    let kind: Answer = reply.answer;
    if (kind === "already_fixed" && !checkout.commits.length) kind = "cannot_fix";
    if ((kind === "too_large" || kind === "no_change") && problem.kind !== "comment" && problem.kind !== "instruction") kind = "cannot_fix";
    if (kind === "steering" && problem.kind !== "instruction") kind = "cannot_fix";
    if (kind === "skipped" && (problem.kind === "instruction" || problem.kind === "conflict" || !steering)) kind = "cannot_fix";
    if (kind === "flaky" && !(problem.kind === "check" && problem.jobIds.length)) kind = "cannot_fix";
    return row(problem, kind, { subject, text });
  };

  const problems: Row[] = [];
  const labels = new Map(plan.problems.map((p) => [p.key, p.label]));
  /** The commits of the earlier sessions of this run, so a session sees a fix of the same cause. */
  const runCommits = (): RunCommit[] => problems.flatMap((r) => (r.commit ? [{ sha: r.commit, subject: r.subject, label: labels.get(r.key)! }] : []));
  for (const problem of plan.problems) {
    const ends = stopped || deadline - now() < MIN_LEFT_MS || oc.costUsd() >= config.capsUsd.steward;
    if (ends) {
      problems.push(row(problem, "not_started"));
      continue;
    }
    try {
      const done = await fix(problem);
      problems.push(done);
      if (problem.kind === "instruction" && done.answer === "steering") steering = { id: problem.commentId, text: problem.text };
    } catch (e) {
      // Only a Git step of code throws here. The commits before it and their bundle stay.
      console.warn(`::warning::A Git step failed: ${(e as Error).message.replaceAll("\n", " ")}`);
      stopped = true;
      problems.push(row(problem, "failed", { text: "A Git step failed." }));
      try { checkout.reset(); } catch { /* the run ends anyway */ }
    }
  }
  return { problems };
}

const steward: Handler = {
  stage: "steward", plans: true, collect: planSteward,
  run: async (context, oc, dir, resultDir) => ({ actions: [], steward: await runSteward(context, oc, dir, resultDir) }),
};

export const stewardHandlers: Record<string, Handler> = Object.fromEntries(
  ["steward:pr_opened", "steward:pr_pushed", "steward:ci_completed", "steward:reviewer_result", "steward:conflict", "steward:label_added", "steward:review", "command:fix"]
    .map((key) => [key, steward]),
);
