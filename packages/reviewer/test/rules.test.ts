import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { alwaysChecks, readRules, rulePaths } from "../src/rules.ts";

test("rulePaths takes the root and the parent folders of changed files only", () => {
  const existing = ["CLAUDE.md", "a/AGENTS.md", "a/b/REVIEW.md", "z/CLAUDE.md"];
  assert.deepEqual(rulePaths(["a/b/c.ts"], existing), ["CLAUDE.md", "a/AGENTS.md", "a/b/REVIEW.md"]);
});

test("rulePaths puts root files first, then by depth", () => {
  assert.deepEqual(rulePaths(["a/b/c.ts"], ["a/b/CLAUDE.md", "a/CLAUDE.md", "REVIEW.md"]), ["REVIEW.md", "a/CLAUDE.md", "a/b/CLAUDE.md"]);
});

test("REVIEW.md in test, example, generated and vendor folders is ignored", () => {
  for (const folder of ["test", "tests", "__tests__", "example", "examples", "generated", "vendor", "node_modules"]) {
    assert.deepEqual(rulePaths([`${folder}/x/c.ts`], [`${folder}/REVIEW.md`, `${folder}/x/REVIEW.md`, `${folder}/CLAUDE.md`]), [`${folder}/CLAUDE.md`]);
  }
});

function fakeGh(files: Record<string, string>, changed: string[]) {
  return {
    changedPaths: async () => changed,
    defaultBranchPaths: async () => Object.keys(files),
    defaultBranchFile: async (p: string) => files[p] ?? null,
  };
}

test("rules stop at 100 KB, and the rest is named", async () => {
  const big = "x".repeat(100 * 1024);
  const out = await readRules(fakeGh({ "CLAUDE.md": big, "a/AGENTS.md": "y", "a/CLAUDE.md": big }, ["a/b.ts"]), 1);
  assert.deepEqual(out.rules.map((r) => r.path), ["CLAUDE.md"]);
  assert.deepEqual(out.rulesLeftOut, ["a/AGENTS.md", "a/CLAUDE.md"]);
});

test("a smaller later file still fits after a file that does not", async () => {
  const out = await readRules(fakeGh({ "CLAUDE.md": "x".repeat(60 * 1024), "a/CLAUDE.md": "x".repeat(60 * 1024), "a/AGENTS.md": "ok" }, ["a/b.ts"]), 1);
  assert.deepEqual(out.rules.map((r) => r.path), ["CLAUDE.md", "a/AGENTS.md"]);
  assert.deepEqual(out.rulesLeftOut, ["a/CLAUDE.md"]);
});

test("reviewMdHash changes with any used REVIEW.md, and is null without one", async () => {
  const hash = async (files: Record<string, string>) => (await readRules(fakeGh(files, ["a/b.ts"]), 1)).reviewMdHash;
  assert.equal(await hash({ "CLAUDE.md": "c" }), null);
  const one = await hash({ "REVIEW.md": "r" });
  assert.match(one!, /^[0-9a-f]{64}$/);
  assert.notEqual(await hash({ "REVIEW.md": "r2" }), one);
  assert.notEqual(await hash({ "REVIEW.md": "r", "a/REVIEW.md": "s" }), one);
  assert.equal(await hash({ "REVIEW.md": "r", "CLAUDE.md": "other" }), one);
  assert.equal(one, createHash("sha256").update("REVIEW.md\0r\0").digest("hex"));
});

test("alwaysChecks reads the list under the heading until the next heading", () => {
  assert.deepEqual(alwaysChecks("## Always check\n- a\n* b\n## Skip\n- c"), ["a", "b"]);
  assert.deepEqual(alwaysChecks("# Rules\n- x"), []);
});
