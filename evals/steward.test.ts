import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStewardCases } from "./steward.ts";

test("the Steward cases load and are valid", () => {
  const cases = loadStewardCases();
  assert.equal(cases.length, 4);
  assert.deepEqual(cases.map((c) => c.problems.map((p) => p.kind)), [["check"], ["check"], ["finding"], ["conflict"]]);
  for (const c of cases) {
    assert.ok(c.problems.length >= 1 && c.problems.length <= 10);
    assert.deepEqual(Object.keys(c.expected).sort(), c.problems.map((p) => p.key).sort());
    assert.ok(c.checks.length >= 1);
  }
});

test("loadStewardCases refuses a case without checks", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "steward-cases-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const [first] = JSON.parse(readFileSync(join(import.meta.dirname, "steward-cases.json"), "utf8"));
  const file = join(dir, "cases.json");
  writeFileSync(file, JSON.stringify([{ ...first, checks: [] }]));
  assert.throws(() => loadStewardCases(file));
});
