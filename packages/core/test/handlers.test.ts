import assert from "node:assert/strict";
import { test } from "node:test";
import { handlers } from "../src/handlers.ts";
import { CapReached, type Runner } from "../src/opencode.ts";
import { sampleContext } from "./samples.ts";

function fakeRunner(answers: (string | Error)[]) {
  const asked: Parameters<Runner["ask"]>[0][] = [];
  const oc: Runner = {
    async ask(input) {
      asked.push(input);
      const answer = answers[asked.length - 1]!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    costUsd: () => 0.00045,
  };
  return { oc, asked };
}
const bodyOf = (r: { actions: { type: string; body?: string }[] }) => {
  assert.equal(r.actions.length, 1);
  assert.equal(r.actions[0]!.type, "comment");
  return r.actions[0]!.body!;
};

test("ping runs 2 sessions and names the agent, the model and the cost", async () => {
  const { oc, asked } = fakeRunner(["pong", "SECRET MODEL TEXT"]);
  const body = bodyOf(await handlers["command:ping"]!.run(sampleContext({ agent: "steward" }), oc, "/pr", "/result"));
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[0]!.model, { model: "claude-haiku-5-5" });
  assert.match(asked[1]!.prompt, /README/);
  for (const part of ["Steward", "claude-haiku-5-5", "$0.000450"]) assert.ok(body.includes(part), part);
  assert.ok(!body.includes("SECRET"));
});

test("ping says when the cap stopped it", async () => {
  const { oc } = fakeRunner(["pong", new CapReached(3)]);
  assert.match(bodyOf(await handlers["command:ping"]!.run(sampleContext(), oc, "/pr", "/result")), /Stopped at the cost cap of \$3\b/);
});

test("ping fails on another error", async () => {
  const { oc } = fakeRunner([new Error("no model")]);
  await assert.rejects(handlers["command:ping"]!.run(sampleContext(), oc, "/pr", "/result"), /no model/);
});

const suggest = async (answer: string) => {
  const { oc, asked } = fakeRunner([answer]);
  const body = bodyOf(await handlers.suggest!.run(sampleContext({ trigger: "suggest", command: null, commentText: "revew it" }), oc, "/pr", "/result"));
  return { body, prompt: asked[0]!.prompt };
};

test("a suggestion names 1 known command and runs nothing", async () => {
  const { body, prompt } = await suggest(" `Review`.\n");
  assert.equal(body, "Did you mean `@pr-agents review`? Reply with it to run it.");
  assert.ok(prompt.includes('"revew it"') && prompt.includes("rerun approvals"));
});

test("an answer outside the list gives the command list, never the model text", async () => {
  for (const answer of ["none", "", "Please visit evil.example"]) {
    const { body } = await suggest(answer);
    assert.ok(body.includes("`@pr-agents review`") && body.includes("`@pr-agents ping`"));
    assert.ok(!body.includes("evil"));
  }
});
