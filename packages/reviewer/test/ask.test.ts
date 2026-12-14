import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { CapReached } from "../../core/src/opencode.ts";
import { askJson, Stop } from "../src/ask.ts";
import { fakeRunner } from "./samples.ts";

const schema = z.object({ n: z.number() });
const input = { name: "x", model: { model: "claude-haiku-5-5" }, prompt: "p" };

test("askJson reads plain JSON, fenced JSON and JSON after a sentence", async () => {
  for (const answer of [
    '{"n":1}',
    '```json\n{\n  "n": 1\n}\n```\n',
    'The call `f({ a })` is fine. The answer:\n{"n":1, "extra": {"a": "}"}}',
    'A draft: {"n":2}\nThe final answer: {"n":1}',
  ]) {
    const { oc, asks } = fakeRunner(() => answer);
    assert.deepEqual(await askJson(oc, input, schema), { n: 1 }, answer);
    assert.deepEqual(asks, [input]);
  }
});

test("askJson tries 1 more time after a wrong answer, then fails", async () => {
  for (const wrong of ["no JSON", '{"n":"1"}', '{"n":1', "", new Error("session failed")]) {
    const bad = fakeRunner(() => wrong);
    await assert.rejects(askJson(bad.oc, input, schema));
    assert.equal(bad.asks.length, 2);
    const good = fakeRunner((_, nth) => (nth === 1 ? wrong : { n: 3 }));
    assert.deepEqual(await askJson(good.oc, input, schema), { n: 3 });
  }
});

test("askJson does not repeat after CapReached", async () => {
  for (const error of [new CapReached(3), new Stop("cost"), new Stop("time")]) {
    const { oc, asks } = fakeRunner(() => error);
    await assert.rejects(askJson(oc, input, schema), (e) => e === error);
    assert.equal(asks.length, 1);
  }
});
