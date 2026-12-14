import { z } from "zod";
import type { KnownFinding } from "../../core/src/findings.ts";
import type { Runner } from "../../core/src/opencode.ts";
import { askJson } from "./ask.ts";
import { type Candidate, severityRank } from "./find.ts";
import { data, type Shared, sharedPrompt } from "./prompt.ts";

export interface Group {
  candidate: Candidate;
  /** The ID of a known finding with the status `fixed`: the bug is back. */
  returnOf: string | null;
}

/** An ID that is not known is a wrong answer. Without known findings, each value can only mean null. */
const answerSchema = (known: KnownFinding[]) => {
  const id = z.string().nullable().default(null).refine((id) => id === null || known.some((k) => k.id === id));
  return z.object({ groups: z.array(z.object({ candidates: z.array(z.int()), known: known.length ? id : id.catch(null) })) });
};

export const jsonLines = (items: object[]) => items.map((i) => JSON.stringify(i)).join("\n") || "none";

function groupPrompt(s: Shared, candidates: Candidate[], known: KnownFinding[]): string {
  return `${sharedPrompt(s)}

# Your task: join candidates that name the same bug

Other sessions looked for bugs in this PR. Each line here is 1 candidate. "index" is its number.

${data("candidates", jsonLines(candidates.map(({ path, line, severity, title, explanation, evidence }, index) => ({ index, path, line, severity, title, explanation, evidence }))))}

Each line here is 1 known finding from an earlier review of this PR:

${data("known_findings", jsonLines(known.map(({ id, path, line, status, title, body }) => ({ id, path, line, status, title, body }))))}

Status: open = posted and not solved; fixed = it was corrected, so a match means that the bug is back; withdrawn = a person showed that it is not a bug; resolved_by_person = a person closed it. A match is correct with each status.

1. Join candidates that name the same bug. Test: 1 correction at 1 place removes the problem in all of them. The words, the severity and the line can be different, and one can name the cause and another the effect. 2 bugs on the same line, or the same mistake at 2 places, are different bugs: do not join them.
2. Match each group with the known finding that names the same bug, if there is one. The file must be the same. The line can be different, because the code moved. When more than 1 known finding fits, take one that does not have the status "fixed".

A wrong join or a wrong match hides a real bug. So when you are not sure, do not join and do not match. Read the code when the texts are not enough.

Do not judge here if a candidate is a real bug that matters in production. A later step does that. Keep all candidates.

# Your answer

Your last message is only 1 JSON object, without other text:

{"groups": [{"candidates": [0, 2], "known": null}, {"candidates": [1], "known": "the id of a known finding"}]}

- candidates: the index of each candidate in the group. Each index is in exactly 1 group, also when the group has only 1 candidate.
- known: the id of the known finding, or null.`;
}

/** Without a model: candidates in the same file, at most 3 lines from the first one of the group. */
function joinNear(candidates: Candidate[]): Candidate[][] {
  const groups: Candidate[][] = [];
  for (const c of [...candidates].sort((a, b) => a.line - b.line)) {
    const near = groups.find(([first]) => first!.path === c.path && c.line - first!.line <= 3);
    if (near) near.push(c);
    else groups.push([c]);
  }
  return groups;
}

/** Without a model: the nearest known finding in the same file, at most 3 lines away. One that is not fixed wins. */
function knownNear(members: Candidate[], known: KnownFinding[]): KnownFinding | undefined {
  const distance = (k: KnownFinding) => Math.min(...members.map((c) => Math.abs(c.line - k.line)));
  return known.filter((k) => k.path === members[0]!.path && distance(k) <= 3)
    .sort((a, b) => Number(a.status === "fixed") - Number(b.status === "fixed") || distance(a) - distance(b))[0];
}

/** The ID without the suffix of a collision. */
export const baseId = (id: string): string => id.replace(/-\d+$/, "");

const lead = (members: Candidate[]) => members.reduce((best, c) => (severityRank(c) < severityRank(best) ? c : best));

/** `idOf` gives the ID that a candidate gets as a new finding, without a suffix. */
export async function group(
  oc: Runner, s: Shared, candidates: Candidate[], idOf: (c: Candidate) => string,
): Promise<{ groups: Group[]; stillOpen: string[] }> {
  const inDiff = candidates.filter((c) => s.files.some((f) => f.path === c.path));
  if (!inDiff.length) return { groups: [], stillOpen: [] };
  // A match needs the same file, so the model sees only these.
  const known = s.input.known.filter((k) => inDiff.some((c) => c.path === k.path));

  const joined: { members: Candidate[]; match?: KnownFinding }[] = [];
  const ids = new Map(inDiff.map((c) => [c, idOf(c)]));
  /** Known findings that a group of the answer has. A group without a match is then another bug, also on the same line. */
  const claimed = new Set<KnownFinding>();
  /** The nearest known finding that is not fixed, with the ID of a candidate or of the fixed match, at most 3 lines away. */
  const knownById = (members: Candidate[], fixed?: KnownFinding): KnownFinding | undefined => {
    const distance = (k: KnownFinding, from: Candidate[], first?: string) => Math.min(...from
      .filter((c) => c.path === k.path && [ids.get(c), first].includes(baseId(k.id))).map((c) => Math.abs(c.line - k.line)));
    const near = (k: KnownFinding) => distance(k, members, fixed && baseId(fixed.id));
    // A nearer candidate with this ID is an equal line at another place, so the known finding belongs to that one.
    return known.filter((k) => k.status !== "fixed" && (fixed || !claimed.has(k)) && near(k) <= 3 && near(k) <= distance(k, inDiff)).sort((a, b) => near(a) - near(b))[0];
  };
  const add = (members: Candidate[], answered?: KnownFinding): void => {
    // The session can miss a match, and then a known finding would be posted again.
    const match = answered && answered.status !== "fixed" ? answered : knownById(members, answered) ?? answered;
    const others = members.filter((c) => c.path !== match?.path);
    joined.push({ members: members.filter((c) => c.path === match?.path), match });
    if (match && others.length) add(others);
    else joined.push({ members: others });
  };
  try {
    const answer = await askJson(oc, { name: "group", model: s.context.config.models["reviewer.rank"], prompt: groupPrompt(s, inDiff, known) }, answerSchema(known));
    for (const k of known) if (answer.groups.some((g) => g.known === k.id && g.candidates.some((i) => inDiff[i]?.path === k.path))) claimed.add(k);
    const left = new Set(inDiff.keys());
    for (const g of [...answer.groups, ...inDiff.map((_, i) => ({ candidates: [i], known: null }))]) {
      // delete is false for an index that does not exist or is already in a group.
      const members = g.candidates.filter((i) => left.delete(i)).map((i) => inDiff[i]!);
      add(members, known.find((k) => k.id === g.known));
    }
  } catch {
    // Also after a limit: verify has its own part of the cost cap and can still check these candidates.
    joined.push(...joinNear(inDiff).map((members) => ({ members, match: knownNear(members, known) })));
  }

  const groups: Group[] = [];
  const stillOpen = new Set<string>();
  for (const { members, match } of joined) {
    if (!members.length) continue;
    if (!match || match.status === "fixed") groups.push({ candidate: lead(members), returnOf: match?.id ?? null });
    else if (match.status === "open") stillOpen.add(match.id);
  }
  return { groups, stillOpen: [...stillOpen] };
}
