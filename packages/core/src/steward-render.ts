import { plainText, safeText } from "./review-render.ts";
import { LIMITS, type StewardPlan, STEWARD_RULES, WATCH_LABEL } from "./steward.ts";

const RESTART = "comment `@pr-agents fix`";
/** 1 line that keeps code spans. The start of the line must be our own text, so that no code block can open. */
const line = (text: string): string => safeText(text.replace(/\s+/g, " "));

const MAX_NAMES = 10;
export const names = (all: string[]): string => all.slice(0, MAX_NAMES).join(", ") + (all.length > MAX_NAMES ? ` and ${all.length - MAX_NAMES} more` : "");
/** The text of "Now" with the problems that the instruction left out. */
export const withSkipped = (text: string, skipped: string[]): string => (skipped.length ? `${text}; skipped by the instruction: ${names(skipped)}` : text);
/** The instruction files of a plan, in the order of the prompt. */
export const followsOf = (plan: Pick<StewardPlan, "stewardRules" | "rules">): string[] => [...(plan.stewardRules == null ? [] : [STEWARD_RULES]), ...plan.rules.map((r) => r.path)];

export function renderStatus(s: { now: string; pushesInRow: number; unwatched: string[]; follows?: string[]; steering?: string | null }): string {
  return [
    "## PR Steward", "",
    "I watch this PR. I fix failing checks, merge conflicts and Important review findings, and I push the fixes to this branch.",
    `To stop me, comment \`@pr-agents stop\` or remove the label \`${WATCH_LABEL}\`.`, "",
    ...(s.follows?.length ? [`I follow these instruction files: ${s.follows.map((f) => `\`${f}\``).join(", ")}.`, ""] : []),
    ...(s.steering ? [line(`**Instruction:** ${s.steering}`), ""] : []),
    line(`**Now:** ${s.now}`),
    `**Pushes since the last push by a person:** ${s.pushesInRow} of ${LIMITS.inRow}`,
    ...(s.unwatched.length ? ["", `I do not see when these CI workflows end, because \`pr-agents.yml\` does not list them under \`workflow_run\`: ${s.unwatched.map(plainText).join(", ")}`] : []),
  ].join("\n");
}

/** Oldest commit first. A merge is the only fix of its push. */
export function renderPushed(fixes: { sha: string; subject: string; label: string; merge: boolean }[]): string {
  const one = fixes.length === 1;
  const merge = fixes.some((f) => f.merge);
  const short = (sha: string) => sha.slice(0, 7);
  return [
    `Pushed ${fixes.length} ${one ? "fix" : "fixes"}:`,
    ...fixes.map((f) => `- \`${short(f.sha)}\` ${plainText(f.subject)} ${line(`(${f.label})`)}`), "",
    `To undo ${one ? "it" : "them"}: \`git revert ${merge ? "-m 1 " : ""}${fixes.map((f) => short(f.sha)).reverse().join(" ")}\`, then push. I do not repeat a fix that you reverted.`,
    ...(merge ? ["After this revert, Git does not bring these base changes back with a later merge."] : []),
  ].join("\n");
}

const ANSWERS = {
  not_ours: "The cause is not in the code of this PR.",
  cannot_fix: "I cannot fix this. A person must decide.",
  flaky: "The check failed again after I started it again on the same commit. It is probably not stable.",
};

export function renderExplained(items: { label: string; answer: "not_ours" | "cannot_fix" | "flaky"; text: string }[]): string {
  return [
    "I did not fix this:",
    ...items.flatMap((i) => [line(`**Problem:** ${i.label}`), ANSWERS[i.answer], safeText(i.text)]),
    `I leave this to you. After a push by a person I look at it again. To start me again now, ${RESTART}.`,
  ].filter(Boolean).join("\n\n");
}

/** The 1 reply in a review thread. null: nothing to say. */
export function renderCommentReply(r: { answer: "fixed"; sha: string; text: string } | { answer: "too_large" | "no_change" | "cannot_fix"; text: string }): string | null {
  const text = safeText(r.text).trim();
  switch (r.answer) {
    case "fixed": {
      const sha = r.sha.slice(0, 7);
      return `Done in \`${sha}\`${text ? `: ${text}` : "."}\nTo undo: \`git revert ${sha}\`, then push.`;
    }
    case "too_large": return ["I did not change the code. This is larger than a small fix.", text].filter(Boolean).join("\n\n");
    default: return text || "I made no change.";
  }
}

/** The 1 new PR comment that answers an instruction. */
export function renderInstructionReply(instruction: string, r: Parameters<typeof renderCommentReply>[0] | { answer: "steering"; text: string }): string {
  const body = r.answer === "steering"
    ? ["I follow this instruction in the next runs on this PR, until a new `@pr-agents fix`.", safeText(r.text).trim()].filter(Boolean).join("\n\n")
    : renderCommentReply(r);
  return [`**Your instruction:** ${safeText(instruction)}`, body].filter(Boolean).join("\n\n");
}

export function renderLimit(p: { kind: "limit"; label: string; tries: string[] } | { kind: "in_row" | "in_hour" }): string {
  switch (p.kind) {
    case "limit":
      return [
        line(`I stop my work on this problem after ${LIMITS.attempts} attempts: ${p.label}`), "",
        "What I tried:", ...p.tries.map((t) => line(`- ${t}`)), "",
        `A push by a person starts me again. Or ${RESTART}.`,
      ].join("\n");
    case "in_row":
      return `I pause, because I pushed ${LIMITS.inRow} times in a row without a push by a person. A push by a person starts me again. Or ${RESTART}.`;
    case "in_hour":
      return `I pause, because I pushed ${LIMITS.inHour} times in 1 hour. After this hour, the next event starts me again. To start me again now, ${RESTART}.`;
  }
}

export function renderStopped(): string {
  return `Stopped. I push nothing more to this PR. To start me again, ${RESTART}.`;
}

export function renderUpdateNever(baseRef: string): string {
  return line(`This PR has a merge conflict with \`${baseRef}\`. \`steward.update\` is \`never\`, so a person must solve it.`);
}
