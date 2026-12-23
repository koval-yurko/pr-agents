import type { RunContext } from "./artifacts.ts";
import {
  byWriter, type CheckFinding, decodeFindingMarker, encodeFindingMarker, type KnownFinding, type NewFinding, reviewInputSchema, type ReviewResult, reviewStateSchema, type ReviewState, type Subscription,
} from "./findings.ts";
import { type Annotation, type GitHub, InvalidReviewComment, type Thread } from "./github.ts";
import { checkReview } from "./publish-validate.ts";
import { countText, countTitle, plainText, renderCheck, renderComment, renderReviewBody, type Row, safeText, SEVERITIES, titleOf } from "./review-render.ts";
import { stripMarkers } from "./state.ts";
import { AGENTS } from "./types.ts";

const MAX_STORED = 30;
const MAX_DETAIL = 500;

type Review = Extract<ReviewResult, { kind: "review" }>;
type Posted = NewFinding & { inline: boolean };
export type ReviewGitHub = Pick<GitHub,
  "appSlug" | "reviewThreads" | "createReview" | "createReviewComment" | "replyToComment" | "editReviewComment" | "resolveThread" | "checkRun" | "readState">;
export interface Published {
  /** After a GitHub error: only the findings that were posted. */
  findings: Posted[];
  githubError: unknown;
}

const UNFINISHED = {
  cost: "Review did not finish: it reached the cost limit",
  time: "Review did not finish: it reached the time limit",
  error: "Review did not finish: a part of this PR was not reviewed",
};

const AGAIN = "Comment `@pr-agents review` to run the review again.";
const PART_LEFT = "A part of this PR was not reviewed.";

/** Throws InvalidResult before any write. Does not throw on a GitHub error: the caller still has work to do. */
export async function publishReview(context: RunContext, review: ReviewResult, gh: ReviewGitHub): Promise<Published> {
  checkReview(context, review);
  const findings: Posted[] = [];
  if (review.kind === "final" || review.kind === "feedback") return { findings, githubError: undefined };
  try {
    await write(context, review, gh, findings);
    return { findings, githubError: undefined };
  } catch (githubError) {
    return { findings, githubError };
  }
}

async function write(context: RunContext, review: Extract<ReviewResult, { kind: "review" | "kept" }>, gh: ReviewGitHub, posted: Posted[]): Promise<void> {
  // Without the name each thread would look gone, and the check would say that there are no issues.
  if (!gh.appSlug) throw new Error("APP_SLUG is empty, so the threads of this App cannot be found");
  const { state, known } = reviewInputSchema.parse(context.input);
  const { number, headSha } = context.pr;
  const threads = new Map<string, Thread>();
  for (const t of await gh.reviewThreads(number, gh.appSlug)) {
    const marker = decodeFindingMarker(t.body);
    if (marker) threads.set(marker.id, t);
  }
  const open = known.filter((f) => f.status === "open" && (!f.inline || threads.get(f.id)?.isResolved === false));
  // The subscription is read just before the write, so a command from during the run is not lost.
  const check = async (c: Parameters<typeof renderCheck>[0], annotations: Annotation[] = [], unfinished = false) => {
    const subscription = await currentSubscription(context, state, gh);
    const rendered = renderCheck({ ...c, state: c.state && withSubscription(c.state, subscription) });
    // The person who reads an unfinished check needs the way to ask again. An unfinished review blocks a required check.
    await gh.checkRun(headSha, {
      name: AGENTS.reviewer.checkName!, conclusion: unfinished ? "action_required" : "neutral", ...rendered, summary: unfinished ? `${rendered.summary} ${AGAIN}` : rendered.summary, annotations,
    });
  };

  if (review.kind === "kept") {
    const title = state!.partial ? "Review not repeated: a part of this PR was not reviewed"
      : open.some((f) => f.severity === "important") ? "Review not repeated: earlier findings are still open"
        : "Review skipped: no new changes";
    // The content is the same. With the old commit, the next push after a rebase would get a full review.
    const next = { ...state!, reviewed: { ...state!.reviewed!, sha: headSha } };
    await check({ title, open, lines: state!.partial ? [PART_LEFT] : [], state: next, severityLine: !state!.partial });
    return;
  }

  await postFindings(context, review, gh, threads, posted);
  await postReplies(context, review, gh, threads, open);
  const { closed, notes } = await resolveThreads(review, gh, threads, open);

  // Only now: after an error above, the caller must not count them as posted.
  const withoutThread = review.findings.filter((f) => !posted.some((p) => p.id === f.id)).map((f) => ({ ...f, inline: false }));
  const added = review.findings.map((f): Row & { id: string } => f);
  const stillOpen = [...open.filter((f) => !closed.has(f.id)).map((f) => ({ ...f, title: f.title + (notes.get(f.id) ?? "") })), ...added];

  const stored = [
    ...known.filter((f) => !f.inline).map((f): CheckFinding => ({
      id: f.id, run: f.run, severity: f.severity, category: f.category, path: f.path, line: f.line, title: f.title, detail: f.body,
      status: closed.get(f.id) ?? f.status as CheckFinding["status"],
    })),
    ...withoutThread.map((f): CheckFinding => ({
      id: f.id, run: context.runId, severity: f.severity, category: f.category, path: f.path, line: f.line,
      title: titleOf(f.title), detail: f.explanation.slice(0, MAX_DETAIL).toWellFormed(), status: "open",
    })),
  ].sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open")
    || SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)).slice(0, MAX_STORED);
  const next = nextState(context, review, state, stillOpen.filter((f) => f.severity === "important").map((f) => f.id), stored);

  const notPosted = countText(review.notPosted);
  await check({
    title: review.incomplete ? UNFINISHED[review.incomplete]
      : review.unchecked && !stillOpen.length ? "No confirmed issues, but not all possible issues were checked"
      : next.partial && !stillOpen.length ? "Found no issues in the new changes" : countTitle(stillOpen),
    open: stillOpen,
    lines: [
      safeText(review.summary),
      [closed.size ? `Resolved in this review: ${closed.size}` : "", notPosted && `Not posted: ${notPosted}`].filter(Boolean).join(" · "),
      next.partial ? PART_LEFT : "",
      review.notes.map((n) => `- ${plainText(n)}`).join("\n"),
    ],
    state: next,
    severityLine: !review.incomplete && !next.partial,
  }, withoutThread.map(annotation), !!review.incomplete);
  posted.push(...withoutThread);
}

async function postFindings(context: RunContext, review: Review, gh: ReviewGitHub, threads: Map<string, Thread>, posted: Posted[]): Promise<void> {
  const { number, headSha } = context.pr;
  const inline = review.findings.filter((f) => f.inline);
  // A second try of this job finds the comments of the first one.
  posted.push(...inline.filter((f) => threads.has(f.id)));
  const missing = inline.filter((f) => !threads.has(f.id));
  if (!missing.length) return;
  const comment = (f: NewFinding) => ({ path: f.path, line: f.line, body: renderComment(f, context.runId) });
  try {
    await gh.createReview(number, headSha, renderReviewBody(review), missing.map(comment));
    posted.push(...missing);
  } catch (e) {
    if (!(e instanceof InvalidReviewComment)) throw e;
    for (const f of missing) {
      try {
        await gh.createReviewComment(number, headSha, comment(f));
        posted.push(f);
      } catch (e) {
        if (!(e instanceof InvalidReviewComment)) throw e;
      }
    }
  }
}

/** Nobody wrote in the thread after collect, so the recheck saw all comments. */
const sawAll = (f: KnownFinding, thread: Thread): boolean => thread.replies.at(-1)?.githubId === f.replies.at(-1)?.githubId;

/** 1 reply, only when the last comment is from a person with write access. */
async function postReplies(context: RunContext, review: Review, gh: ReviewGitHub, threads: Map<string, Thread>, open: KnownFinding[]): Promise<void> {
  for (const r of review.rechecks) {
    const finding = open.find((f) => f.id === r.id);
    const last = finding?.replies.at(-1);
    const thread = threads.get(r.id);
    const body = safeText(r.reply ?? "");
    if (r.verdict === "fixed" || r.verdict === "withdrawn" || !body || !thread || !last) continue;
    if (byWriter(last) && sawAll(finding!, thread)) await gh.replyToComment(context.pr.number, thread.commentId, body);
  }
}

function withClosed(body: string, closed?: "fixed" | "withdrawn"): string {
  const { closed: _old, ...marker } = decodeFindingMarker(body)!;
  return `${stripMarkers(body).trimEnd()}\n\n${encodeFindingMarker(closed ? { ...marker, closed } : marker)}`;
}

const warn = (text: string, e: unknown) =>
  console.warn(`::warning::${text}: ${(e as Error).message.slice(0, 500).replaceAll("\n", " ")}`);

/** With `closed` on an open thread, a later resolve by a person would count as ours, and the bug could be posted again. */
async function removeClosed(gh: ReviewGitHub, id: string, thread: Thread): Promise<void> {
  await gh.editReviewComment(thread.commentId, withClosed(thread.body))
    .catch((e) => warn(`The marker of finding ${id} could not be corrected`, e));
}

/** `closed` has the findings that are done now, `notes` a text for each one whose thread stays open. */
async function resolveThreads(review: Review, gh: ReviewGitHub, threads: Map<string, Thread>, open: KnownFinding[]) {
  const closed = new Map<string, "fixed" | "withdrawn">();
  const notes = new Map<string, string>();
  for (const { id, verdict } of review.rechecks) {
    const finding = open.find((f) => f.id === id);
    if (!finding) continue;
    const done = verdict === "fixed" || verdict === "withdrawn";
    const thread = finding.inline ? threads.get(id)! : null;
    if (thread && (!done || !sawAll(finding, thread))) {
      if (decodeFindingMarker(thread.body)!.closed) await removeClosed(gh, id, thread);
      continue;
    }
    if (!done) continue;
    if (thread) {
      await gh.editReviewComment(thread.commentId, withClosed(thread.body, verdict));
      try {
        await gh.resolveThread(thread.threadId);
      } catch (e) {
        warn(`The thread of finding ${id} could not be resolved`, e);
        await removeClosed(gh, id, thread);
        notes.set(id, ` (${verdict}, but the thread could not be resolved)`);
        continue;
      }
    }
    closed.set(id, verdict);
  }
  return { closed, notes };
}

const COMMAND_SUBSCRIPTION: Record<string, Subscription> = { "review always": "always", "review once": "stopped" };

/** A subscription command sets it. Else the newest marker wins, because a `review stop` can come while this review runs. */
async function currentSubscription(context: RunContext, state: ReviewState | null, gh: ReviewGitHub): Promise<Subscription> {
  const set = COMMAND_SUBSCRIPTION[context.command?.name ?? ""];
  if (set) return set;
  const old = state?.subscription ?? "default";
  try {
    const fresh = reviewStateSchema.safeParse(await gh.readState("reviewer", context.pr.number)).data;
    return fresh ? fresh.subscription ?? "default" : old;
  } catch (e) {
    warn("The subscription could not be read again", e);
    return old;
  }
}

/** The field is left out when it is "default". */
function withSubscription(state: ReviewState, subscription: Subscription): ReviewState {
  const { subscription: _old, ...rest } = state;
  return subscription === "default" ? rest : { ...rest, subscription };
}

function nextState(context: RunContext, review: Review, old: ReviewState | null, openImportant: string[], findings: CheckFinding[]): ReviewState {
  const { headSha, baseRef } = context.pr;
  const moved = { reviewed: { sha: headSha, baseRef, fingerprint: review.fingerprint }, incomplete: 0, openImportant };
  const partial = old?.partial ? { partial: true as const } : {};
  if (!review.incomplete) {
    return { v: 1, ...moved, findings, ...(review.unchecked ? { partial: true } : review.mode === "incremental" ? partial : {}) };
  }
  const incomplete = (old?.incomplete ?? 0) + (review.incomplete === "error" ? 0 : 1);
  // Else 1 large PR uses the budget again with each push.
  if (review.incomplete !== "error" && incomplete >= 2) return { v: 1, ...moved, findings, partial: true };
  return {
    v: 1, reviewed: old?.reviewed ?? null, incomplete, openImportant: old?.openImportant ?? [], findings, ...partial,
  };
}

/** GitHub shows an annotation as plain text. */
function annotation(f: NewFinding): Annotation {
  const title = safeText(titleOf(f.title));
  return {
    path: f.path, line: f.line, level: f.severity === "important" ? "warning" : "notice", title: title.slice(0, 255).toWellFormed(),
    message: [safeText(f.explanation), f.fix && `Suggested fix: ${safeText(f.fix)}`].filter(Boolean).join("\n\n") || title,
  };
}
