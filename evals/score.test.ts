import assert from "node:assert/strict";
import { test } from "node:test";
import type { EvalCase, CaseResult } from "./replay.ts";
import { gate, scoreCase, totals, type CaseScore } from "./score.ts";

const bug = (path: string, line: number) => ({ path, line, description: "d" });
const planted = (id: string, bugs: EvalCase["bugs"]): EvalCase => ({ id, branch: "b", title: "t", base: "x", head: "y", bugs, repo: "r", pr: null, notBugs: null });
const result = (findings: [string, number][], status: CaseResult["status"] = "complete"): CaseResult => ({
  id: "x", status, error: null, findings: findings.map(([path, line]) => ({ path, line, severity: "nit", title: "t" })),
  costUsd: 0.5, traceId: "t", usage: { costUsd: 0.5, estimated: false, sessions: [] }, context: null,
});
const score = (id: string, found: number, falsePositives = 0, status: CaseScore["status"] = "complete"): CaseScore =>
  ({ id, status, expected: 7, found, matched: found, falsePositives, costUsd: 0 });

test("a planted case counts each other finding as a false positive", () => {
  const s = scoreCase(planted("a", [bug("a.js", 10)]), result([["a.js", 12], ["b.js", 1]]));
  assert.equal(s.found, 1);
  assert.equal(s.falsePositives, 1);
});

test("a real case counts only the notBugs as false positives", () => {
  const c = { ...planted("r", []), notBugs: [{ path: "a.js", line: 5 }] };
  assert.equal(scoreCase(c, result([["a.js", 6], ["c.js", 9]])).falsePositives, 1);
});

test("totals are sums, not averages", () => {
  const a = scoreCase(planted("a", [bug("a", 1), bug("a", 20), bug("a", 40)]), result([["a", 1], ["a", 20], ["a", 40]]));
  const b = scoreCase(planted("b", [bug("b", 1)]), result([]));
  assert.equal(totals([a, b]).recall, 0.75);
});

test("no master row passes with a note", () => {
  const g = gate([score("a", 7)], null);
  assert.equal(g.pass, true);
  assert.match(g.reason, /no master run/);
});

test("1 missed known bug fails", () => {
  const g = gate([score("a", 6)], [score("a", 7)]);
  assert.equal(g.pass, false);
  assert.deepEqual(g.worse, ["a"]);
});

test("precision lower by 0.1 passes, by more fails", () => {
  const master = [score("a", 7)];
  assert.equal(gate([score("a", 7, 1)], master).pass, false); // 7/8 = 0.875
  assert.equal(gate([{ ...score("a", 9, 1) }], [{ ...score("a", 9) }]).pass, true); // 0.9
});

test("only common cases count", () => {
  const g = gate([score("a", 7), score("new", 0)], [score("a", 7)]);
  assert.equal(g.pass, true);
  assert.match(g.reason, /new/);
});

test("an error case never passes", () => {
  const g = gate([score("a", 7, 0), score("b", 0, 0, "error")], [score("a", 1), score("b", 1)]);
  assert.equal(g.pass, false);
  assert.deepEqual(g.worse, ["b"]);
});

test("all cases error", () => {
  const g = gate([score("a", 0, 0, "error")], [score("a", 7)]);
  assert.equal(g.pass, false);
  assert.equal(g.reason, "the replay has errors");
});
