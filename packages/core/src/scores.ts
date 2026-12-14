import { createTraceId } from "@langfuse/tracing";
import type { RunContext } from "./artifacts.ts";
import { isWriter, reviewInputSchema, type ReviewResult } from "./findings.ts";

const TIME_LIMIT_MS = 10_000;
/** The Langfuse client sends at most this number in 1 request. */
const BATCH = 100;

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

/** The scores of a closed PR. A second close gives the same IDs and times, so it replaces the first scores. */
export async function closeScores(
  context: RunContext, outcomes: Extract<ReviewResult, { kind: "final" }>["outcomes"], prCostUsd: number | null,
): Promise<Score[]> {
  const { known } = reviewInputSchema.parse(context.input);
  const { repo, pr } = context;
  const rest = { timestamp: pr.createdAt, metadata: { repo, model: context.config.models["reviewer.find"].model } };
  const scores: Score[] = [];
  for (const f of known) {
    const traceId = await createTraceId(f.run);
    const add = (name: Score["name"], yes: boolean) =>
      scores.push({ id: `${f.run}-${f.id}-${name}`, traceId, name, value: Number(yes), dataType: "BOOLEAN", ...rest });
    add("finding_thumbs_down", f.reactions.some((r) => r.value === "down" && isWriter(r.by)));
    const outcome = outcomes.find((o) => o.id === f.id)?.outcome;
    if (outcome === "fixed" || outcome === "not_fixed") add("finding_fixed", outcome === "fixed");
  }
  // Not the run in the ID: each close is another run, and the PR would count 2 times.
  const add = (name: Score["name"], value: number) =>
    scores.push({ id: `${repo}#${pr.number}-${name}`, traceId: context.traceId, name, value, dataType: "NUMERIC", ...rest });
  add("pr_findings", known.length);
  if (prCostUsd !== null) add("pr_cost_usd", prCostUsd);
  return scores;
}

/** Reads the same environment variables as sendTrace. Does not throw: lost scores must not stop the publish job. */
export async function sendScores(scores: Score[], fetch = globalThis.fetch): Promise<void> {
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY } = process.env;
  const signal = AbortSignal.timeout(TIME_LIMIT_MS);
  for (let at = 0; at < scores.length; at += BATCH) {
    try {
      const res = await fetch(new URL("/api/public/scores", LANGFUSE_BASE_URL), {
        method: "POST",
        headers: { authorization: `Basic ${btoa(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`)}`, "content-type": "application/json" },
        body: JSON.stringify(scores.slice(at, at + BATCH)),
        signal,
      });
      // 207: Langfuse refused a part of the list.
      if (!res.ok || res.status === 207) throw new Error(`HTTP ${res.status} ${await res.text()}`);
    } catch (e) {
      console.warn(`::warning::Langfuse scores failed: ${(e as Error).message.slice(0, 300).replaceAll("\n", " ")}`);
    }
  }
}
