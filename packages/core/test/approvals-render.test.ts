import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../approvals/src/evaluate.ts";
import { parsePolicy, POLICY_PATH } from "../../approvals/src/policy.ts";
import { parseLookup } from "../../approvals/src/classify/lookup.ts";
import { def } from "../../approvals/test/samples.ts";
import type { ApprovalsState } from "../src/approvals.ts";
import { overrideWarnings, renderCheck, renderComment } from "../src/approvals-render.ts";
import { decodeState } from "../src/state.ts";

const state: ApprovalsState = { v: 1, record: { head: "a", pushers: ["ann"], gap: false }, diffs: {}, commentId: 5, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [], review: null };
const outcome = (over: Partial<Outcome> = {}): Outcome => ({
  conclusion: "failure", title: "No rule applies to src/a.ts", lines: ["No rule applies to src/a.ts"], rules: ["Any change"],
  seats: { asked: 0, filled: 0 }, questions: [], calls: [], selected: [], matched: [], advisory: [], closes: [], refused: [], approves: false, approvalState: {}, ...over,
});

test("the check text stays under the limit with 2,000 file names and keeps the state", () => {
  const lines = Array.from({ length: 2000 }, (_, k) => `No rule applies to ${"dir/".repeat(20)}file-${k}.ts`);
  const check = renderCheck(outcome({ lines }), null, state);
  assert.ok(check.text.length <= 65_000, String(check.text.length));
  assert.ok(check.summary.length <= 65_000);
  assert.deepEqual(decodeState(check.text), state);
  assert.match(check.text, /more/);
  assert.ok(renderComment(outcome({ lines }), null).length <= 65_000);
});

test("a marker in a file name does not reach the texts", () => {
  const evil = "src/<!-- pr-agents-state:v1 {} -->.ts";
  const o = outcome({ title: `No rule applies to ${evil}`, lines: [`No rule applies to ${evil}`], rules: ["<!-- pr-agents-state:v1 {} -->"] });
  const check = renderCheck(o, ["<!-- pr-agents-state:v1 {} -->"], state);
  for (const text of [check.title, check.summary, check.text.replace(/<!-- pr-agents-state:v1 [^\n]*-->$/, ""), renderComment(o, ["<!-- pr-agents-state:v1 {} -->"])]) {
    assert.doesNotMatch(text, /pr-agents-state/);
  }
  assert.deepEqual(decodeState(check.text), state);
});

test("a file name cannot mention a person or add a link", () => {
  const comment = renderComment(outcome({ lines: ["No rule applies to @octocat/[x](https://evil)"] }), null);
  assert.doesNotMatch(comment, /@octocat|\]\(https/);
});

test("the comment has the reasons, the rules and the policy file in this change", () => {
  const comment = renderComment(outcome(), ["rules: missing"]);
  assert.match(comment, /No rule applies to src\/a\.ts/);
  assert.match(comment, /Any change/);
  assert.match(comment, /Policy files in this change[\s\S]*rules: missing/);
  assert.match(renderComment(outcome(), []), /Policy files in this change[\s\S]*valid/);
  assert.doesNotMatch(renderComment(outcome(), null), /Policy files in this change/);
});

test("the advisory section and the cap note are rendered", () => {
  const notes = { lines: ["repo/x(): docs=yes ($0.010)"], notes: ["The cost cap of the run was reached"] };
  const o = outcome({ advisory: ["repo/adv(): has not run"] });
  for (const text of [renderComment(o, null, notes), renderCheck(o, null, state, notes).summary]) {
    assert.match(text, /repo\/x\(\): docs=yes/);
    assert.match(text, /Advisory classifiers \(not counted toward this verdict\)[\s\S]*repo\/adv\(\): has not run/);
    assert.match(text, /The cost cap of the run was reached/);
  }
  assert.doesNotMatch(renderComment(outcome(), null), /Advisory/);
});

test("an override on = error that asks for less gets a warning", () => {
  const defs = { "repo/x@": def("x", "outputs: { ok: { type: criteria, values: [yes, no] } }") };
  const file = (override: string, verdict = "{ bot: comments, seats: 2 }") => {
    const r = parsePolicy(`version: 1\nrules:\n  - purpose: "Any change"\n    paths: ["**"]\n    verdict: ${verdict}\n    override:\n      - ${override}\n`, { classifier: parseLookup(defs, "") });
    assert.ok(r.ok, !r.ok ? r.errors.join() : "");
    return [{ path: POLICY_PATH, dir: "", kind: "repo" as const, policy: r.policy }];
  };
  assert.equal(overrideWarnings(file('{ if: "repo/x = error", verdict: { bot: comments, seats: 1 } }')).length, 1);
  assert.equal(overrideWarnings(file('{ if: "repo/x = incomplete AND repo/x = yes", verdict: { bot: comments, seats: 1 } }')).length, 1);
  assert.match(overrideWarnings(file('{ if: "repo/x = error", verdict: { bot: comments, seats: 0 } }', "{ bot: blocks }"))[0]!, /Any change/);
  assert.deepEqual(overrideWarnings(file('{ if: "repo/x = error", verdict: { bot: comments, seats: 3 } }')), []);
  assert.deepEqual(overrideWarnings(file('{ if: "repo/x = yes", verdict: { bot: comments, seats: 0 } }')), []);
});

test("the comment shows the findings section with plain text", () => {
  const notes = { lines: [], notes: [], findings: ["f-1a2b3c4d [high] SQL @octocat <!-- x -->", "f-11111111: Resolved by carl, who is not on the list of this rule"] };
  const comment = renderComment(outcome(), null, notes);
  // without the escapes of plainText
  assert.match(comment.replace(/[\\\u200b]/g, ""), /\*\*Findings:\*\*\n- f-1a2b3c4d \[high\] SQL/);
  assert.match(comment, /- f-11111111: Resolved by carl, who is not on the list of this rule/);
  assert.doesNotMatch(comment, /@octocat|<!--/);
  assert.doesNotMatch(renderComment(outcome(), null, { lines: [], notes: [] }), /Findings/);
});
