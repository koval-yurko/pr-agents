import assert from "node:assert/strict";
import { test } from "node:test";
import { matchGlob, matchPaths } from "../src/glob.ts";

const rows: [string, string, boolean][] = [
  [".github/workflows/ci.yml", "**", true],
  [".pr-agents/approvals.yml", "**/.pr-agents/**", true],
  ["src/a/b.ts", "src/*", false],
  ["src/a.ts", "src/*", true],
  ["src/.env", "src/*", true],
  ["src/a.ts", "src/{a,b}.ts", true],
  ["src/c.ts", "src/{a,b}.ts", false],
  ["src/a.ts", "src/{a,{b,c}}.ts", true],
  ["app/[id]/x", "app/[[]id]/**", true],
  ["a1", "a[0-9]", true],
  ["ab", "a[!a]", true],
  ["a/", "a?", false],
  ["ab", "a?", true],
  ["dir", "dir/**", true],
  ["dir/x/y", "dir/**", true],
  ["dirx", "dir/**", false],
  ["a/b/c.md", "**/*.md", true],
  ["c.md", "**/*.md", true],
  ["a+b", "a+b", true],
  ["a{b", "a{b", true],
];
for (const [path, pattern, want] of rows) test(`matchGlob ${path} ~ ${pattern}`, () => assert.equal(matchGlob(path, pattern), want));

test("matchPaths", () => {
  assert.equal(matchPaths("docs/a.md", ["**", "!docs/**"]), false);
  assert.equal(matchPaths("src/a.md", ["**", "!docs/**"]), true);
  assert.equal(matchPaths("src/a.md", ["!docs/**"]), false);
});
