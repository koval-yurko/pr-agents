import assert from "node:assert/strict";
import { test } from "node:test";
import type { HumanThread } from "../../core/src/github.ts";
import { commentProblems } from "../src/comments.ts";

type C = HumanThread["comments"][number];
const c = (id: number, login = "ann", over: Partial<C> = {}): C => ({ id, login, isBot: false, body: `text ${id}`, ...over });
const t = (id: string, comments: C[], over: Partial<HumanThread> = {}): HumanThread => ({
  threadId: id, isResolved: false, outdated: false, path: "a.ts", line: 4, hunk: "@@ -1 +1 @@", comments, ...over,
});
const writers = (...logins: string[]) => async (l: string) => logins.includes(l);
const ids = async (threads: HumanThread[], w = writers("ann", "bob")) => (await commentProblems(threads, w)).map((p) => p.key);

test("a thread of a writer is a comment problem", async () => {
  const [p] = await commentProblems([t("T1", [c(5), c(6, "bob")])], writers("ann", "bob"));
  assert.deepEqual(p, {
    kind: "comment", key: "comment:5", label: "review comment in a.ts:4", threadId: "T1", commentId: 5, newestId: 6, path: "a.ts", line: 4,
    outdated: false, hunk: "@@ -1 +1 @@", comments: [{ id: 5, author: "ann", body: "text 5" }, { id: 6, author: "bob", body: "text 6" }],
  });
});

test("the Steward's own reply is left out and is not the newest comment", async () => {
  const [p] = await commentProblems([t("T1", [c(5), c(9, "steward[bot]", { isBot: true })])], writers("ann"));
  assert.equal(p!.newestId, 5);
  assert.deepEqual(p!.comments.map((x) => x.id), [5]);
});

test("an outdated thread keeps its flag, line and hunk", async () => {
  const [p] = await commentProblems([t("T1", [c(5)], { outdated: true, line: 12 })], writers("ann"));
  assert.deepEqual([p!.outdated, p!.line, p!.hunk], [true, 12, "@@ -1 +1 @@"]);
});

test("a thread whose first comment is from a person without write access is not work, also with a reply of a writer", async () => {
  assert.deepEqual(await ids([t("T1", [c(5, "eve"), c(6, "ann")])]), []);
  // Their later comment is left out of a thread of a writer.
  const [p] = await commentProblems([t("T1", [c(5), c(6, "eve")])], writers("ann"));
  assert.deepEqual(p!.comments.map((x) => x.id), [5]);
});

test("a thread of an App and a resolved thread are not work", async () => {
  assert.deepEqual(await ids([t("T1", [c(5, "app[bot]", { isBot: true }), c(6)]), t("T2", [c(7)], { isResolved: true })]), []);
});

test("canWrite is asked once for each login", async () => {
  const asked: string[] = [];
  await commentProblems([t("T1", [c(5), c(6, "bob")]), t("T2", [c(7), c(8, "bob")])], async (l) => (asked.push(l), true));
  assert.deepEqual(asked.sort(), ["ann", "bob"]);
});

test("the threads come oldest first, and texts are cut", async () => {
  const out = await commentProblems([t("T2", [c(9, "ann", { body: "x".repeat(20_000) })]), t("T1", [c(3)], { path: "p".repeat(500) })], writers("ann"));
  assert.deepEqual(out.map((p) => p.commentId), [3, 9]);
  assert.ok(out[0]!.label.length <= 200);
  assert.ok(out[1]!.comments[0]!.body.length <= 10_000);
});
