import assert from "node:assert/strict";
import { test } from "node:test";
import type { Action } from "../src/artifacts.ts";
import { checkReview, InvalidResult, planWrites } from "../src/publish-validate.ts";
import { decodeState, encodeState } from "../src/state.ts";
import type { AgentName } from "../src/types.ts";
import { reviewContext, sampleResult } from "./samples.ts";

const check = (over: Partial<Extract<Action, { type: "check_run" }>> = {}): Action =>
  ({ type: "check_run", title: "No issues", summary: "ok", conclusion: "neutral", ...over });
const comment = (body = "hello"): Action => ({ type: "comment", body });
const plan = (agent: AgentName, actions: Action[], state?: unknown) =>
  planWrites(agent, sampleResult(state === undefined ? { actions } : { actions, state }));
const invalid = (agent: AgentName, actions: Action[], state?: unknown) =>
  assert.throws(() => plan(agent, actions, state), InvalidResult);

test("the check name comes from the agent table", () => {
  assert.deepEqual(plan("reviewer", [comment(), check()]), [
    { type: "comment", body: "hello" },
    { type: "check_run", name: "PR Agents Review", title: "No issues", summary: "ok", text: "", conclusion: "neutral" },
  ]);
  assert.equal((plan("approvals", [check({ conclusion: "failure" })])[0] as { name: string }).name, "PR Agents Approvals");
});

test("Steward cannot write a check, and Reviewer cannot block or pass one", () => {
  invalid("steward", [check()]);
  invalid("reviewer", [check({ conclusion: "success" })]);
  invalid("reviewer", [check({ conclusion: "failure" })]);
});

test("a forged state marker is removed and the real state is added", () => {
  const [write] = plan("steward", [comment(`hi ${encodeState({ forged: true })}`)], { real: true });
  assert.ok(write?.type === "comment");
  assert.ok(!write.body.includes("forged"));
  assert.deepEqual(decodeState(write.body), { real: true });
});

test("forged markers are removed from each field of a check", () => {
  const forged = encodeState({ forged: true });
  const [write] = plan("reviewer", [check({ title: `t${forged}`, summary: `s${forged}`, text: `x${forged}` })]);
  assert.ok(!JSON.stringify(write).includes("forged"));
});

test("the state of Reviewer and Approvals goes to the check text", () => {
  const [first, second] = plan("reviewer", [comment(), check({ text: "table" })], { n: 1 });
  assert.ok(first?.type === "comment" && second?.type === "check_run");
  assert.equal(decodeState(first.body), null);
  assert.deepEqual(decodeState(second.text), { n: 1 });
});

test("a state without a place to keep it is invalid", () => {
  invalid("reviewer", [comment()], { n: 1 });
  invalid("steward", [], { n: 1 });
});

test("empty and too long texts are invalid", () => {
  invalid("reviewer", [comment("")]);
  invalid("reviewer", [comment("  \n")]);
  invalid("reviewer", [comment(encodeState({}))]);
  invalid("reviewer", [comment("x".repeat(60_001))]);
  invalid("reviewer", [check({ text: "x".repeat(60_001) })]);
  invalid("reviewer", [check({ text: "x".repeat(30_000) })], "y".repeat(40_000));
});

test("1 bad action makes the whole result invalid", () => {
  invalid("steward", [comment(), check()]);
});

test("a final result with an unknown missed comment is not valid", () => {
  const comment = { githubId: "c1", by: { login: "ann", isBot: false, permission: "write" as const }, path: "src/a.ts", line: 3, commitId: "c1", body: "B" };
  const closed = reviewContext({ reviewed: true, comments: [comment] }, { trigger: "pr_closed" });
  const final = (...ids: string[]) => ({ kind: "final" as const, outcomes: [], missed: ids.map((commentId) => ({ commentId, reason: "R" })) });
  checkReview(closed, final("c1"));
  assert.throws(() => checkReview(closed, final("c9")), new InvalidResult("the comment c9 is not known"));
  assert.throws(() => checkReview(closed, final("c1", "c1")), InvalidResult);
});
