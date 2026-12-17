import { z } from "zod";

// The values of PERMISSIONS in artifacts.ts. Not imported: artifacts.ts imports this file.
const permission = z.enum(["admin", "write", "read", "none"]);

const severity = z.enum(["important", "nit", "pre_existing"]);
const category = z.enum(["logic", "security", "concurrency", "api", "rules"]);
const verdict = z.enum(["fixed", "withdrawn", "not_fixed", "unclear"]);
export const severitySchema = severity;
export const categorySchema = category;
export const verdictSchema = verdict;
export type Severity = z.infer<typeof severity>;
export type Category = z.infer<typeof category>;
export type Verdict = z.infer<typeof verdict>;

/** 12 hex characters, with "-2", "-3"... after a collision. */
export const FINDING_ID = /^[0-9a-f]{12}(-\d+)?$/;
const id = z.string().regex(FINDING_ID);
const path = z.string().max(1000);
const line = z.int().positive();

export const checkFindingSchema = z.strictObject({
  id, run: z.string(), severity, category, path, line,
  title: z.string(), detail: z.string(), status: z.enum(["open", "fixed", "withdrawn"]),
});
export type CheckFinding = z.infer<typeof checkFindingSchema>;

export const reviewStateSchema = z.strictObject({
  v: z.literal(1),
  reviewed: z.strictObject({ sha: z.string(), baseRef: z.string(), fingerprint: z.string() }).nullable(),
  incomplete: z.int().min(0),
  /** IDs at the end of the last complete review. */
  openImportant: z.array(id),
  /** Only findings without a thread. */
  findings: z.array(checkFindingSchema),
  /** A part of the PR was never reviewed: the reviewed commit moved after incomplete reviews, or not all possible findings were verified. Only a complete full review clears it. */
  partial: z.literal(true).optional(),
  /** What the people chose for pushes. No field means default. */
  subscription: z.enum(["default", "always", "stopped"]).optional(),
});
export type ReviewState = z.infer<typeof reviewStateSchema>;
export type Subscription = NonNullable<ReviewState["subscription"]>;

export const personSchema = z.strictObject({ login: z.string(), isBot: z.boolean(), permission });
export type Person = z.infer<typeof personSchema>;
export const replySchema = z.strictObject({ githubId: z.string(), by: personSchema, isReviewer: z.boolean(), body: z.string() });
export type Reply = z.infer<typeof replySchema>;
/** A person who can write to the repo. Only their word has weight. */
export const isWriter = (by: Person): boolean => !by.isBot && (by.permission === "admin" || by.permission === "write");
export const byWriter = ({ by, isReviewer }: Reply): boolean => !isReviewer && isWriter(by);
export const reactionSchema = z.strictObject({ githubId: z.string(), by: personSchema, value: z.enum(["up", "down"]) });
export type Reaction = z.infer<typeof reactionSchema>;

export const knownFindingSchema = z.strictObject({
  id, run: z.string(), severity, category, path, line, title: z.string(), body: z.string(),
  status: z.enum(["open", "fixed", "withdrawn", "resolved_by_person"]),
  inline: z.boolean(), replies: z.array(replySchema), reactions: z.array(reactionSchema),
});
export type KnownFinding = z.infer<typeof knownFindingSchema>;

export const reviewInputSchema = z.strictObject({
  reviewed: z.boolean(),
  merged: z.boolean(),
  state: reviewStateSchema.nullable(),
  known: z.array(knownFindingSchema),
  rules: z.array(z.strictObject({ path: z.string(), text: z.string() })),
  rulesLeftOut: z.array(z.string()),
  reviewMdHash: z.string().nullable(),
  // Whether the default branch is protected. Rules that lower the review count only then. Old artifacts have no field.
  rulesProtected: z.boolean().default(true),
  // Files named in an include line of the root REVIEW.md that do not exist. Old artifacts have no field.
  includesMissing: z.array(z.string()).default([]),
  // The review comments of writers at close. Untrusted text.
  comments: z.array(z.strictObject({ githubId: z.string(), by: personSchema, path, line, commitId: z.string(), body: z.string() })).max(30).default([]),
});
export type PrComment = ReviewInput["comments"][number];
export type ReviewInput = z.infer<typeof reviewInputSchema>;

// The result of the agent job is untrusted, so each text has a limit.
export const newFindingSchema = z.strictObject({
  id, severity, category, path, line: line.max(10_000_000),
  title: z.string().max(120),
  explanation: z.string().max(2000),
  fix: z.string().max(2000).nullable(),
  reasoning: z.string().max(2000),
  inline: z.boolean(),
});
export type NewFinding = z.infer<typeof newFindingSchema>;

export const recheckSchema = z.strictObject({
  id, verdict, reason: z.string().max(1000), reply: z.string().max(1000).nullable(),
});
export type Recheck = z.infer<typeof recheckSchema>;

/** The 8 characters of the marker `<!-- pr-agents-rule:<id> -->` at the end of a learned rule line, or null. */
export const learnedId = (line: string): string | null => /<!-- pr-agents-rule:([0-9a-f]{8}) -->\s*$/.exec(line)?.[1] ?? null;
/** The IDs of all learned rules in the texts. */
export const learnedIds = (rules: { text: string }[]): Set<string> =>
  new Set(rules.flatMap((r) => r.text.split("\n").flatMap((l) => learnedId(l) ?? [])));

const count = z.int().min(0);
export const reviewResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("review"),
    mode: z.enum(["full", "incremental"]),
    incomplete: z.enum(["cost", "time", "error"]).nullable(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    summary: z.string().max(1500),
    findings: z.array(newFindingSchema).max(30),
    // At most 30 rechecks in each review, also by command.
    rechecks: z.array(recheckSchema).max(30),
    notPosted: z.strictObject({ nit: count, pre_existing: count }),
    /** Possible findings that got no verification, because of a limit. */
    unchecked: count,
    notes: z.array(z.string().max(300)).max(20),
    /** Short IDs of learned rules that found a bug or excluded a finding in this run. */
    matchedRules: z.array(z.string().regex(/^[0-9a-f]{8}$/)).max(20).default([]),
  }),
  z.strictObject({ kind: z.literal("kept"), fingerprint: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.strictObject({
    kind: z.literal("final"),
    outcomes: z.array(z.strictObject({
      id, outcome: z.enum(["fixed", "not_fixed", "unclear"]), reason: z.string().max(1000),
      /** A writer said in the thread that the finding is not a bug. */
      disputed: z.boolean(),
    })).max(1000),
    /** Review comments of writers that name a bug that no finding covers. */
    missed: z.array(z.strictObject({ commentId: z.string(), reason: z.string().max(1000) })).max(30),
  }),
  z.strictObject({ kind: z.literal("feedback") }),
]);
export type ReviewResult = z.infer<typeof reviewResultSchema>;

export const findingMarkerSchema = z.strictObject({
  id, severity, category, run: z.string(), closed: z.enum(["fixed", "withdrawn"]).optional(),
});
export type FindingMarker = z.infer<typeof findingMarkerSchema>;

export function encodeFindingMarker(m: FindingMarker): string {
  const json = JSON.stringify(findingMarkerSchema.parse(m)).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return `<!-- pr-agents-finding:v1 ${json} -->`;
}

/** Call this only on text that our own App wrote. */
export function decodeFindingMarker(body: string): FindingMarker | null {
  const last = [...body.matchAll(/<!-- pr-agents-finding:v1 ([\s\S]*?) -->/g)].at(-1);
  if (!last) return null;
  try {
    const result = findingMarkerSchema.safeParse(JSON.parse(last[1]!));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
