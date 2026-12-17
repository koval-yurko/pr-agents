import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { gatePathsChanged } from "./changed.ts";

// The real list of eval.yml, so the tests check the paths the workflow uses.
const EVAL_PATHS: string = parse(readFileSync(new URL("../.github/workflows/eval.yml", import.meta.url), "utf8")).jobs.eval.env.EVAL_PATHS;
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
