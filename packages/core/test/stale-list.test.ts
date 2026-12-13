import assert from "node:assert/strict";
import { test } from "node:test";
import { unwatchedWorkflows } from "../src/stale-list.ts";

const yaml = 'on:\n  workflow_run:\n    workflows: ["CI"]\n    types: [completed]\n';

test("names each CI workflow that the thin workflow does not list", () => {
  assert.deepEqual(unwatchedWorkflows({ onHead: ["CI", "Lint", "PR Agents", "Lint"], thinWorkflowYaml: yaml }), ["Lint"]);
  assert.deepEqual(unwatchedWorkflows({ onHead: ["CI"], thinWorkflowYaml: yaml }), []);
});
test("a thin workflow without a list watches nothing", () => {
  assert.deepEqual(unwatchedWorkflows({ onHead: ["CI"], thinWorkflowYaml: "on: push" }), ["CI"]);
});
