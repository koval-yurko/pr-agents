import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCondition } from "../src/condition.ts";
import { type Locals, lookup } from "../src/locals.ts";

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
