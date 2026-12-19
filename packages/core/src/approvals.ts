import { z } from "zod";
import { type DiffClass } from "../../approvals/src/evaluate.ts";
import { addPush, type PushRecord } from "../../approvals/src/people.ts";
import type { PolicyFile } from "../../approvals/src/policy.ts";

/** The limit of each diff text that the model reads. A longer diff gets `different` without a model. */
export const MAX_DIFF = 40_000;

export interface ApprovalsState {
  v: 1;
  record: PushRecord | null;
  diffs: Record<string, { value: DiffClass; at: string }>;
  commentId: number | null;
}

export const approvalsStateSchema = z.strictObject({
  v: z.literal(1),
  record: z.strictObject({ head: z.string().nullable(), pushers: z.array(z.string()), gap: z.boolean() }).nullable(),
  diffs: z.record(z.string(), z.strictObject({ value: z.enum(["trivial", "same_intent", "different"]), at: z.string() })),
  commentId: z.number().nullable(),
});

/** The old state plus this push. A broken old state counts as none. */
export function carryState(old: unknown, push: { before: string; after: string; by: string } | null): ApprovalsState {
  const parsed = approvalsStateSchema.safeParse(old);
  const state: ApprovalsState = parsed.success ? parsed.data : { v: 1, record: null, diffs: {}, commentId: null };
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
  state: approvalsStateSchema,
  questions: z.array(z.strictObject({ key: z.string(), from: z.string(), to: z.string(), fromDiff: z.string().max(MAX_DIFF), toDiff: z.string().max(MAX_DIFF) })),
});
export type ApprovalsInput = z.infer<typeof approvalsInputSchema>;

/** `context.input` of an Approvals run that only writes the notice of prepare. It asks no questions. */
export const approvalsNoticeSchema = z.strictObject({
  notice: z.strictObject({ title: z.string(), summary: z.string() }),
  state: approvalsStateSchema,
});
export type ApprovalsNotice = z.infer<typeof approvalsNoticeSchema>;

/** What the agent job writes for Approvals: 1 answer for each question of collect. publish checks the keys and the words. */
export const approvalsResultSchema = z.strictObject({
  answers: z.array(z.strictObject({ key: z.string().max(200), value: z.string().max(50) })).max(20),
});
export type ApprovalsResult = z.infer<typeof approvalsResultSchema>;
