import { createHash } from "node:crypto";
import type { RunContext } from "../../core/src/artifacts.ts";
import { type Category, type NewFinding, type ReviewInput, reviewInputSchema, type ReviewResult } from "../../core/src/findings.ts";
import type { Handler } from "../../core/src/handlers.ts";
import { CapReached, type Runner } from "../../core/src/opencode.ts";
import { isLimit, Stop } from "./ask.ts";
import { collectReview } from "./collect.ts";
import { changesSince, lineText, readDiff } from "./diff.ts";
import { type Candidate, find } from "./find.ts";
import { baseId, group } from "./group.ts";
import { cut, type Shared } from "./prompt.ts";
import { rank } from "./rank.ts";
import { findMissed } from "./missed.ts";
import { recheck, writerWroteLast } from "./recheck.ts";
import { selectFiles } from "./scope.ts";
import { verify } from "./verify.ts";

const WORK_MS = 20 * 60_000;
const EARLY_PART = 0.6;
const MAX_RECHECKS = 30;
const MAX_NOTE = 300;
const MAX_NAME = 200;

/** `early` is for find, group and recheck, so that verify and rank have money left. Open sessions go on. */
export function limited(
  oc: Runner, capUsd: number, deadline: number, now: () => number = Date.now,
): { early: Runner; late: Runner; stopped: () => "cost" | "time" | null } {
  let hit: "cost" | "time" | null = null;
  const upTo = (usd: number): Runner => ({
    costUsd: () => oc.costUsd(),
    async ask(input) {
      try {
        if (now() >= deadline) throw new Stop("time");
        if (oc.costUsd() >= usd) throw new Stop("cost");
        return await oc.ask(input);
      } catch (e) {
        if (e instanceof Stop) hit ??= e.reason;
        else if (e instanceof CapReached) hit ??= "cost";
        throw e;
      }
    },
  });
  return { early: upTo(capUsd * EARLY_PART), late: upTo(capUsd), stopped: () => hit };
}

function freeId(first: string, taken: Set<string>): string {
  let id = first;
  for (let n = 2; taken.has(id); n++) id = `${first}-${n}`;
  return id;
}

export function findingId(path: string, lineText: string, category: Category, taken: Set<string>): string {
  const hash = createHash("sha256").update(`${path}\0${lineText.replace(/\s+/g, "")}\0${category}`).digest("hex");
  return freeId(hash.slice(0, 12), taken);
}

/** 1 note with as many names as fit. */
function nameNote(start: string, names: string[]): string {
  let note = "";
  for (let n = 1; n <= names.length; n++) {
    const more = names.length - n;
    const next = `${start}: ${names.slice(0, n).map((name) => cut(name, MAX_NAME)).join(", ")}${more ? ` and ${more} more` : ""}.`;
    if (next.length > MAX_NOTE) break;
    note = next;
  }
  return note;
}

/** The changes in 1 file since the last reviewed commit. */
const changesIn = (dir: string, context: RunContext, { state }: ReviewInput) => (path: string): string =>
  state?.reviewed ? changesSince(dir, state.reviewed.sha, context.pr.headSha, path) : "";

export async function runReview(context: RunContext, oc: Runner, dir: string, now: () => number = Date.now): Promise<ReviewResult> {
  // After all finders failed the time counts as used, so no recheck session starts for a run that is lost.
  let lost = false;
  const { early, late, stopped } = limited(oc, context.config.capsUsd[context.agent], now() + WORK_MS, () => (lost ? Infinity : now()));
  const input = reviewInputSchema.parse(context.input);
  const { state, known } = input;

  const important = (state?.openImportant ?? []).map((id) => known.find((f) => f.id === id)?.status);
  // Only a push is reviewed incrementally. An opened, reopened or ready PR gets a full review.
  // A finding that was fixed after this state can be back in old lines, for example after a force push to an earlier commit.
  const contextLines = context.config.reviewer.level === "deep" ? 6 : 3;
  let diff = readDiff(dir, context.pr, context.trigger === "pr_pushed" && !important.includes("fixed") ? state : null, contextLines);
  // A retry is a full review, so it is never "not repeated".
  if (!context.command && context.trigger !== "retry" && diff.fingerprint === state?.reviewed?.fingerprint) {
    // A withdrawn finding is no bug and is never posted again, so a full review would not change the result.
    if (important.every((status) => status === "open" || status === "withdrawn")) return { kind: "kept", fingerprint: diff.fingerprint };
    // With the state, the diff would have no changed lines to review.
    diff = readDiff(dir, context.pr, null, contextLines);
  }

  const { files, leftOut, ignored } = selectFiles(diff.files);
  const shared: Shared = { context, input, diff, files };
  const newId = (c: Candidate, taken: Set<string>) =>
    findingId(c.path, lineText(dir, context.pr.headSha, c.path, c.line) ?? c.title, c.category, taken);
  const findAndGroup = async () => {
    if (!files.length) return { groups: [], stillOpen: [], failed: [], matched: [] };
    try {
      const { candidates, failed, matched } = await find(early, shared);
      return { ...(await group(early, shared, candidates, (c) => newId(c, new Set()))), failed, matched };
    } catch (e) {
      // All finders stopped at a limit: the review is not complete, but it did not fail.
      if (!isLimit(e)) {
        lost = true;
        throw e;
      }
      return { groups: [], stillOpen: [], failed: [], matched: [] };
    }
  };
  const [found, checked] = await Promise.all([
    findAndGroup(),
    recheck(early, {
      context, findings: known.filter((f) => f.status === "open"), changes: changesIn(dir, context, input), final: false, limit: MAX_RECHECKS,
    }),
  ]);
  const { verified, skipped, failed } = await verify(late, shared, found.groups);
  const ranked = await rank(late, shared, verified);

  const taken = new Set(known.map((f) => f.id));
  const findings = ranked.posted.map((f): NewFinding => {
    const id = f.returnOf ? freeId(baseId(f.returnOf), taken) : newId(f, taken);
    taken.add(id);
    return {
      id, severity: f.severity, category: f.category, path: f.path, line: f.line,
      title: cut(f.title, 120), explanation: cut(f.explanation, 2000), fix: f.fix === null ? null : cut(f.fix, 2000), reasoning: cut(f.reasoning, 2000),
      inline: files.some((file) => file.path === f.path && file.lines.has(f.line)),
    };
  });

  return {
    kind: "review", mode: diff.mode, fingerprint: diff.fingerprint,
    // When each file was left out, nothing was reviewed.
    incomplete: stopped() ?? (found.failed.length || failed || (!files.length && leftOut.length) ? "error" : null),
    summary: cut(ranked.summary, 1500),
    matchedRules: [...new Set([...found.matched, ...ranked.matched])].slice(0, 20),
    findings,
    // recheckSchema is strict, and disputed is only for the final judgement.
    rechecks: checked.map(({ disputed: _, ...r }) => (r.verdict === "fixed" && found.stillOpen.includes(r.id) ? {
      ...r, verdict: "not_fixed", reason: "The review of this commit found the same bug again.",
      reply: known.some((f) => f.id === r.id && writerWroteLast(f))
        ? "Thank you for your comment. The review of the latest commit found the same bug again, so this thread stays open." : null,
    } : r)),
    notPosted: ranked.notPosted,
    unchecked: skipped,
    notes: [
      ...(files.length || leftOut.length ? [] : ["There are no files to review."]),
      ...(ignored ? [`${ignored} generated or binary ${ignored > 1 ? "files were" : "file was"} not reviewed.`] : []),
      ...(leftOut.length ? [nameNote("Not reviewed, because the diff or the path is too long", leftOut)] : []),
      ...(input.rulesLeftOut.length ? [nameNote("Rules that were not used, because they are too large", input.rulesLeftOut)] : []),
      ...(input.includesMissing.length ? [nameNote("Included files that were not found", input.includesMissing)] : []),
      ...(found.failed.length ? [nameNote("The search for bugs did not finish for these topics", found.failed)] : []),
      ...(failed ? [`Possible findings whose check failed: ${failed}.`] : []),
      ...(skipped ? [`Possible findings that were not checked because of the limits of a review: ${skipped}.`] : []),
      ...ranked.notes,
    ],
  };
}

/** The last judgement after the PR closed, for all findings. An earlier resolved thread is no proof. */
export async function runFinal(context: RunContext, oc: Runner, dir: string): Promise<ReviewResult> {
  const input = reviewInputSchema.parse(context.input);
  const findings = input.reviewed ? input.known : [];
  // The whole cost cap, because no other step follows.
  const { late } = limited(oc, context.config.capsUsd[context.agent], Date.now() + WORK_MS);
  const checked = await recheck(late, { context, findings, changes: changesIn(dir, context, input), final: true, limit: null });
  // Without a review there is no missed bug.
  const missed = await findMissed(late, context, input.reviewed ? input.comments : [], findings);
  return {
    kind: "final",
    outcomes: findings.map(({ id }) => {
      const r = checked.find((c) => c.id === id);
      if (!r) return { id, outcome: "unclear", reason: "The run reached its limit before the check of this finding.", disputed: false };
      return { id, outcome: r.verdict === "withdrawn" ? "not_fixed" : r.verdict, reason: r.reason, disputed: r.disputed };
    }),
    missed,
  };
}

const collect: Handler["collect"] = async (context, gh) => ({ input: await collectReview(context, gh, gh.appSlug) });
const review: Handler = {
  stage: "reviewer.find", collect,
  run: async (context, oc, dir) => ({ actions: [], review: await runReview(context, oc, dir) }),
};

export const reviewerHandlers: Record<string, Handler> = {
  "reviewer:pr_opened": review,
  "reviewer:pr_pushed": review,
  "command:review": review,
  "command:review always": review,
  "command:review once": review,
  "reviewer:retry": review,
  "reviewer:pr_closed": {
    stage: "judge", collect,
    run: async (context, oc, dir) => ({ actions: [], review: await runFinal(context, oc, dir) }),
  },
  // The publish job saves the text of the comment. No model runs, so the stage only fills the run row.
  "command:feedback": { stage: "suggest", run: async () => ({ actions: [], review: { kind: "feedback" } }) },
};
