import { createHash } from "node:crypto";
import { parse } from "yaml";
import { z } from "zod";
import { MODELS, type ModelChoice } from "../../../core/src/config.ts";

export type Output = { type: "criteria" | "ordinal"; values: string[]; description?: string } | { type: "numeric"; min: number; max: number; description?: string };
export type Input = { values: string[]; default: string } | { min: number; max: number; default: number };
export type Tool = "code" | "comment" | "labels" | "reviewers" | "findings";
/** 1 classifier call that a policy names. `inputs` holds every input, defaults filled in. */
export interface Call {
  kind: "repo" | "org";
  name: string;
  inputs: Record<string, string | number>;
  output: string | null;
}
export interface ClassifierDef {
  name: string;
  description: string;
  model: ModelChoice;
  prompt: string;
  outputs: Record<string, Output>;
  inputs: Record<string, Input>;
  tools: Tool[];
  budget: { time: number; cost: number };
  hash: string;
  warnings: string[];
  refs: Record<string, string>;
}

const MAX_DEF = 64 * 1024;
const MAX_PROMPT = 512 * 1024;
const MAX_TIME = 3600;
const DEFAULT_TIME = 600;
const DEFAULT_COST = 0.25;
const RESERVED_WORDS = ["true", "false", "error", "incomplete", "complete"];
const TOOLS = ["code", "comment", "labels", "reviewers", "findings"];
const TOOL_KEYS = ["comment", "labels", "reviewers"];
const word = /^[a-z0-9_]+$/;

export function resolveModel(w: string): ModelChoice | null {
  const priced = (id: string) => Object.hasOwn(MODELS, id) && MODELS[id].cost !== undefined;
  if (priced(w)) return { model: w };
  // newest = highest version numbers in claude-<family>-<major>-<minor>
  const ver = (id: string) => id.split("-").slice(2).map(Number);
  const best = Object.keys(MODELS)
    .filter((id) => id.startsWith(`claude-${w}-`) && priced(id))
    .sort((a, b) => ver(b)[0] - ver(a)[0] || (ver(b)[1] ?? 0) - (ver(a)[1] ?? 0))[0];
  return ["haiku", "sonnet", "opus"].includes(w) && best ? { model: best } : null;
}

const name = z.string().regex(word, "use lower-case letters, digits and _ only");
const key = z.string().regex(/^[a-z0-9][a-z0-9_]*$/, "a name has lower-case letters, digits and _, and does not start with _");
const outWord = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_]*$/, "a word has lower-case letters, digits and _, and does not start with _")
  .refine((w) => !RESERVED_WORDS.includes(w), { error: `the words ${RESERVED_WORDS.join(", ")} are refused` });
const values = z.array(outWord).min(1, "values cannot be empty").refine((v) => new Set(v).size === v.length, { error: "values must be different" });
const desc = z.string().optional();
const range = (o: { min: number; max: number }) => o.min < o.max;
const output = z.discriminatedUnion("type", [
  z.strictObject({ type: z.enum(["criteria", "ordinal"]), values, description: desc }),
  z.strictObject({ type: z.literal("numeric"), min: z.int(), max: z.int(), description: desc }).refine(range, { error: "min must be below max" }),
]);
const input = z.union([
  z.strictObject({ values, default: z.string() }).refine((i) => i.values.includes(i.default), { error: "default must be one of values" }),
  z.strictObject({ min: z.int(), max: z.int(), default: z.int() }).refine(range, { error: "min must be below max" }).refine((i) => i.default >= i.min && i.default <= i.max, { error: "default must be between min and max" }),
]);
const positive = (what: string) => z.number().refine((n) => n !== 0, { error: `${what} cannot be zero` }).refine((n) => n >= 0, { error: `${what} must be above zero` });

const defSchema = z.strictObject({
  version: z.literal(1, { error: "version must be 1" }),
  description: z.string().max(1000, "description is at most 1,000 characters").refine((s) => !s.includes("\n"), { error: "description is 1 line" }),
  model: z.string(),
  prompt: z.string().optional(),
  outputs: z
    .record(key, output)
    .refine((o) => !Object.hasOwn(o, "severity"), { error: "the output name severity is refused" })
    // the answer holds the tool requests next to the outputs
    .refine((o) => !TOOL_KEYS.some((k) => Object.hasOwn(o, k)), { error: `the output names ${TOOL_KEYS.join(", ")} are refused` })
    .optional(),
  inputs: z.record(key, input).optional(),
  tools: z
    .array(z.string())
    .superRefine((t, ctx) => {
      if (new Set(t).size !== t.length) ctx.addIssue({ code: "custom", message: "a tool is named twice" });
      for (const x of t) if (!TOOLS.includes(x)) ctx.addIssue({ code: "custom", message: `unknown tool ${x}` });
      if (t.includes("findings") && t.includes("reviewers")) ctx.addIssue({ code: "custom", message: "the tools findings and reviewers cannot be together" });
    })
    .optional(),
  budget: z.strictObject({ time: positive("time").refine(Number.isInteger, { error: "time is in whole seconds" }).optional(), cost: positive("cost").optional() }).optional(),
});

const where = (i: z.core.$ZodIssue) => [...i.path, i.message].join(": ");

export function parseDef(o: { name: string; defYml: string; promptMd: string | null; refs: Record<string, string>; capUsd: number }): { ok: true; def: ClassifierDef } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!name.safeParse(o.name).success || o.name.length > 64) errors.push(`name: ${o.name} must be 1 to 64 lower-case letters, digits and _`);
  if (Buffer.byteLength(o.defYml) > MAX_DEF) errors.push("def.yml is over 64 KiB");
  if (o.promptMd !== null && Buffer.byteLength(o.promptMd) > MAX_PROMPT) errors.push("prompt.md is over 512 KiB");
  if (errors.length) return { ok: false, errors };
  let raw: unknown;
  try {
    raw = parse(o.defYml);
  } catch (e) {
    return { ok: false, errors: [`def.yml: ${(e as Error).message.split("\n")[0]}`] };
  }
  const r = defSchema.safeParse(raw);
  if (!r.success) return { ok: false, errors: r.error.issues.map(where) };
  const d = r.data;
  const model = resolveModel(d.model);
  if (!model) errors.push(`model: ${d.model} must be haiku, sonnet, opus or the ID of a model with a price in opencode.json`);
  if (d.prompt !== undefined && o.promptMd !== null) errors.push("prompt: give the prompt in def.yml or in prompt.md, not both");
  const prompt = d.prompt ?? o.promptMd;
  if (!prompt?.trim()) errors.push("prompt: needed in def.yml or in prompt.md, and not empty");
  if (errors.length || !model || !prompt) return { ok: false, errors };
  const warnings: string[] = [];
  let time = d.budget?.time ?? DEFAULT_TIME;
  let cost = d.budget?.cost ?? Math.min(DEFAULT_COST, o.capUsd);
  if (time > MAX_TIME) (warnings.push(`budget.time ${time} was cut to ${MAX_TIME}`), (time = MAX_TIME));
  if (cost > o.capUsd) (warnings.push(`budget.cost ${cost} was cut to ${o.capUsd}, the cap of the run`), (cost = o.capUsd));
  return {
    ok: true,
    def: {
      name: o.name,
      description: d.description,
      model,
      prompt,
      outputs: d.outputs ?? {},
      inputs: d.inputs ?? {},
      tools: (d.tools ?? []) as Tool[],
      budget: { time, cost },
      hash: createHash("sha256").update(`${o.defYml}\0${o.promptMd ?? ""}`).digest("hex").slice(0, 16),
      warnings,
      refs: o.refs,
    },
  };
}

/** `<kind>/<name>(<inputs sorted by name, k=v, comma>)`, from the inputs as they are in the call. */
export const callId = (c: Call): string => `${c.kind}/${c.name}(${Object.keys(c.inputs).sort().map((k) => `${k}=${c.inputs[k]}`).join(",")})`;

export function callKey(c: Call, def: ClassifierDef): string {
  const inputs = { ...Object.fromEntries(Object.entries(def.inputs).map(([k, i]) => [k, i.default])), ...c.inputs };
  return `${callId({ ...c, inputs })}#${def.hash}`;
}
