import assert from "node:assert/strict";
import { test } from "node:test";
import type { FailingCheck } from "../../core/src/checks.ts";
import { AUTHOR } from "../../core/src/steward.ts";
import { sampleAttempt } from "../../core/test/samples.ts";
import { findReverts, findRewritten, findStillFailing, type PrCommit } from "../src/signals.ts";

const OURS = "c".repeat(40);
const OTHER = "e".repeat(40);
const NOW = new Date("2026-12-15T12:00:00Z");
const commit = (message: string, over: Partial<PrCommit> = {}): PrCommit => ({ sha: "1", message, authorEmail: "ann@example.com", date: "2026-12-15T11:00:00Z", ...over });
const failing = (key: string): FailingCheck => ({ key, name: "n", title: "", summary: "", url: "", workflow: null, jobIds: [], passedBefore: false });
const found = { repo: "o/r", pr: 7, commit_sha: OURS };

test("a git revert of a Steward commit is found, also of a merge and with other text around it", () => {
  for (const message of [
    `Revert "fix: x"\n\nThis reverts commit ${OURS}.`,
    `Revert "Merge"\n\nThis reverts commit ${OURS}, reversing\nchanges made to ${OTHER}.`,
    `chore: undo 2 things\n\nThis reverts commit ${OTHER}.\nThis reverts commit ${OURS}.\n\nIt broke the build.`,
  ]) assert.deepEqual(findReverts([commit(message)], [sampleAttempt()]), [{ ...found, kind: "reverted", at: "2026-12-15T11:00:00Z" }]);
});

test("a revert that names a commit of a person gives nothing", () => {
  assert.deepEqual(findReverts([commit(`This reverts commit ${OTHER}.`)], [sampleAttempt()]), []);
  // Only a person can revert, and only a commit that reached the branch.
  assert.deepEqual(findReverts([commit(`This reverts commit ${OURS}.`, { authorEmail: AUTHOR.email })], [sampleAttempt()]), []);
  assert.deepEqual(findReverts([commit(`This reverts commit ${OURS}.`)], [sampleAttempt({ result: "dropped" })]), []);
});

test("2 reverts of 1 commit give 1 signal with the first time", () => {
  const twice = [commit(`This reverts commit ${OURS}.`), commit(`This reverts commit ${OURS}.`, { date: "2026-12-15T11:30:00Z" })];
  assert.deepEqual(findReverts(twice, [sampleAttempt()]).map((s) => s.at), ["2026-12-15T11:00:00Z"]);
});

test("the same check on the commit that we pushed still fails", () => {
  const signal = { ...found, kind: "still_failing", at: NOW.toISOString() };
  assert.deepEqual(findStillFailing([failing("check:test")], [sampleAttempt()], OURS, NOW), [signal]);
  assert.deepEqual(findStillFailing([failing("check:test")], [sampleAttempt()], OTHER, NOW), []);
  assert.deepEqual(findStillFailing([failing("check:lint")], [sampleAttempt()], OURS, NOW), []);
  // The checks run on the last commit of a push, also for the fixes before it.
  const two = [sampleAttempt(), sampleAttempt({ key: "check:lint", commit_sha: OTHER })];
  assert.deepEqual(findStillFailing([failing("check:test")], two, OTHER, NOW), [signal]);
});

test("a removed line that we added counts, a lone brace does not", () => {
  const ours = (patch: string, path = "a.js") => [{ row: sampleAttempt(), added: [{ path, patch }] }];
  const removed = [{ path: "a.js", patch: "@@ -1,3 +1,2 @@\n keep\n-  return 1;\n-}\n+  return 2;" }];
  assert.deepEqual(findRewritten(removed, ours("@@ -1 +1,2 @@\n+  return 1;\n+}"), NOW), [{ ...found, kind: "rewritten", at: NOW.toISOString() }]);
  assert.deepEqual(findRewritten(removed, ours("@@ -1 +1 @@\n+}"), NOW), []);
  assert.deepEqual(findRewritten(removed, ours("@@ -1 +1 @@\n+  return 1;", "b.js"), NOW), []);
  // A line that we did not add ourselves.
  assert.deepEqual(findRewritten(removed, ours("@@ -1 +1 @@\n   return 1;\n-  return 1;"), NOW), []);
});
