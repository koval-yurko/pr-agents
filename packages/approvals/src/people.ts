import { AUTHOR } from "../../core/src/steward.ts";

export type Account = string;
export const UNKNOWN = "unknown";
export const ZERO_SHA = "0".repeat(40);

const OUR_APPS: Record<string, string> = {
  "pr-agents-steward": "bot:steward",
  "pr-agents-reviewer": "bot:reviewer",
  "pr-agents-approvals": "bot:approvals",
};

export function account(login: string): Account {
  const l = login.toLowerCase();
  const m = /^(.+)\[bot\]$/.exec(l);
  return m ? (OUR_APPS[m[1]] ?? `bot:${m[1]}`) : l;
}

const isBot = (a: Account) => a.startsWith("bot:");

export interface PushRecord {
  head: string | null;
  pushers: Account[];
  gap: boolean;
}

export function addPush(record: PushRecord | null, push: { before: string; after: string; by: string }): PushRecord {
  const by = account(push.by);
  // Only `opened` (before = ZERO_SHA) starts a record. A late `opened` on an existing record is a gap, so it keeps the pushers.
  // Any other push without a record means the PR was open before Approvals saw it: a gap too.
  const r = record ?? { head: ZERO_SHA, pushers: [], gap: false };
  const gap = r.gap || r.head !== push.before;
  return { head: push.after, pushers: r.pushers.includes(by) ? r.pushers : [...r.pushers, by], gap };
}

export interface CommitInfo {
  authorLogin: string | null;
  committerLogin: string | null;
  authorEmail: string;
}

export function prAuthors(i: { openedBy: string; commits: CommitInfo[]; record: PushRecord | null; headSha: string }): Account[] {
  const out = new Set<Account>([account(i.openedBy), ...(i.record?.pushers ?? [])]);
  for (const c of i.commits) {
    for (const l of [c.authorLogin, c.committerLogin]) if (l && l !== "web-flow") out.add(account(l));
    if (c.authorEmail === AUTHOR.email) out.add("bot:steward");
  }
  if (!i.record || i.record.gap || i.record.head !== i.headSha) out.add(UNKNOWN);
  return [...out];
}

export function inList(
  a: Account,
  list: string[],
  ctx: { authors: Account[]; openedBy: Account; canWrite: (a: Account) => boolean; forSeat: boolean },
): boolean {
  const matches = (item: string): boolean => {
    if (ctx.forSeat && (a === UNKNOWN || isBot(a) || !ctx.canWrite(a))) return false;
    const human = a === UNKNOWN ? !ctx.forSeat : !isBot(a) && ctx.canWrite(a);
    switch (item) {
      case "humans": return human;
      case "bots": return isBot(a);
      case "everyone": return human || isBot(a);
      case "nobody": return false;
      case "pr/authors": return ctx.authors.includes(a);
      case "pr/opened_by": return a === ctx.openedBy;
      default: return a !== UNKNOWN && a === account(item);
    }
  };
  const neg = list.filter((x) => x.startsWith("!")).map((x) => x.slice(1));
  if (neg.some(matches)) return false;
  return list.some((x) => !x.startsWith("!") && matches(x));
}
