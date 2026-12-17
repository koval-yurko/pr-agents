// Scores of the offline replay and the gate rule: does a prompt change score worse than the last master run?
import { compare } from "./compare.ts";
import type { CaseResult, EvalCase } from "./replay.ts";

export type CaseScore = { id: string; status: "complete" | "error"; expected: number; found: number; matched: number; falsePositives: number; costUsd: number };
export type Totals = {
  cases: number; expected: number; found: number; matched: number; falsePositives: number;
  recall: number | null; precision: number | null; costUsd: number; status: "complete" | "error";
};

const toBug = (b: { path: string; line: number }) => ({ ...b, description: "" });

export function scoreCase(c: EvalCase, r: CaseResult): CaseScore {
  const base = { id: c.id, status: r.status, expected: c.bugs.length, costUsd: r.costUsd };
  if (r.status === "error") return { ...base, found: 0, matched: 0, falsePositives: 0 };
  const { found, extra } = compare(c.bugs, r.findings);
  // A real case has no planted bugs: only a finding on a known not-bug is wrong.
  const falsePositives = c.notBugs ? compare(c.notBugs.map(toBug), r.findings).found : extra;
  return { ...base, found, matched: found, falsePositives };
}

const sum = (scores: CaseScore[], key: "expected" | "found" | "matched" | "falsePositives" | "costUsd") => scores.reduce((n, s) => n + s[key], 0);
const ratio = (a: number, b: number) => (b === 0 ? null : a / b);

export function totals(scores: CaseScore[]): Totals {
  const [expected, found, matched, falsePositives] = (["expected", "found", "matched", "falsePositives"] as const).map((k) => sum(scores, k)) as [number, number, number, number];
  return {
    cases: scores.length, expected, found, matched, falsePositives,
    recall: ratio(found, expected), precision: ratio(matched, matched + falsePositives), costUsd: sum(scores, "costUsd"),
    status: scores.some((s) => s.status === "error") ? "error" : "complete",
  };
}

export function gate(change: CaseScore[], master: CaseScore[] | null): { pass: boolean; reason: string; worse: string[] } {
  const errors = change.filter((s) => s.status === "error").map((s) => s.id);
  if (errors.length) {
    const all = errors.length === change.length;
    return { pass: false, reason: all ? "the replay has errors" : `the replay has errors in ${errors.join(", ")}`, worse: errors };
  }
  if (!master) return { pass: true, reason: "no master run to compare with", worse: [] };

  const before = new Map(master.map((s) => [s.id, s]));
  const common = change.filter((s) => before.has(s.id));
  const old = common.map((s) => before.get(s.id)!);
  const added = change.filter((s) => !before.has(s.id)).map((s) => s.id);
  const note = added.length ? `; new cases not in master: ${added.join(", ")}` : "";

  const worse = common.filter((s) => s.found < before.get(s.id)!.found || s.falsePositives > before.get(s.id)!.falsePositives).map((s) => s.id);
  const [now, was] = [totals(common), totals(old)];
  if (now.found < was.found) {
    return { pass: false, reason: `found ${now.found} of ${now.expected} known bugs, master found ${was.found} (${worse.join(", ")})${note}`, worse };
  }
  if (now.precision !== null && was.precision !== null && was.precision - now.precision > 0.1 + 1e-9) {
    return { pass: false, reason: `precision ${now.precision.toFixed(2)}, master had ${was.precision.toFixed(2)} (${worse.join(", ")})${note}`, worse };
  }
  return { pass: true, reason: `found ${now.found} of ${now.expected} known bugs, master found ${was.found}${note}`, worse };
}
