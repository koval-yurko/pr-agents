import type { Config } from "./config.ts";
import { type GitHub, MERGEABLE_ASKS, MERGEABLE_WAIT_MS, type PrData } from "./github.ts";
import { renderStopped } from "./steward-render.ts";
import { type StewardDecision, decideSteward } from "./steward-route.ts";
import { DISPATCH_EVENT, LIMITS, WATCH_LABEL, WORK_LABEL, type Watch } from "./steward.ts";
import type { Store } from "./store.ts";

export type StewardPrepareGitHub = Pick<GitHub, "permission" | "comment" | "openPrs" | "mergeable" | "addLabel" | "removeLabel" | "dispatch">;
type WatchStore = Pick<Store, "watch" | "saveWatch">;

const STOP_NOT_SAVED = "Not saved: the store did not answer. The Steward does not push until it answers. Send `@pr-agents stop` again later.";
const FIX_NOT_SAVED = "The store did not answer, so the Steward did not start. Try again later.";
const MERGE_STATE_DEADLINE_MS = 60_000;

/** Applies the decision. Returns true when a run follows. */
export async function applySteward(d: StewardDecision, i: {
  repo: string; pr: PrData; watch: Watch | "none" | null; pushSha: string | null;
  gh: StewardPrepareGitHub; store: WatchStore; now: Date;
}): Promise<boolean> {
  const { repo, pr, gh, store } = i;
  const at = i.now.toISOString();
  const removeLabels = () => Promise.all([WATCH_LABEL, WORK_LABEL].map((l) => gh.removeLabel(pr.number, l)));
  switch (d.act) {
    case "skip":
      if (d.reply) await gh.comment(pr.number, d.reply);
      return false;
    case "stop": {
      const saved = await store.saveWatch(repo, pr.number, { status: "stopped" });
      await removeLabels();
      await gh.comment(pr.number, saved ? renderStopped() : STOP_NOT_SAVED);
      return false;
    }
    case "close":
      await removeLabels();
      if (typeof i.watch === "object" && i.watch?.status === "watching") await store.saveWatch(repo, pr.number, { status: "closed" }, true);
      return false;
    case "run": {
      // Without an answer of the store, nothing runs: the loop guard needs the counts.
      const failed = async () => {
        if (d.change === "restart") await gh.comment(pr.number, FIX_NOT_SAVED);
        return false;
      };
      if (i.watch === null) return failed();
      if (d.change === "none") return true;
      if (d.change === "person_push") return (await store.saveWatch(repo, pr.number, { person_at: at, person_sha: i.pushSha }, true)) || failed();
      await gh.addLabel(pr.number, WATCH_LABEL);
      // shortcut: `fix` and a `stop` seconds later can be saved in the other order, upgrade with a sequence number in the row.
      const change: Partial<Watch> = d.change === "restart"
        ? { status: "watching", by_person: true, person_at: at, fix_at: at, instruction: d.instruction?.text ?? null, instruction_id: d.instruction?.id ?? null }
        // An old row keeps by_person and fix_at.
        : { status: "watching", person_at: at, person_sha: i.pushSha, ...(i.watch === "none" ? { by_person: false, fix_at: at } : {}) };
      // A restart wins over an old stop. The other starts must not overwrite a stop that was saved after our read.
      const saved = d.change === "restart" ? store.saveWatch(repo, pr.number, change) : store.saveWatch(repo, pr.number, change, true);
      if (await saved) return true;
      await gh.removeLabel(pr.number, WATCH_LABEL);
      return failed();
    }
  }
}

/** After a push to a branch. Returns the numbers of the PRs that get a run. */
export async function checkConflicts(i: {
  payload: any; repo: string; steward: Config["steward"]; gh: StewardPrepareGitHub; store: WatchStore;
  wait?: (ms: number) => Promise<void>;
  /** For tests. */
  deadlineMs?: number;
}): Promise<number[]> {
  const { payload, gh } = i;
  const wait = i.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const { checks, update } = i.steward;
  if (i.steward.mode === "off" || (!checks && update !== "when_behind") || payload.deleted || !payload.ref?.startsWith("refs/heads/")) return [];
  const branch = (payload.ref as string).slice("refs/heads/".length);
  const byPerson = payload.sender?.type !== "Bot";
  const failed = (pr: number, e: unknown) => console.warn(`::warning::The conflict check of PR ${pr} failed: ${(e as Error).message}`);

  // Cheap questions first: a stopped PR, a fork or a draft must not wait for GitHub.
  const candidates: PrData[] = [];
  for (const pr of await gh.openPrs(branch)) {
    try {
      const watch = await i.store.watch(i.repo, pr.number);
      // The store does not answer, and the next calls would wait as long.
      if (watch === null) break;
      const pushed = byPerson && pr.headRef === branch;
      const d = decideSteward({
        event: { trigger: "conflict", arg: null, isFix: false, isStop: false, pushSha: pushed ? payload.after : null, commentId: null },
        pr, watch, steward: i.steward, actorPermission: "none", authorPermission: await gh.permission(pr.author.login),
      });
      if (d.act === "run") candidates.push(pr);
    } catch (e) {
      failed(pr.number, e);
    }
  }

  // 1 deadline and 1 wait loop for all PRs, so the total wait stays near 60 seconds.
  const state = new Map<number, boolean | null>(candidates.map((p) => [p.number, null]));
  const deadline = new Promise<"late">((r) => setTimeout(() => r("late"), i.deadlineMs ?? MERGE_STATE_DEADLINE_MS).unref());
  const round = async (open: PrData[]) => {
    await Promise.all(open.map(async (p) => {
      try {
        state.set(p.number, await gh.mergeable(p.number));
      } catch (e) {
        failed(p.number, e);
        state.delete(p.number);
      }
    }));
  };
  for (let ask = 0; ask < MERGEABLE_ASKS; ask++) {
    const open = candidates.filter((p) => state.get(p.number) === null);
    if (!open.length) break;
    if (ask && await Promise.race([wait(MERGEABLE_WAIT_MS), deadline]) === "late") break;
    if (await Promise.race([round(open), deadline]) === "late") break;
  }

  const conflicting = checks ? candidates.filter((p) => state.get(p.number) === false) : [];
  // Oldest-updated first (openPrs is newest first), and never a PR whose head is the default branch.
  const main = payload.repository?.default_branch;
  const behind = update === "when_behind" ? candidates.filter((p) => state.get(p.number) === true && p.baseRef === branch && p.headRef !== branch && p.headRef !== main).reverse() : [];
  const all = [...conflicting, ...behind];
  const chosen = all.slice(0, LIMITS.conflictRuns);
  const later = all.slice(LIMITS.conflictRuns).map((p) => p.number);
  if (later.length) console.log(`These PRs have a conflict or are behind, and wait for the next push: ${later.join(", ")}`);
  const started: number[] = [];
  for (const p of chosen) {
    const push = byPerson && p.headRef === branch ? { before: payload.before as string, after: payload.after as string } : null;
    try {
      await gh.dispatch(DISPATCH_EVENT, { pr: p.number, push });
      started.push(p.number);
    } catch (e) {
      failed(p.number, e);
    }
  }
  return started;
}
