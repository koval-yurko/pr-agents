import { z } from "zod";
import { type KnownFinding, severitySchema } from "../../core/src/findings.ts";
import type { Runner } from "../../core/src/opencode.ts";
import { askJson } from "./ask.ts";
import type { Candidate } from "./find.ts";
import { data, type Shared, sharedPrompt } from "./prompt.ts";

export interface Group {
  candidate: Candidate;
  /** The ID of a known finding with the status `fixed`: the bug is back. */
  returnOf: string | null;
}

const answerSchema = z.object({
  groups: z.array(z.object({ candidates: z.array(z.int()), known: z.string().nullable().default(null) })),
});

const jsonLines = (items: object[]) => items.map((i) => JSON.stringify(i)).join("\n") || "none";

function groupPrompt(s: Shared, candidates: Candidate[], known: KnownFinding[]): string {
  return `${sharedPrompt(s)}

# Your task: join candidates that name the same bug

Other sessions looked for bugs in this PR. Each line here is 1 candidate. "index" is its number.

${data("candidates", jsonLines(candidates.map(({ path, line, severity, title, explanation, evidence }, index) => ({ index, path, line, severity, title, explanation, evidence }))))}

Each line here is 1 known finding from an earlier review of this PR:

${data("known_findings", jsonLines(known.map(({ id, path, line, status, title, body }) => ({ id, path, line, status, title, body }))))}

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

const rankOf = (c: Candidate) => severitySchema.options.indexOf(c.severity);
const lead = (members: Candidate[]) => members.reduce((best, c) => (rankOf(c) < rankOf(best) ? c : best));

export async function group(oc: Runner, s: Shared, candidates: Candidate[]): Promise<{ groups: Group[]; stillOpen: string[] }> {
  const inDiff = candidates.filter((c) => s.files.some((f) => f.path === c.path));
  if (!inDiff.length) return { groups: [], stillOpen: [] };
  // A match needs the same file, so the model sees only these.
  const known = s.input.known.filter((k) => inDiff.some((c) => c.path === k.path));

  let answer: z.infer<typeof answerSchema>;
  try {
    answer = await askJson(oc, { name: "group", model: s.context.config.models["reviewer.rank"], prompt: groupPrompt(s, inDiff, known) }, answerSchema);
  } catch {
    // Also after a limit: verify has its own part of the cost cap and can still check these candidates.
    return { groups: joinNear(inDiff).map((members) => ({ candidate: lead(members), returnOf: null })), stillOpen: [] };
  }

  const groups: Group[] = [];
  const stillOpen = new Set<string>();
  const left = new Set(inDiff.keys());
  for (const g of [...answer.groups, ...inDiff.map((_, i) => ({ candidates: [i], known: null }))]) {
    // delete is false for an index that does not exist or is already in a group.
    const members = g.candidates.filter((i) => left.delete(i)).map((i) => inDiff[i]!);
    const match = known.find((k) => k.id === g.known);
    const matched = members.filter((c) => c.path === match?.path);
    const others = members.filter((c) => c.path !== match?.path);
    if (others.length) groups.push({ candidate: lead(others), returnOf: null });
    if (!match || !matched.length) continue;
    if (match.status === "fixed") groups.push({ candidate: lead(matched), returnOf: match.id });
    else if (match.status === "open") stillOpen.add(match.id);
  }
  return { groups, stillOpen: [...stillOpen] };
}
