import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { commandSchema } from "./commands.ts";
import { configSchema } from "./config.ts";
import { reviewResultSchema } from "./findings.ts";
import { approvalsResultSchema } from "./approvals.ts";
import { stewardResultSchema } from "./steward.ts";

const MAX_BYTES = 5_000_000;

export const TRIGGERS = [
  "pr_opened", "pr_pushed", "pr_edited", "pr_closed", "review", "review_comment",
  "ci_completed", "reviewer_result", "command", "suggest", "conflict", "label_added", "label_removed",
  "nightly", "retry",
] as const;
export type Trigger = (typeof TRIGGERS)[number];

export const PERMISSIONS = ["admin", "write", "read", "none"] as const;
export type Permission = (typeof PERMISSIONS)[number];

const agentName = z.enum(["reviewer", "steward", "approvals"]);

export const contextSchema = z.strictObject({
  schema: z.literal(1),
  runId: z.uuid(),
  agent: agentName,
  trigger: z.enum(TRIGGERS),
  command: commandSchema.nullable(),
  /** The first line of the comment after the prefix. Untrusted text. */
  commentText: z.string(),
  /** The GitHub node ID of the comment. null: no comment started this run. */
  commentId: z.string().nullable(),
  repo: z.string(),
  pr: z.strictObject({
    number: z.int().positive(),
    title: z.string(),
    body: z.string(),
    author: z.string(),
    headSha: z.string(),
    headRef: z.string(),
    baseSha: z.string(),
    baseRef: z.string(),
    isFork: z.boolean(),
    isDraft: z.boolean(),
    createdAt: z.string(),
  }),
  actor: z.strictObject({ login: z.string(), permission: z.enum(PERMISSIONS) }),
  config: configSchema,
  agentVersion: z.string(),
  traceId: z.string(),
  /** 2: this run is the one retry of a failed run. */
  attempt: z.literal(2).optional(),
  state: z.unknown(),
  /** A push by a person started this run. */
  push: z.strictObject({ before: z.string(), after: z.string() }).optional(),
  /** Approvals only: prepare found a draft, the opt-out marker or no budget. The run writes this blocking check, and no verdict. */
  notice: z.strictObject({ title: z.string(), summary: z.string() }).optional(),
  /** The output of the handler `collect`. Untrusted text may be in it. */
  input: z.unknown().optional(),
});
export type RunContext = z.infer<typeof contextSchema>;

const actionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("comment"), body: z.string() }),
  z.strictObject({
    type: z.literal("check_run"),
    title: z.string(),
    summary: z.string(),
    text: z.string().optional(),
    conclusion: z.enum(["success", "failure", "neutral", "action_required"]),
  }),
]);
export type Action = z.infer<typeof actionSchema>;

const count = z.number().min(0);
const sessionSchema = z.strictObject({
  name: z.string(),
  model: z.string(),
  startedAt: z.int().min(0),
  endedAt: z.int().min(0),
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  costUsd: count,
  prompt: z.string(),
  output: z.string(),
});
export type SessionUsage = z.infer<typeof sessionSchema>;

const resultSchema = z.strictObject({
  schema: z.literal(1),
  status: z.enum(["done", "cap_reached", "failed"]),
  actions: z.array(actionSchema).max(20),
  state: z.unknown().optional(),
  review: reviewResultSchema.optional(),
  steward: stewardResultSchema.optional(),
  approvals: approvalsResultSchema.optional(),
  usage: z.strictObject({ costUsd: count, estimated: z.boolean(), sessions: z.array(sessionSchema) }),
});
export type AgentResult = z.infer<typeof resultSchema>;

const schemas = { context: contextSchema, result: resultSchema };
type Artifact = { context: RunContext; result: AgentResult };

export function writeArtifact<K extends keyof Artifact>(dir: string, name: K, value: Artifact[K]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(schemas[name].parse(value)));
}

export function readArtifact<K extends keyof Artifact>(dir: string, name: K): Artifact[K] {
  const file = join(dir, `${name}.json`);
  if (statSync(file).size > MAX_BYTES) throw new Error(`${name}.json is over ${MAX_BYTES} bytes`);
  return schemas[name].parse(JSON.parse(readFileSync(file, "utf8"))) as Artifact[K];
}
