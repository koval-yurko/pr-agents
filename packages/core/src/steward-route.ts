import type { Permission, Trigger } from "./artifacts.ts";
import type { Config } from "./config.ts";
import { canWrite, optedOut, type PrFacts } from "./route.ts";
import { LIMITS, type Watch } from "./steward.ts";

export interface StewardEvent {
  trigger: Trigger;
  /** The text after `fix`. */
  arg: string | null;
  isFix: boolean;
  isStop: boolean;
  /** The commit of a push by a person. */
  pushSha: string | null;
  /** The database ID of the comment of `fix`. */
  commentId: number | null;
}
export type StewardDecision =
  | { act: "skip"; reason: string; reply: string | null }
  | { act: "run"; change: "none" | "start" | "restart" | "person_push"; instruction?: { id: number; text: string } | null }
  | { act: "stop" }
  | { act: "close" };

const REPLIES = {
  off: "The Steward is off in this repo.",
  closed: "The PR is closed, so the Steward did not start.",
  fork: "The Steward cannot push to a fork.",
  optOut: "The PR description turns the Steward off.",
};

export function decideSteward(i: {
  event: StewardEvent; pr: PrFacts; watch: Watch | "none"; steward: Config["steward"];
  actorPermission: Permission; authorPermission: Permission;
}): StewardDecision {
  const { event, pr } = i;
  const mode = i.steward.mode;
  const row = i.watch === "none" ? null : i.watch;
  const skip = (reason: string, reply: string | null = null): StewardDecision => ({ act: "skip", reason, reply });
  const byPerson = event.isFix || event.trigger === "label_added";

  if (event.isStop) return canWrite(i.actorPermission) ? { act: "stop" } : skip("the commenter has no write access");
  if (event.trigger === "label_removed") return row?.status === "watching" ? { act: "stop" } : skip("the PR is not watched");
  if (event.trigger === "pr_closed") return { act: "close" };

  if (byPerson && !canWrite(i.actorPermission)) return skip("the person has no write access");
  // A command gets the reason as a reply. An automatic event stays silent.
  const reply = (text: string) => (byPerson ? text : null);
  if (mode === "off") return skip("the Steward is off", reply(REPLIES.off));
  if (pr.state === "closed") return skip("the PR is closed", reply(REPLIES.closed));
  if (pr.isFork) return skip("the PR is from a fork", reply(REPLIES.fork));
  if (optedOut("steward", pr.body)) return skip("the PR description turns the Steward off", reply(REPLIES.optOut));
  if (byPerson) {
    // A label has no text and no comment; `fix` without a text clears the instruction.
    const text = event.arg?.slice(0, LIMITS.instructionChars);
    return { act: "run", change: "restart", instruction: text && event.commentId !== null ? { id: event.commentId, text } : null };
  }

  if (row?.status === "stopped") return skip("the Steward is stopped");
  if (((pr.isDraft && !i.steward.drafts) || pr.author.isBot || !canWrite(i.authorPermission)) && !row?.by_person) return skip("the PR is a draft, from a bot or from an author without write access");
  if (event.trigger === "review") {
    // A review wakes a watched PR and never starts a watch.
    if (row?.status !== "watching") return skip("the PR is not watched");
    if (!i.steward.comments) return skip("steward.comments is off");
    return { act: "run", change: "none" };
  }
  if (mode === "manual" && row?.status !== "watching") return skip("steward.mode is manual");
  if (!row || row.status === "closed") return { act: "run", change: "start" };
  // A late event of an older push has a commit that is no longer the head.
  return { act: "run", change: event.pushSha && event.pushSha === pr.headSha && event.pushSha !== row.person_sha ? "person_push" : "none" };
}
