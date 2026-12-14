import { z } from "zod";
import { severitySchema } from "../../core/src/findings.ts";
import type { Runner } from "../../core/src/opencode.ts";
import { askJson, isLimit, Stop } from "./ask.ts";
import { type Candidate, severityRank } from "./find.ts";
import { type Group, jsonLines } from "./group.ts";
import { data, type Shared, sharedPrompt } from "./prompt.ts";

export interface Verified extends Candidate {
  /** How the verifier confirmed the bug. */
  reasoning: string;
  returnOf: string | null;
}

const MAX_VERIFICATIONS = 20;
const AT_THE_SAME_TIME = 4;

const answerSchema = z.discriminatedUnion("verdict", [
  z.object({ verdict: z.literal("confirmed"), severity: severitySchema, reasoning: z.string() }),
  z.object({ verdict: z.literal("refuted") }),
]);

function verifierPrompt(s: Shared, { path, line, severity, category, title, explanation, evidence, fix }: Candidate): string {
  return `${sharedPrompt(s)}

# Your task: try to disprove 1 bug

Another session reports this bug in the PR:

${data("candidate", jsonLines([{ path, line, severity, category, title, explanation, evidence, fix }]))}

Try to disprove this bug. You are the last check before the team sees it. The other session can be wrong in each part: the code, the situation, the result and the severity. Its evidence is a claim, not a proof.

How to work:
1. Read the code at the line and the full function. Does the code really do what the report says?
2. Follow the situation from the start, step by step, with real values. Can this input, state or order of steps really happen? Read the callers.
3. Look for a reason why the result is not wrong: a check before or after it, a type, a caller, a default value, a guarantee of the library or the framework, a test that covers this case, or a change that the PR makes on purpose.
4. When the report names a rule or a check of the repo, find it in the blocks repo_rules. Is it explicit, does it apply to this file, and does the line clearly break it? Then the violation is the bug, also when nothing else breaks.

Verdict:
- refuted: you found a reason why it is not a bug, the situation cannot happen, or it does not count by the rules of the review. Also when you cannot name the real situation and the wrong result from code that you read yourself.
- confirmed: you tried to disprove it and could not. You read the code that proves the situation and the wrong result.

Judge the bug, not the words. A wrong line number, a wrong detail or a bad fix does not refute a real bug. A bug that the PR did not cause is not refuted: confirm it with the severity pre_existing. A later step applies the limits and the skipped paths and categories of REVIEW.md, so do not refute a bug because of them.

Set the severity yourself, with the rules of the review and of the repo. Do not copy it from the report.

# Your answer

Your last message is only 1 JSON object, without other text:

{"verdict": "confirmed", "severity": "important", "reasoning": "..."}

- verdict: confirmed or refuted.
- severity: ${severitySchema.options.join(", ")}. null when the verdict is refuted.
- reasoning: how you confirmed or refuted it, in 1 or 2 short sentences with simple words: what you followed and what you found. The team reads it under the finding, so do not repeat the report.`;
}

/** Never throws. After a limit, no new session starts, but the open sessions still count. */
export async function verify(
  oc: Runner, s: Shared, groups: Group[],
): Promise<{ verified: Verified[]; skipped: number; failed: number; stop: "cost" | "time" | null }> {
  const queue = [...groups].sort((a, b) => severityRank(a.candidate) - severityRank(b.candidate)).slice(0, MAX_VERIFICATIONS);
  const results: (Verified | null)[] = queue.map(() => null);
  let [started, refuted, failed] = [0, 0, 0];
  let stop: "cost" | "time" | null = null;

  const worker = async () => {
    while (!stop && started < queue.length) {
      const i = started++;
      const { candidate, returnOf } = queue[i]!;
      try {
        const answer = await askJson(oc, {
          name: `verify:${candidate.path}:${candidate.line}`, model: s.context.config.models["reviewer.verify"], prompt: verifierPrompt(s, candidate),
        }, answerSchema);
        if (answer.verdict === "refuted") refuted++;
        else results[i] = { ...candidate, severity: answer.severity, reasoning: answer.reasoning, returnOf };
      } catch (e) {
        if (isLimit(e)) stop ??= e instanceof Stop ? e.reason : "cost";
        else failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_THE_SAME_TIME }, worker));

  const verified = results.filter((v) => v !== null);
  // The rest got no session, or a limit stopped it.
  return { verified, skipped: groups.length - verified.length - refuted - failed, failed, stop };
}
