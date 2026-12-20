import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { tempDir } from "./git.ts";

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
const DISPATCH_IF = "(inputs.agent == 'steward' && github.event_name == 'push') || (inputs.agent == 'reviewer' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'))";
const NIGHTLY_IF = "inputs.agent == 'steward' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')";
const asked = (step: any) => Object.fromEntries(Object.entries(step.with).filter(([k]) => k.startsWith("permission-")));

test("the Reviewer collect token only reads, and the Steward one writes only labels and comments", () => {
  const { collect } = execute.jobs;
  assert.deepEqual(collect.permissions, {});
  assert.deepEqual([...new Set(names(collect))].sort(), ["app_key", "supabase_service_key", "supabase_url"]);
  assert.deepEqual(tokens(collect).map((s: any) => [s.if, asked(s)]), [
    ["inputs.agent != 'steward'", { "permission-contents": "read", "permission-pull-requests": "read", "permission-issues": "read", "permission-checks": "read" }],
    ["inputs.agent == 'steward'", {
      "permission-contents": "read", "permission-checks": "read", "permission-statuses": "read", "permission-actions": "read",
      "permission-issues": "write", "permission-pull-requests": "write",
    }],
  ]);
});

test("contents: write is asked for 5 times: nightly, resolve, push, workflows and dispatch, each with only the permissions it needs", () => {
  const writers = jobs.flatMap((job) => tokens(job).filter((s: any) => s.with["permission-contents"] === "write").map((step: any) => ({ job, step })));
  assert.deepEqual(writers.map(({ job, step }) => [job === run.jobs.prepare ? "prepare" : job === execute.jobs.publish ? "publish" : "other", step.id, step.if, asked(step)]), [
    ["prepare", "dispatch", DISPATCH_IF, { "permission-contents": "write" }],
    ["prepare", "nightly", NIGHTLY_IF, { "permission-contents": "write", "permission-pull-requests": "write" }],
    ["publish", "resolve", "inputs.agent == 'reviewer' || inputs.agent == 'approvals'", { "permission-contents": "write" }],
    ["publish", "push", "inputs.agent == 'steward'", { "permission-contents": "write", "permission-actions": "write" }],
    ["publish", "workflows", "inputs.agent == 'steward' && needs.collect.outputs.workflows == 'true'", { "permission-contents": "write", "permission-actions": "write", "permission-workflows": "write" }],
  ]);
  // An installation without the new permission must not stop the review.
  assert.equal(writers[2]!.step["continue-on-error"], true);
  const users = (id: string) => jobs.flatMap((j) => j.steps ?? []).filter((s) => JSON.stringify(s).includes(`steps.${id}.`)).map((s) => s.env);
  assert.deepEqual(users("resolve").map((e) => e.RESOLVE_TOKEN), ["${{ steps.resolve.outputs.token }}"]);
  assert.deepEqual(users("push").map((e) => [e.SECOND_TOKEN, e.RESOLVE_TOKEN]), [["${{ steps.workflows.outputs.token || steps.push.outputs.token }}", "${{ steps.resolve.outputs.token }}"]]);
  // A token without a list of permissions gets all permissions of the App.
  for (const token of jobs.flatMap(tokens)) assert.notDeepEqual(asked(token), {});
});

test("the dispatch token exists for a push of the Steward and for the nightly run of the Reviewer", () => {
  const users = run.jobs.prepare.steps.filter((s: any) => JSON.stringify(s).includes("steps.dispatch."));
  assert.deepEqual(users.map((s: any) => [s.id, s.env.SECOND_TOKEN]), [["prepare", "${{ steps.dispatch.outputs.token || steps.nightly.outputs.token }}"]]);
  assert.equal(run.jobs.execute.with.own_app_ids, "${{ inputs.own_app_ids }}");
});

test("the second token of a nightly steward run has contents and pull-requests write", () => {
  const step = run.jobs.prepare.steps.find((s: any) => s.id === "nightly");
  assert.equal(step.if, NIGHTLY_IF);
  assert.deepEqual(asked(step), { "permission-contents": "write", "permission-pull-requests": "write" });
  const prepare = run.jobs.prepare.steps.find((s: any) => s.id === "prepare");
  assert.equal(prepare.env.SECOND_TOKEN, "${{ steps.dispatch.outputs.token || steps.nightly.outputs.token }}");
});

test("agent and publish do not start when collect found no work", () => {
  const { collect, agent, publish } = execute.jobs;
  assert.deepEqual(collect.outputs, {
    context_artifact_id: "${{ steps.context.outputs.artifact-id }}", run: "${{ steps.collect.outputs.run }}", head_sha: "${{ steps.collect.outputs.head_sha }}",
    workflows: "${{ steps.collect.outputs.workflows }}",
  });
  const step = collect.steps.find((s: any) => s.id === "collect");
  assert.equal(step.env.RUN_ID, "${{ inputs.run_id }}");
  assert.equal(step.env.OWN_APP_IDS, "${{ inputs.own_app_ids }}");
  assert.equal(step.env.SUPABASE_URL, "${{ secrets.supabase_url }}");
  assert.equal(step.env.SUPABASE_SERVICE_KEY, "${{ secrets.supabase_service_key }}");
  for (const job of [agent, publish]) assert.match(job.if, /needs\.collect\.outputs\.run != 'false'/);
  // The plan uses the head commit of collect. Without collect, the commit of prepare.
  const head = "${{ needs.collect.outputs.head_sha || inputs.head_sha }}";
  assert.equal(agent.steps.find((s: any) => s.with?.path === "pr").with.ref, head);
  assert.equal(publish.steps.find((s: any) => s.env?.HEAD_SHA).env.HEAD_SHA, head);
});

test("the result artifact holds the whole result folder, with commits.bundle", () => {
  const upload = execute.jobs.agent.steps.find((s: any) => s.id === "result");
  assert.equal(upload.with.path, "result/");
  assert.equal(upload.if, "always()");
});

test("the agent runs as pr-agent, and its processes stop before the steps that get the runtime token", () => {
  const steps: any[] = execute.jobs.agent.steps;
  const at = (name: string) => steps.findIndex((s) => s.name === name);
  assert.match(steps[at("Agent")].run, /^sudo --preserve-env=MODEL_API_KEY -u pr-agent -H env /);
  const stop = steps[at("Stop the agent")];
  assert.equal(stop.if, "always()");
  assert.equal(stop.run, "bash pr-agents/.github/scripts/stop-agent.sh result.json commits.bundle");
  // Every action after the agent gets ACTIONS_RUNTIME_TOKEN, and so do the post steps of the actions before it.
  assert.ok(at("Isolate the agent") < at("Agent") && at("Agent") < at("Stop the agent"));
  assert.ok(steps.slice(at("Agent")).every((s, i) => !s.uses || at("Agent") + i > at("Stop the agent")));
  assert.equal(steps.find((s) => s.uses?.startsWith("actions/setup-node")).with["package-manager-cache"], false);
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
  assert.equal(agent.if, "${{ !cancelled() && (needs.collect.result == 'success' || needs.collect.result == 'skipped') && needs.collect.outputs.run != 'false' }}");
  assert.deepEqual(publish.needs, ["collect", "agent"]);
  assert.equal(publish.if, "${{ always() && needs.collect.outputs.run != 'false' }}");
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
  // The Steward collect waits up to 60 s for the merge state and 2 minutes for a review, and it reads the logs.
  assert.equal(execute.jobs.collect.steps.find((s: any) => s.id === "collect")["timeout-minutes"], 8);
  assert.equal(execute.jobs.collect["timeout-minutes"], 12);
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

test("fork PRs start no job, and bot PRs start none but Approvals", () => {
  for (const [name, job] of Object.entries<any>(thin.jobs)) {
    if (name !== "approvals") assert.match(job.if, /github\.event\.pull_request\.user\.type != 'Bot'/);
    assert.match(job.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  }
});

// Evaluates the `if` of a template job like GitHub: a missing property is null, and text comparisons ignore case.
const starts = (job: string, github: any) => {
  const get = (path: string) => path.split(".").slice(1).reduce((v: any, k) => v?.[k], github) ?? null;
  const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v);
  const code = thin.jobs[job].if
    .replace(/github(\.[\w-]+)+/g, (m: string) => `lower(get(${JSON.stringify(m)}))`)
    .replace(/'([^']*)'/g, (_: string, t: string) => JSON.stringify(t.toLowerCase()));
  return Boolean(new Function("get", "lower", "startsWith", `return (${code});`)(get, lower, (a: unknown, b: string) => String(a ?? "").startsWith(b)));
};
const pr = { head: { repo: { full_name: "o/r" } }, user: { type: "User" } };
const person = { type: "User" };
const event = (event_name: string, ev: object) => ({ event_name, repository: "o/r", event: { sender: person, ...ev } });

test("a push, a dispatch and a label start only the steward job", () => {
  assert.deepEqual(thin.on.push, { branches: ["**"] });
  assert.ok(thin.on.pull_request.types.includes("labeled") && thin.on.pull_request.types.includes("unlabeled"));
  const label = { name: "pr-agents-steward-watching" };
  for (const github of [
    event("push", { ref: "refs/heads/main" }),
    event("repository_dispatch", { action: "pr-agents-steward", client_payload: { pr: 1 }, sender: { type: "Bot" } }),
    event("pull_request", { action: "labeled", label, pull_request: pr }),
    event("pull_request", { action: "unlabeled", label, pull_request: pr }),
  ]) {
    assert.deepEqual(Object.keys(thin.jobs).filter((job) => starts(job, github)), ["steward"], JSON.stringify(github));
  }
  const opened = event("pull_request", { action: "opened", pull_request: pr });
  assert.deepEqual(Object.keys(thin.jobs).filter((job) => starts(job, opened)), ["reviewer", "steward", "approvals"]);
});

test("a Dependabot push starts no job, because a Dependabot run reads only Dependabot secrets", () => {
  const push = event("push", { ref: "refs/heads/dependabot/npm_and_yarn/x" });
  assert.deepEqual(Object.keys(thin.jobs).filter((job) => starts(job, { ...push, actor: "dependabot[bot]" })), []);
  assert.deepEqual(Object.keys(thin.jobs).filter((job) => starts(job, { ...push, actor: "someone" })), ["steward"]);
});

test("only the watching label from a person starts the steward job", () => {
  const labeled = (action: string, name: string, sender: object) => event("pull_request", { action, label: { name }, sender, pull_request: pr });
  assert.ok(starts("steward", labeled("labeled", "pr-agents-steward-watching", person)));
  assert.ok(starts("steward", labeled("unlabeled", "pr-agents-steward-watching", person)));
  assert.ok(!starts("steward", labeled("labeled", "pr-agents-steward-working", person)));
  assert.ok(!starts("steward", labeled("unlabeled", "bug", person)));
  assert.ok(!starts("steward", labeled("unlabeled", "pr-agents-steward-watching", { type: "Bot" })));
});

test("the steward job excludes review comments, because a submitted review wakes it", () => {
  assert.ok(!starts("steward", event("pull_request_review_comment", { action: "created", sender: person, pull_request: pr })));
  assert.ok(starts("steward", event("pull_request_review", { action: "submitted", sender: person, pull_request: pr })));
});

test("the approvals job runs on bot PRs of the same repo, and not on review comments", () => {
  const ifOf = (job: string) => thin.jobs[job].if as string;
  assert.ok(!ifOf("approvals").includes("pull_request.user.type != 'Bot'"));
  assert.ok(ifOf("approvals").includes("head.repo.full_name == github.repository"));
  assert.ok(ifOf("approvals").includes("pull_request_review_comment"));
  for (const job of ["reviewer", "steward"]) assert.ok(ifOf(job).includes("github.event.pull_request.user.type != 'Bot'"));
});

test("the publish token of Approvals writes checks, comments and reads the PR, with no new permission", () => {
  const app = execute.jobs.publish.steps.find((s: any) => s.id === "app");
  assert.deepEqual(asked(app), {
    "permission-issues": "write", "permission-pull-requests": "write", "permission-checks": "${{ inputs.agent != 'steward' && 'write' || 'read' }}",
  });
});

test("an empty App key stops prepare before the token step, with an error that names the secret", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync: read } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const steps: any[] = run.jobs.prepare.steps;
  const at = steps.findIndex((s) => s.id === "key");
  assert.ok(at >= 0 && at < steps.findIndex((s) => s.id === "app"));
  assert.equal(steps[at].env.APP_KEY, "${{ secrets.app_key }}");
  const summary = `${mkdtempSync(`${tmpdir()}/key-`)}/summary.md`;
  const check = (APP_KEY: string, DEPENDABOT: string) => {
    try {
      return { code: 0, out: execFileSync("bash", ["-c", steps[at].run], { env: { APP_KEY, AGENT: "approvals", DEPENDABOT, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" }) };
    } catch (e: any) {
      return { code: e.status as number, out: String(e.stdout) };
    }
  };
  assert.equal(check("-----BEGIN KEY-----", "true").code, 0);
  const empty = check("", "true");
  assert.equal(empty.code, 1);
  assert.match(empty.out, /^::error title=APPROVALS_APP_KEY is empty::.*Dependabot secrets/m);
  assert.match(read(summary, "utf8"), /APPROVALS_APP_KEY/);
  assert.doesNotMatch(check("", "false").out, /Dependabot/);
});

const evalYml = load(".github/workflows/eval.yml");
const evalSteps: any[] = evalYml.jobs.eval.steps;
const evalStep = (name: string) => evalSteps.find((s) => s.name === name);

test("the eval job has no if and runs on each PR to master", () => {
  assert.deepEqual(evalYml.on.pull_request, { branches: ["master"] });
  assert.deepEqual(evalYml.on.push, { branches: ["master"] });
  assert.ok("workflow_dispatch" in evalYml.on);
  const job = evalYml.jobs.eval;
  assert.deepEqual(Object.keys(evalYml.jobs), ["eval"]);
  assert.equal(job.if, undefined);
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job["timeout-minutes"], 40);
  assert.deepEqual(job.env.EVAL_PATHS.split("\n").filter(Boolean), [
    "packages/reviewer/**", "packages/core/src/opencode.ts", "packages/core/src/config.ts", "package-lock.json", "opencode/**", "evals/**",
  ]);
  // The list lives in 1 place.
  assert.equal(JSON.stringify(evalYml).split("packages/reviewer/**").length, 3);
  // Each step after the path check runs only when a gate path changed.
  const at = evalSteps.findIndex((s) => s.id === "changed");
  assert.ok(at > 0);
  for (const step of evalSteps.slice(at + 1)) assert.match(step.if ?? "", /steps\.changed\.outputs\.(reviewer|steward|approvals) == 'true'/, step.name ?? step.run);
  // A first failure asks for a rerun with exit 0; the rerun and the second gate decide.
  const gate = evalSteps.find((s) => s.id === "gate");
  assert.match(gate.run, /--results result\/results-1\.json/);
  assert.match(evalStep("Review again").if, /steps\.gate\.outputs\.rerun != ''/);
  assert.equal(evalStep("Review again").env.ONLY, "${{ steps.gate.outputs.rerun }}");
  assert.match(evalStep("Review again").run, /--only "\$ONLY"/);
  assert.match(evalStep("Gate again").if, /steps\.gate\.outputs\.rerun != ''/);
  assert.match(evalStep("Gate again").run, /--rerun result\/results-2\.json/);
  assert.equal(evalSteps.filter((s) => s.name === "Stop the replay").length, 2);
});

test("the review steps of eval.yml see only MODEL_API_KEY", () => {
  const reviews = evalSteps.filter((s) => s.run?.includes("-u pr-agent -H"));
  assert.deepEqual(reviews.map((s) => s.name), ["Review", "Review again", "Review (Steward)", "Review again (Steward)", "Review (Approvals)", "Review again (Approvals)"]);
  for (const step of reviews) {
    assert.match(step.run, /(^|&& )sudo --preserve-env=MODEL_API_KEY -u pr-agent -H env PATH="\$PATH" node \/opt\/pr-agents\/evals\/replay.ts /);
    assert.deepEqual(names(step), ["MODEL_API_KEY"]);
    assert.deepEqual(Object.keys(step.env).filter((k) => k !== "ONLY"), ["MODEL_API_KEY"]);
  }
  // The Supabase and Langfuse keys reach only the steps of the runner that check or write the scores.
  const withKeys = evalSteps.filter((s) => names(s).some((n) => n !== "MODEL_API_KEY")).map((s) => s.name);
  assert.deepEqual(withKeys, ["Secrets check", "Cases", "Gate", "Gate again", "Gate (Steward)", "Gate again (Steward)", "Gate (Approvals)", "Gate again (Approvals)"]);
  const stops = evalSteps.filter((s) => s.name === "Stop the replay");
  const stewardStops = evalSteps.filter((s) => s.name?.startsWith("Stop the replay (Steward"));
  assert.equal(stewardStops.length, 2);
  for (const step of [...stops, ...stewardStops]) {
    assert.match(step.if, /^always\(\)/);
  }
  // Each stop copies only the file of its own review, so the rerun cannot overwrite results-1.json.
  assert.equal(stops[0].run, "bash .github/scripts/stop-agent.sh 'results-*.json'");
  assert.equal(stops[1].run, "bash .github/scripts/stop-agent.sh 'results-2.json'");
  assert.equal(stewardStops[0].run, "bash .github/scripts/stop-agent.sh 'steward-*.json'");
  assert.equal(stewardStops[1].run, "bash .github/scripts/stop-agent.sh 'steward-2.json'");
  // A failed Reviewer gate must not skip the Steward steps; they wait only for the isolation.
  assert.equal(evalStep("Isolate the replay").id, "isolate");
  const RUN = "!cancelled() && steps.isolate.outcome == 'success' && steps.changed.outputs.steward == 'true'";
  for (const name of ["Review (Steward)", "Gate (Steward)"]) assert.equal(evalStep(name).if, "${{ " + RUN + " }}");
  for (const name of ["Review again (Steward)", "Gate again (Steward)"]) assert.equal(evalStep(name).if, "${{ " + RUN + " && steps.steward_gate.outputs.rerun != '' }}");
  assert.equal(evalStep("Stop the replay (Steward)").if, "always() && steps.isolate.outcome == 'success' && steps.changed.outputs.steward == 'true'");
  assert.match(evalStep("Stop the replay (Steward again)").if, /^always\(\) && steps\.isolate\.outcome == 'success' && .*rerun != ''$/);
  // Each agent's stop runs on its own output, so one replay can be skipped without the other.
  assert.match(stops[0].if, /outputs\.reviewer == 'true'/);
  assert.match(stewardStops[0].if, /outputs\.steward == 'true'/);
  for (const name of ["Review", "Review again", "Review (Steward)", "Review again (Steward)"]) assert.equal(evalStep(name)["timeout-minutes"], 20);
  assert.match(evalStep("Review (Steward)").run, /replay\.ts --agent steward --out \/home\/pr-agent\/result\/steward-1\.json$/);
  assert.match(evalStep("Review again (Steward)").run, /--agent steward --out \/home\/pr-agent\/result\/steward-2\.json --only "\$ONLY"/);
  assert.equal(evalStep("Review again (Steward)").env.ONLY, "${{ steps.steward_gate.outputs.rerun }}");
  assert.match(evalStep("Gate (Steward)").run, /^node evals\/gate\.ts --agent steward --results result\/steward-1\.json --event/);
  assert.doesNotMatch(evalStep("Gate (Steward)").run, /--cases/);
  assert.match(evalStep("Gate again (Steward)").run, /--rerun result\/steward-2\.json/);
  // The Approvals steps copy the Steward steps with their own output, files and gate id.
  const stops3 = evalSteps.filter((s) => s.name?.startsWith("Stop the replay (Approvals"));
  assert.equal(stops3.length, 2);
  assert.equal(stops3[0].run, "bash .github/scripts/stop-agent.sh 'approvals-*.json'");
  assert.equal(stops3[1].run, "bash .github/scripts/stop-agent.sh 'approvals-2.json'");
  const RUN3 = "!cancelled() && steps.isolate.outcome == 'success' && steps.changed.outputs.approvals == 'true'";
  for (const name of ["Review (Approvals)", "Gate (Approvals)"]) assert.equal(evalStep(name).if, "${{ " + RUN3 + " }}");
  for (const name of ["Review again (Approvals)", "Gate again (Approvals)"]) assert.equal(evalStep(name).if, "${{ " + RUN3 + " && steps.approvals_gate.outputs.rerun != '' }}");
  assert.equal(evalStep("Stop the replay (Approvals)").if, "always() && steps.isolate.outcome == 'success' && steps.changed.outputs.approvals == 'true'");
  assert.match(evalStep("Review (Approvals)").run, /replay\.ts --agent approvals --out \/home\/pr-agent\/result\/approvals-1\.json$/);
  assert.equal(evalStep("Review again (Approvals)").env.ONLY, "${{ steps.approvals_gate.outputs.rerun }}");
  assert.match(evalStep("Gate (Approvals)").run, /^node evals\/gate\.ts --agent approvals --results result\/approvals-1\.json --event/);
  assert.match(evalStep("Gate again (Approvals)").run, /--rerun result\/approvals-2\.json/);
  assert.match(evalStep("Secrets check").run, /The eval needs the secrets of pr-agents; a maintainer runs it with workflow_dispatch on this branch/);
});

test("the eval workflow reads the cases before the replay and passes --cases to each step", () => {
  const at = (name: string) => evalSteps.findIndex((s) => s.name === name);
  const npmCi = evalSteps.findIndex((s) => s.run?.startsWith("npm ci"));
  assert.ok(npmCi < at("Cases") && at("Cases") < at("Isolate the replay"));
  assert.equal(evalStep("Cases").run, "node evals/cases.ts --out evals/cases-all.json");
  assert.deepEqual(names(evalStep("Cases")).sort(), ["SUPABASE_SERVICE_KEY", "SUPABASE_URL"]);
  for (const name of ["Review", "Review again"]) assert.match(evalStep(name).run, / --cases \/opt\/pr-agents\/evals\/cases-all\.json/);
  for (const name of ["Gate", "Gate again"]) assert.match(evalStep(name).run, / --cases evals\/cases-all\.json /);
  assert.match(readFileSync(new URL("../../../.gitignore", import.meta.url), "utf8"), /^evals\/cases-all\.json$/m);
});

test("each action of eval.yml has a full commit SHA, and no script contains an expression", () => {
  for (const step of evalSteps) {
    if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
    if (step.run) assert.ok(!step.run.includes("${{"), step.run);
  }
  const checkout = evalSteps.find((s) => s.uses?.startsWith("actions/checkout"));
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["persist-credentials"], false);
});

test("the failed-cases workflow runs at night and by hand, with read access only", () => {
  const wf = load(".github/workflows/failed-cases.yml");
  assert.deepEqual(wf.on.schedule, [{ cron: "17 3 * * *" }]);
  assert.ok("workflow_dispatch" in wf.on);
  assert.deepEqual(Object.keys(wf.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(wf.permissions, { contents: "read" });
  assert.equal(wf.concurrency, "failed-cases");
  const jobs = Object.values(wf.jobs) as any[];
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].permissions, { contents: "read" });
  assert.equal(jobs[0]["timeout-minutes"], 30);
  const steps: any[] = jobs[0].steps;
  // The same pins as eval.yml.
  const pins = evalSteps.filter((s) => s.uses).map((s) => s.uses);
  assert.deepEqual(steps.filter((s) => s.uses).map((s) => s.uses), pins);
  assert.equal(steps.find((s) => s.uses?.startsWith("actions/setup-node")).with["node-version"], 24);
  for (const step of steps) if (step.run) assert.ok(!step.run.includes("${{"), step.run);
  assert.match(steps.find((s) => s.run?.startsWith("npm ci")).run, /^npm ci --ignore-scripts/);
  const sync = steps.find((s) => s.run === "node evals/sync.ts");
  assert.deepEqual(names(wf), names(sync));
  assert.deepEqual(names(sync).sort(), ["LANGFUSE_BASE_URL", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "MODEL_API_KEY", "SUPABASE_SERVICE_KEY", "SUPABASE_URL"]);
  // The read token of the job, to list the fix PRs. Only the sync step gets it.
  assert.equal(sync.env.GITHUB_TOKEN, "${{ github.token }}");
  assert.deepEqual(steps.filter((s) => JSON.stringify(s).includes("github.token")), [sync]);
});

// Evaluates the `if` of a thin-workflow job for an event. The expression syntax is a subset of JavaScript.
const runs = (job: string, github: Record<string, unknown>) =>
  new Function("github", "startsWith", `return (${String(thin.jobs[job].if)});`)(github, (a: string, b: string) => a.startsWith(b));
const repo = { event_name: "x", repository: "o/r" };
const dispatch = (action: string) => ({ ...repo, event_name: "repository_dispatch", event: { action } });

test("the thin workflow has the nightly schedule and workflow_dispatch", () => {
  assert.deepEqual(thin.on.schedule, [{ cron: "23 2 * * *" }]);
  assert.ok("workflow_dispatch" in thin.on);
});

test("repository_dispatch has the types of the Steward, the judge and the retry", () => {
  assert.deepEqual(thin.on.repository_dispatch.types, ["pr-agents-steward", "pr-agents-judge", "pr-agents-retry"]);
});

test("the reviewer job runs for schedule, workflow_dispatch, the judge and the retry, and not for push or the Steward dispatch", () => {
  for (const name of ["schedule", "workflow_dispatch"]) assert.equal(runs("reviewer", { ...repo, event_name: name, event: {} }), true, name);
  for (const action of ["pr-agents-judge", "pr-agents-retry"]) assert.equal(runs("reviewer", dispatch(action)), true, action);
  assert.equal(runs("reviewer", dispatch("pr-agents-steward")), false);
  assert.equal(runs("reviewer", { ...repo, event_name: "push", event: {} }), false);
});

test("the steward job runs on schedule and workflow_dispatch and for its own dispatch only", () => {
  assert.equal(runs("steward", dispatch("pr-agents-steward")), true);
  for (const action of ["pr-agents-judge", "pr-agents-retry"]) assert.equal(runs("steward", dispatch(action)), false, action);
  for (const name of ["schedule", "workflow_dispatch"]) assert.equal(runs("steward", { ...repo, event_name: name, event: {} }), true, name);
});

test("the approvals job runs for none of schedule, workflow_dispatch and repository_dispatch", () => {
  for (const name of ["schedule", "workflow_dispatch"]) assert.equal(runs("approvals", { ...repo, event_name: name, event: {} }), false, name);
  for (const action of ["pr-agents-steward", "pr-agents-judge", "pr-agents-retry"]) assert.equal(runs("approvals", dispatch(action)), false, action);
});

test("the publish job gets a workflows token only for the Steward with steward.workflows, and falls back to the push token", () => {
  const step = execute.jobs.publish.steps.find((s: any) => s.id === "workflows");
  assert.match(step.if, /inputs\.agent == 'steward'/);
  assert.match(step.if, /needs\.collect\.outputs\.workflows == 'true'/);
  assert.equal(step["continue-on-error"], true);
  for (const p of ["contents", "actions", "workflows"]) assert.equal(step.with[`permission-${p}`], "write");
  const env = execute.jobs.publish.steps.find((s: any) => s.run?.includes("jobs/publish.ts")).env;
  assert.equal(env.SECOND_TOKEN, "${{ steps.workflows.outputs.token || steps.push.outputs.token }}");
  assert.ok(execute.jobs.collect.outputs.workflows);
});

/** Runs stop-agent.sh with fake programs. Each fake writes its call to a log and exits with the code of its name. */
function stopAgent(codes: { id?: number; ps?: number; pgrep?: number }) {
  const bin = tempDir("stop-agent-");
  const log = join(bin, "log");
  writeFileSync(log, "");
  for (const [name, code] of Object.entries({ id: 0, ps: 1, pgrep: 1, sudo: 0, sleep: 0, ...codes })) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\nexit ${code}\n`, { mode: 0o755 });
  }
  const script = new URL("../../../.github/scripts/stop-agent.sh", import.meta.url).pathname;
  const r = spawnSync("bash", [script, "result.json", "x-*.json"], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
  return { status: r.status, out: r.stdout, calls: readFileSync(log, "utf8").trim().split("\n") };
}

test("stop-agent.sh locks the user, stops its processes, and then copies only the named regular files", () => {
  const r = stopAgent({});
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, [
    "id pr-agent", "sudo usermod --lock --expiredate 1 pr-agent", "ps -o pid=,args= -u pr-agent", "pgrep -u pr-agent",
    "sudo find /home/pr-agent/result -maxdepth 1 -type f -name result.json -exec cp {} result/ ;",
    "sudo find /home/pr-agent/result -maxdepth 1 -type f -name x-*.json -exec cp {} result/ ;",
    "sudo chown -R runner: result",
  ]);
});

test("stop-agent.sh fails and copies nothing when a process of pr-agent survives", () => {
  const r = stopAgent({ ps: 0, pgrep: 0 });
  assert.equal(r.status, 1);
  assert.match(r.out, /::error::A process of pr-agent is still running/);
  assert.equal(r.calls.filter((c) => c === "sudo pkill -KILL -u pr-agent").length, 10);
  assert.ok(!r.calls.some((c) => c.includes("find")));
});

test("stop-agent.sh does nothing when the user pr-agent does not exist", () => {
  assert.deepEqual(stopAgent({ id: 1 }), { status: 0, out: "", calls: ["id pr-agent"] });
});
