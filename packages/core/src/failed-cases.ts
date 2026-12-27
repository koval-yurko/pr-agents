import { createTraceId } from "@langfuse/tracing";
import { cut } from "../../reviewer/src/prompt.ts";
import type { RunContext } from "./artifacts.ts";
import { byWriter, isWriter, type ReviewInput, type ReviewResult } from "./findings.ts";
import type { Store, FailedCaseRow, LatestRun } from "./store.ts";
import { sendCaseTrace } from "./traces.ts";

export const QUEUE = "pr-agents-failed-cases";
const TIME_LIMIT_MS = 10_000;

const warn = (what: string, e: unknown) =>
  console.warn(`::warning::Langfuse ${what} failed: ${(e as Error).message.slice(0, 300).replaceAll("\n", " ")}`);

/** Reads the same LANGFUSE_* variables as sendScores. */
function api(fetch: typeof globalThis.fetch) {
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY } = process.env;
  const authorization = `Basic ${btoa(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`)}`;
  return async (path: string, body?: unknown) => {
    const res = await fetch(new URL(path, LANGFUSE_BASE_URL), {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: { authorization, "content-type": "application/json" }, signal: AbortSignal.timeout(TIME_LIMIT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
    return await res.json() as any;
  };
}

/** The ID of the review queue, found by its name. null after an error or when the queue is missing. */
export async function queueId(fetch = globalThis.fetch): Promise<string | null> {
  try {
    const list = await api(fetch)("/api/public/annotation-queues?limit=100");
    const id = (list.data as { id: string; name: string }[]).find((q) => q.name === QUEUE)?.id;
    if (!id) console.warn(`::warning::Langfuse queue ${QUEUE} is missing`);
    return id ?? null;
  } catch (e) {
    warn("queue list", e);
    return null;
  }
}

/** Sends a trace and adds a queue item for each row. Returns the number of queued rows. Does not throw. */
export async function queueCases(
  rows: FailedCaseRow[],
  deps: { markQueued: Store["markQueued"]; sendCaseTrace?: typeof sendCaseTrace; fetch?: typeof globalThis.fetch },
): Promise<number> {
  if (!rows.length) return 0;
  const fetch = deps.fetch ?? globalThis.fetch;
  const id = await queueId(fetch);
  if (!id) return 0;
  const send = deps.sendCaseTrace ?? sendCaseTrace;
  let queued = 0;
  for (const row of rows) {
    try {
      if (!await send(row)) continue;
      const item = await api(fetch)(`/api/public/annotation-queues/${id}/items`, { objectId: row.trace_id, objectType: "TRACE" });
      if (await deps.markQueued(row.trace_id, item.id)) queued++;
    } catch (e) {
      warn("queue item", e);
    }
  }
  return queued;
}

export type FinalOutcome = Extract<ReviewResult, { kind: "final" }>["outcomes"][number];

/**
 * The candidates that a closed PR shows. The outcomes and the missed IDs come from the untrusted result,
 * so each candidate also needs the trusted word of a writer in the input.
 */
export async function closeCandidates(
  context: RunContext, input: ReviewInput, outcomes: FinalOutcome[], missed: { commentId: string; reason: string }[],
): Promise<FailedCaseRow[]> {
  const { repo, pr } = context;
  const row = async (source: FailedCaseRow["source"], key: string, rest: Pick<FailedCaseRow, "finding_id" | "expected" | "evidence" | "head_sha">): Promise<FailedCaseRow> => ({
    repo, pr: pr.number, source, key, agent: "reviewer", base_sha: pr.baseSha, ...rest, title: cut(pr.title, 200),
    review_trace_id: context.traceId, trace_id: await createTraceId(`failed-case:${repo}#${pr.number}:${source}:${key}`), queue_item_id: null,
  });
  const rows: FailedCaseRow[] = [];
  for (const o of outcomes) {
    const f = input.known.find((k) => k.id === o.id);
    if (!f || o.outcome !== "not_fixed") continue;
    const replies = f.replies.filter(byWriter);
    const down = f.reactions.some((r) => r.value === "down" && isWriter(r.by));
    if (!down && !(o.disputed && replies.length)) continue;
    rows.push(await row("wrong_finding", f.id, {
      finding_id: f.id, head_sha: pr.headSha, expected: { bugs: [], notBugs: [{ path: f.path, line: f.line }] },
      evidence: { finding: cut(f.title, 1000), replies: replies.map((r) => cut(r.body, 1000)) },
    }));
  }
  for (const m of missed) {
    const c = input.comments.find((c) => c.githubId === m.commentId && isWriter(c.by));
    if (!c) continue;
    // The bug was in the commit of the comment; the final head may have fixed it already.
    rows.push(await row("missed_comment", `comment:${c.githubId}`, {
      finding_id: null, head_sha: c.commitId, expected: { bugs: [{ path: c.path, line: c.line, description: cut(c.body, 300) }], notBugs: [] },
      evidence: { comment: cut(c.body, 1000), reason: cut(m.reason, 1000) },
    }));
  }
  return rows;
}

/** The Langfuse project of the keys. null after an error: then a run shows its trace ID, not a link. */
export async function projectId(fetch = globalThis.fetch): Promise<string | null> {
  try {
    return (await api(fetch)("/api/public/projects")).data[0]?.id ?? null;
  } catch (e) {
    warn("project read", e);
    return null;
  }
}

/** A trusted `@pr-agents feedback` note. The person in the queue reads the runs and decides which agent failed, if any. */
export async function feedbackCase(context: RunContext, by: string, runs: LatestRun[], project: string | null): Promise<FailedCaseRow> {
  const { repo, pr } = context;
  const base = process.env.LANGFUSE_BASE_URL;
  return {
    repo, pr: pr.number, source: "feedback", key: `command:${context.commentId}`, agent: null, finding_id: null,
    base_sha: pr.baseSha, head_sha: pr.headSha, title: cut(pr.title, 200), expected: {},
    evidence: {
      note: cut(context.command!.arg, 2000), by, pr: `https://github.com/${repo}/pull/${pr.number}`,
      runs: runs.map((r) => ({ ...r, trace: base && project ? new URL(`/project/${project}/traces/${r.trace_id}`, base).href : r.trace_id })),
    },
    // The newest Reviewer run that is not a command, because a command run (also an earlier feedback) reviews nothing.
    review_trace_id: runs.find((r) => r.agent === "reviewer" && r.trigger !== "command")?.trace_id ?? null,
    trace_id: await createTraceId(`failed-case:${repo}#${pr.number}:feedback:${context.commentId}`), queue_item_id: null,
  };
}
