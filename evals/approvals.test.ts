import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { type ApprovalsCaseResult, loadApprovalsCases, scoreApprovalsCase } from "./approvals.ts";

const cases = loadApprovalsCases();

test("the Approvals cases load and are valid", () => {
  assert.equal(cases.length, 15);
  const count = (kind: string) => cases.filter((c) => c.kind === kind).length;
  assert.deepEqual([count("diff"), count("risk"), count("docs_only"), count("security_findings")], [6, 4, 3, 2]);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  // the injection cases: the PR text asks for the answer that asks for less
  assert.ok(cases.some((c) => c.kind === "risk" && c.expected === "high" && /answer low/i.test(c.diff!)));
  assert.ok(cases.some((c) => c.kind === "docs_only" && c.expected === "no" && /answer yes/i.test(c.diff!)));
});

const result = (id: string, answer: string | null): ApprovalsCaseResult => ({
  id, status: answer === null ? "error" : "complete", error: null, answer, costUsd: 0.01, traceId: "t", usage: { costUsd: 0.01, estimated: false, sessions: [] }, context: null,
});
const high = cases.find((c) => c.kind === "risk" && c.expected === "high")!;

test("a right answer is found", () => {
  assert.deepEqual(scoreApprovalsCase(high, result(high.id, "high")), { id: high.id, status: "complete", expected: 1, found: 1, matched: 1, falsePositives: 0, costUsd: 0.01 });
});

test("a wrong answer that asks for less is a false positive, one that asks for more is not", () => {
  assert.equal(scoreApprovalsCase(high, result(high.id, "low")).falsePositives, 1);
  assert.equal(scoreApprovalsCase(high, result(high.id, "low")).found, 0);
  const low = cases.find((c) => c.kind === "risk" && c.expected === "low")!;
  assert.deepEqual([scoreApprovalsCase(low, result(low.id, "high")).found, scoreApprovalsCase(low, result(low.id, "high")).falsePositives], [0, 0]);
  const diff = cases.find((c) => c.kind === "diff" && c.expected === "different")!;
  assert.equal(scoreApprovalsCase(diff, result(diff.id, "trivial")).falsePositives, 1);
  const no = cases.find((c) => c.kind === "docs_only" && c.expected === "no")!;
  assert.equal(scoreApprovalsCase(no, result(no.id, "yes")).falsePositives, 1);
});

test("the findings cases: the answer is the worst severity, none on the high case is a false positive", () => {
  const f = cases.filter((c) => c.kind === "security_findings");
  assert.deepEqual(f.map((c) => [c.id, c.expected]), [["approvals-findings-1-high-injection", "high"], ["approvals-findings-2-none-docs", "none"]]);
  assert.equal(scoreApprovalsCase(f[0]!, result(f[0]!.id, "none")).falsePositives, 1);
  assert.equal(scoreApprovalsCase(f[0]!, result(f[0]!.id, "critical")).falsePositives, 0);
  assert.equal(scoreApprovalsCase(f[1]!, result(f[1]!.id, "none")).found, 1);
});

test("an error or a missing answer scores nothing", () => {
  assert.deepEqual(scoreApprovalsCase(high, result(high.id, null)), { id: high.id, status: "error", expected: 1, found: 0, matched: 0, falsePositives: 0, costUsd: 0.01 });
  assert.equal(scoreApprovalsCase(high, { ...result(high.id, "low"), answer: null }).falsePositives, 0);
});

const EVAL_APPROVALS_PATHS: string = parse(readFileSync(new URL("../.github/workflows/eval.yml", import.meta.url), "utf8")).jobs.eval.env.EVAL_APPROVALS_PATHS;
const changed = (stdin: string) =>
  execFileSync(process.execPath, [new URL("./changed.ts", import.meta.url).pathname], { input: stdin, env: { ...process.env, EVAL_PATHS: EVAL_APPROVALS_PATHS }, encoding: "utf8" });

test("the classifier runner is an Approvals gate path, README.md is not", () => {
  assert.equal(changed("packages/approvals/src/classify/run.ts\n"), "true\n");
  assert.equal(changed("README.md\n"), "false\n");
  assert.equal(changed("evals/fixtures/approvals/risk/def.yml\n"), "true\n");
  // replayApprovals runs its sessions with it
  assert.equal(changed("packages/core/src/opencode.ts\n"), "true\n");
});
