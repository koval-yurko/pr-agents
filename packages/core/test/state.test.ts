import assert from "node:assert/strict";
import { test } from "node:test";
import { carryState } from "../src/approvals.ts";
import { decodeState, encodeState, stripMarkers } from "../src/state.ts";

const tricky = { note: "a --> b <!-- c", list: [1, "é"] };

test("the state survives text that looks like a comment end", () => {
  const marker = encodeState(tricky);
  assert.match(marker, /^<!-- pr-agents-state:v1 /);
  assert.equal(marker.indexOf("-->"), marker.length - 3);
  assert.deepEqual(decodeState(`Hello\n\n${marker}`), tricky);
});
test("the last marker wins", () => {
  assert.deepEqual(decodeState(encodeState({ n: 1 }) + encodeState({ n: 2 })), { n: 2 });
});
test("no marker and broken JSON give null", () => {
  assert.equal(decodeState("hello"), null);
  assert.equal(decodeState("<!-- pr-agents-state:v1 {oops -->"), null);
});
test("a state that does not fit a check run throws", () => {
  assert.throws(() => encodeState("x".repeat(60_001)));
  assert.throws(() => encodeState("<".repeat(20_000)));
});
test("stripMarkers removes our markers and keeps other text", () => {
  assert.equal(stripMarkers(`a${encodeState(tricky)}b`), "ab");
  assert.equal(stripMarkers("a<!--pr-agents-severity: {}-->b"), "ab");
  assert.equal(stripMarkers("a <!-- note --> b"), "a <!-- note --> b");
  assert.equal(stripMarkers("a<!-- PR-Agents-state:v1 {}"), "a");
  assert.equal(stripMarkers("a<!-- pr<!-- pr-agents-x -->-agents-state:v1 {} -->b").includes("<!-- pr-agents-"), false);
});
test("carryState of a marker from before the approving review gives no seen and no review", () => {
  const old = { v: 1, record: null, diffs: {}, commentId: null };
  for (const state of [carryState(old, null), carryState("broken", null)]) {
    assert.deepEqual([state.seen, state.review], [[], null]);
  }
});
