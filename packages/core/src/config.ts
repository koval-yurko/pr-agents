import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { AGENTS, type AgentName } from "./types.ts";

export const OPENCODE_CONFIG = new URL("../../../opencode/opencode.json", import.meta.url);

/** The models in opencode.json. A model without a price would switch off the cost cap. */
export const MODELS: Record<string, { cost: { input: number; output: number } }> =
  JSON.parse(readFileSync(OPENCODE_CONFIG, "utf8")).providers.ocp.models;

export const STAGES = ["reviewer.find", "reviewer.verify", "reviewer.rank", "steward", "approvals.classify", "judge", "suggest"] as const;
export type Stage = (typeof STAGES)[number];

export const LEVELS = ["quick", "standard", "deep"] as const;
export type Level = (typeof LEVELS)[number];

/** The reviewer models of a level. `standard` keeps the configured models. */
const LEVEL_MODELS: Record<Exclude<Level, "standard">, Partial<Record<Stage, string>>> = {
  quick: { "reviewer.find": "claude-haiku-5-5", "reviewer.verify": "claude-sonnet-5-5", "reviewer.rank": "claude-haiku-5-5" },
  deep: { "reviewer.find": "claude-opus-5-5", "reviewer.verify": "claude-fable-5-2", "reviewer.rank": "claude-sonnet-5-5" },
};

const modelName = z.string().refine((m) => Object.hasOwn(MODELS, m), { error: `must be one of ${Object.keys(MODELS).join(", ")}` });
const modelChoice = z.strictObject({ model: modelName, effort: z.enum(["low", "medium", "high"]).optional() });
const usd = z.number().min(0);

export const UPDATE_MODES = ["only_on_conflicts", "when_behind", "never"] as const;

export const configSchema = z.strictObject({
  models: z.record(z.enum(STAGES), modelChoice),
  capsUsd: z.strictObject({ reviewer: usd, steward: usd, approvals: usd }),
  monthlyCapUsd: usd,
  reviewer: z.strictObject({ mode: z.enum(["every_push", "once", "manual"]), tips: z.boolean(), level: z.enum(LEVELS) }),
  steward: z.strictObject({ mode: z.enum(["auto", "manual", "off"]), comments: z.boolean(), checks: z.boolean(), findings: z.boolean(), drafts: z.boolean(), update: z.enum(UPDATE_MODES), workflows: z.boolean() }),
  approvals: z.strictObject({ account: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+$/).refine((s) => !s.split("/").includes("..")).nullable() }),
});
export type Config = z.infer<typeof configSchema>;
export type ModelChoice = z.infer<typeof modelChoice>;

const overrideSchema = z.strictObject({
  models: z.partialRecord(z.enum(STAGES), modelChoice.partial()).optional(),
  capsUsd: configSchema.shape.capsUsd.partial().optional(),
  monthlyCapUsd: usd.optional(),
  reviewer: configSchema.shape.reviewer.partial().optional(),
  steward: configSchema.shape.steward.partial().optional(),
  approvals: configSchema.shape.approvals.partial().optional(),
});

const DEFAULTS: Config = {
  models: {
    "reviewer.find": { model: "claude-sonnet-5-5" },
    "reviewer.verify": { model: "claude-opus-5-5" },
    "reviewer.rank": { model: "claude-haiku-5-5" },
    steward: { model: "claude-sonnet-5-5" },
    "approvals.classify": { model: "claude-haiku-5-5" },
    judge: { model: "claude-sonnet-5-5" },
    suggest: { model: "claude-haiku-5-5" },
  },
  capsUsd: { reviewer: AGENTS.reviewer.capUsd, steward: AGENTS.steward.capUsd, approvals: AGENTS.approvals.capUsd },
  monthlyCapUsd: 40,
  reviewer: { mode: "every_push", tips: true, level: "standard" },
  steward: { mode: "auto", comments: true, checks: true, findings: true, drafts: false, update: "only_on_conflicts", workflows: false },
  approvals: { account: null },
};

export class ConfigError extends Error {}

function parseOverride(source: string, yaml: string | null): z.infer<typeof overrideSchema> {
  if (!yaml) return {};
  let value: unknown;
  try {
    value = parse(yaml);
  } catch (e) {
    throw new ConfigError(`${source}: ${(e as Error).message}`);
  }
  const result = overrideSchema.safeParse(value ?? {});
  if (result.success) return result.data;
  throw new ConfigError(`${source}: ${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`.trim()).join("; ")}`);
}

/** Both texts must come from the default branch or the repo settings, never from the PR. */
export function loadConfig(fileYaml: string | null, variableYaml: string | null): { config: Config; warnings: string[] } {
  const config = structuredClone(DEFAULTS);
  const warnings: string[] = [];
  const lower = (key: string, value: number, limit: number) => {
    if (value > limit) warnings.push(`${key}: ${value} is above the limit, so ${limit} applies`);
    return Math.min(value, limit);
  };
  const modelSet = new Set<Stage>();
  for (const [source, yaml] of [[".pr-agents/config.yml", fileYaml], ["variable PR_AGENTS_CONFIG", variableYaml]] as const) {
    const over = parseOverride(source, yaml);
    for (const stage of STAGES) {
      Object.assign(config.models[stage], over.models?.[stage]);
      if (over.models?.[stage]?.model) modelSet.add(stage);
    }
    Object.assign(config.reviewer, over.reviewer);
    Object.assign(config.steward, over.steward);
    Object.assign(config.approvals, over.approvals);
    for (const agent of Object.keys(AGENTS) as AgentName[]) {
      const cap = over.capsUsd?.[agent];
      if (cap !== undefined) config.capsUsd[agent] = lower(`capsUsd.${agent}`, cap, DEFAULTS.capsUsd[agent]);
    }
    if (over.monthlyCapUsd !== undefined) config.monthlyCapUsd = lower("monthlyCapUsd", over.monthlyCapUsd, DEFAULTS.monthlyCapUsd);
  }
  if (config.reviewer.level !== "standard") {
    for (const [stage, model] of Object.entries(LEVEL_MODELS[config.reviewer.level]) as [Stage, string][]) {
      if (!modelSet.has(stage)) config.models[stage].model = model;
    }
  }
  return { config, warnings };
}
