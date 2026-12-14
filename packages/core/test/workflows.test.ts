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
  assert.equal(downloads.length, 4);
  for (const step of downloads) {
    assert.ok(step.with["artifact-ids"]);
    assert.equal(step.with.name, undefined);
  }
});

const names = (value: unknown) => [...JSON.stringify(value).matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
const tokens = (job: any) => (job.steps ?? []).filter((s: any) => s.uses?.startsWith("actions/create-github-app-token"));
const asked = (step: any) => Object.fromEntries(Object.entries(step.with).filter(([k]) => k.startsWith("permission-")));

test("the collect job has only read permissions and no model or Langfuse key", () => {
  const { collect } = execute.jobs;
  assert.deepEqual(collect.permissions, {});
  assert.deepEqual(names(collect), ["app_key"]);
  assert.deepEqual(tokens(collect).map(asked), [
    { "permission-contents": "read", "permission-pull-requests": "read", "permission-issues": "read", "permission-checks": "read" },
  ]);
});

test("only the resolve token asks for contents: write, and only in publish", () => {
  const writers = jobs.flatMap((job) => tokens(job).filter((s: any) => s.with["permission-contents"] === "write").map((step: any) => ({ job, step })));
  assert.equal(writers.length, 1);
  const { job, step } = writers[0]!;
  assert.equal(job, execute.jobs.publish);
  assert.equal(step.id, "resolve");
  assert.deepEqual(asked(step), { "permission-contents": "write" });
  assert.equal(step.if, "inputs.agent == 'reviewer'");
  // An installation without the new permission must not stop the review.
  assert.equal(step["continue-on-error"], true);
  const users = jobs.flatMap((j) => j.steps ?? []).filter((s) => JSON.stringify(s).includes("steps.resolve."));
  assert.deepEqual(users.map((s) => s.env?.RESOLVE_TOKEN), ["${{ steps.resolve.outputs.token }}"]);
  // A token without a list of permissions gets all permissions of the App.
  for (const token of jobs.flatMap(tokens)) assert.notDeepEqual(asked(token), {});
});

test("only the agent job checks out the PR, and it has no token", () => {
  for (const job of jobs) {
    for (const step of (job.steps ?? []).filter((s: any) => s.uses?.startsWith("actions/checkout"))) {
      assert.equal(step.with["persist-credentials"], false);
      if (step.with.path === "pr") assert.equal(job, execute.jobs.agent);
      else assert.equal(step.with.repository, "${{ job.workflow_repository }}");
    }
  }
  assert.deepEqual(tokens(execute.jobs.agent), []);
});

test("collect runs inside the concurrency group, and agent only after a good or skipped collect", () => {
  assert.equal(run.jobs.execute.uses, "./.github/workflows/execute.yml");
  assert.equal(run.jobs.execute.concurrency.group, "${{ needs.prepare.outputs.concurrency_group }}");
  assert.equal(run.jobs.prepare.outputs.collect, "${{ steps.prepare.outputs.collect }}");
  assert.equal(run.jobs.execute.with.collect, "${{ needs.prepare.outputs.collect }}");
  const { collect, agent, publish } = execute.jobs;
  assert.equal(collect.if, "inputs.collect == 'true'");
  assert.equal(agent.needs, "collect");
  assert.equal(agent.if, "${{ !cancelled() && (needs.collect.result == 'success' || needs.collect.result == 'skipped') }}");
  assert.deepEqual(publish.needs, ["collect", "agent"]);
  assert.equal(publish.if, "always()");
});

test("agent and publish use the full context, or the context of prepare when there is none", () => {
  for (const job of [execute.jobs.agent, execute.jobs.publish]) {
    const ids = job.steps.filter((s: any) => s.with?.path === "context").map((s: any) => s.with["artifact-ids"]);
    assert.deepEqual(ids, ["${{ needs.collect.outputs.context_artifact_id || inputs.context_artifact_id }}"]);
  }
});

test("a slow step of collect or agent fails before its job reaches the time limit", () => {
  // A job at its limit counts as cancelled, and then publish writes no check.
  const SCRIPT_LIMIT = 25; // agent.ts stops itself
  for (const [job, ownLimit] of [[execute.jobs.collect, 0], [execute.jobs.agent, SCRIPT_LIMIT]]) {
    const slow = job.steps.filter((s: any) => s.run?.includes("npm ci") || s.run?.includes("collect.ts") || s.with?.path === "pr");
    assert.equal(slow.length, 2);
    for (const step of slow) assert.ok(step["timeout-minutes"] > 0, step.run ?? step.uses);
    const sum = slow.reduce((n: number, s: any) => n + s["timeout-minutes"], ownLimit);
    assert.ok(sum < job["timeout-minutes"], `${sum} of ${job["timeout-minutes"]} minutes`);
  }
});

test("the PR checkout has the full history only for a run with collect", () => {
  const checkout = execute.jobs.agent.steps.find((s: any) => s.with?.path === "pr");
  // Strings: the number 0 counts as false, and the depth would always be 1.
  assert.equal(checkout.with["fetch-depth"], "${{ inputs.collect == 'true' && '0' || '1' }}");
});

test("bot and fork PRs start no job, because GitHub gives them no secrets", () => {
  for (const job of Object.values<any>(thin.jobs)) {
    assert.match(job.if, /github\.event\.pull_request\.user\.type != 'Bot'/);
    assert.match(job.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  }
});
