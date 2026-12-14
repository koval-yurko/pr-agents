import type { RunContext } from "./artifacts.ts";
import {
  byWriter, type CheckFinding, decodeFindingMarker, encodeFindingMarker, type KnownFinding, type NewFinding, reviewInputSchema, type ReviewResult, type ReviewState,
} from "./findings.ts";
import { type Annotation, type GitHub, InvalidReviewComment, type Thread } from "./github.ts";
import { checkReview } from "./publish-validate.ts";
import { countText, countTitle, oneLine, plainText, renderCheck, renderComment, renderReviewBody, type Row, safeText, titleOf } from "./review-render.ts";
import { stripMarkers } from "./state.ts";
import { AGENTS } from "./types.ts";

const MAX_STORED = 30;
const MAX_DETAIL = 500;

type Review = Extract<ReviewResult, { kind: "review" }>;
type Posted = NewFinding & { inline: boolean };
export type ReviewGitHub = Pick<GitHub,
  "appSlug" | "reviewThreads" | "createReview" | "createReviewComment" | "replyToComment" | "editReviewComment" | "resolveThread" | "checkRun">;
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
  const check = async (c: Parameters<typeof renderCheck>[0], annotations: Annotation[] = []) =>
    gh.checkRun(headSha, { name: AGENTS.reviewer.checkName!, conclusion: "neutral", ...renderCheck(c), annotations });

  if (review.kind === "kept") {
    const title = state!.partial ? "Review not repeated: a part of this PR was not reviewed"
      : open.some((f) => f.severity === "important") ? "Review not repeated: earlier findings are still open"
        : "Review skipped: no new changes";
    await check({ title, open, lines: [], state, severityLine: !state!.partial });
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
  ].sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open")).slice(0, MAX_STORED);
  const next = nextState(context, review, state, stillOpen.filter((f) => f.severity === "important").map((f) => f.id), stored);

  const notPosted = countText(review.notPosted);
  await check({
    title: review.incomplete ? UNFINISHED[review.incomplete] : countTitle(stillOpen),
    open: stillOpen,
    lines: [
      safeText(review.summary),
      [closed.size ? `Resolved in this review: ${closed.size}` : "", notPosted && `Not posted: ${notPosted}`].filter(Boolean).join(" · "),
      review.incomplete && next.partial && next.incomplete === 0 ? "A part of this PR was not reviewed." : "",
      review.notes.map((n) => `- ${plainText(n)}`).join("\n"),
    ],
    state: next,
    severityLine: !review.incomplete,
  }, withoutThread.map(annotation));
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

/** 1 reply, only when the last comment is from a person with write access and nobody wrote after collect. */
async function postReplies(context: RunContext, review: Review, gh: ReviewGitHub, threads: Map<string, Thread>, open: KnownFinding[]): Promise<void> {
  for (const r of review.rechecks) {
    const last = open.find((f) => f.id === r.id)?.replies.at(-1);
    const thread = threads.get(r.id);
    const body = safeText(r.reply ?? "");
    if (r.verdict === "fixed" || r.verdict === "withdrawn" || !body || !thread || !last) continue;
    if (byWriter(last) && thread.replies.at(-1)?.githubId === last.githubId) await gh.replyToComment(context.pr.number, thread.commentId, body);
  }
}

/** `closed` has the findings that are done now, `notes` a text for each one whose thread stays open. */
async function resolveThreads(review: Review, gh: ReviewGitHub, threads: Map<string, Thread>, open: KnownFinding[]) {
  const closed = new Map<string, "fixed" | "withdrawn">();
  const notes = new Map<string, string>();
  for (const { id, verdict } of review.rechecks) {
    const finding = open.find((f) => f.id === id);
    if (!finding || (verdict !== "fixed" && verdict !== "withdrawn")) continue;
    if (finding.inline) {
      const thread = threads.get(id)!;
      const marker = encodeFindingMarker({ ...decodeFindingMarker(thread.body)!, closed: verdict });
      await gh.editReviewComment(thread.commentId, `${stripMarkers(thread.body).trimEnd()}\n\n${marker}`);
      try {
        await gh.resolveThread(thread.threadId);
      } catch (e) {
        console.warn(`::warning::The thread of finding ${id} could not be resolved: ${(e as Error).message.slice(0, 500).replaceAll("\n", " ")}`);
        notes.set(id, ` (${verdict}, but the thread could not be resolved)`);
        continue;
      }
    }
    closed.set(id, verdict);
  }
  return { closed, notes };
}

function nextState(context: RunContext, review: Review, old: ReviewState | null, openImportant: string[], findings: CheckFinding[]): ReviewState {
  const { headSha, baseRef } = context.pr;
  const moved = { reviewed: { sha: headSha, baseRef, fingerprint: review.fingerprint }, incomplete: 0, openImportant };
  if (!review.incomplete) return { v: 1, ...moved, findings };
  const incomplete = (old?.incomplete ?? 0) + (review.incomplete === "error" ? 0 : 1);
  // Else 1 large PR uses the budget again with each push.
  if (review.incomplete !== "error" && incomplete >= 2) return { v: 1, ...moved, findings, partial: true };
  return {
    v: 1, reviewed: old?.reviewed ?? null, incomplete, openImportant: old?.openImportant ?? [], findings, ...(old?.partial ? { partial: true as const } : {}),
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
