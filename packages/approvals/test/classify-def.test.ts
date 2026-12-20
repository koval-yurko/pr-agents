import assert from "node:assert/strict";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { parseDef, resolveModel } from "../src/classify/def.ts";

const BASE = { version: 1, description: "How risky is the change", model: "haiku", prompt: "Rate the risk." };
const RISK_YML = stringify({ ...BASE, outputs: { level: { type: "ordinal", values: ["low", "medium", "high"] } } });

const run = (extraYaml: string, o: { promptMd?: string | null; base?: object } = {}) =>
  parseDef({ name: "risk", defYml: stringify({ ...(o.base ?? BASE), ...parse(extraYaml) }), promptMd: o.promptMd ?? null, refs: {}, capUsd: 1 });
const errs = (extraYaml: string, o: { promptMd?: string | null; base?: object } = {}) => {
  const r = run(extraYaml, o);
  assert.ok(!r.ok, "expected a refusal");
  return r.ok ? "" : r.errors.join("\n");
};

test("a full definition parses with its defaults", () => {
  const r = parseDef({ name: "risk", defYml: RISK_YML, promptMd: null, refs: {}, capUsd: 1 });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.def.budget, { time: 600, cost: 0.25 });
  assert.deepEqual(r.def.outputs.level, { type: "ordinal", values: ["low", "medium", "high"] });
  assert.equal(r.def.model.model, "claude-haiku-5-5");
  assert.equal(r.def.prompt, "Rate the risk.");
  assert.deepEqual(r.def.tools, []);
});

test("refusals", () => {
  assert.match(errs(`unknown: 1`), /unknown/);
  assert.match(errs(`outputs: { severity: { type: criteria, values: [a] } }`), /severity/);
  for (const k of ["comment", "labels", "reviewers"]) assert.match(errs(`outputs: { ${k}: { type: criteria, values: [a] } }`), /output names comment, labels, reviewers are refused/);
  assert.match(errs(`outputs: { x: { type: criteria, values: [error] } }`), /error/);
  assert.match(errs(`tools: [findings, reviewers]`), /the tools findings and reviewers cannot be together/);
  assert.match(errs(`budget: { cost: 0 }`), /zero/i);
  assert.match(errs(`model: gpt-9`), /model/);
  assert.match(errs(``, { promptMd: "y" }), /not both/);
  assert.match(errs(``, { base: { ...BASE, prompt: undefined } }), /prompt/);
});

test("inputs and numeric outputs", () => {
  const ok = run(`{ inputs: { rigor: { values: [quick, thorough], default: quick }, n: { min: 1, max: 5, default: 3 } }, outputs: { score: { type: numeric, min: 0, max: 10 } } }`);
  assert.ok(ok.ok);
  assert.match(errs(`inputs: { rigor: { values: [a], default: b } }`), /default/);
  assert.match(errs(`inputs: { n: { min: 1, max: 5, default: 9 } }`), /default/);
  assert.match(errs(`outputs: { x: { type: numeric, min: 5, max: 1 } }`), /min/);
});

test("names, tools, prompt and default cost", () => {
  assert.match(errs(`outputs: { "Risk Level": { type: criteria, values: [a] } }`), /Invalid key/);
  assert.match(errs(`outputs: { "a.b": { type: criteria, values: [a] } }`), /Invalid key/);
  assert.match(errs(`outputs: { _x: { type: criteria, values: [a] } }`), /Invalid key/);
  assert.match(errs(`inputs: { "A b": { values: [a], default: a } }`), /Invalid key/);
  assert.ok(run(`outputs: { error: { type: criteria, values: [a] } }`).ok);
  assert.match(errs(`tools: [code, code]`), /twice/);
  assert.match(errs(``, { base: { ...BASE, prompt: "  " } }), /not empty/);
  const r = parseDef({ name: "risk", defYml: RISK_YML, promptMd: null, refs: {}, capUsd: 0.1 });
  assert.ok(r.ok && r.def.budget.cost === 0.1 && r.def.warnings.length === 0);
});

test("a budget over the cap is cut, with a warning", () => {
  const r = parseDef({ name: "risk", defYml: RISK_YML + "budget: { cost: 5, time: 9000 }\n", promptMd: null, refs: {}, capUsd: 1 });
  assert.ok(r.ok && r.def.budget.cost === 1 && r.def.budget.time === 3600 && r.def.warnings.length === 2);
});

test("the hash changes with 1 byte of the prompt", () => {
  const h = (promptMd: string) => {
    const r = parseDef({ name: "risk", defYml: stringify({ version: 1, description: "d", model: "haiku" }), promptMd, refs: {}, capUsd: 1 });
    assert.ok(r.ok);
    return r.ok ? r.def.hash : "";
  };
  assert.match(h("a"), /^[0-9a-f]{16}$/);
  assert.notEqual(h("a"), h("b"));
});

test("name and size limits", () => {
  assert.ok(!parseDef({ name: "Bad-Name", defYml: RISK_YML, promptMd: null, refs: {}, capUsd: 1 }).ok);
  assert.ok(!parseDef({ name: "risk", defYml: RISK_YML + "# " + "x".repeat(65536), promptMd: null, refs: {}, capUsd: 1 }).ok);
  assert.ok(!parseDef({ name: "risk", defYml: stringify({ version: 1, description: "d", model: "haiku" }), promptMd: "x".repeat(512 * 1024 + 1), refs: {}, capUsd: 1 }).ok);
});

test("resolveModel", () => {
  assert.deepEqual(resolveModel("opus"), { model: "claude-opus-5-5" });
  assert.deepEqual(resolveModel("claude-fable-5-2"), { model: "claude-fable-5-2" });
  assert.equal(resolveModel("gpt-9"), null);
});

test("a def with tools [findings] and no outputs parses", () => {
  const r = run(`tools: [findings]`);
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.def.tools, ["findings"]);
});
