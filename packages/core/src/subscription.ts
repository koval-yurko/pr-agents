import { type ReviewState, reviewStateSchema } from "./findings.ts";
import type { GitHub, PrData } from "./github.ts";
import { decodeState, encodeState } from "./state.ts";
import { AGENTS } from "./types.ts";

export const STOP_TEXT = "Reviews of each push are stopped. `@pr-agents review always` starts them again.";
export const TIP_MANUAL = "Automatic reviews are off in this repo. Comment `@pr-agents review` for a review.";
export const TIP_NO_WRITE = "No automatic review, because the author has no write access. A person with write access can comment `@pr-agents review`.";

const MARKER = /<!-- pr-agents-state:v1 [\s\S]*?-->(?![\s\S]*<!-- pr-agents-state:v1 )/;
const DONE = ["success", "failure", "neutral", "action_required"] as const;

/** `review stop`: writes the subscription "stopped" into the marker of the Reviewer check. Needs no model. */
export async function stopReviews(input: { gh: Pick<GitHub, "newestCheck" | "checkRun" | "comment">; pr: PrData }): Promise<void> {
  const { gh, pr } = input;
  const name = AGENTS.reviewer.checkName!;
  const check = await gh.newestCheck("reviewer", pr.number);
  const state = check && reviewStateSchema.safeParse(decodeState(check.text)).data;
  const conclusion = DONE.find((c) => c === check?.conclusion);
  if (check && state && conclusion) {
    // A copy on the same commit keeps the severity line, so Approvals reads the same result.
    const text = check.text.replace(MARKER, () => encodeState({ ...state, subscription: "stopped" }));
    await gh.checkRun(check.sha, { name, title: check.title, summary: check.summary, text, conclusion });
  } else {
    const empty: ReviewState = { v: 1, reviewed: null, incomplete: 0, openImportant: [], findings: [], subscription: "stopped" };
    await gh.checkRun(pr.headSha, { name, title: "Reviews of each push are stopped", summary: STOP_TEXT, text: encodeState(empty), conclusion: "neutral" });
  }
  await gh.comment(pr.number, STOP_TEXT);
}
