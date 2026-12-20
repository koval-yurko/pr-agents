import assert from "node:assert/strict";
import { test } from "node:test";
import { type Finding, findingId, worst } from "../src/findings.ts";

const f = (severity: Finding["severity"], open = true): Finding => ({ id: "f-0", severity, file: null, line: null, title: "t", text: null, open, closedBy: null, threadId: null, resolvedBy: null });

test("findingId is f- and 8 hex, stable for the same classifier, file and title", () => {
  assert.match(findingId("repo/risk", "src/a.ts", "SQL injection"), /^f-[0-9a-f]{8}$/);
  assert.equal(findingId("repo/risk", "src/a.ts", "x"), findingId("repo/risk", "src/a.ts", "x"));
  assert.notEqual(findingId("repo/risk", "src/a.ts", "x"), findingId("repo/risk", null, "x"));
});

test("worst reads only open findings", () => {
  assert.equal(worst([]), "none");
  assert.equal(worst([f("low"), f("high"), f("critical", false)]), "high");
  assert.equal(worst([f("high", false)]), "none");
});
