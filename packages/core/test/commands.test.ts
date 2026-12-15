import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMAND_LIST, parseComment } from "../src/commands.ts";

const cmd = (name: string, agent: string, arg = "") => ({ name, agent, arg });
const unknown = (text: string) => ({ name: "unknown", text });

const table: [string, unknown][] = [
  ["@pr-agents approve", cmd("approve", "approvals")],
  ["@PR-Agents STOP", cmd("stop", "steward")],
  ["@pr-agents fix", cmd("fix", "steward")],
  ["@pr-agents watch", cmd("fix", "steward")],
  ["@pr-agents steward", cmd("fix", "steward")],
  ["@pr-agents fix Rename the Cart class", cmd("fix", "steward", "Rename the Cart class")],
  ["@pr-agents review", cmd("review", "reviewer")],
  ["@pr-agents do review", cmd("review", "reviewer")],
  ["@pr-agents make review", cmd("review", "reviewer")],
  ["@pr-agents please do a review", cmd("review", "reviewer")],
  ["@pr-agents re-review", cmd("review", "reviewer")],
  ["@pr-agents check", cmd("review", "reviewer")],
  ["@pr-agents look", cmd("review", "reviewer")],
  ["@pr-agents   Review  ", cmd("review", "reviewer")],
  ["@pr-agents review always", cmd("review always", "reviewer")],
  ["@pr-agents review once", cmd("review once", "reviewer")],
  ["@pr-agents review stop", cmd("review stop", "reviewer")],
  ["@pr-agents rerun approvals", cmd("rerun approvals", "approvals")],
  ["@pr-agents resolve", cmd("resolve", "approvals")],
  ["@pr-agents feedback too noisy", cmd("feedback", "reviewer", "too noisy")],
  ["@pr-agents ping", cmd("ping", "reviewer")],
  ["@pr-agents ping steward", cmd("ping", "steward")],
  ["@pr-agents ping Approvals", cmd("ping", "approvals")],
  ["@pr-agents please approve", unknown("please approve")],
  ["@pr-agents approve this", unknown("approve this")],
  ["@pr-agents stop it", unknown("stop it")],
  ["@pr-agents constructor", unknown("constructor")],
  ["@pr-agents", unknown("")],
  ["hello\n@pr-agents review", null],
  ["@pr-agentsfoo review", null],
  ["hi @pr-agents review", null],
  ["> @pr-agents review", null],
  ["", null],
  ["@pr-agents review\r\nmore text", cmd("review", "reviewer")],
];

for (const [body, expected] of table) {
  test(`parses ${JSON.stringify(body)}`, () => assert.deepEqual(parseComment(body), expected));
}

test("each listed command is one that the parser knows", () => {
  for (const { name } of COMMAND_LIST) assert.equal(parseComment(`@pr-agents ${name}`)?.name, name);
});

test("the help of fix promises no instruction, because no text of a person reaches the model", () => {
  assert.doesNotMatch(COMMAND_LIST.find((c) => c.name === "fix")!.help, /instruction|text/);
});
