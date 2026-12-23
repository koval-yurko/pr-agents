import { AGENTS, THIN_WORKFLOW_NAME } from "./types.ts";

export interface RawChecks {
  checkRuns: { id: number; name: string; status: string; conclusion: string | null; startedAt: string | null; appId: number; appSlug: string; suiteId: number; title: string; summary: string; url: string }[];
  statuses: { context: string; state: string; description: string; url: string; updatedAt: string }[];
  workflowRuns: { id: number; name: string; suiteId: number; event: string }[];
}
export interface FailingCheck { key: string; name: string; title: string; summary: string; url: string; workflow: string | null; jobIds: number[]; passedBefore: boolean }
export interface HeadChecks { running: string[]; failing: FailingCheck[]; workflows: string[]; review: { state: "none" | "pending" | "done"; slug: string | null } }

export const ACTIONS_APP_ID = 15368;
const RUNNING = ["queued", "in_progress", "pending", "requested"];
const FAILED = ["failure", "timed_out"];
const STALE_MS = 60 * 60 * 1000;

export function readChecks(raw: RawChecks, i: { ownAppIds: number[]; reviewerAppId: number; now: Date }): HeadChecks {
  // Suite ID 0 means that GitHub gave none, so it matches nothing.
  const known = raw.workflowRuns.filter((w) => w.suiteId !== 0);
  const wfBySuite = new Map(known.map((w) => [w.suiteId, w]));
  const thinSuites = new Set(known.filter((w) => w.name === THIN_WORKFLOW_NAME).map((w) => w.suiteId));
  const thinPrSuites = new Set(known.filter((w) => w.name === THIN_WORKFLOW_NAME && w.event === "pull_request").map((w) => w.suiteId));
  const reviewName = AGENTS.reviewer.checkName;

  // The newest check decides: the Reviewer posts it as in_progress when a review starts, also after an older result on the same commit.
  const reviewRun = raw.checkRuns.filter((c) => c.appId === i.reviewerAppId && c.name === reviewName).reduce<typeof raw.checkRuns[number] | undefined>((a, b) => (a && a.id > b.id ? a : b), undefined);
  const pending = reviewRun ? reviewRun.status !== "completed"
    : raw.checkRuns.some((c) => thinPrSuites.has(c.suiteId) && c.name.startsWith("reviewer / ") && c.status !== "completed");
  const review: HeadChecks["review"] = reviewRun && !pending ? { state: "done", slug: reviewRun.appSlug } : { state: pending ? "pending" : "none", slug: null };

  // A key holds 1 group for each workflow name and event (Actions), so a push run and a pull_request run both count.
  const groups = new Map<string, typeof raw.checkRuns[number][]>();
  const keyOf = new Map<number, string>();
  for (const c of raw.checkRuns) {
    if (i.ownAppIds.includes(c.appId) || thinSuites.has(c.suiteId)) continue;
    const key = `check:${c.appId}:${c.name}`;
    const wf = c.appId === ACTIONS_APP_ID ? wfBySuite.get(c.suiteId) : undefined;
    const group = `${key}\0${wf?.name ?? ""}\0${wf?.event ?? ""}`;
    keyOf.set(c.id, key);
    groups.set(group, [...(groups.get(group) ?? []), c]);
  }
  const newest = [...groups.values()].map((g) => g.reduce((a, b) => (b.id > a.id ? b : a)));

  const running = new Set<string>();
  for (const c of newest) {
    const started = c.startedAt ? i.now.getTime() - Date.parse(c.startedAt) : 0;
    if (RUNNING.includes(c.status) && started <= STALE_MS) running.add(keyOf.get(c.id)!);
  }
  for (const s of raw.statuses) {
    if (s.state === "pending" && i.now.getTime() - Date.parse(s.updatedAt) <= STALE_MS) running.add(`status:${s.context}`);
  }

  const failing: FailingCheck[] = [];
  const failedByKey = new Map<string, typeof raw.checkRuns>();
  for (const c of newest) {
    if (c.status === "completed" && FAILED.includes(c.conclusion ?? "")) failedByKey.set(keyOf.get(c.id)!, [...(failedByKey.get(keyOf.get(c.id)!) ?? []), c]);
  }
  for (const [key, failed] of failedByKey) {
    if (running.has(key)) continue;
    const last = failed.reduce((a, b) => (b.id > a.id ? b : a));
    failing.push({
      key, name: last.name, title: last.title, summary: last.summary, url: last.url,
      workflow: wfBySuite.get(last.suiteId)?.name ?? null,
      jobIds: last.appId === ACTIONS_APP_ID ? failed.map((c) => c.id) : [],
      passedBefore: raw.checkRuns.some((c) => keyOf.get(c.id) === key && c.id < last.id && c.conclusion === "success"),
    });
  }
  for (const s of raw.statuses) {
    const key = `status:${s.context}`;
    if (["failure", "error"].includes(s.state) && !running.has(key)) {
      failing.push({ key, name: s.context, title: s.description, summary: "", url: s.url, workflow: null, jobIds: [], passedBefore: false });
    }
  }

  const workflows = [...new Set(raw.workflowRuns.map((w) => w.name).filter((name) => name !== THIN_WORKFLOW_NAME))];
  return { running: [...running], failing, workflows, review };
}
