import { decodeFindingMarker, isWriter, reviewStateSchema, type KnownFinding, type Person, type PrComment, type ReviewInput } from "../../core/src/findings.ts";
import type { RunContext } from "../../core/src/artifacts.ts";
import type { GitHub, Thread } from "../../core/src/github.ts";
import { cut } from "./prompt.ts";
import { readRules } from "./rules.ts";

const MARKER = /<!-- pr-agents-finding:v1 [\s\S]*? -->/g;
/** The limit of 1 reply. */
const MAX_REPLY = 4000;
/** The limit of review comments of writers at close. */
const MAX_COMMENTS = 30;
/**
 * The limit of all replies of a PR from bots and from people without write access. Anybody can write them on a public repo.
 * shortcut: each reply still has an entry with its ID, so more than about 95 threads, each with 100 such comments
 * and 100 reactions, are over the size limit of context.json; leave out their entries when a PR comes near that.
 */
const MAX_OTHERS = 50_000;

/** Trusted job: reads GitHub and gives the agent job its input. Every text in it is untrusted. */
export async function collectReview(context: RunContext, gh: GitHub, appSlug: string): Promise<ReviewInput> {
  const number = context.pr.number;
  const parsed = reviewStateSchema.safeParse(await gh.readState(context.agent, number));
  const state = parsed.success ? parsed.data : null;

  const permissions = new Map<string, Promise<Person["permission"]>>();
  const person = async (login: string, isBot: boolean): Promise<Person> => {
    if (isBot || login === "") return { login, isBot, permission: "none" };
    if (!permissions.has(login)) permissions.set(login, gh.permission(login));
    return { login, isBot, permission: await permissions.get(login)! };
  };

  let left = MAX_OTHERS;
  const replyText = (body: string, own: boolean, by: Person): string => {
    if (own || isWriter(by)) return cut(body, MAX_REPLY);
    const text = cut(body, Math.min(MAX_REPLY, left));
    left -= text.length;
    return text;
  };

  const known = new Map<string, KnownFinding>();
  for (const t of await gh.reviewThreads(number, appSlug)) {
    // reviewThreads returns only threads that our App started, so the marker can be trusted.
    const marker = decodeFindingMarker(t.body);
    if (!marker) continue;
    const people = await Promise.all(t.replies.map((r) => person(r.login, r.isBot)));
    const body = t.body.replace(MARKER, "").trim();
    known.set(marker.id, {
      id: marker.id, run: marker.run, severity: marker.severity, category: marker.category, path: t.path, line: t.line,
      title: /\*\*(.+?)\*\*/.exec(body.split("\n")[0]!)?.[1] ?? body.split("\n")[0]!, body,
      status: !t.isResolved ? "open" : marker.closed ?? "resolved_by_person",
      inline: true,
      // An entry without a text stays: publish needs the ID of the last comment.
      replies: t.replies.map((r, i) => {
        const isReviewer = r.isBot && r.login === appSlug;
        return { githubId: r.githubId, by: people[i]!, isReviewer, body: replyText(r.body, isReviewer, people[i]!) };
      }),
      reactions: await Promise.all(t.reactions.map(async (r) => ({ githubId: r.githubId, by: await person(r.login, r.isBot), value: r.value }))),
    });
  }
  for (const f of state?.findings ?? []) {
    if (known.has(f.id)) continue;
    const { detail, ...rest } = f;
    known.set(f.id, { ...rest, body: detail, inline: false, replies: [], reactions: [] });
  }

  // A reply in a Reviewer thread is not a missed bug.
  const replies = new Set([...known.values()].flatMap((k) => k.replies.map((r) => r.githubId)));
  const comments: PrComment[] = [];
  if (context.trigger === "pr_closed") {
    for (const c of await gh.reviewComments(number)) {
      if (comments.length >= MAX_COMMENTS) break;
      if (replies.has(c.githubId)) continue;
      const by = await person(c.login, c.isBot);
      if (isWriter(by)) comments.push({ githubId: c.githubId, by, path: c.path, line: c.line, commitId: c.commitId, body: cut(c.body, 1000) });
    }
  }

  return {
    reviewed: state !== null || known.size > 0,
    merged: (await gh.pr(number)).merged,
    state,
    known: [...known.values()],
    comments,
    rulesProtected: await gh.defaultBranchProtected(),
    ...(await readRules(gh, number)),
  };
}
