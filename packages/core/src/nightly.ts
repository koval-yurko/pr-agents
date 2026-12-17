import type { GitHub } from "./github.ts";
import { JUDGE_EVENT } from "./route.ts";
import type { Store } from "./store.ts";

const PER_NIGHT = 5;
const CLOSED_DAYS = 30;

/** Dispatches a close run for the newest closed PRs that have no final judgement. Returns the PR numbers it dispatched. */
export async function judgeClosed(input: {
  repo: string;
  gh: Pick<GitHub, "closedPrs" | "dispatch">;
  store: Pick<Store, "unjudgedPrs" | "monthCost">;
  monthlyCapUsd: number;
  now: Date;
}): Promise<number[]> {
  const { gh, store, now } = input;
  if ((await store.monthCost(input.repo) ?? 0) >= input.monthlyCapUsd) {
    console.log(`The nightly judge is off: the monthly budget of $${input.monthlyCapUsd} is used.`);
    return [];
  }
  const unjudged = await store.unjudgedPrs(input.repo, now);
  if (!unjudged) {
    console.warn("::warning::The nightly judge did not run: Supabase did not answer.");
    return [];
  }
  if (!unjudged.length) return [];
  const closed = new Set(await gh.closedPrs(new Date(now.getTime() - CLOSED_DAYS * 86_400_000)));
  const chosen = unjudged.filter((pr) => closed.has(pr)).sort((a, b) => b - a).slice(0, PER_NIGHT);
  const sent: number[] = [];
  for (const pr of chosen) {
    try {
      await gh.dispatch(JUDGE_EVENT, { pr });
      sent.push(pr);
    } catch (e) {
      console.error(`::error::The nightly judge could not dispatch PR ${pr}: ${(e as Error).message}`);
    }
  }
  return sent;
}
