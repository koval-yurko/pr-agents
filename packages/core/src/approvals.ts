import { z } from "zod";
import type { ClassifierDef } from "../../approvals/src/classify/def.ts";
import { type Finding, SEVERITIES } from "../../approvals/src/findings.ts";
import { type ClassifierResult, type DiffClass } from "../../approvals/src/evaluate.ts";
import { addPush, type PushRecord } from "../../approvals/src/people.ts";
import type { PolicyFile } from "../../approvals/src/policy.ts";

/** The limit of each diff text that the model reads. A longer diff gets `different` without a model. */
export const MAX_DIFF = 40_000;

export interface ApprovalsState {
  v: 1;
  record: PushRecord | null;
  diffs: Record<string, { value: DiffClass; at: string }>;
  commentId: number | null;
  /** by call key; `fingerprint` is the diff fingerprint the result was made for */
  classifiers: Record<string, ClassifierResult & { fingerprint: string }>;
  /** what each classifier ("<kind>/<name>") added to the PR, so it removes only its own */
  tools: Record<string, { commentId: number | null; labels: string[]; reviewers: string[] }>;
  /** by classifier ("<kind>/<name>"); `resolvedBy` is always null here */
  findings: Record<string, Finding[]>;
  /** finding ID to what closed it, for the IDs the evaluator closed */
  closes: Record<string, string>;
  /** the head commits seen, newest last; the writer keeps 50, the schema does not cap it */
  seen: { sha: string; at: string }[];
  /** the approving review: `id` is the live one, `heldKey` is set only after a person dismissed it */
  review: { id: number | null; runId: string; heldKey: string | null } | null;
}

const SEVERITIES_OF_FINDING = SEVERITIES.slice(1) as ["minimal", "low", "medium", "high", "critical"];
/** A finding of the agent job: the severity of a finding is never none. `text` is optional here, a finding with a thread keeps none. */
export const answerFindingSchema = z.strictObject({
  title: z.string().max(200), text: z.string().max(2000), severity: z.enum(SEVERITIES_OF_FINDING),
  file: z.string().max(500).optional(), line: z.int().min(1).optional(),
});
const stateFindingSchema = z.strictObject({
  id: z.string().max(200), severity: z.enum(SEVERITIES_OF_FINDING), file: z.string().nullable(), line: z.int().min(1).nullable(),
  title: z.string().max(200), text: z.string().max(2000).nullable().optional().transform((t) => t ?? null), open: z.boolean(), closedBy: z.string().nullable(),
  threadId: z.string().nullable(), resolvedBy: z.string().nullable().default(null),
});

const classifierResultSchema = z.strictObject({
  status: z.enum(["ok", "error", "incomplete"]),
  outputs: z.record(z.string(), z.union([z.string(), z.number()])),
  at: z.string(),
});

export const approvalsStateSchema = z.strictObject({
  v: z.literal(1),
  record: z.strictObject({ head: z.string().nullable(), pushers: z.array(z.string()), gap: z.boolean() }).nullable(),
  diffs: z.record(z.string(), z.strictObject({ value: z.enum(["trivial", "same_intent", "different"]), at: z.string() })),
  commentId: z.number().nullable(),
  // A marker of before the classifiers has neither.
  classifiers: z.record(z.string(), classifierResultSchema.extend({ fingerprint: z.string() })).default({}),
  tools: z.record(z.string(), z.strictObject({ commentId: z.number().nullable(), labels: z.array(z.string()), reviewers: z.array(z.string()) })).default({}),
  findings: z.record(z.string(), z.array(stateFindingSchema)).default({}),
  closes: z.record(z.string(), z.string()).default({}),
  seen: z.array(z.strictObject({ sha: z.string(), at: z.string() })).default([]),
  review: z.strictObject({ id: z.number().nullable(), runId: z.string(), heldKey: z.string().nullable() }).nullable().default(null),
});

/** The old state plus this push. A broken old state counts as none. */
export function carryState(old: unknown, push: { before: string; after: string; by: string } | null): ApprovalsState {
  const parsed = approvalsStateSchema.safeParse(old);
  const state: ApprovalsState = parsed.success ? parsed.data : { v: 1, record: null, diffs: {}, commentId: null, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [], review: null };
  return push ? { ...state, record: addPush(state.record, push) } : state;
}

const diffsSchema = approvalsStateSchema.shape.diffs;

/** `context.input` of an Approvals run. `eval` is the input of `evaluate` without the policy, `canWrite` (a list here) and `now`. */
export const approvalsInputSchema = z.strictObject({
  eval: z.strictObject({
    files: z.array(z.strictObject({
      path: z.string(), previous: z.string().nullable(), status: z.enum(["added", "removed", "modified", "renamed"]),
      additions: z.int().min(0), deletions: z.int().min(0), binary: z.boolean(), protected: z.boolean(),
    })),
    authors: z.array(z.string()),
    openedBy: z.string(),
    openerCanWrite: z.boolean(),
    canWrite: z.array(z.string()),
    base: z.string(),
    visibility: z.enum(["public", "private"]),
    fingerprint: z.string(),
    approvals: z.array(z.strictObject({ by: z.string(), fingerprint: z.string() })),
    changesRequested: z.array(z.string()),
    reviewer: z.strictObject({
      state: z.enum(["pass", "fail", "incomplete", "error", "none", "wait"]),
      severity: z.enum(["none", "minimal", "high"]).nullable(),
      at: z.string().nullable(),
      // absent reads as false: an artifact of before the findings has none
      findings: z.boolean().optional(),
    }),
    diffs: diffsSchema,
  }),
  // Not checked again: collect (trusted) wrote it with parsePolicy, and publish reads the artifact of collect.
  // The account first, then the root file, then the directory files by depth: the order the evaluator trusts.
  policies: z.union([
    z.strictObject({ errors: z.array(z.string()), title: z.string().optional() }),
    z.array(z.custom<PolicyFile>((v) => typeof v === "object" && v !== null && Array.isArray((v as PolicyFile).policy?.rules))),
  ]).nullable(),
  headPolicyErrors: z.array(z.string()).nullable(),
  // Not checked again, as the policies: by "<kind>/<name>@<dir>", a definition of the default branch or the error of 1 that did not parse.
  defs: z.record(z.string(), z.union([
    z.strictObject({ error: z.string() }),
    z.custom<ClassifierDef>((v) => typeof v === "object" && v !== null && typeof (v as ClassifierDef).hash === "string"),
  ])),
  /** the carried results, by call key */
  classifiers: z.record(z.string(), classifierResultSchema),
  state: approvalsStateSchema,
  /** the state findings with the threads read now, and "reviewer/code_review" when the Reviewer findings could be read */
  findings: z.record(z.string(), z.array(stateFindingSchema)),
  /** `@pr-agents resolve` of this run; `error` is the usage text of a bad command */
  resolve: z.union([z.strictObject({ by: z.string(), ids: z.array(z.string()).min(1).max(8) }), z.strictObject({ by: z.string(), error: z.string() })]).nullable(),
  /** `@pr-agents approve` of this run; `error` is its reply; `older` is true for a valid approval of another diff, which `reuse` can keep */
  approve: z.strictObject({ by: z.string(), error: z.string().nullable(), older: z.boolean() }).nullable(),
  /** the kept approving review is `DISMISSED` on GitHub */
  reviewDismissed: z.boolean(),
  questions: z.array(z.strictObject({ key: z.string(), from: z.string(), to: z.string(), fromDiff: z.string().max(MAX_DIFF), toDiff: z.string().max(MAX_DIFF) })),
  /** for the classifier prompts: the head diff (`cut` when it was longer than MAX_DIFF) and the requested reviewers; the agent job has no token */
  pr: z.strictObject({ diff: z.string().max(MAX_DIFF), cut: z.boolean(), reviewers: z.array(z.string()) }),
});
export type ApprovalsInput = z.infer<typeof approvalsInputSchema>;

/** `context.input` of an Approvals run that only writes the notice of prepare. It asks no questions. */
export const approvalsNoticeSchema = z.strictObject({
  notice: z.strictObject({ title: z.string(), summary: z.string() }),
  state: approvalsStateSchema,
});
export type ApprovalsNotice = z.infer<typeof approvalsNoticeSchema>;

const text = z.string().max(5000);
const change = z.strictObject({ add: z.array(text).max(64), remove: z.array(text).max(64) });
/** 1 classifier answer of the agent job. Untrusted: publish checks it against the definition and the hard limits. `ref` is the `defs` key. */
export const classifierAnswerSchema = z.strictObject({
  key: text, ref: text, status: z.enum(["ok", "error", "incomplete"]), outputs: z.record(text, z.union([text, z.number()])),
  comment: text.optional(), labels: change.optional(), reviewers: change.optional(),
  findings: z.array(answerFindingSchema).max(32).optional(), close: z.array(z.string().max(200)).max(256).optional(), costUsd: z.number().min(0), capReached: z.boolean().optional(),
});

/** What the agent job writes for Approvals: 1 answer for each question of collect, and the classifier answers. publish checks the keys and the words. */
export const approvalsResultSchema = z.strictObject({
  answers: z.array(z.strictObject({ key: z.string().max(200), value: z.string().max(50) })).max(20),
  classifiers: z.array(classifierAnswerSchema).max(32).optional(),
});
export type ApprovalsResult = z.infer<typeof approvalsResultSchema>;
