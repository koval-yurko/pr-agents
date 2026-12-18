import type { HumanThread } from "../../core/src/github.ts";
import type { Problem } from "../../core/src/steward.ts";
import { cut } from "../../reviewer/src/prompt.ts";

const MAX_LABEL = 200;
const MAX_TEXT = 10_000;
const clean = (text: string): string => text.replace(/[\0-\x08\x0b-\x1f]/g, " ");
const text = (value: string, max = MAX_TEXT): string => cut(clean(value), max);

/**
 * The open threads whose first comment comes from a person with write access, oldest first.
 * Comments of bots and of people without write access never reach the model. `canWrite` gets each login once.
 */
export async function commentProblems(
  threads: HumanThread[], canWrite: (login: string) => Promise<boolean>,
): Promise<Omit<Extract<Problem, { kind: "comment" }>, "earlier">[]> {
  const asked = new Map<string, Promise<boolean>>();
  const allowed = (c: HumanThread["comments"][number]) => c.isBot ? Promise.resolve(false) : asked.get(c.login) ?? asked.set(c.login, canWrite(c.login)).get(c.login)!;
  const out: Omit<Extract<Problem, { kind: "comment" }>, "earlier">[] = [];
  for (const t of threads) {
    const first = t.comments[0];
    if (t.isResolved || !first || !(await allowed(first))) continue;
    const kept = [];
    for (const c of t.comments) if (await allowed(c)) kept.push(c);
    out.push({
      kind: "comment", key: `comment:${first.id}`, label: text(`review comment in ${t.path}:${t.line}`, MAX_LABEL), threadId: t.threadId,
      commentId: first.id, newestId: Math.max(...kept.map((c) => c.id)), path: t.path, line: t.line, outdated: t.outdated, hunk: text(t.hunk),
      comments: kept.map((c) => ({ id: c.id, author: c.login, body: text(c.body) })),
    });
  }
  return out.sort((a, b) => a.commentId - b.commentId);
}
