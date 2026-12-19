import { z } from "zod";

/** A result of the untrusted job breaks a rule, so nothing is written. */
export class InvalidResult extends Error {}

export const WATCH_LABEL = "pr-agents-steward-watching";
export const WORK_LABEL = "pr-agents-steward-working";
export const DISPATCH_EVENT = "pr-agents-steward";
export const AUTHOR = { name: "PR Agents Steward", email: "bot@kovalchuk.win" };
/** The texts in a commit message that make GitHub skip CI. Global, for replace. */
export const SKIP_CI = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|skip-checks\s*:/gi;
/** A keyword and an issue (#12, o/r#12 or its URL): GitHub closes the issue when the commit reaches the default branch. Ends before the number. */
export const CLOSES = /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b\s*:?\s*(([\w.-]+\/[\w.-]+)?#|https?:\/\/\S+\/issues\/)(?=\d)/gi;
export const MAX_SUBJECT = 100;
export const LIMITS = { attempts: 3, inRow: 5, inHour: 5, conflictRuns: 3, problems: 10, logBytes: 100 * 1024, commits: 20, bundleBytes: 10 * 1024 * 1024, commentFiles: 10, commentLines: 300, instructionChars: 1000, stewardRulesBytes: 20 * 1024, skipped: 20 };
/** The rules of the repo for the Steward, read from the default branch. */
export const STEWARD_RULES = ".pr-agents/steward.md";

/** STEWARD_RULES cut at LIMITS.stewardRulesBytes, never in the middle of a UTF-8 character. */
export function cutStewardRules(file: string | null): string | null {
  if (file === null) return null;
  const buf = Buffer.from(file);
  if (buf.length <= LIMITS.stewardRulesBytes) return file;
  let end = LIMITS.stewardRulesBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // buf[end] is the first byte left out; a continuation byte means a cut character
  return buf.subarray(0, end).toString();
}

export interface Watch {
  status: "watching" | "stopped" | "closed";
  by_person: boolean;
  person_at: string;
  person_sha: string | null;
  fix_at: string;
  comment_id: number | null;
  instruction: string | null;
  instruction_id: number | null;
}
export type ProblemKind = "conflict" | "check" | "finding" | "comment" | "instruction";
/** limit: the limit comment was posted. dropped: never reached the branch, so it does not count. */
export type AttemptResult = "pushed" | "failed" | "explained" | "flaky" | "limit" | "dropped" | "steering" | "skipped";
export interface AttemptRow {
  repo: string; pr: number; run_id: string; key: string; kind: ProblemKind | "pause";
  result: AttemptResult; head_sha: string; commit_sha: string | null; text: string; created_at: string;
  /** The newest person comment that a comment session saw. */
  comment_id?: number | null;
  /** The instruction that the row answers or follows. */
  instruction_id?: number | null;
}
export interface SignalRow { repo: string; pr: number; commit_sha: string; kind: "reverted" | "still_failing" | "rewritten"; at: string }

const attemptResult = z.enum(["pushed", "failed", "explained", "flaky", "limit", "dropped", "steering", "skipped"]);
const base = {
  key: z.string(),
  /** For texts: "check `test`". */
  label: z.string(),
  earlier: z.array(z.strictObject({ result: attemptResult, commit: z.string().nullable(), text: z.string() })),
};
export const problemSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("conflict") }),
  z.strictObject({
    ...base, kind: z.literal("check"), title: z.string(), summary: z.string(), url: z.string(), workflow: z.string().nullable(),
    failsOnBase: z.boolean(), passedBefore: z.boolean(), jobIds: z.array(z.int()), log: z.string(),
  }),
  z.strictObject({ ...base, kind: z.literal("finding"), path: z.string(), line: z.int(), title: z.string(), body: z.string() }),
  z.strictObject({
    ...base, kind: z.literal("comment"), threadId: z.string(),
    /** The first comment of the thread. */
    commentId: z.int(),
    /** The newest person comment. */
    newestId: z.int(), path: z.string(), line: z.int(), outdated: z.boolean(), hunk: z.string(),
    comments: z.array(z.strictObject({ id: z.int(), author: z.string(), body: z.string() })).min(1),
  }),
  z.strictObject({ ...base, kind: z.literal("instruction"), commentId: z.int(), text: z.string() }),
]);
export type Problem = z.infer<typeof problemSchema>;

export const stewardPlanSchema = z.strictObject({
  problems: z.array(problemSchema).min(1).max(LIMITS.problems),
  rules: z.array(z.strictObject({ path: z.string(), text: z.string() })),
  pushesInRow: z.int().min(0),
  /** The time of the plan. The attempts of the run get it, so a push by a person during the run starts the counts after them. */
  startedAt: z.string(),
  /** The text of .pr-agents/steward.md from the default branch. */
  stewardRules: z.string().nullable().default(null),
  /** The active steering instruction. */
  steering: z.strictObject({ id: z.int(), text: z.string() }).nullable().default(null),
  /** The labels of the problems that the instruction left out of this plan, for the status comment. */
  skipped: z.array(z.string()).max(LIMITS.skipped).default([]),
});
/** The input type: the plans of the eval cases and old plans have no stewardRules and steering. */
export type StewardPlan = z.input<typeof stewardPlanSchema>;

export type Answer = "fixed" | "already_fixed" | "flaky" | "not_ours" | "cannot_fix" | "failed" | "not_started" | "too_large" | "no_change" | "steering" | "skipped";
export const stewardResultSchema = z.strictObject({
  problems: z.array(z.strictObject({
    key: z.string(),
    answer: z.enum(["fixed", "already_fixed", "flaky", "not_ours", "cannot_fix", "failed", "not_started", "too_large", "no_change", "steering", "skipped"]),
    /** 40 hex, only with "fixed". The pattern keeps "HEAD" and "--x" out of a git command. */
    commit: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
    subject: z.string().max(100),
    text: z.string().max(2000),
  })),
});
export type StewardResult = z.infer<typeof stewardResultSchema>;
