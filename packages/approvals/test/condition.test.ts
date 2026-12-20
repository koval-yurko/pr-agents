import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCall, parseCondition } from "../src/condition.ts";
import { type Locals, lookup } from "../src/locals.ts";
import { callKey } from "../src/classify/def.ts";
import { DEFS, LOOKUP } from "./samples.ts";

test("parses", () => {
  assert.deepEqual(parseCondition("pr/files_changed <= 20"), { fact: "pr/files_changed", quant: null, cmp: "<=", value: 20 });
  assert.deepEqual(parseCondition("ALL pr/authors = bot:dependabot"), { fact: "pr/authors", quant: "ALL", cmp: "=", value: ["bot:dependabot"] });
  assert.deepEqual(parseCondition("ANY pr/authors = ['ann', 'bob']"), { fact: "pr/authors", quant: "ANY", cmp: "=", value: ["ann", "bob"] });
  assert.equal(parseCondition(true), true);
  assert.equal(parseCondition("false"), false);
  assert.deepEqual(parseCondition("pr/base = 'main'"), { fact: "pr/base", quant: null, cmp: "=", value: ["main"] });
  assert.deepEqual(parseCondition("pr/approved_by != empty"), { fact: "pr/approved_by", quant: null, cmp: "!=", value: "empty" });
  assert.deepEqual(parseCondition("reviewer/code_review = pass"), { fact: "reviewer/code_review", quant: null, cmp: "=", value: "pass" });
  assert.deepEqual(parseCondition("reviewer/diff <= same_intent", true) as object, { fact: "reviewer/diff", quant: null, cmp: "<=", value: "same_intent" });
});

test("joins and parentheses", () => {
  const c = parseCondition("(pr/files_changed < 3 OR pr/diff_lines < 9) AND settings/repo_visibility = public");
  assert.deepEqual(c, {
    join: "AND",
    items: [
      { join: "OR", items: [{ fact: "pr/files_changed", quant: null, cmp: "<", value: 3 }, { fact: "pr/diff_lines", quant: null, cmp: "<", value: 9 }] },
      { fact: "settings/repo_visibility", quant: null, cmp: "=", value: "public" },
    ],
  });
  assert.throws(() => parseCondition("pr/files_changed = 1 AND pr/files_added = 2 OR pr/files_removed = 3"), /parentheses/);
  assert.throws(() => parseCondition(`${"(".repeat(9)}pr/files_changed = 1${")".repeat(9)}`), /8 levels/);
  assert.ok(parseCondition(`${"(".repeat(8)}pr/files_changed = 1${")".repeat(8)}`));
  assert.throws(() => parseCondition(`pr/files_changed = ${"1".repeat(4100)}`), /4,096/);
});

test("refuses", () => {
  assert.throws(() => parseCondition("pr/authors = bots"), /ANY or ALL/);
  assert.throws(() => parseCondition("reviewer/diff <= same_intent"), /reuse/);
  assert.throws(() => parseCondition("repo/risk = high"), /not available yet/);
  assert.throws(() => parseCondition("pr/nope = 1"), /unknown fact/);
  assert.throws(() => parseCondition("ANY pr/files_changed = 1"), /ANY or ALL/);
  assert.throws(() => parseCondition("pr/files_changed = high"), /number/);
  assert.throws(() => parseCondition("pr/authors < 3"), /ANY or ALL|operator/);
  assert.throws(() => parseCondition("ANY pr/authors = ann"), /single quotes/);
  assert.throws(() => parseCondition("ANY pr/authors = [nobody, 'ann']"), /nobody/);
  assert.ok(parseCondition("ANY pr/authors = nobody"));
  assert.throws(() => parseCondition("pr/files_changed = 'x"), /quote/);
  assert.throws(() => parseCondition("pr/files_changed = 1 junk"), /junk|unexpected/i);
});

test("locals in a condition: a number, a people list, branch patterns, a whole condition", () => {
  const scope: Locals = {};
  const put = (name: string, value: unknown) => (scope[name] = { value, scope });
  put("n", 3);
  put("team", ["ann", "bot:steward", "humans"]);
  put("branches", ["main", "release/*"]);
  put("small", "pr/files_changed < @n");
  const local = lookup(scope);
  assert.deepEqual(parseCondition("pr/files_changed > @n", false, local), { fact: "pr/files_changed", quant: null, cmp: ">", value: 3 });
  assert.deepEqual(parseCondition("ANY pr/authors = @team", false, local), { fact: "pr/authors", quant: "ANY", cmp: "=", value: ["ann", "bot:steward", "humans"] });
  assert.deepEqual(parseCondition("pr/base = @branches", false, local), { fact: "pr/base", quant: null, cmp: "=", value: ["main", "release/*"] });
  assert.deepEqual(parseCondition("@small OR pr/diff_lines < 9", false, local), parseCondition("pr/files_changed < 3 OR pr/diff_lines < 9"));
  assert.throws(() => parseCondition("pr/files_changed > @team", false, local), /needs a number/);
  assert.throws(() => parseCondition("pr/files_changed > @n"), /unknown local "n"/);
});

test("repo/ facts with inputs and outputs", () => {
  const c = parseCondition("repo/risk(rigor=thorough).level >= medium", false, undefined, LOOKUP);
  assert.deepEqual((c as any).call, { kind: "repo", name: "risk", inputs: { rigor: "thorough" }, output: "level" });
  assert.deepEqual(parseCondition("repo/risk >= medium", false, undefined, LOOKUP), { fact: "repo/risk", quant: null, cmp: ">=", value: "medium", call: { kind: "repo", name: "risk", inputs: { rigor: "quick" }, output: "level" } });
  assert.deepEqual((parseCondition("repo/two(n=4).b < 3", false, undefined, LOOKUP) as any).call, { kind: "repo", name: "two", inputs: { n: 4 }, output: "b" });
  assert.deepEqual(parseCondition("repo/none = error", false, undefined, LOOKUP), { fact: "repo/none", quant: null, cmp: "=", value: "error", call: { kind: "repo", name: "none", inputs: {}, output: null } });
  assert.throws(() => parseCondition("repo/risk.level > high", false, undefined, LOOKUP), /cannot be true/);
  assert.throws(() => parseCondition("repo/two.b < 0", false, undefined, LOOKUP), /cannot be true/);
  assert.throws(() => parseCondition("repo/two.b = 11", false, undefined, LOOKUP), /0 to 10/);
  assert.throws(() => parseCondition("repo/two.a > x", false, undefined, LOOKUP), /only = and !=/);
  assert.throws(() => parseCondition("repo/risk.level = huge", false, undefined, LOOKUP), /huge/);
  assert.throws(() => parseCondition("repo/risk != error", false, undefined, LOOKUP), /only =/);
  assert.throws(() => parseCondition("repo/two = a", false, undefined, LOOKUP), /needs an output/);
  assert.throws(() => parseCondition("repo/none = x", false, undefined, LOOKUP), /no outputs/);
  assert.throws(() => parseCondition("repo/risk.nope = low", false, undefined, LOOKUP), /unknown output/);
  assert.throws(() => parseCondition("repo/risk.severity = high", false, undefined, LOOKUP), /`repo\/risk.severity` needs the tool findings/);
  assert.throws(() => parseCondition("repo/risk = error", true, undefined, LOOKUP), /reuse/);
  assert.throws(() => parseCondition("repo/x = a", false, undefined, LOOKUP), /unknown classifier "repo\/x"/);
  assert.throws(() => parseCondition("ANY repo/risk = low", false, undefined, LOOKUP), /ANY or ALL/);
});

test("classifier inputs: words, numbers, locals, never a fact", () => {
  const scope: Locals = {};
  scope.r = { value: "thorough", scope };
  scope.k = { value: 3, scope };
  const local = lookup(scope);
  assert.deepEqual((parseCondition("repo/risk(rigor=@r) = low", false, local, LOOKUP) as any).call.inputs, { rigor: "thorough" });
  assert.deepEqual((parseCondition("repo/two( n = @k ).a = x", false, local, LOOKUP) as any).call.inputs, { n: 3 });
  assert.throws(() => parseCondition("repo/risk(depth=1) = low", false, undefined, LOOKUP), /unknown input "depth"/);
  assert.throws(() => parseCondition("repo/risk(rigor=deep) = low", false, undefined, LOOKUP), /deep/);
  assert.throws(() => parseCondition("repo/risk(rigor=pr/base) = low", false, undefined, LOOKUP), /pr\/base/);
  assert.throws(() => parseCondition("repo/two(n=9).a = x", false, undefined, LOOKUP), /1 to 5/);
  assert.throws(() => parseCondition("repo/two(n=1, n=2).a = x", false, undefined, LOOKUP), /twice/);
});

test("callKey sorts inputs and fills defaults", () => {
  assert.equal(callKey({ kind: "repo", name: "two", inputs: {}, output: "a" }, DEFS.two), `repo/two(n=2)#${DEFS.two.hash}`);
  assert.equal(callKey({ kind: "repo", name: "none", inputs: {}, output: null }, DEFS.none), `repo/none()#${DEFS.none.hash}`);
});

test("= error checks the output name, and a bare name with several outputs may read error", () => {
  assert.throws(() => parseCondition("repo/risk.nope = error", false, undefined, LOOKUP), /unknown output "nope"/);
  assert.deepEqual((parseCondition("repo/two = incomplete", false, undefined, LOOKUP) as any).call, { kind: "repo", name: "two", inputs: { n: 2 }, output: null });
  assert.deepEqual((parseCondition("repo/two.a = error", false, undefined, LOOKUP) as any).call.output, "a");
});

test("a local stands for a whole classifier call", () => {
  const scope: Locals = {};
  const put = (name: string, value: unknown) => (scope[name] = { value, scope });
  put("risk", "repo/risk(rigor=thorough)");
  put("r", "thorough");
  put("risk2", "repo/risk(rigor=@r)");
  put("cond", "repo/risk = low");
  const local = lookup(scope);
  const written = parseCondition("repo/risk(rigor=thorough).level >= medium", false, undefined, LOOKUP);
  assert.deepEqual(parseCondition("@risk.level >= medium", false, local, LOOKUP), written);
  assert.deepEqual(parseCondition("@risk >= medium", false, local, LOOKUP), written);
  assert.deepEqual(parseCondition("@risk2 >= medium", false, local, LOOKUP), written);
  assert.deepEqual(parseCondition("@cond", false, local, LOOKUP), parseCondition("repo/risk = low", false, undefined, LOOKUP));
  assert.throws(() => parseCondition("@risk.severity <= low", false, local, LOOKUP), /`repo\/risk.severity` needs the tool findings/);
  assert.throws(() => parseCondition("@cond.level = low", false, local, LOOKUP), /not a classifier call/);
  assert.deepEqual(parseCall("@risk", LOOKUP, local), { kind: "repo", name: "risk", inputs: { rigor: "thorough" }, output: null });
});

test("a classifier name over 64 characters is refused clearly", () => {
  assert.throws(() => parseCondition(`repo/${"a".repeat(65)} = x`, false, undefined, LOOKUP), /at most 64 characters/);
});

test("repo/scan.severity is ordered with all 6 operators; a bare repo/scan is refused", () => {
  for (const cmp of ["=", "!=", "<", "<=", ">", ">="]) {
    assert.deepEqual(parseCondition(`repo/scan.severity ${cmp} medium`, false, undefined, LOOKUP), {
      fact: "repo/scan", quant: null, cmp, value: "medium", call: { kind: "repo", name: "scan", inputs: {}, output: "severity" },
    });
  }
  assert.ok(parseCondition("repo/scan.severity >= high", false, undefined, LOOKUP));
  assert.throws(() => parseCondition("repo/scan.severity = huge", false, undefined, LOOKUP), /huge/);
  assert.throws(() => parseCondition("repo/scan = low", false, undefined, LOOKUP), /`repo\/scan` has no output: read .severity, = error or = incomplete/);
  assert.ok(parseCondition("repo/scan = error", false, undefined, LOOKUP));
});
