import assert from "node:assert/strict";
import { test } from "node:test";
import { readChecks, type RawChecks } from "../src/checks.ts";

const NOW = new Date("2026-12-14T12:00:00Z");
const I = { ownAppIds: [10, 11, 12], reviewerAppId: 10, now: NOW };
const ACTIONS = 15368;
let n = 0;
const cr = (over: Partial<RawChecks["checkRuns"][number]> = {}): RawChecks["checkRuns"][number] => ({
  id: ++n, name: "test", status: "completed", conclusion: "success", startedAt: "2026-12-14T11:50:00Z",
  appId: ACTIONS, appSlug: "github-actions", suiteId: 1, title: "", summary: "", url: "u", ...over,
});
const raw = (over: Partial<RawChecks> = {}): RawChecks => ({ checkRuns: [], statuses: [], workflowRuns: [], ...over });
const ci = (suiteId: number, name = "CI", event = "push") => ({ id: suiteId * 100, name, suiteId, event });
const THIN = "PR Agents";

test("the jobs of the thin workflow never count as running or failing", () => {
  const out = readChecks(raw({
    workflowRuns: [ci(5, THIN, "pull_request")],
    checkRuns: [cr({ suiteId: 5, name: "reviewer / prepare", status: "in_progress", conclusion: null }), cr({ suiteId: 5, name: "x", conclusion: "failure" })],
  }), I);
  assert.deepEqual(out.running, []);
  assert.deepEqual(out.failing, []);
  assert.deepEqual(out.workflows, []);
});

test("a running reviewer job makes the review pending, and its check makes it done", () => {
  const thin = raw({
    workflowRuns: [ci(5, THIN, "pull_request")],
    checkRuns: [cr({ suiteId: 5, name: "reviewer / execute / agent", status: "in_progress", conclusion: null })],
  });
  assert.deepEqual(readChecks(thin, I).review, { state: "pending", slug: null });
  const push = raw({ ...thin, workflowRuns: [ci(5, THIN, "push")] });
  assert.equal(readChecks(push, I).review.state, "none");
  const done = raw({ ...thin, checkRuns: [...thin.checkRuns, cr({ name: "PR Agents Review", appId: 10, appSlug: "rev-app", suiteId: 77 })] });
  assert.deepEqual(readChecks(done, I).review, { state: "done", slug: "rev-app" });
  assert.equal(readChecks(raw({ checkRuns: [cr({ name: "PR Agents Review", appId: 99 })] }), I).review.state, "none");
  // The check that the Reviewer posts when it starts is no result, also after an older result on the same commit.
  const started = cr({ name: "PR Agents Review", appId: 10, appSlug: "rev-app", status: "in_progress", conclusion: null });
  assert.deepEqual(readChecks(raw({ checkRuns: [started] }), I).review, { state: "pending", slug: null });
  assert.equal(readChecks(raw({ checkRuns: [cr({ name: "PR Agents Review", appId: 10, appSlug: "rev-app", id: 1 }), started] }), I).review.state, "pending");
});

test("2 workflow runs with the same check name give 1 problem with both jobs", () => {
  const a = cr({ suiteId: 1, conclusion: "failure", title: "old" });
  const b = cr({ suiteId: 2, conclusion: "failure", title: "new" });
  const ok = cr({ suiteId: 3, conclusion: "success" });
  const out = readChecks(raw({ workflowRuns: [ci(1, "CI", "push"), ci(2, "CI", "pull_request"), ci(3, "Other", "push")], checkRuns: [a, b, ok] }), I);
  assert.equal(out.failing.length, 1);
  assert.equal(out.failing[0]!.key, "check:15368:test");
  assert.deepEqual(out.failing[0]!.jobIds, [a.id, b.id]);
  assert.equal(out.failing[0]!.title, "new");
  assert.equal(out.failing[0]!.workflow, "CI");
  assert.deepEqual(out.workflows.sort(), ["CI", "Other"]);
});

test("a newer success in another suite replaces an old failure, and a newer failure knows that it passed before", () => {
  const wf = [ci(1), ci(2), ci(3)];
  const fail1 = cr({ suiteId: 1, conclusion: "failure" });
  const pass2 = cr({ suiteId: 2 });
  assert.deepEqual(readChecks(raw({ workflowRuns: wf, checkRuns: [fail1, pass2] }), I).failing, []);
  const fail3 = cr({ suiteId: 3, conclusion: "failure" });
  const out = readChecks(raw({ workflowRuns: wf, checkRuns: [fail1, pass2, fail3] }), I);
  assert.equal(out.failing[0]!.passedBefore, true);
  assert.equal(readChecks(raw({ workflowRuns: wf, checkRuns: [fail1] }), I).failing[0]!.passedBefore, false);
});

test("a running check is not failing, and a check that waits for a person or runs for 61 minutes does not block", () => {
  const out = readChecks(raw({
    workflowRuns: [ci(1), ci(2)],
    checkRuns: [
      cr({ suiteId: 1, conclusion: "failure" }),
      cr({ suiteId: 2, status: "queued", conclusion: null }),
      cr({ name: "deploy", status: "waiting", conclusion: null }),
      cr({ name: "slow", status: "in_progress", conclusion: null, startedAt: "2026-12-14T10:59:00Z" }),
      cr({ name: "fresh", appId: 50, appSlug: "x", status: "pending", conclusion: null, startedAt: null }),
    ],
  }), I);
  assert.deepEqual(out.running.sort(), ["check:15368:test", "check:50:fresh"]);
  assert.deepEqual(out.failing, []);
});

test("our own checks are no CI, also when Approvals fails", () => {
  const out = readChecks(raw({ checkRuns: [
    cr({ name: "PR Agents Approvals", appId: 12, conclusion: "failure" }),
    cr({ name: "PR Agents Review", appId: 10, status: "in_progress", conclusion: null }),
  ] }), I);
  assert.deepEqual(out.failing, []);
  assert.deepEqual(out.running, []);
});

test("a failed commit status is a problem without a log", () => {
  const st = (context: string, state: string) => ({ context, state, description: `d ${context}`, url: `u ${context}`, updatedAt: "2026-12-14T11:59:00Z" });
  const out = readChecks(raw({ statuses: [st("ci/a", "failure"), st("ci/b", "error"), st("ci/c", "success"), st("ci/d", "pending")] }), I);
  assert.deepEqual(out.failing.map((f) => f.key), ["status:ci/a", "status:ci/b"]);
  assert.deepEqual(out.failing[0], { key: "status:ci/a", name: "ci/a", title: "d ci/a", summary: "", url: "u ci/a", workflow: null, jobIds: [], passedBefore: false });
  assert.deepEqual(out.running, ["status:ci/d"]);
});

test("other Apps give no job ids and group by App and name", () => {
  const out = readChecks(raw({ checkRuns: [cr({ appId: 50, appSlug: "x", conclusion: "timed_out" }), cr({ appId: 51, appSlug: "y", conclusion: "success" })] }), I);
  assert.deepEqual(out.failing.map((f) => [f.key, f.jobIds]), [["check:50:test", []]]);
});

test("cancelled, skipped, neutral and action_required are no failures", () => {
  const checkRuns = ["cancelled", "skipped", "neutral", "action_required", "stale"].map((conclusion, i) => cr({ name: `c${i}`, conclusion }));
  assert.deepEqual(readChecks(raw({ checkRuns }), I).failing, []);
});

test("a missing suite ID matches no workflow run", () => {
  const out = readChecks(raw({
    workflowRuns: [ci(0, THIN, "pull_request")],
    checkRuns: [cr({ suiteId: 0, name: "reviewer / prepare", status: "in_progress", conclusion: null }), cr({ suiteId: 0, conclusion: "failure" })],
  }), I);
  assert.equal(out.review.state, "none");
  assert.deepEqual(out.failing.map((f) => f.workflow), [null]);
});
