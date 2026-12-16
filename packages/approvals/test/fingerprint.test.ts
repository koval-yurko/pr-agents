import assert from "node:assert/strict";
import { test } from "node:test";
import { fingerprint } from "../src/fingerprint.ts";

const file = (patch: string | null, path = "a.ts", sha = "s1", previous: string | null = null) => ({ path, previous, status: "modified", patch, sha });

test("the same patch at other line numbers gives the same value", () => {
  const a = fingerprint([file("@@ -1,3 +1,4 @@ fn\n x\n+y"), file(null, "b.png")]);
  const b = fingerprint([file(null, "b.png"), file("@@ -10,3 +12,4 @@ fn\n x\n+y")]);
  assert.equal(a, b);
});

test("a changed line, a changed blob or another path gives another value", () => {
  const a = fingerprint([file("@@ -1,3 +1,4 @@\n x\n+y")]);
  assert.notEqual(a, fingerprint([file("@@ -1,3 +1,4 @@\n x\n+z")]));
  assert.notEqual(a, fingerprint([file("@@ -1,3 +1,4 @@\n x\n+y", "b.ts")]));
  assert.notEqual(fingerprint([file(null)]), fingerprint([file(null, "a.ts", "s2")]));
});

test("a rename from another old path gives another value", () => {
  const rename = (previous: string) => fingerprint([{ ...file(null, "y.ts", "s1", previous), status: "renamed" }]);
  assert.notEqual(rename("x.ts"), rename("z.ts"));
});
