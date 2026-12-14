import { createTraceId } from "@langfuse/tracing";
import type { RunContext } from "./artifacts.ts";
import { isWriter, reviewInputSchema, type ReviewResult } from "./findings.ts";

const TIME_LIMIT_MS = 10_000;
/** The Langfuse client sends at most this number in 1 request. */
const BATCH = 100;
/** Langfuse removes only 1 score in 1 request, so some go at the same time. */
const REMOVE_BATCH = 10;

export interface Score {
  id: string;
  traceId: string;
  name: "finding_fixed" | "finding_thumbs_down" | "pr_findings" | "pr_cost_usd";
  value: number;
  dataType: "NUMERIC" | "BOOLEAN";
  /** Langfuse replaces a score only when the ID, the name and the day of this time are the same. */
  timestamp: string;
  metadata: { repo: string; model: string };
}

/** `remove` has the IDs of the scores that this close does not give. An earlier close may have sent them. */
export interface CloseScores { scores: Score[]; remove: string[] }

/** The scores of a closed PR. The same score of a second close has the same ID and time, so it replaces the first one. */
export async function closeScores(
  context: RunContext, outcomes: Extract<ReviewResult, { kind: "final" }>["outcomes"], prCostUsd: number | null,
): Promise<CloseScores> {
  const { known } = reviewInputSchema.parse(context.input);
  const { repo, pr } = context;
  const rest = { timestamp: pr.createdAt, metadata: { repo, model: context.config.models["reviewer.find"].model } };
  const scores: Score[] = [];
  const remove: string[] = [];
  for (const f of known) {
    const traceId = await createTraceId(f.run);
    const add = (name: Score["name"], yes: boolean | null) => {
      const id = `${f.run}-${f.id}-${name}`;
      if (yes === null) remove.push(id);
      else scores.push({ id, traceId, name, value: Number(yes), dataType: "BOOLEAN", ...rest });
    };
    add("finding_thumbs_down", f.reactions.some((r) => r.value === "down" && isWriter(r.by)));
    const outcome = outcomes.find((o) => o.id === f.id)?.outcome;
    add("finding_fixed", outcome === "fixed" ? true : outcome === "not_fixed" ? false : null);
  }
  const add = (name: Score["name"], value: number | null) => {
    // Not the run in the ID: each close is another run, and the PR would count 2 times.
    const id = `${repo}#${pr.number}-${name}`;
    if (value === null) remove.push(id);
    else scores.push({ id, traceId: context.traceId, name, value, dataType: "NUMERIC", ...rest });
  };
  add("pr_findings", known.length);
  add("pr_cost_usd", prCostUsd);
  return { scores, remove };
}

/** Reads the same environment variables as sendTrace. Does not throw: lost scores must not stop the publish job. */
export async function sendScores({ scores, remove }: CloseScores, fetch = globalThis.fetch): Promise<void> {
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY } = process.env;
  const signal = AbortSignal.timeout(TIME_LIMIT_MS);
  const authorization = `Basic ${btoa(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`)}`;
  const orWarn = (call: Promise<unknown>) => call.catch((e: Error) =>
    console.warn(`::warning::Langfuse scores failed: ${e.message.slice(0, 300).replaceAll("\n", " ")}`));
  const post = async (batch: Score[]) => {
    const res = await fetch(new URL("/api/public/scores", LANGFUSE_BASE_URL), {
      method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(batch), signal,
    });
    // 207: Langfuse refused a part of the list.
    if (!res.ok || res.status === 207) throw new Error(`HTTP ${res.status} ${await res.text()}`);
  };
  const removeOne = async (id: string) => {
    const res = await fetch(new URL(`/api/public/scores/${encodeURIComponent(id)}`, LANGFUSE_BASE_URL), { method: "DELETE", headers: { authorization }, signal });
    // 404: no earlier close sent this score.
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status} ${await res.text()}`);
  };
  for (let at = 0; at < scores.length; at += BATCH) await orWarn(post(scores.slice(at, at + BATCH)));
  for (let at = 0; at < remove.length; at += REMOVE_BATCH) await Promise.all(remove.slice(at, at + REMOVE_BATCH).map((id) => orWarn(removeOne(id))));
}
