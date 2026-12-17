import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AgentResult, readArtifact, writeArtifact } from "../src/artifacts.ts";
import { sampleContext, sampleResult } from "./samples.ts";

const dir = () => mkdtempSync(join(tmpdir(), "artifact-"));
const readRaw = (value: unknown) => {
  const d = dir();
  writeFileSync(join(d, "result.json"), typeof value === "string" ? value : JSON.stringify(value));
  return () => readArtifact(d, "result");
};

test("context and result survive a write and a read", () => {
  const d = dir();
  writeArtifact(d, "context", sampleContext());
  writeArtifact(d, "result", sampleResult());
  assert.deepEqual(readArtifact(d, "context"), sampleContext());
  assert.deepEqual(readArtifact(d, "result"), sampleResult());
});

const bad: [string, unknown][] = [
  ["another schema version", { ...sampleResult(), schema: 2 }],
  ["a negative cost", { ...sampleResult(), usage: { costUsd: -1, estimated: false, sessions: [] } }],
  ["a cost that is null (NaN in JSON)", { ...sampleResult(), usage: { costUsd: null, estimated: false, sessions: [] } }],
  ["more than 20 actions", { ...sampleResult(), actions: Array(21).fill({ type: "comment", body: "x" }) }],
  ["an unknown action", { ...sampleResult(), actions: [{ type: "approve" }] }],
  ["broken JSON", "{"],
  ["a file over 5 MB", JSON.stringify({ ...sampleResult(), state: "x".repeat(5_000_001) })],
];
for (const [name, value] of bad) test(`rejects ${name}`, () => assert.throws(readRaw(value)));

test("rejects a missing file", () => assert.throws(() => readArtifact(dir(), "result")));

test("does not write an invalid value", () => {
  assert.throws(() => writeArtifact(dir(), "result", { schema: 1 } as AgentResult));
});

test("the context accepts attempt 2 and refuses attempt 3", () => {
  const d = dir();
  writeArtifact(d, "context", { ...sampleContext(), attempt: 2 });
  assert.equal(readArtifact(d, "context").attempt, 2);
  assert.throws(() => writeArtifact(dir(), "context", { ...sampleContext(), attempt: 3 } as never));
});
