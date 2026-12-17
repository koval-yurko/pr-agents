import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleContext } from "../packages/core/test/samples.ts";
import { type EvalRow, runGate } from "./gate.ts";
import type { CaseResult, EvalCase } from "./replay.ts";
import type { CaseScore } from "./score.ts";

const cases: EvalCase[] = ["a", "b"].map((id) => ({
  id, branch: id, title: id, base: "x", head: "y", repo: "o/r", pr: null, notBugs: null,
  bugs: [{ path: `${id}.js`, line: 10, description: "d" }, { path: `${id}.js`, line: 40, description: "d" }],
}));
const result = (id: string, lines: number[], status: CaseResult["status"] = "complete"): CaseResult => ({
  id, status, error: status === "error" ? "boom" : null,
  findings: lines.map((line) => ({ path: `${id}.js`, line, severity: "important", title: "t" })),
  costUsd: 0.1, traceId: "1".repeat(32), usage: { costUsd: 0.1, estimated: false, sessions: [] }, context: sampleContext(),
});
const masterScore = (id: string, found: number): CaseScore => ({ id, status: "complete", expected: 2, found, matched: found, falsePositives: 0, costUsd: 0.1 });

function fakes(master: CaseScore[] | null) {
  const rows: EvalRow[] = [];
  const traces: string[] = [];
  const scores: { name: string; value: number }[] = [];
  const store = { masterResults: async () => master, saveRun: async (row: EvalRow) => { rows.push(row); } };
  const langfuse = {
    ensureDataset: async () => "ds1",
    upsertItems: async () => {},
    sendTrace: async (_c: unknown, _r: unknown, _e: unknown, x?: { itemId: string }) => { traces.push(x!.itemId); return "0123456789abcdef"; },
    sendItemScores: async (s: { name: string; value: number }[]) => { scores.push(...s); },
    runUrl: async (datasetId: string, id: string) => `https://lf.example/project/p1/datasets/${datasetId}/runs/${id}`,
  };
  return { rows, traces, scores, store, langfuse };
}
const base = { event: "pull_request", branch: "feat", commit: "c".repeat(40), cases };

test("a first failure asks for a rerun and writes no row", async () => {
  const f = fakes([masterScore("a", 2), masterScore("b", 2)]);
  const out = await runGate({ ...base, ...f, results: [result("a", [10]), result("b", [10, 40])], rerun: null });
  assert.deepEqual(out.rerun, ["a"]);
  assert.equal(out.exitCode, 0);
  assert.equal(f.rows.length, 0);
  assert.equal(f.traces.length, 0);
});

test("the rerun results replace the first ones before the second decision", async () => {
  const f = fakes([masterScore("a", 2), masterScore("b", 2)]);
  const out = await runGate({ ...base, ...f, results: [result("a", [10]), result("b", [10, 40])], rerun: [result("a", [10, 40])] });
  assert.equal(out.exitCode, 0);
  assert.equal(out.rerun, null);
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0]!.found, 4);
  assert.equal(f.rows[0]!.status, "complete");
  assert.deepEqual(f.traces, ["a", "b"]);
  assert.ok(f.scores.some((s) => s.name === "found" && s.value === 2));
  assert.match(out.summary, new RegExp(`\\[\`${base.commit} pull_request\`\\]\\(https://lf\\.example/project/p1/datasets/ds1/runs/[0-9a-f-]{36}\\)`));
});

test("a push to master writes the row and never fails", async () => {
  const f = fakes([masterScore("a", 2), masterScore("b", 2)]);
  const out = await runGate({ ...base, ...f, event: "push", branch: "master", results: [result("a", []), result("b", [])], rerun: null });
  assert.equal(out.exitCode, 0);
  assert.equal(out.rerun, null);
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0]!.branch, "master");
  assert.match(out.summary, /found 0 of 4 known bugs, master found 4/);
});

test("a push with an error case is not a baseline and fails", async () => {
  const f = fakes([masterScore("a", 2), masterScore("b", 2)]);
  const out = await runGate({ ...base, ...f, event: "push", branch: "master", results: [result("a", [10, 40]), result("b", [], "error")], rerun: null });
  assert.equal(out.exitCode, 1);
  assert.equal(out.rerun, null);
  assert.equal(f.rows[0]!.status, "error");
  assert.match(out.summary, /Not a baseline: the replay has errors in b/);
});

test("the row has status error when a case is error", async () => {
  const f = fakes(null);
  const out = await runGate({ ...base, ...f, results: [result("a", [10], "error"), result("b", [10])], rerun: [result("a", [], "error")] });
  assert.equal(out.exitCode, 1);
  assert.equal(f.rows[0]!.status, "error");
  assert.equal(f.rows[0]!.results.find((s) => s.id === "a")!.status, "error");
});

test("a case missing from the results counts as an error", async () => {
  const f = fakes(null);
  const out = await runGate({ ...base, ...f, results: [result("b", [10])], rerun: [] });
  assert.equal(out.exitCode, 1);
  assert.equal(f.rows[0]!.cases, 2);
  assert.equal(f.rows[0]!.results.find((s) => s.id === "a")!.status, "error");
});

test("empty results or results of no known case fail at once with an error row", async () => {
  for (const results of [[], [result("zzz", [])]]) {
    const f = fakes(null);
    const out = await runGate({ ...base, ...f, event: "push", branch: "master", results, rerun: null });
    assert.equal(out.exitCode, 1);
    assert.equal(out.rerun, null);
    assert.equal(f.rows[0]!.status, "error");
  }
});

test("a new real case that is not in master is only a note", async () => {
  const real: EvalCase = { id: "fc-1", branch: "pull/5/head", title: "t", base: "x", head: "y", repo: "o/r", pr: 5, bugs: [{ path: "fc-1.js", line: 10, description: "d" }], notBugs: [] };
  const f = fakes([masterScore("a", 2), masterScore("b", 2)]);
  const out = await runGate({ ...base, ...f, cases: [...cases, real], results: [result("a", [10, 40]), result("b", [10, 40]), result("fc-1", [])], rerun: null });
  assert.equal(out.exitCode, 0);
  assert.equal(out.rerun, null);
  assert.match(out.summary, /Passed: .*new cases not in master: fc-1/);
  assert.match(out.summary, /- fc-1: not in master/);
});

test("the broken replay message names the cases list", async () => {
  const f = fakes(null);
  const out = await runGate({ ...base, ...f, results: [], rerun: null });
  assert.match(out.summary, /no case of the cases list/);
});
