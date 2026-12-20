import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { gatePathsChanged } from "./changed.ts";

// The real list of eval.yml, so the tests check the paths the workflow uses.
const evalEnv = parse(readFileSync(new URL("../.github/workflows/eval.yml", import.meta.url), "utf8")).jobs.eval.env;
const EVAL_PATHS: string = evalEnv.EVAL_PATHS;
const patterns = EVAL_PATHS.split("\n").filter(Boolean);
const cli = (stdin: string) =>
  execFileSync(process.execPath, [new URL("./changed.ts", import.meta.url).pathname], { input: stdin, env: { ...process.env, EVAL_PATHS }, encoding: "utf8" });

test("a README change is not a gate path", () => {
  assert.equal(gatePathsChanged(["README.md", "docs/prd.md"], patterns), false);
  assert.equal(cli("README.md\n"), "false\n");
  assert.equal(cli(""), "false\n");
});

test("packages/reviewer/src/prompt.ts is a gate path", () => {
  assert.equal(gatePathsChanged(["README.md", "packages/reviewer/src/prompt.ts"], patterns), true);
  assert.equal(gatePathsChanged(["packages/core/src/opencode.ts"], patterns), true);
  assert.equal(gatePathsChanged(["packages/core/src/config.ts"], patterns), true);
  assert.equal(gatePathsChanged(["packages/core/src/traces.ts"], patterns), false);
  assert.equal(cli("README.md\npackages/reviewer/src/prompt.ts\n"), "true\n");
});

test("opencode/opencode.json is a gate path", () => {
  assert.equal(gatePathsChanged(["opencode/opencode.json"], patterns), true);
});

test("a dot-folder path such as .github/workflows/eval.yml is not matched by accident and evals/** matches evals/cases.json", () => {
  assert.equal(gatePathsChanged([".github/workflows/eval.yml"], patterns), false);
  assert.equal(gatePathsChanged(["evals/cases.json"], patterns), true);
  // node's path.matchesGlob skips dot folders under "**"; matchPaths does not.
  assert.equal(gatePathsChanged(["packages/reviewer/.prompts/a.md"], patterns), true);
});

const REVIEWER = ["packages/reviewer/**", "packages/core/src/opencode.ts", "packages/core/src/config.ts", "package-lock.json", "opencode/**", "evals/**"];
const STEWARD = ["packages/steward/**", "packages/reviewer/**", "packages/core/src/steward*.ts", "packages/core/src/opencode.ts", "packages/core/src/config.ts", "package-lock.json", "opencode/**", "evals/**"];

test("a Steward-only change starts only the Steward replay", () => {
  assert.equal(gatePathsChanged(["packages/steward/src/prompt.ts"], STEWARD), true);
  assert.equal(gatePathsChanged(["packages/steward/src/prompt.ts"], REVIEWER), false);
  assert.equal(gatePathsChanged(["packages/core/src/steward-publish.ts"], STEWARD), true);
});

test("a change to Reviewer code that the Steward imports starts the Steward replay", () => {
  assert.equal(gatePathsChanged(["packages/reviewer/src/local.ts"], STEWARD), true);
});

test("a shared path starts both replays", () => {
  assert.equal(gatePathsChanged(["opencode/opencode.json"], STEWARD), true);
  assert.equal(gatePathsChanged(["opencode/opencode.json"], REVIEWER), true);
});

test("the path lists in eval.yml are the ones of this test", () => {
  const list = (text: string) => text.split("\n").filter(Boolean);
  assert.deepEqual(list(evalEnv.EVAL_PATHS), REVIEWER);
  assert.deepEqual(list(evalEnv.EVAL_STEWARD_PATHS), STEWARD);
});

test("a new OpenCode version in package-lock.json starts all 3 replays", () => {
  for (const name of ["EVAL_PATHS", "EVAL_STEWARD_PATHS", "EVAL_APPROVALS_PATHS"]) {
    assert.equal(gatePathsChanged(["package-lock.json"], evalEnv[name].split("\n").filter(Boolean)), true, name);
  }
});
