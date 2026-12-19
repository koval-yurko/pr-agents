import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../approvals/src/evaluate.ts";
import type { ApprovalsState } from "../src/approvals.ts";
import { renderCheck, renderComment } from "../src/approvals-render.ts";
import { decodeState } from "../src/state.ts";

const state: ApprovalsState = { v: 1, record: { head: "a", pushers: ["ann"], gap: false }, diffs: {}, commentId: 5, classifiers: {}, tools: {} };
const outcome = (over: Partial<Outcome> = {}): Outcome => ({
  conclusion: "failure", title: "No rule applies to src/a.ts", lines: ["No rule applies to src/a.ts"], rules: ["Any change"],
  seats: { asked: 0, filled: 0 }, questions: [], calls: [], selected: [], advisory: [], ...over,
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
