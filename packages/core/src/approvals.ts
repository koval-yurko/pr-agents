import { z } from "zod";
import { type DiffClass } from "../../approvals/src/evaluate.ts";
import { addPush, type PushRecord } from "../../approvals/src/people.ts";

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
