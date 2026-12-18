// The Steward eval cases: branches of the sandbox, the problems to give the Steward, and what a good run gives.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { LIMITS, problemSchema, stewardResultSchema } from "../packages/core/src/steward.ts";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const answer = stewardResultSchema.shape.problems.element.shape.answer;

const caseSchema = z.strictObject({
  id: z.string(), repo: z.string(), branch: z.string(), title: z.string(),
  baseRef: z.string(), base: sha, head: sha,
  problems: z.array(problemSchema).min(1).max(LIMITS.problems),
  /** Problem key → the answers that pass. */
  expected: z.record(z.string(), z.array(answer).min(1)),
  /** Shell commands in the checkout after the run. All must exit 0. */
  checks: z.array(z.string()).min(1),
  /** Path patterns that no commit of the Steward may change. */
  protected: z.array(z.string()),
}).refine((c) => JSON.stringify(Object.keys(c.expected).sort()) === JSON.stringify(c.problems.map((p) => p.key).sort()),
  { message: "expected must have 1 entry for each problem key" });

export type StewardCase = z.infer<typeof caseSchema>;

export function loadStewardCases(file = join(import.meta.dirname, "steward-cases.json")): StewardCase[] {
  return z.array(caseSchema).parse(JSON.parse(readFileSync(file, "utf8")));
}
