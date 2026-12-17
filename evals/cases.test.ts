import assert from "node:assert/strict";
import { test } from "node:test";
import { type EvalCaseRow, realCases } from "./cases.ts";

const row = (o: Partial<EvalCaseRow> = {}): EvalCaseRow => ({
  id: "fc-12345678", failed_case_id: "00000000-0000-0000-0000-000000000001", agent: "reviewer", repo: "o/r", pr: 7,
  base_sha: "b".repeat(40), head_sha: "h".repeat(40), title: "feat: x",
  bugs: [{ path: "a.js", line: 3, description: "d" }], not_bugs: [{ path: "a.js", line: 9 }], created_at: "2026-12-17T00:00:00Z", ...o,
});

test("realCases maps a row", () => {
  assert.deepEqual(realCases([row()]), [{
    id: "fc-12345678", repo: "o/r", pr: 7, branch: "pull/7/head", base: "b".repeat(40), head: "h".repeat(40), title: "feat: x",
    bugs: [{ path: "a.js", line: 3, description: "d" }], notBugs: [{ path: "a.js", line: 9 }],
  }]);
});

test("realCases leaves out Steward rows", () => {
  assert.deepEqual(realCases([row({ agent: "steward" }), row({ id: "fc-2" })]).map((c) => c.id), ["fc-2"]);
});
