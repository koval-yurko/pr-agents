import assert from "node:assert/strict";
import { test } from "node:test";
import { selectRules } from "../src/nested.ts";
import type { Nested, Rule } from "../src/policy.ts";

const r = (purpose: string, nested: Nested = "overwrite"): Rule => ({ purpose, paths: ["**"], if: true, mode: "enforce", verdict: {}, override: [], advisory: [], nested, run: "sequential" });
const a = (name: string, nested?: Nested) => ({ rule: r(name, nested), applies: true });
const no = (name: string, nested?: Nested) => ({ rule: r(name, nested), applies: false });
const names = (rules: Rule[]) => rules.map((x) => x.purpose);

test("the deepest file with an applying rule decides, inherit rules above still count", () => {
  assert.deepEqual(names(selectRules([[a("root", "overwrite"), a("rootInherit", "inherit")], [a("web", "overwrite")]])), ["web", "rootInherit"]);
});
test("a level with no applying rule does not decide", () => {
  assert.deepEqual(names(selectRules([[a("root")], [no("web")]])), ["root"]);
});
test("bypass skips the levels below and the overwrite rules of its own level", () => {
  assert.deepEqual(names(selectRules([[a("acct", "inherit")], [a("root"), a("rootBypass", "bypass"), a("rootInherit", "inherit")], [a("web")]])), ["rootBypass", "rootInherit", "acct"]);
});
test("an inherit rule that does not apply does not count", () => {
  assert.deepEqual(names(selectRules([[no("rootInherit", "inherit")], [a("web")]])), ["web"]);
});
test("nothing applies", () => assert.deepEqual(selectRules([[no("root")]]), []));
