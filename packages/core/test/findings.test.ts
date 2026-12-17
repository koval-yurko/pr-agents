import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFindingMarker, encodeFindingMarker, type FindingMarker, newFindingSchema, reviewResultSchema, reviewStateSchema } from "../src/findings.ts";
import { stripMarkers } from "../src/state.ts";

const marker: FindingMarker = { id: "0123456789ab", severity: "important", category: "logic", run: "r", closed: "fixed" };

test("a finding marker survives a round trip, and stripMarkers removes it", () => {
  assert.deepEqual(decodeFindingMarker(encodeFindingMarker(marker)), marker);
  assert.equal(stripMarkers(`a${encodeFindingMarker(marker)}b`), "ab");
});

test("a wrong or foreign finding marker gives null", () => {
  const wrap = (json: string) => `<!-- pr-agents-finding:v1 ${json} -->`;
  assert.equal(decodeFindingMarker(wrap("{nope")), null);
  assert.equal(decodeFindingMarker(wrap(JSON.stringify({ ...marker, id: "../x" }))), null);
  assert.equal(decodeFindingMarker(wrap(JSON.stringify({ ...marker, severity: "high" }))), null);
  assert.equal(decodeFindingMarker("no marker"), null);
});

const finding = { id: "0123456789ab", severity: "nit", category: "api", path: "a.ts", line: 3, title: "t", explanation: "e", fix: null, reasoning: "r", inline: true };
const review = {
  kind: "review", mode: "full", incomplete: null, fingerprint: "a".repeat(64), summary: "s",
  findings: [finding], rechecks: [], notPosted: { nit: 0, pre_existing: 0 }, notes: [], unchecked: 0,
};

test("the review result refuses wrong IDs, long texts and unknown keys", () => {
  assert.deepEqual(reviewResultSchema.parse(review), { ...review, matchedRules: [] });
  const bad = (over: object) => assert.throws(() => reviewResultSchema.parse({ ...review, ...over }));
  bad({ findings: [{ ...finding, id: "x" }] });
  bad({ findings: [{ ...finding, title: "x".repeat(121) }] });
  bad({ findings: Array(31).fill(finding) });
  bad({ extra: 1 });
  bad({ matchedRules: ["abc"] });
  bad({ findings: [{ ...finding, extra: 1 }] });
  bad({ fingerprint: "abc" });
  bad({ notes: Array(21).fill("n") });
  bad({ summary: "x".repeat(1501) });
  const outcome = { id: "0123456789ab", outcome: "fixed", reason: "r", disputed: false };
  assert.throws(() => reviewResultSchema.parse({ kind: "final", outcomes: Array(1001).fill(outcome), missed: [] }));
  assert.ok(reviewResultSchema.parse({ kind: "final", outcomes: Array(1000).fill(outcome), missed: [] }));
});

test("a new finding has a line number that GitHub can read", () => {
  const finding = { id: "a".repeat(12), severity: "nit", category: "api", path: "a", title: "t", explanation: "", fix: null, reasoning: "", inline: true };
  assert.ok(newFindingSchema.safeParse({ ...finding, line: 10_000_000 }).success);
  assert.ok(!newFindingSchema.safeParse({ ...finding, line: 10_000_001 }).success);
});

const state = { v: 1, reviewed: null, incomplete: 0, openImportant: [], findings: [] };

test("the review state accepts each subscription and a state without one", () => {
  for (const subscription of ["default", "always", "stopped"]) assert.ok(reviewStateSchema.safeParse({ ...state, subscription }).success);
  assert.ok(reviewStateSchema.safeParse(state).success);
});

test("the review state refuses the subscription once", () => {
  assert.ok(!reviewStateSchema.safeParse({ ...state, subscription: "once" }).success);
});
