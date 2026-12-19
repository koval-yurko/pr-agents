import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, loadConfig, MODELS } from "../src/config.ts";

test("the defaults are the model table and the caps of the PRD", () => {
  const { config, warnings } = loadConfig(null, null);
  assert.deepEqual(warnings, []);
  assert.deepEqual(config, {
    models: {
      "reviewer.find": { model: "claude-sonnet-5-5" },
      "reviewer.verify": { model: "claude-opus-5-5" },
      "reviewer.rank": { model: "claude-haiku-5-5" },
      steward: { model: "claude-sonnet-5-5" },
      "approvals.classify": { model: "claude-haiku-5-5" },
      judge: { model: "claude-sonnet-5-5" },
      suggest: { model: "claude-haiku-5-5" },
    },
    capsUsd: { reviewer: 3, steward: 6, approvals: 1 },
    monthlyCapUsd: 40,
    reviewer: { mode: "every_push", tips: true, level: "standard" },
    steward: { mode: "auto", comments: true, checks: true, findings: true, drafts: false, update: "only_on_conflicts", workflows: false },
    approvals: { account: null },
  });
});

test("approvals.account defaults to null and takes owner/repo/folder", () => {
  assert.equal(loadConfig(null, null).config.approvals.account, null);
  assert.equal(loadConfig("approvals: { account: koval-yurko/pr-agents/account }", null).config.approvals.account, "koval-yurko/pr-agents/account");
  assert.throws(() => loadConfig("approvals: { account: koval-yurko/pr-agents }", null), ConfigError);
  assert.throws(() => loadConfig("approvals: { account: a/b/../c }", null), ConfigError);
  assert.throws(() => loadConfig("approvals: { other: 1 }", null), ConfigError);
});

test("steward.mode has a default and an override, and refuses other values", () => {
  assert.equal(loadConfig(null, null).config.steward.mode, "auto");
  assert.equal(loadConfig("steward: { mode: manual }", null).config.steward.mode, "manual");
  assert.throws(() => loadConfig("steward: { mode: on }", null), ConfigError);
});

test("the repo variable wins over the file, key by key", () => {
  const { config } = loadConfig(
    "models:\n  steward: { model: claude-opus-5-5, effort: low }\n  judge: { model: claude-haiku-5-5 }\nmonthlyCapUsd: 20",
    "models:\n  steward: { model: claude-haiku-5-5 }",
  );
  assert.deepEqual(config.models.steward, { model: "claude-haiku-5-5", effort: "low" });
  assert.deepEqual(config.models.judge, { model: "claude-haiku-5-5" });
  assert.equal(config.monthlyCapUsd, 20);
});

test("a repo can lower a cap but not raise it", () => {
  assert.equal(loadConfig("capsUsd: { reviewer: 1 }", null).config.capsUsd.reviewer, 1);
  const raised = loadConfig("capsUsd: { reviewer: 10 }\nmonthlyCapUsd: 100", null);
  assert.equal(raised.config.capsUsd.reviewer, 3);
  assert.equal(raised.config.monthlyCapUsd, 40);
  assert.equal(raised.warnings.length, 2);
});

test("an empty file or variable means the defaults", () => {
  assert.deepEqual(loadConfig("", "").config, loadConfig(null, null).config);
  assert.deepEqual(loadConfig("# only a comment", null).config, loadConfig(null, null).config);
});

test("reviewer.mode has a default and an override, and refuses other values", () => {
  assert.equal(loadConfig(null, null).config.reviewer.mode, "every_push");
  assert.equal(loadConfig("reviewer: { mode: once }", null).config.reviewer.mode, "once");
  assert.equal(loadConfig("reviewer: { mode: once }", "reviewer: { mode: manual }").config.reviewer.mode, "manual");
  assert.throws(() => loadConfig("reviewer: { mode: never }", null), (e) => e instanceof ConfigError && /reviewer\.mode/.test(e.message));
});

for (const [name, yaml, key] of [
  ["a model without a price", "models: { steward: { model: gpt-9 } }", /steward/],
  ["an unknown key", "capUsd: 3", /capUsd/],
  ["an unknown stage", "models: { writer: { model: claude-haiku-5-5 } }", /writer/],
  ["a negative cap", "capsUsd: { reviewer: -1 }", /reviewer/],
  ["a cap that is not a number", "monthlyCapUsd: .nan", /monthlyCapUsd/],
  ["broken YAML", "models: {", /config\.yml/],
  ["a list", "- a", /config\.yml/],
] as const) {
  test(`${name} is a config error`, () => {
    assert.throws(() => loadConfig(yaml, null), (e) => e instanceof ConfigError && key.test(e.message));
  });
}

test("each model has prices above 0, so the cap can work", () => {
  assert.equal(Object.keys(MODELS).length, 4);
  for (const [name, m] of Object.entries(MODELS)) {
    assert.ok(m.cost.input > 0 && m.cost.output > 0, name);
  }
});

test("reviewer.tips is true by default", () => assert.equal(loadConfig(null, null).config.reviewer.tips, true));

test("the config file can set reviewer.tips to false", () => {
  assert.equal(loadConfig("reviewer: { tips: false }", null).config.reviewer.tips, false);
});

test("PR_AGENTS_CONFIG can set reviewer.tips alone, and the mode stays the default", () => {
  const { config } = loadConfig(null, "reviewer: { tips: false }");
  assert.deepEqual(config.reviewer, { mode: "every_push", tips: false, level: "standard" });
});

const levelModels = (c: ReturnType<typeof loadConfig>["config"]) => [c.models["reviewer.find"].model, c.models["reviewer.verify"].model, c.models["reviewer.rank"].model];

test("the default level is standard", () => {
  assert.equal(loadConfig(null, null).config.reviewer.level, "standard");
});

test("level quick and level deep set the 3 reviewer models", () => {
  assert.deepEqual(levelModels(loadConfig("reviewer: { level: quick }", null).config), ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  assert.deepEqual(levelModels(loadConfig(null, "reviewer: { level: deep }").config), ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5"]);
});

test("a set model wins over the level, and an effort alone does not", () => {
  const file = loadConfig("reviewer: { level: quick }\nmodels:\n  reviewer.find: { model: claude-sonnet-5-5 }", null).config;
  assert.deepEqual(levelModels(file), ["claude-sonnet-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  const variable = loadConfig("reviewer: { level: deep }", "models:\n  reviewer.verify: { model: claude-haiku-5-5 }").config;
  assert.deepEqual(levelModels(variable), ["claude-opus-5-5", "claude-haiku-5-5", "claude-sonnet-5-5"]);
  const effort = loadConfig("reviewer: { level: quick }\nmodels:\n  reviewer.find: { effort: high }", null).config;
  assert.deepEqual(effort.models["reviewer.find"], { model: "claude-haiku-5-5", effort: "high" });
});

test("standard keeps the configured models", () => {
  assert.deepEqual(levelModels(loadConfig("reviewer: { level: standard }\nmodels:\n  reviewer.rank: { model: claude-opus-5-5 }", null).config), ["claude-sonnet-5-5", "claude-opus-5-5", "claude-opus-5-5"]);
});

test("a bad level is rejected like other bad values", () => {
  assert.throws(() => loadConfig("reviewer: { level: max }", null), (e) => e instanceof ConfigError && /reviewer\.level/.test(e.message));
});

test("the config has steward.comments true by default", () => {
  assert.equal(loadConfig(null, null).config.steward.comments, true);
});

test("PR_AGENTS_CONFIG can turn steward.comments off", () => {
  const { config } = loadConfig(null, "steward: { comments: false }");
  assert.deepEqual(config.steward, { mode: "auto", comments: false, checks: true, findings: true, drafts: false, update: "only_on_conflicts", workflows: false });
});

test("steward.checks and steward.findings are true by default and set one by one", () => {
  const { steward } = loadConfig(null, null).config;
  assert.equal(steward.checks, true);
  assert.equal(steward.findings, true);
  const off = loadConfig(null, "steward: { checks: false }").config.steward;
  assert.deepEqual([off.checks, off.findings], [false, true]);
  assert.throws(() => loadConfig(null, 'steward: { checks: "no" }'), ConfigError);
});

test("steward.drafts, update and workflows have defaults, overrides, and refuse bad values", () => {
  const d = loadConfig(null, null).config.steward;
  assert.deepEqual([d.drafts, d.update, d.workflows], [false, "only_on_conflicts", false]);
  const o = loadConfig(null, "steward: { update: when_behind, drafts: true, workflows: true }").config.steward;
  assert.deepEqual(o, { mode: "auto", comments: true, checks: true, findings: true, drafts: true, update: "when_behind", workflows: true });
  assert.throws(() => loadConfig(null, "steward: { update: always }"), /steward\.update/);
});
