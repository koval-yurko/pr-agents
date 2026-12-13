import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const load = (path: string) => parse(readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8"));
const run = load(".github/workflows/run-agent.yml");
const execute = load(".github/workflows/execute.yml");
const thin = load("templates/pr-agents.yml");
const jobs: any[] = [...Object.values(run.jobs), ...Object.values(execute.jobs)];

test("the agent job has no permissions and only the model key", () => {
  assert.deepEqual(execute.jobs.agent.permissions, {});
  const secrets = [...JSON.stringify(execute.jobs.agent).matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual(secrets, ["model_api_key"]);
});

test("each action has a full commit SHA, and no script contains an expression", () => {
  for (const step of jobs.flatMap((j) => j.steps ?? [])) {
    if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
    if (step.run) assert.ok(!step.run.includes("${{"), step.run);
  }
});

test("an agent reads only its own artifacts, by ID", () => {
  const downloads = jobs.flatMap((j) => j.steps ?? []).filter((s) => s.uses?.startsWith("actions/download-artifact"));
  assert.equal(downloads.length, 3);
  for (const step of downloads) {
    assert.ok(step.with["artifact-ids"]);
    assert.equal(step.with.name, undefined);
  }
});

test("bot and fork PRs start no job, because GitHub gives them no secrets", () => {
  for (const job of Object.values<any>(thin.jobs)) {
    assert.match(job.if, /github\.event\.pull_request\.user\.type != 'Bot'/);
    assert.match(job.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  }
});
