import type { Action, AgentResult, RunContext } from "./artifacts.ts";
import { byWriter, reviewInputSchema, type ReviewResult } from "./findings.ts";
import { handlerKey } from "./handlers.ts";
import { encodeState, stripMarkers } from "./state.ts";
import { InvalidResult } from "./steward.ts";
import { AGENTS, type AgentName } from "./types.ts";

type Conclusion = Extract<Action, { type: "check_run" }>["conclusion"];
export interface CheckWrite { type: "check_run"; name: string; title: string; summary: string; text: string; conclusion: Conclusion | "in_progress" }
export type Write = { type: "comment"; body: string } | CheckWrite;

// The class is in steward.ts: steward-git.ts needs it, and an import of this module would load the handlers in a loop.
export { InvalidResult };

const MAX_TEXT = 60_000;
/** GitHub rejects a comment body or a check text above 65,535 characters. */
const MAX_WITH_STATE = 65_000;

/** The result comes from the untrusted job. Throws when any part of it is not allowed, so nothing is written. */
export function planWrites(agent: AgentName, result: AgentResult): Write[] {
  const { checkName } = AGENTS[agent];
  const clean = (text: string, required: boolean) => {
    if (text.length > MAX_TEXT) throw new InvalidResult(`a text has ${text.length} characters; the limit is ${MAX_TEXT}`);
    const stripped = stripMarkers(text).trim();
    if (required && !stripped) throw new InvalidResult("a text is empty");
    return stripped;
  };

  const writes = result.actions.map((action): Write => {
    if (action.type === "comment") return { type: "comment", body: clean(action.body, true) };
    if (!checkName) throw new InvalidResult(`${agent} must not write a check run`);
    if (agent === "reviewer" && action.conclusion !== "neutral") throw new InvalidResult("a Reviewer check must be neutral");
    return {
      type: "check_run",
      name: checkName,
      title: clean(action.title, true),
      summary: clean(action.summary, true),
      text: clean(action.text ?? "", false),
      conclusion: action.conclusion,
    };
  });

  if (result.state !== undefined) addState(writes, checkName ? "check_run" : "comment", result.state);
  return writes;
}

function addState(writes: Write[], type: Write["type"], state: unknown): void {
  const target = writes.find((w) => w.type === type);
  if (!target) throw new InvalidResult(`a state needs a ${type}`);
  let marker: string;
  try {
    marker = encodeState(state);
  } catch (e) {
    throw new InvalidResult((e as Error).message);
  }
  const join = (text: string) => {
    const all = `${text}\n\n${marker}`.trimStart();
    if (all.length > MAX_WITH_STATE) throw new InvalidResult("the text and the state are too long together");
    return all;
  };
  if (target.type === "comment") target.body = join(target.body);
  else target.text = join(target.text);
}

const REVIEW_KINDS: Record<string, ReviewResult["kind"][]> = {
  "reviewer:pr_opened": ["review", "kept"],
  "reviewer:pr_pushed": ["review", "kept"],
  "command:review": ["review"],
  "command:review always": ["review"],
  "command:review once": ["review"],
  "reviewer:retry": ["review"],
  "reviewer:pr_closed": ["final"],
  "command:feedback": ["feedback"],
};

/** A run that reviews has a review and nothing else. Each other run has none. The same for a Steward run with a plan and its Steward part. */
export function checkReviewResult(context: RunContext, result: AgentResult): void {
  if (result.steward && context.agent !== "steward") throw new InvalidResult(`${context.agent} must not have a Steward part`);
  if (context.agent === "steward" && context.input !== undefined) {
    if (!result.steward) throw new InvalidResult("the Steward part is missing");
    if (result.actions.length || result.state !== undefined) throw new InvalidResult("a Steward run must not have actions or a state");
  }
  if (!REVIEW_KINDS[handlerKey(context)]) {
    if (result.review) throw new InvalidResult("this run must not have a review");
    return;
  }
  if (!result.review) throw new InvalidResult("the review is missing");
  if (result.actions.length || result.state !== undefined) throw new InvalidResult("a review must not have actions or a state");
  checkReview(context, result.review);
}

/** Throws when the review does not fit the run and the findings that the trusted collect job read. */
export function checkReview(context: RunContext, review: ReviewResult): void {
  const demand = (ok: unknown, message: string) => {
    if (!ok) throw new InvalidResult(message);
  };
  demand(REVIEW_KINDS[handlerKey(context)]?.includes(review.kind), `this run must not have a review of the kind ${review.kind}`);
  if (review.kind === "feedback") return;
  const input = reviewInputSchema.safeParse(context.input);
  if (!input.success) throw new InvalidResult("the context has no valid input for a review");
  const { state } = input.data;
  const known = new Map(input.data.known.map((f) => [f.id, f]));
  const noDouble = (ids: string[], message = "a finding ID is there 2 times") => demand(new Set(ids).size === ids.length, message);
  const ids = (items: { id: string }[]) => items.map((i) => i.id);

  if (review.kind === "kept") {
    demand(state?.reviewed?.fingerprint === review.fingerprint, "the kept review is for another diff");
  } else if (review.kind === "final") {
    noDouble(ids(review.outcomes));
    for (const o of review.outcomes) demand(known.has(o.id), `the finding ${o.id} is not known`);
    noDouble(review.missed.map((m) => m.commentId), "a comment ID is there 2 times");
    const comments = new Set(input.data.comments.map((c) => c.githubId));
    for (const m of review.missed) demand(comments.has(m.commentId), `the comment ${m.commentId} is not known`);
  } else {
    noDouble(ids(review.findings));
    noDouble(ids(review.rechecks));
    for (const f of review.findings) {
      demand(!known.has(f.id), `the new finding ${f.id} has a known ID`);
      demand(f.path && !f.path.includes("\0") && !f.path.split("/").some((part) => part === "" || part === "." || part === ".."), "a path is not in the repo");
    }
    for (const r of review.rechecks) {
      const finding = known.get(r.id);
      demand(finding?.status === "open", `the finding ${r.id} is not an open one`);
      demand(r.verdict !== "withdrawn" || finding!.replies.some(byWriter), "nobody with write access said that the finding is wrong");
    }
  }
}
