// The Langfuse dataset of the eval cases and the scores of the experiment items.
// Reads LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY. Only queueScores throws.
import type { EvalCase } from "./replay.ts";

export const DATASET = "pr-agents-reviewer";
const TIME_LIMIT_MS = 10_000;

async function call(path: string, body?: unknown): Promise<unknown> {
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY } = process.env;
  const res = await fetch(new URL(path, LANGFUSE_BASE_URL), {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Basic ${btoa(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`)}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIME_LIMIT_MS),
  });
  // 207: Langfuse refused a part of the list.
  if (!res.ok || res.status === 207) throw new Error(`${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

const warn = (e: Error) => console.warn(`::warning::Langfuse failed: ${e.message.slice(0, 300).replaceAll("\n", " ")}`);

/** Creates the dataset when it is new. Returns its ID, or "" when Langfuse failed. */
export async function ensureDataset(name: string): Promise<string> {
  // An existing dataset may refuse the create, so the ID comes from the read.
  await call("/api/public/v2/datasets", { name }).catch(() => {});
  try {
    return ((await call(`/api/public/v2/datasets/${encodeURIComponent(name)}`)) as { id: string }).id;
  } catch (e) { warn(e as Error); return ""; }
}

/** Creates or updates 1 item for each case. The item ID is the case ID. */
export async function upsertItems(name: string, cases: EvalCase[]): Promise<void> {
  for (const c of cases) {
    await call("/api/public/dataset-items", {
      datasetName: name, id: c.id,
      input: { repo: c.repo, base: c.base, head: c.head, title: c.title },
      expectedOutput: { bugs: c.bugs, notBugs: c.notBugs },
      metadata: { branch: c.branch },
      // An upsert without a status keeps an archived item archived.
      status: "ACTIVE",
    }).catch(warn);
  }
}

/** Archives the item. The other fields of the item stay. */
export async function archiveItem(name: string, id: string): Promise<void> {
  await call("/api/public/dataset-items", { datasetName: name, id, status: "ARCHIVED" }).catch(warn);
}

/** All failed_case scores of the review queue. Throws, because a lost read must fail the sync. */
export async function queueScores(queueId: string): Promise<{ traceId: string; value: "confirmed" | "rejected"; at: string }[]> {
  const out: { traceId: string; value: "confirmed" | "rejected"; at: string }[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ queueId, name: "failed_case", fields: "details,subject,annotation", limit: "100", ...(cursor ? { cursor } : {}) });
    const page = await call(`/api/public/v3/scores?${query}`) as {
      data: { subject: { kind: string; id: string }; value: unknown; timestamp: string; updatedAt: string }[]; meta: { cursor?: string };
    };
    for (const s of page.data) {
      if (s.subject.kind !== "trace" || (s.value !== "confirmed" && s.value !== "rejected")) continue;
      // An edited annotation can keep its timestamp, so the later of the 2 times counts.
      const at = Date.parse(s.updatedAt) > Date.parse(s.timestamp) ? s.updatedAt : s.timestamp;
      out.push({ traceId: s.subject.id, value: s.value, at });
    }
    cursor = page.meta.cursor;
  } while (cursor);
  return out;
}

/** 1 request for each score: the endpoint takes 1 score. */
export async function sendItemScores(scores: { traceId: string; observationId: string; name: string; value: number }[]): Promise<void> {
  for (const s of scores) await call("/api/public/scores", { ...s, dataType: "NUMERIC" }).catch(warn);
}

/** The link to the experiment run in the Langfuse app, or "" when Langfuse failed. */
export async function runUrl(datasetId: string, experimentId: string): Promise<string> {
  try {
    const project = ((await call("/api/public/projects")) as { data: { id: string }[] }).data[0]!.id;
    return new URL(`/project/${project}/datasets/${datasetId}/runs/${experimentId}`, process.env.LANGFUSE_BASE_URL).href;
  } catch (e) { warn(e as Error); return ""; }
}
