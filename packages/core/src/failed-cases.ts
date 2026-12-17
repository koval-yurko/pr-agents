import type { Store, FailedCaseRow } from "./store.ts";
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
