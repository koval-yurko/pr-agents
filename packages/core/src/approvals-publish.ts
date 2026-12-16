import { type DiffClass, evaluate, type Outcome } from "../../approvals/src/evaluate.ts";
import { type ApprovalsInput, type ApprovalsState, approvalsInputSchema, carryState } from "./approvals.ts";
import { OPT_OUT_CHECK, renderCheck, renderComment } from "./approvals-render.ts";
import type { AgentResult, RunContext } from "./artifacts.ts";
import type { GitHub } from "./github.ts";
import { optedOut } from "./route.ts";
import { encodeState } from "./state.ts";
import type { Store } from "./store.ts";
import { AGENTS } from "./types.ts";

export type ApprovalsPublishGitHub = Pick<GitHub, "pr" | "checkRun" | "upsertComment" | "readState">;

const NAME = AGENTS.approvals.checkName!;
const WORDS: string[] = ["trivial", "same_intent", "different"] satisfies DiffClass[];
const outcome = (conclusion: Outcome["conclusion"], title: string, lines: string[] = []): Outcome =>
  ({ conclusion, title, lines, rules: [], seats: { asked: 0, filled: 0 }, questions: [] });

/**
 * Trusted: decides and writes the Approvals check. The input comes only from the context, which collect wrote;
 * from the untrusted result only the answers to the questions of collect count.
 */
export async function publishApprovals(i: {
  context: RunContext;
  /** null: the agent job failed, or its result is not valid. */
  result: AgentResult | null;
  runUrl: string; gh: ApprovalsPublishGitHub; store: Pick<Store, "saveDecision">; now?: () => Date;
}): Promise<{ status: "done" | "invalid_result" | "skipped"; githubError: unknown }> {
  const { context, result, gh } = i;
  const { number, headSha } = context.pr;
  const now = (i.now ?? (() => new Date()))();
  // Not there when collect failed.
  const input = approvalsInputSchema.safeParse(context.input).data;
  let status: "done" | "invalid_result" = "done";
  let commentId = input?.state.commentId ?? null;
  let githubError: unknown;

  try {
    const usable = input && result && result.status !== "failed";
    // An Approvals result has only answers: a check of the untrusted job must not reach GitHub.
    if (usable && (result.actions.length || result.state !== undefined)) status = "invalid_result";
    else if (usable) return await decide(input, result);
  } catch (e) {
    githubError = e;
  }

  // collect already added the push of this run to its state. Without that state, read it as collect does.
  try {
    const state = input
      ? carryState(input.state, null)
      : carryState(await gh.readState("approvals", number), context.push ? { ...context.push, by: context.actor.login } : null);
    await gh.checkRun(headSha, {
      name: NAME, conclusion: "failure", title: "Approvals did not finish: the run failed", summary: `See the [log](${i.runUrl}).`,
      text: encodeState({ ...state, commentId: commentId ?? state.commentId }),
    });
  } catch (e) {
    console.error(`::error::The check could not be written: ${(e as Error).message.slice(0, 500).replaceAll("\n", " ")}`);
    githubError ??= e;
  }
  return { status, githubError };

  async function decide(input: ApprovalsInput, result: AgentResult) {
    // The newest check with the name decides, so a newer push or the marker must win over this run.
    const pr = await gh.pr(number);
    if (pr.headSha !== headSha) return { status: "skipped" as const, githubError: undefined };
    if (optedOut("approvals", pr.body)) {
      await gh.checkRun(headSha, { name: NAME, ...OPT_OUT_CHECK, text: encodeState(input.state) });
      return { status: "skipped" as const, githubError: undefined };
    }

    const state: ApprovalsState = structuredClone(input.state);
    const asked = new Set(input.questions.map((q) => q.key));
    for (const a of result.approvals?.answers ?? []) {
      if (asked.has(a.key) && WORDS.includes(a.value)) state.diffs[a.key] = { value: a.value as DiffClass, at: now.toISOString() };
    }

    const { policy, headPolicyErrors } = input;
    let o: Outcome;
    if (!policy) o = outcome("neutral", "No policy file");
    else if ("errors" in policy) o = outcome("failure", "The policy file cannot be used", policy.errors.slice(0, 1));
    else {
      o = evaluate({ ...input.eval, policy, diffs: state.diffs, canWrite: (a) => input.eval.canWrite.includes(a), now });
      if (headPolicyErrors?.length && policy.mode === "enforce" && o.conclusion === "success") o = { ...o, conclusion: "failure", title: "This change breaks the policy file" };
    }

    // neutral passes on GitHub. in_progress is not a verdict yet, so it starts no comment.
    if (commentId !== null || o.conclusion === "failure") {
      // Before the check, so the check keeps the ID also of a comment that had to be posted again.
      commentId = state.commentId = await gh.upsertComment(number, commentId, renderComment(o, headPolicyErrors));
    }
    const check = renderCheck(o, headPolicyErrors, state);
    await gh.checkRun(headSha, { name: NAME, conclusion: o.conclusion, ...check });

    const { reviewer } = input.eval;
    // Without Supabase the check still counts.
    await i.store.saveDecision({
      run_id: context.runId, repo: context.repo, pr: number, head_sha: headSha, mode: policy && "rules" in policy ? policy.mode : "enforce",
      conclusion: o.conclusion, title: check.title, rules: o.rules, seats_asked: o.seats.asked, seats_filled: o.seats.filled,
      reviewer: reviewer.severity ? `${reviewer.state}/${reviewer.severity}` : reviewer.state,
    });
    return { status: "done" as const, githubError: undefined };
  }
}
