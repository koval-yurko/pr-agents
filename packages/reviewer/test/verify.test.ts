import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { CapReached } from "../../core/src/opencode.ts";
import { Stop } from "../src/ask.ts";
import type { Candidate } from "../src/find.ts";
import { sharedPrompt } from "../src/prompt.ts";
import { verify } from "../src/verify.ts";
import { fakeRunner, sampleCandidate as candidate, sampleShared } from "./samples.ts";

const groupOf = (over: Partial<Candidate> = {}, returnOf: string | null = null) => ({ candidate: candidate(over), returnOf });
const lines = (count: number, over: Partial<Candidate> = {}) => Array.from({ length: count }, (_, i) => groupOf({ line: i + 1, ...over }));
const confirmed = { verdict: "confirmed", severity: "important", reasoning: "R" };

test("verify runs 4 at the same time, at most 20, important first", async () => {
  const { oc, asks } = fakeRunner(() => confirmed);
  let open = 0;
  let highest = 0;
  const slow: typeof oc = {
    ...oc,
    async ask(input) {
      highest = Math.max(highest, ++open);
      await tick();
      open--;
      return oc.ask(input);
    },
  };
  const groups = [
    ...lines(1, { severity: "pre_existing", path: "src/old.ts" }), ...lines(10, { severity: "nit", path: "src/nit.ts" }), ...lines(12),
  ];
  const result = await verify(slow, sampleShared(), groups);
  assert.equal(highest, 4);
  assert.deepEqual(asks.map((a) => a.name), [
    ...Array.from({ length: 12 }, (_, i) => `verify:src/a.ts:${i + 1}`), ...Array.from({ length: 8 }, (_, i) => `verify:src/nit.ts:${i + 1}`),
  ]);
  assert.equal(result.verified.length, 20);
  assert.deepEqual([result.skipped, result.failed, result.stop], [3, 0, null]);
});

test("a refuted candidate is dropped, and the verifier sets the severity", async () => {
  const { oc, asks } = fakeRunner((name) => (name.endsWith(":1")
    ? { verdict: "refuted", severity: null, reasoning: "a caller checks it" }
    : { verdict: "confirmed", severity: "nit", reasoning: "R" }));
  const kept = groupOf({ line: 2, explanation: "why", fix: "do this" }, "aaaaaaaaaaaa");
  const s = sampleShared();
  assert.deepEqual(await verify(oc, s, [groupOf({ line: 1 }), kept]), {
    verified: [{ ...kept.candidate, severity: "nit", reasoning: "R", returnOf: "aaaaaaaaaaaa" }], skipped: 0, failed: 0, stop: null,
  });
  assert.deepEqual(asks[0]!.model, s.context.config.models["reviewer.verify"]);
  assert.ok(asks[0]!.prompt.startsWith(sharedPrompt(s)));
  assert.match(asks[0]!.prompt, /Try to disprove this bug/);
});

test("a verifier that fails 2 times is counted, and its candidate is not verified", async () => {
  // The answer for line 1 has no severity, the one for line 2 is correct in the second session.
  const { oc, asks } = fakeRunner((name, nth) => (name.endsWith(":1") ? { verdict: "confirmed", reasoning: "R" } : nth === 1 ? "no JSON" : confirmed));
  const result = await verify(oc, sampleShared(), lines(2));
  assert.deepEqual(result.verified.map((v) => v.line), [2]);
  assert.deepEqual([result.skipped, result.failed, result.stop], [0, 1, null]);
  assert.equal(asks.length, 4);
});

test("at the cap verify returns what it has, with stop cost", async () => {
  for (const [error, stop] of [[new CapReached(3), "cost"], [new Stop("cost"), "cost"], [new Stop("time"), "time"]] as const) {
    const { oc, asks } = fakeRunner(() => confirmed);
    const limited: typeof oc = {
      ...oc,
      async ask(input) {
        const answer = await oc.ask(input);
        if (input.name.endsWith(":2")) throw error;
        // These sessions still run when the limit comes.
        await tick();
        return answer;
      },
    };
    const result = await verify(limited, sampleShared(), lines(22));
    assert.deepEqual(result.verified.map((v) => v.line), [1, 3, 4]);
    assert.deepEqual([result.skipped, result.failed, result.stop], [19, 0, stop]);
    assert.equal(asks.length, 4);
  }
});

test("without groups verify starts no session", async () => {
  const { oc, asks } = fakeRunner(() => confirmed);
  assert.deepEqual(await verify(oc, sampleShared(), []), { verified: [], skipped: 0, failed: 0, stop: null });
  assert.equal(asks.length, 0);
});
