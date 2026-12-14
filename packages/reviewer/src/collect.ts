import { decodeFindingMarker, reviewStateSchema, type KnownFinding, type Person, type ReviewInput } from "../../core/src/findings.ts";
import type { RunContext } from "../../core/src/artifacts.ts";
import type { GitHub, Thread } from "../../core/src/github.ts";
import { readRules } from "./rules.ts";

const MARKER = /<!-- pr-agents-finding:v1 [\s\S]*? -->/g;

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

  const known = new Map<string, KnownFinding>();
  for (const t of await gh.reviewThreads(number, appSlug)) {
    // reviewThreads returns only threads that our App started, so the marker can be trusted.
    const marker = decodeFindingMarker(t.body);
    if (!marker) continue;
    const body = t.body.replace(MARKER, "").trim();
    known.set(marker.id, {
      id: marker.id, run: marker.run, severity: marker.severity, category: marker.category, path: t.path, line: t.line,
      title: /\*\*(.+?)\*\*/.exec(body.split("\n")[0]!)?.[1] ?? body.split("\n")[0]!, body,
      status: !t.isResolved ? "open" : marker.closed ?? "resolved_by_person",
      inline: true,
      replies: await Promise.all(t.replies.map(async (r) => ({
        githubId: r.githubId, by: await person(r.login, r.isBot), isReviewer: r.isBot && r.login === appSlug, body: r.body }))),
      reactions: await Promise.all(t.reactions.map(async (r) => ({ githubId: r.githubId, by: await person(r.login, r.isBot), value: r.value }))),
    });
  }
  for (const f of state?.findings ?? []) {
    if (known.has(f.id)) continue;
    const { detail, ...rest } = f;
    known.set(f.id, { ...rest, body: detail, inline: false, replies: [], reactions: [] });
  }

  return {
    reviewed: state !== null || known.size > 0,
    merged: (await gh.pr(number)).merged,
    state,
    known: [...known.values()],
    ...(await readRules(gh, number)),
  };
}
