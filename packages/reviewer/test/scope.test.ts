import assert from "node:assert/strict";
import { test } from "node:test";
import type { DiffFile } from "../src/diff.ts";
import { selectFiles } from "../src/scope.ts";

const file = (path: string, patch = "x", binary = false): DiffFile => ({ path, patch, binary, lines: new Set(), changed: null });

test("selectFiles ignores generated files and names the files over the limit", () => {
  const files = [
    file("src/a.ts", "aaaa"), file("src/b.ts", "b".repeat(50)), file("src/c.ts", "cc"),
    file("package-lock.json"), file("yarn.lock"), file("app.min.js"), file("app.js.map"), file("x.snap"),
    file("img.png", "", true), file("dist/x.js"), file("pkg/build/y.js"), file("vendor/z.go"),
    file("node_modules/q/i.js"), file("src/generated/g.ts"),
  ];
  const out = selectFiles(files, 10);
  assert.deepEqual(out.files.map((f) => f.path), ["src/c.ts", "src/a.ts"]);
  assert.deepEqual(out.leftOut, ["src/b.ts"]);
  assert.equal(out.ignored, 11);
});

test("a folder name only counts as a folder, and the limit counts UTF-8 bytes", () => {
  const out = selectFiles([file("src/dist.ts"), file("ж.ts", "жжж")], 5);
  assert.deepEqual(out.files.map((f) => f.path), ["src/dist.ts"]);
  assert.deepEqual(out.leftOut, ["ж.ts"]);
  assert.equal(out.ignored, 0);
});

test("the default limit is 200 KB", () => {
  const out = selectFiles([file("a.ts", "a".repeat(200 * 1024)), file("b.ts", "b")]);
  assert.deepEqual(out.files.map((f) => f.path), ["b.ts"]);
  assert.deepEqual(out.leftOut, ["a.ts"]);
});
