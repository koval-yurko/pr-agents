import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrData } from "../src/github.ts";
import { decodeState, encodeState } from "../src/state.ts";
import { STOP_TEXT, stopReviews } from "../src/subscription.ts";

const pr = { number: 7, headSha: "head" } as PrData;
const state = { v: 1, reviewed: { sha: "aaa", baseRef: "main", fingerprint: "f" }, incomplete: 0, openImportant: [], findings: [] };

async function stop(check: { sha: string; title: string; summary: string; text: string; conclusion: string } | null) {
  const log: unknown[][] = [];
  await stopReviews({
    pr,
    gh: {
      newestCheck: async (agent, number) => (assert.deepEqual([agent, number], ["reviewer", 7]), check),
      checkRun: async (...args) => void log.push(["checkRun", ...args]),
      comment: async (...args) => void log.push(["comment", ...args]),
    },
  });
  return log;
}

test("review stop copies the newest check with the new subscription", async () => {
  const text = `Findings here.\n\nSeverity: important\n\n${encodeState(state)}`;
  const log = await stop({ sha: "aaa", title: "2 findings", summary: "S", text, conclusion: "failure" });
  assert.equal(log.length, 2);
  const [, sha, check] = log[0] as [string, string, any];
  assert.equal(sha, "aaa");
  assert.deepEqual([check.name, check.title, check.summary, check.conclusion], ["PR Agents Review", "2 findings", "S", "failure"]);
  assert.ok(check.text.startsWith("Findings here.\n\nSeverity: important\n\n"));
  assert.deepEqual(decodeState(check.text), { ...state, subscription: "stopped" });
  assert.deepEqual(log[1], ["comment", 7, STOP_TEXT]);
});

test("review stop without a Reviewer check writes a neutral check on the head", async () => {
  for (const check of [null, { sha: "aaa", title: "T", summary: "S", text: "no marker", conclusion: "failure" }]) {
    const log = await stop(check);
    const [, sha, written] = log[0] as [string, string, any];
    assert.equal(sha, "head");
    assert.deepEqual([written.title, written.conclusion], ["Reviews of each push are stopped", "neutral"]);
    assert.deepEqual(decodeState(written.text), { v: 1, reviewed: null, incomplete: 0, openImportant: [], findings: [], subscription: "stopped" });
    assert.deepEqual(log[1], ["comment", 7, STOP_TEXT]);
  }
});
