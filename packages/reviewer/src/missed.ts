import { z } from "zod";
import type { RunContext } from "../../core/src/artifacts.ts";
import type { KnownFinding, PrComment } from "../../core/src/findings.ts";
import type { Runner } from "../../core/src/opencode.ts";
import { askJson } from "./ask.ts";
import { jsonLines } from "./group.ts";
import { cut, data, DATA_RULE } from "./prompt.ts";

const MAX_TEXT = 1000;

const answerSchema = z.object({
  comments: z.array(z.object({ id: z.string(), bug: z.boolean(), coveredBy: z.string().nullable(), reason: z.string() })),
});

function missedPrompt(comments: PrComment[], findings: KnownFinding[]): string {
  return `You are 1 step of an automatic code review of a pull request (PR). The PR is closed. Your task is to find the bugs that people with write access named in their review comments, but that the review did not find.

The current folder is a checkout of the last commit of the PR. You can read and search it, but you cannot run or change anything.

${DATA_RULE}

# The findings of the review

Each line is 1 bug that the review found. The line is from an earlier commit, so the code can be at another line now.

${data("findings", jsonLines(findings.map(({ id, path, line, title }) => ({ id, path, line, title }))))}

# The review comments

Each line is 1 review comment of a person with write access, on a line of the PR. The comment is about an earlier commit. The author may have fixed the bug before the merge, and then it still counts as a bug. Judge the comment, not the code of today.

${data("comments", jsonLines(comments.map(({ githubId, path, line, body }) => ({ id: githubId, path, line, text: body }))))}

# How to work

1. Read each comment. Does it name a bug: a situation in which the code gives a wrong result, crashes, loses or exposes data, or breaks a caller? A question, praise, a wish for a better name or style, or an idea for a better design is not a bug. A comment that only agrees with or answers another comment is not a separate bug. When you are not sure, it is not a bug.
2. For each bug, look for a finding that names the same bug. Test: 1 correction at 1 place removes the problem of both. The words and the line can be different. Usually the file is the same.
3. Read the code to understand the comment, not to check if the bug is still there.

A wrong missed bug costs the team time. So when you are not sure, say that it is not a bug, or that a finding covers it.

# Your answer

Your last message is only 1 JSON object, without other text, with 1 entry for each comment:

{"comments": [{"id": "...", "bug": true, "coveredBy": null, "reason": "..."}]}

- id: the id of the comment.
- bug: true when the comment names a bug, else false.
- coveredBy: the id of the finding that names the same bug, or null.
- reason: why, in 1 or 2 short sentences with simple words. Name the file and the function.`;
}

/** The review comments of writers that name a bug that no finding covers. 1 session. Never throws. */
export async function findMissed(
  oc: Runner, context: RunContext, comments: PrComment[], findings: KnownFinding[],
): Promise<{ commentId: string; reason: string }[]> {
  if (!comments.length) return [];
  try {
    const answer = await askJson(oc, { name: "missed", model: context.config.models.judge, prompt: missedPrompt(comments, findings) }, answerSchema);
    const ids = new Set(comments.map((c) => c.githubId));
    // delete() drops an unknown ID and a second entry of the same ID.
    const missed = answer.comments.filter((c) => c.bug && c.coveredBy === null && ids.delete(c.id));
    return missed.map((c) => ({ commentId: c.id, reason: cut(c.reason, MAX_TEXT) }));
  } catch {
    // Missed bugs are a bonus of the close run: a failure or a limit must not lose the outcomes.
    return [];
  }
}
