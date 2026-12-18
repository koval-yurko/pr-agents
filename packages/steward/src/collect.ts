import type { RunContext } from "../../core/src/artifacts.ts";
import { type FailingCheck, type HeadChecks, readChecks } from "../../core/src/checks.ts";
import { byWriter, type ReviewInput } from "../../core/src/findings.ts";
import { contextPr, type GitHub, type PrData } from "../../core/src/github.ts";
import type { Collected, CollectTools } from "../../core/src/handlers.ts";
import { canWrite, optedOut } from "../../core/src/route.ts";
import { unwatchedWorkflows } from "../../core/src/stale-list.ts";
import { THIN_WORKFLOW } from "../../core/src/steward-git.ts";
import { guard, isAttempt } from "../../core/src/steward-guard.ts";
import { followsOf, names, renderLimit, renderStatus, renderStopped, renderUpdateNever, withSkipped } from "../../core/src/steward-render.ts";
import { type AttemptRow, LIMITS, type Problem, type SignalRow, STEWARD_RULES, type StewardPlan, type Watch, WATCH_LABEL, WORK_LABEL } from "../../core/src/steward.ts";
import { runStart } from "../../core/src/store.ts";
import { collectReview } from "../../reviewer/src/collect.ts";
import { baseId } from "../../reviewer/src/group.ts";
import { cut } from "../../reviewer/src/prompt.ts";
import { readRules } from "../../reviewer/src/rules.ts";
import { commentProblems } from "./comments.ts";
import { findReverts, findRewritten, findStillFailing, onLines, ourCommits } from "./signals.ts";

const REVIEW_ASKS = 12;
const REVIEW_WAIT_MS = 10_000;
const REWRITTEN_MS = 24 * 60 * 60 * 1000;
const MAX_EARLIER = 10;
// With these limits, 10 problems stay below the size limit of context.json.
const MAX_LABEL = 200;
const MAX_TITLE = 500;
const MAX_TEXT = 10_000;

const BLOCKED = { limit: "my attempts did not solve it", explained: "I explained it in a comment", reverted: "a person reverted my fix" };
const PAUSED = {
  in_row: `paused: ${LIMITS.inRow} pushes in a row without a push by a person`,
  in_hour: `paused: ${LIMITS.inHour} pushes in 1 hour`,
};

/** JSON writes a control character with 6 bytes, and a model cannot use it. */
const clean = (text: string): string => text.replace(/[\0-\x08\x0b-\x1f]/g, " ");
const text = (value: string, max = MAX_TEXT): string => cut(clean(value), max);
const log = (what: string, e: unknown) => console.warn(`::warning::${what} failed: ${(e as Error).message.replaceAll("\n", " ")}`);

/** The active steering instruction: its watch instruction, when a row of its key has the result steering. */
export function activeSteering(watch: Watch, attempts: AttemptRow[]): { id: number; text: string } | null {
  const id = watch.instruction_id;
  if (id === null || watch.instruction === null) return null;
  return attempts.some((a) => a.key === `instruction:${id}` && a.result === "steering") ? { id, text: watch.instruction } : null;
}

const checkLabel = (name: string): string => `check \`${text(name, MAX_LABEL).replaceAll("`", "'")}\``;

/** Trusted job, first in the queue of the PR: reads the PR of now and lists the work. null: there is no work. */
export async function planSteward(
  context: RunContext, gh: GitHub, tools: CollectTools, o: { now?: () => Date; wait?: (ms: number) => Promise<void> } = {},
): Promise<Collected> {
  const { store } = tools;
  const { repo } = context;
  const number = context.pr.number;
  const now = o.now ?? (() => new Date());
  const wait = o.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = (reason: string): null => {
    console.log(`The Steward has no work: ${reason}`);
    return null;
  };

  const history = await store.history(repo, number);
  if (!history) return end("the store does not answer");
  let pr!: PrData;
  let watch!: Watch;
  let signals = history.signals;
  let workflows: string[] = [];
  let skipped: string[] = [];
  /** Read once: the instruction files, from the default branch, never from the PR. */
  let loaded: ReturnType<typeof loadRules> | undefined;
  const rulesOf = () => (loaded ??= loadRules(gh, number));
  const counts = () => guard({ watch, attempts: history.attempts, signals }, now());

  const status = async (text: string): Promise<void> => {
    try {
      // A store that can read but not write would lose the ID, and each run would post a new comment.
      if (!(await store.saveWatch(repo, number, { comment_id: watch.comment_id }))) return;
      const thin = workflows.length ? await gh.defaultBranchFile(THIN_WORKFLOW) : null;
      const unwatched = thin === null ? [] : unwatchedWorkflows({ onHead: workflows, thinWorkflowYaml: thin });
      // A failed read must not stop the status: it goes without the line. The plan fails on it as before.
      const follows = await rulesOf().then((r) => r.follows, () => undefined);
      const nowText = withSkipped(text, skipped);
      const id = await gh.upsertComment(number, watch.comment_id, renderStatus({ now: nowText, pushesInRow: counts().pushesInRow, unwatched, follows, steering: activeSteering(watch, history.attempts)?.text }));
      if (id !== watch.comment_id) await store.saveWatch(repo, number, { comment_id: id });
    } catch (e) {
      log("The status comment", e);
    }
  };
  const endWith = async (text: string): Promise<null> => {
    await status(text);
    return end(text);
  };
  /** Reads the PR and the watch of now. null: the run must end. Again after each wait, because a stop does not wait for this job. */
  const stillOn = async (head?: string): Promise<true | null> => {
    pr = await gh.pr(number);
    if (pr.state === "closed") return end("the PR is closed");
    const row = await store.watch(repo, number);
    if (row === null) return end("the store does not answer");
    if (row === "none" || row.status !== "watching") return end("the PR is not watched");
    watch = row;
    // `fix` adds the label before it saves the watch, so a label that is missing now is really gone.
    if (!pr.labels.includes(WATCH_LABEL)) pr = await gh.pr(number);
    if (!pr.labels.includes(WATCH_LABEL)) {
      if (await store.saveWatch(repo, number, { status: "stopped" })) await gh.comment(number, renderStopped());
      return end("the label is missing");
    }
    if (head && pr.headSha !== head) return end("the PR has a new head commit");
    return optedOut("steward", pr.body) ? endWith("paused: the PR description turns me off") : true;
  };
  if (!(await stillOn())) return null;

  const { headSha } = pr;
  const readAt = async (sha: string): Promise<HeadChecks> =>
    readChecks(await gh.rawChecks(sha), { ownAppIds: tools.ownAppIds, reviewerAppId: tools.ownAppIds[0]!, now: now() });
  const { checks: checksOn, findings: findingsOn, update } = context.config.steward;
  // A skipped row of the instruction of now: the problem stays out of the plan. A new instruction or `fix` without a text ends it.
  // A merge conflict is never skippable.
  const steering = activeSteering(watch, history.attempts);
  const skippedKeys = new Set(steering === null ? [] : history.attempts
    .filter((a) => a.result === "skipped" && a.instruction_id === steering.id && a.key !== "conflict").map((a) => a.key));
  // An update is not a check, so `when_behind` reads the merge state also with `checks` off.
  const mergeable = checksOn || update === "when_behind" ? await gh.waitMergeable(number, o.wait) : null;
  const conflict = checksOn && mergeable === false;
  const behind = update === "when_behind" && mergeable === true && await gh.behind(pr.baseRef, headSha);
  let checks = await readAt(headSha);
  workflows = checks.workflows;

  const found = await newSignals(context, gh, history, checks.failing, headSha, now());
  // The store logs an error itself.
  if (found.length) await store.saveSignals(found);
  signals = [...signals, ...found];

  const earlier = (key: string): Problem["earlier"] => history.attempts
    .filter((a) => a.key === key && ["pushed", "failed", "flaky", "explained"].includes(a.result)).slice(-MAX_EARLIER)
    .map((a) => ({ result: a.result, commit: a.commit_sha, text: text(a.text, 2000) }));
  let problems: Problem[] = [];
  let waiting: string | null = null;
  const instruction: Problem[] = watch.instruction !== null && watch.instruction_id !== null && !steering
    ? [{ kind: "instruction", key: `instruction:${watch.instruction_id}`, label: "your instruction", earlier: earlier(`instruction:${watch.instruction_id}`), commentId: watch.instruction_id, text: text(watch.instruction, LIMITS.instructionChars) }] : [];
  // Each wait follows its own toggle: running checks hold the run for `checks`, a pending review for `findings`.
  const running = () => checksOn && checks.running.length > 0;
  const reviewPending = () => findingsOn && checks.review.state === "pending";
  if (conflict && update === "never") {
    // No problem: the comment follows below, where the counts are known.
  } else if (conflict) {
    problems = [{ kind: "conflict", key: "conflict", label: "merge conflict", earlier: earlier("conflict") }];
  } else if (behind) {
    problems = [{ kind: "conflict", key: "conflict", label: "update with the base branch", earlier: earlier("conflict") }];
  } else {
    for (let ask = 0; !running() && reviewPending() && ask < REVIEW_ASKS; ask++) {
      await wait(REVIEW_WAIT_MS);
      checks = await readAt(headSha);
    }
    if (running()) waiting = `waiting for the checks: ${names(checks.running.map((key) => text(key.replace(/^(check:\d+|status):/, ""), MAX_LABEL)))}`;
    else if (reviewPending()) waiting = "waiting for the review";
    else problems = [
      ...instruction,
      ...(checksOn ? checks.failing : []).map((c) => checkProblem(c, earlier(c.key))),
      ...(findingsOn ? await openFindings(context, tools, checks.review, headSha) : []).map((f): Problem => ({ ...f, earlier: earlier(f.key) })),
      ...(context.config.steward.comments ? await commentProblems(await gh.humanThreads(number), async (l) => canWrite(await gh.permission(l))) : [])
        .map((p): Problem => ({ ...p, earlier: earlier(p.key) })),
    ];
  }
  skipped = problems.filter((p) => skippedKeys.has(p.key)).map((p) => p.label);
  problems = problems.filter((p) => !skippedKeys.has(p.key));
  if (!(await stillOn(headSha))) return null;
  if (waiting) return endWith(waiting);
  const g = counts();

  // Saved first: a comment without its row would come again in each run.
  const postOnce = async (key: string, kind: AttemptRow["kind"], body: string): Promise<void> => {
    if (g.limitPosted(key)) return;
    const row: AttemptRow = { repo, pr: number, run_id: context.runId, key, kind, result: "limit", head_sha: headSha, commit_sha: null, text: "", created_at: now().toISOString() };
    if (await store.saveAttempts([row])) await gh.comment(number, body).catch((e) => log("The limit comment", e));
  };
  if (conflict && update === "never") {
    await postOnce("update:never", "conflict", renderUpdateNever(pr.baseRef));
    return endWith("waiting for a person: merge conflict (`steward.update` is `never`)");
  }
  const causes = await sameCause(gh, problems, g, history.attempts);
  const open: Problem[] = [];
  const left: string[] = [];
  for (const p of problems) {
    const newest = p.kind === "comment" ? p.newestId : undefined;
    // A thread whose newest person comment is handled does not come again, and it does not wait for a person.
    if (newest !== undefined && g.handled(p.key, newest)) continue;
    // An answered instruction ends. Its comment ID is the newest comment of its key.
    if (p.kind === "instruction" && g.handled(p.key, 0)) continue;
    const blocked = g.blocked(p.key, newest);
    const cause = blocked ? undefined : causes.get(p.key);
    if (cause) {
      left.push(`${p.label} (the same cause as the ${cause})`);
      continue;
    }
    if (!blocked) {
      open.push(p);
      continue;
    }
    left.push(`${p.label} (${BLOCKED[blocked]})`);
    if (blocked !== "limit") continue;
    const tries = history.attempts.filter((a) => a.key === p.key && isAttempt(a)).slice(-LIMITS.attempts)
      .map((a) => `${a.commit_sha ? `\`${a.commit_sha.slice(0, 7)}\` ` : ""}${a.text || "The attempt failed."}`);
    await postOnce(p.key, p.kind, renderLimit({ kind: "limit", label: p.label, tries }));
  }
  if (!open.length) return endWith(left.length ? `waiting for a person: ${names(left)}` : "waiting: I found no merge conflict, no failing check and no open Important finding");
  if (g.pause) {
    await postOnce(`pause:${g.pause}`, "pause", renderLimit({ kind: g.pause }));
    return endWith(PAUSED[g.pause]);
  }
  const cap = context.config.monthlyCapUsd;
  const cost = await store.monthCost(repo);
  // The other agents run without this answer. The Steward pushes nothing without the store.
  if (cost === null) return end("the store does not answer");
  if (cost >= cap) return endWith(`paused: the monthly budget of $${cap} is used`);

  const chosen = open.slice(0, LIMITS.problems);
  await addDetails(gh, chosen, async () => (await readAt(pr.baseSha)).failing);
  const { rules, rulesLeftOut, stewardRules } = await rulesOf();
  if (rulesLeftOut.length) console.log(`These rules are too large: ${rulesLeftOut.join(", ")}`);

  const input: StewardPlan = { problems: chosen, rules, stewardRules, steering, skipped, pushesInRow: g.pushesInRow, startedAt: now().toISOString() };
  if (!(await stillOn(headSha))) return null;
  const current = contextPr(pr);
  if (!(await store.startRun(runStart({ ...context, pr: current }, "steward")))) {
    // The row can be there when only the answer was lost, and an open row counts with its full cap.
    await store.finishRun(context.runId, { status: "cancelled", cost_usd: 0, cost_estimated: false });
    return end("the store did not save the run");
  }
  await gh.addLabel(number, WORK_LABEL);
  await status(`working on the ${names(chosen.map((p) => p.label))}`);
  return { input, pr: current };
}

/** CLAUDE.md and AGENTS.md of the PR, and .pr-agents/steward.md of the default branch (cut at its limit). */
async function loadRules(gh: GitHub, number: number) {
  const { rules, rulesLeftOut } = await readRules(gh, number, ["CLAUDE.md", "AGENTS.md"]);
  const file = await gh.defaultBranchFile(STEWARD_RULES);
  // A cut in the middle of a character leaves a replacement character at the end.
  const stewardRules = file === null ? null : Buffer.from(file).subarray(0, LIMITS.stewardRulesBytes).toString().replace(/\uFFFD$/, "");
  return { rules, rulesLeftOut, stewardRules, follows: followsOf({ stewardRules, rules }) };
}

/** What people did to our commits. A signal that is saved already is not new: its first time must stay. */
async function newSignals(
  context: RunContext, gh: GitHub, h: { attempts: AttemptRow[]; signals: SignalRow[] }, failing: FailingCheck[], headSha: string, now: Date,
): Promise<SignalRow[]> {
  const ours = ourCommits(h.attempts);
  if (!ours.length) return [];
  const has = (rows: SignalRow[], sha: string, kind: SignalRow["kind"]) => rows.some((s) => s.commit_sha === sha && s.kind === kind);
  const found = [...findReverts(await gh.prCommits(headSha), ours), ...findStillFailing(failing, ours, headSha, now)];

  const recent = context.push ? ours.filter((r) => now.getTime() - Date.parse(r.created_at) <= REWRITTEN_MS
    && !has([...h.signals, ...found], r.commit_sha, "reverted") && !has(h.signals, r.commit_sha, "rewritten")) : [];
  if (recent.length) {
    try {
      const removed = await gh.patches(context.push!.before, context.push!.after);
      if (removed.length) found.push(...findRewritten(removed, await Promise.all(recent.map(async (row) => ({ row, added: await gh.commitPatches(row.commit_sha) }))), now));
    } catch (e) {
      // This signal blocks nothing, so the run goes on without it.
      log("The read of the rewritten lines", e);
    }
  }
  return found.filter((s) => !has(h.signals, s.commit_sha, s.kind));
}

/**
 * The findings on the lines that the commits of a blocked check changed, with the label of that check.
 * They have the same cause, so they share its block: a finding must not give the check new attempts.
 */
async function sameCause(gh: GitHub, problems: Problem[], g: ReturnType<typeof guard>, attempts: AttemptRow[]): Promise<Map<string, string>> {
  const causes = new Map<string, string>();
  const findings = problems.filter((p) => p.kind === "finding");
  if (!findings.length) return causes;
  for (const check of problems) {
    if (check.kind !== "check" || !g.blocked(check.key)) continue;
    const shas = [...new Set(attempts.flatMap((a) => (a.key === check.key && a.commit_sha ? [a.commit_sha] : [])))];
    const patches = (await Promise.all(shas.map((sha) => gh.commitPatches(sha)))).flat();
    for (const f of findings) if (!causes.has(f.key) && onLines(patches, f.path, f.line)) causes.set(f.key, check.label);
  }
  return causes;
}

export function checkProblem(c: FailingCheck, earlier: Problem["earlier"]): Problem {
  return {
    kind: "check", key: c.key, label: checkLabel(c.name), earlier, title: text(c.title, MAX_TITLE), summary: text(c.summary),
    url: c.url, workflow: c.workflow, failsOnBase: false, passedBefore: c.passedBefore, jobIds: c.jobIds, log: "",
  };
}

/** The open Important findings of a complete review of the head commit. */
async function openFindings(context: RunContext, tools: CollectTools, review: HeadChecks["review"], headSha: string) {
  if (review.state !== "done" || review.slug === null) return [];
  return findingProblems(await collectReview({ ...context, agent: "reviewer" }, tools.as(tools.ownAppIds[0]!, review.slug), review.slug), headSha);
}

/** The open Important findings of the input, when the review was of the head commit. */
export function findingProblems({ state, known }: ReviewInput, headSha: string): Omit<Extract<Problem, { kind: "finding" }>, "earlier">[] {
  if (state?.reviewed?.sha !== headSha) return [];
  const seen = new Set<string>();
  return known.flatMap((f) => {
    const key = `finding:${baseId(f.id)}`;
    // 2 findings can have the same ID before the suffix. The next run takes the other one.
    if (f.severity !== "important" || f.status !== "open" || f.replies.some(byWriter) || seen.has(key)) return [];
    seen.add(key);
    return [{ kind: "finding" as const, key, label: text(`review finding in ${f.path}:${f.line}`, MAX_LABEL), path: f.path, line: f.line, title: text(f.title, MAX_TITLE), body: text(f.body) }];
  });
}

/** Only for the chosen problems: adds the logs, and if the same check fails on the base commit. */
export async function addDetails(gh: GitHub, chosen: Problem[], failingOnBase: () => Promise<FailingCheck[]>): Promise<void> {
  const checks = chosen.filter((p) => p.kind === "check");
  if (!checks.length) return;
  const base = await failingOnBase().catch((e) => (log("The read of the checks on the base commit", e), []));
  await Promise.all(checks.map(async (p) => {
    p.failsOnBase = base.some((c) => c.key === p.key);
    // 2 bytes for the empty line between 2 logs.
    const max = Math.floor(LIMITS.logBytes / p.jobIds.length) - (p.jobIds.length > 1 ? 2 : 0);
    const logs = await Promise.all(p.jobIds.map((id) => gh.jobLog(id, max).catch((e) => (log(`The read of the log of job ${id}`, e), ""))));
    p.log = clean(logs.filter(Boolean).join("\n\n"));
  }));
}
