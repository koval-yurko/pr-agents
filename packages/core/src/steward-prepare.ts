import type { Config } from "./config.ts";
import type { GitHub, PrData } from "./github.ts";
import { type StewardDecision, decideSteward } from "./steward-route.ts";
import { LIMITS, WATCH_LABEL, WORK_LABEL, type Watch } from "./steward.ts";
import type { Store } from "./store.ts";

export type StewardPrepareGitHub = Pick<GitHub, "permission" | "comment" | "openPrs" | "mergeable" | "addLabel" | "removeLabel" | "dispatch">;
type WatchStore = Pick<Store, "watch" | "saveWatch">;

const STOPPED = "Stopped. I push nothing more to this PR. To start me again, comment `@pr-agents fix`.";
const STOP_NOT_SAVED = "Not saved: the store did not answer. The Steward does not push until it answers. Send `@pr-agents stop` again later.";
const FIX_NOT_SAVED = "The store did not answer, so the Steward did not start. Try again later.";
const MERGEABLE_ASKS = 12;
const MERGEABLE_WAIT_MS = 5_000;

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
      await gh.comment(pr.number, saved ? STOPPED : STOP_NOT_SAVED);
      return false;
    }
    case "close":
      await removeLabels();
      if (typeof i.watch === "object" && i.watch?.status === "watching") await store.saveWatch(repo, pr.number, { status: "closed" });
      return false;
    case "run": {
      // Without an answer of the store, nothing runs: the loop guard needs the counts.
      const failed = async () => {
        if (d.change === "restart") await gh.comment(pr.number, FIX_NOT_SAVED);
        return false;
      };
      if (i.watch === null) return failed();
      if (d.change === "none") return true;
      if (d.change === "person_push") return (await store.saveWatch(repo, pr.number, { person_at: at, person_sha: i.pushSha })) || failed();
      await gh.addLabel(pr.number, WATCH_LABEL);
      const change: Partial<Watch> = d.change === "restart"
        ? { status: "watching", by_person: true, person_at: at, fix_at: at }
        // An old row keeps by_person and fix_at.
        : { status: "watching", person_at: at, person_sha: i.pushSha, ...(i.watch === "none" ? { by_person: false, fix_at: at } : {}) };
      return (await store.saveWatch(repo, pr.number, change)) || failed();
    }
  }
}

/** After a push to a branch. Returns the numbers of the PRs that get a run. */
export async function checkConflicts(i: {
  payload: any; repo: string; mode: Config["steward"]["mode"]; gh: StewardPrepareGitHub; store: WatchStore;
  wait?: (ms: number) => Promise<void>;
}): Promise<number[]> {
  const { payload, gh } = i;
  const wait = i.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  if (payload.deleted || !payload.ref?.startsWith("refs/heads/")) return [];
  const branch = (payload.ref as string).slice("refs/heads/".length);
  const byPerson = payload.sender?.type !== "Bot";

  // Cheap questions first: a stopped PR, a fork or a draft must not wait for GitHub.
  const candidates: PrData[] = [];
  for (const pr of await gh.openPrs(branch)) {
    const watch = await i.store.watch(i.repo, pr.number);
    if (watch === null) continue;
    const pushed = byPerson && pr.headRef === branch;
    const d = decideSteward({
      event: { trigger: "conflict", arg: null, isFix: false, isStop: false, pushSha: pushed ? payload.after : null },
      pr, watch, mode: i.mode, actorPermission: "none", authorPermission: await gh.permission(pr.author.login),
    });
    if (d.act === "run") candidates.push(pr);
  }

  // 1 wait loop for all PRs, so the total wait stays near 60 seconds.
  const state = new Map<number, boolean | null>(candidates.map((p) => [p.number, null]));
  for (let ask = 0; ask < MERGEABLE_ASKS; ask++) {
    const open = candidates.filter((p) => state.get(p.number) === null);
    if (!open.length) break;
    if (ask) await wait(MERGEABLE_WAIT_MS);
    for (const p of open) state.set(p.number, await gh.mergeable(p.number));
  }

  const conflicting = candidates.filter((p) => state.get(p.number) === false);
  const chosen = conflicting.slice(0, LIMITS.conflictRuns);
  const later = conflicting.slice(LIMITS.conflictRuns).map((p) => p.number);
  if (later.length) console.log(`These PRs have a conflict and wait for the next push: ${later.join(", ")}`);
  for (const p of chosen) {
    const push = byPerson && p.headRef === branch ? { before: payload.before as string, after: payload.after as string } : null;
    await gh.dispatch({ pr: p.number, push });
  }
  return chosen.map((p) => p.number);
}
