import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readArtifact, writeArtifact } from "../../core/src/artifacts.ts";
import { encodeFindingMarker, reviewInputSchema, type CheckFinding, type ReviewState } from "../../core/src/findings.ts";
import type { GitHub, Thread } from "../../core/src/github.ts";
import { renderComment } from "../../core/src/review-render.ts";
import { publishReview, type ReviewGitHub } from "../../core/src/review-publish.ts";
import { reviewContext, sampleContext, sampleFinding, sampleReview } from "../../core/test/samples.ts";
import { collectReview } from "../src/collect.ts";

const SLUG = "pr-agents-reviewer";
const marker = (id: string, closed?: "fixed" | "withdrawn") =>
  encodeFindingMarker({ id, severity: "important", category: "logic", run: "r1", ...(closed ? { closed } : {}) });
const ID1 = "a".repeat(12);
const ID2 = "b".repeat(12);

const thread = (over: Partial<Thread> = {}): Thread => ({
  threadId: "T1", commentId: 10, path: "src/a.ts", line: 5, isResolved: false, resolvedBy: null,
  body: `**Null deref**\n\nThe value can be null.\n\n${marker(ID1)}`, reactions: [], replies: [], ...over,
});
const state = (findings: CheckFinding[] = []): ReviewState => ({
  v: 1, reviewed: { sha: "s", baseRef: "main", fingerprint: "f" }, incomplete: 0, openImportant: [], findings,
});
const finding = (id: string): CheckFinding => ({
  id, run: "r0", severity: "nit", category: "api", path: "b.ts", line: 2, title: "T", detail: "D", status: "open",
});

type Comment = { githubId: string; login: string; isBot: boolean; path: string; line: number; commitId: string; body: string };
function fakeGh(over: { threads?: Thread[]; state?: unknown; merged?: boolean; protected?: boolean; perms?: Record<string, string>; comments?: Comment[] } = {}) {
  const asked: string[] = [];
  const commentCalls: number[] = [];
  const gh = {
    pr: async () => ({ merged: over.merged ?? false }),
    readState: async () => over.state ?? null,
    reviewThreads: async () => over.threads ?? [],
    reviewComments: async (n: number) => (commentCalls.push(n), over.comments ?? []),
    permission: async (login: string) => (asked.push(login), over.perms?.[login] ?? "none"),
    defaultBranchProtected: async () => over.protected ?? true,
    changedPaths: async () => [],
    defaultBranchPaths: async () => ["CLAUDE.md"],
    defaultBranchFile: async () => "rules",
  } as unknown as GitHub;
  return { gh, asked, commentCalls };
}
const run = (gh: GitHub) => collectReview(sampleContext(), gh, SLUG);

test("the status of a thread comes from GitHub and the marker", async () => {
  const body = (closed?: "fixed" | "withdrawn") => `**T**\n\n${marker(ID1, closed)}`;
  const status = async (t: Partial<Thread>) => (await run(fakeGh({ threads: [thread(t)] }).gh)).known[0]!.status;
  assert.equal(await status({ isResolved: false }), "open");
  assert.equal(await status({ isResolved: false, body: body("fixed") }), "open");
  assert.equal(await status({ isResolved: true, body: body("fixed") }), "fixed");
  assert.equal(await status({ isResolved: true, body: body("withdrawn") }), "withdrawn");
  assert.equal(await status({ isResolved: true }), "resolved_by_person");
});

test("known findings join threads and findings from the state", async () => {
  const noMarker = thread({ threadId: "T2", body: "just a comment" });
  const input = await run(fakeGh({ threads: [thread(), noMarker], state: state([finding(ID2)]) }).gh);
  assert.equal(input.known.length, 2);
  const [inline, plain] = input.known;
  assert.deepEqual(
    { id: inline!.id, inline: inline!.inline, title: inline!.title, body: inline!.body, path: inline!.path, line: inline!.line, run: inline!.run },
    { id: ID1, inline: true, title: "Null deref", body: "**Null deref**\n\nThe value can be null.", path: "src/a.ts", line: 5, run: "r1" },
  );
  assert.deepEqual({ id: plain!.id, inline: plain!.inline, body: plain!.body, status: plain!.status }, { id: ID2, inline: false, body: "D", status: "open" });
});

test("a thread wins over a finding with the same ID in the state", async () => {
  const input = await run(fakeGh({ threads: [thread()], state: state([finding(ID1)]) }).gh);
  assert.equal(input.known.length, 1);
  assert.equal(input.known[0]!.inline, true);
});

test("each person's permission is read once, and a bot has none", async () => {
  const t = thread({
    reactions: [{ githubId: "x1", login: "ann", isBot: false, value: "up" }, { githubId: "x2", login: "dep[bot]", isBot: true, value: "down" }],
    replies: [
      { githubId: "r1", login: "ann", isBot: false, body: "no" },
      { githubId: "r2", login: SLUG, isBot: true, body: "ok" },
      { githubId: "r3", login: "dep[bot]", isBot: true, body: "hi" },
    ],
  });
  const { gh, asked } = fakeGh({ threads: [t], perms: { ann: "write" } });
  const [k] = (await run(gh)).known;
  assert.deepEqual(asked, ["ann"]);
  assert.deepEqual(k!.reactions.map((r) => [r.by.permission, r.value]), [["write", "up"], ["none", "down"]]);
  assert.deepEqual(k!.replies.map((r) => [r.by.permission, r.isReviewer]), [["write", false], ["none", true], ["none", false]]);
  assert.equal(k!.replies[1]!.by.login, SLUG);
});

test("a bot with the slug of another App is not the reviewer", async () => {
  const t = thread({ replies: [{ githubId: "r", login: SLUG, isBot: false, body: "x" }] });
  assert.equal((await run(fakeGh({ threads: [t] }).gh)).known[0]!.replies[0]!.isReviewer, false);
});

test("reviewed is true with a state or a known finding, else false", async () => {
  assert.equal((await run(fakeGh().gh)).reviewed, false);
  assert.equal((await run(fakeGh({ state: state() }).gh)).reviewed, true);
  assert.equal((await run(fakeGh({ threads: [thread()] }).gh)).reviewed, true);
});

test("a wrong state counts as null; merged and rules are filled in", async () => {
  const input = await run(fakeGh({ state: { v: 2 }, merged: true }).gh);
  assert.equal(input.state, null);
  assert.equal(input.reviewed, false);
  assert.equal(input.merged, true);
  assert.deepEqual(input.rules, [{ path: "CLAUDE.md", text: "rules" }]);
});

test("collectReview sets rulesProtected from GitHub", async () => {
  assert.equal((await run(fakeGh().gh)).rulesProtected, true);
  assert.equal((await run(fakeGh({ protected: false }).gh)).rulesProtected, false);
});

test("the input passes its schema, with thread and state-only findings together", async () => {
  const input = await run(fakeGh({ threads: [thread()], state: state([finding(ID2)]) }).gh);
  assert.deepEqual(reviewInputSchema.parse(input), input);
});

test("a deleted user has no permission, and none is asked", async () => {
  const t = thread({ replies: [{ githubId: "r", login: "", isBot: false, body: "x" }] });
  const { gh, asked } = fakeGh({ threads: [t] });
  assert.equal((await run(gh)).known[0]!.replies[0]!.by.permission, "none");
  assert.deepEqual(asked, []);
});

test("the title of a posted comment comes back from collect", async () => {
  const back = async (title: string) =>
    (await run(fakeGh({ threads: [thread({ body: renderComment(sampleFinding({ title }), "r1") })] }).gh)).known[0]!.title;
  for (const title of ["`lastItems` returns one item too many", "a | b", "C:\\x\\"]) {
    assert.equal((await back(title)).replaceAll("\u200b", ""), title);
  }
  assert.equal(await back("`a ** b` is\n\n**wrong**"), "`a \u2217\u2217 b` is \u2217\u2217wrong\u2217\u2217");
  assert.equal(await back(" \n "), "Finding without a title");
});

test("a thread that a person resolves after our own resolve failed counts as resolved by a person", async (t) => {
  t.mock.method(console, "warn", () => {});
  const live = thread();
  const write = async () => {};
  const gh: ReviewGitHub = {
    appSlug: SLUG, reviewThreads: async () => [live], createReview: write, createReviewComment: write, replyToComment: write, checkRun: write, readState: async () => null,
    editReviewComment: async (_id, body) => void (live.body = body), resolveThread: async () => { throw new Error("no token"); },
  };
  const collected = fakeGh({ threads: [live] }).gh;
  const publish = async (verdict: "fixed" | "not_fixed") => {
    const done = await publishReview(reviewContext(await run(collected)), sampleReview({ rechecks: [{ id: ID1, verdict, reason: "r", reply: null }] }), gh);
    assert.equal(done.githubError, undefined);
  };
  const afterPerson = async () => (await run(fakeGh({ threads: [{ ...live, isResolved: true }] }).gh)).known[0]!.status;
  await publish("fixed");
  assert.equal(await afterPerson(), "resolved_by_person");
  // The job died between the 2 calls, so the marker stayed.
  live.body = `**T**\n\n${marker(ID1, "fixed")}`;
  await publish("not_fixed");
  assert.equal(await afterPerson(), "resolved_by_person");
});

test("a long reply is cut, but not in the middle of a character", async () => {
  const t = thread({ replies: [{ githubId: "r", login: "ann", isBot: false, body: `x${"😀".repeat(3000)}` }] });
  for (const permission of ["write", "read"]) {
    const { body } = (await run(fakeGh({ threads: [t], perms: { ann: permission } }).gh)).known[0]!.replies[0]!;
    assert.equal(body, `x${"😀".repeat(1999)}`);
  }
});

test("replies without write access share 1 limit for the PR, and each entry keeps its ID", async () => {
  const replies = (login: string, from: number, count: number, isBot = false) =>
    Array.from({ length: count }, (_, i) => ({ githubId: `r${from + i}`, login, isBot, body: "x".repeat(4000) }));
  const threads = [
    thread({ replies: [...replies("eve", 0, 9), ...replies("ann", 9, 20)] }),
    thread({ body: `**T**\n\n${marker(ID2)}`, replies: [...replies("dep[bot]", 29, 5, true), ...replies("ann", 34, 1), ...replies(SLUG, 35, 1, true)] }),
  ];
  const [a, b] = (await run(fakeGh({ threads, perms: { ann: "write", eve: "read" } }).gh)).known;
  assert.deepEqual([...a!.replies, ...b!.replies].map((r) => r.githubId), Array.from({ length: 36 }, (_, i) => `r${i}`));
  assert.ok(a!.replies.every((r) => r.body.length === 4000));
  // 50,000 characters: 12 full texts and a half. A writer and the Reviewer do not count.
  assert.deepEqual(b!.replies.map((r) => r.body.length), [4000, 4000, 4000, 2000, 0, 4000, 4000]);
});

test("the comments that strangers can write keep context.json under its limit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "collect-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The longest text of GitHub, with the character that needs the most bytes in JSON, and 100 comments and 100 reactions in each thread.
  const login = "l".repeat(39);
  const full = (n: number) => thread({
    threadId: `T${n}`, path: "p".repeat(200), body: renderComment(sampleFinding({ id: n.toString(16).padStart(12, "0"), title: "t".repeat(120), explanation: "ж".repeat(2000), fix: "ж".repeat(2000), reasoning: "ж".repeat(2000) }), "r".repeat(36)),
    replies: Array.from({ length: 99 }, (_, i) => ({ githubId: `PRRC_kwDOQ${String(n * 100 + i).padStart(22, "0")}`, login, isBot: false, body: "\u0001".repeat(65_536) })),
    reactions: Array.from({ length: 100 }, (_, i) => ({ githubId: `REA_lATOQ${String(n * 100 + i).padStart(35, "0")}`, login, isBot: false, value: "down" as const })),
  });
  // 2 full pages of threads.
  const { gh } = fakeGh({ threads: Array.from({ length: 80 }, (_, n) => full(n)) });
  const context = reviewContext();
  context.pr.body = "ж".repeat(65_536);
  writeArtifact(dir, "context", { ...context, input: await collectReview(context, { ...gh, defaultBranchFile: async () => "r".repeat(100 * 1024) } as GitHub, SLUG) });
  t.diagnostic(`${statSync(join(dir, "context.json")).size} bytes`);
  assert.equal(reviewInputSchema.parse(readArtifact(dir, "context").input).known.length, 80);
});

const comment = (githubId: string, login: string, over: Partial<Comment> = {}): Comment =>
  ({ githubId, login, isBot: false, path: "a.ts", line: 4, commitId: "c0", body: `text ${githubId}`, ...over });

test("collect at close keeps only the review comments of writers", async () => {
  const { gh, commentCalls } = fakeGh({
    threads: [thread({ replies: [{ githubId: "C4", login: "wes", isBot: false, body: "reply" }] })],
    perms: { wes: "write", rita: "read" },
    comments: [comment("C1", "wes", { body: "x".repeat(2000) }), comment("C2", "bot", { isBot: true }), comment("C3", "rita"), comment("C4", "wes")],
  });
  const input = await collectReview(sampleContext({ trigger: "pr_closed" }), gh, SLUG);
  assert.deepEqual(commentCalls, [7]);
  assert.equal(input.comments.length, 1);
  assert.equal(input.comments[0]!.githubId, "C1");
  assert.equal(input.comments[0]!.commitId, "c0");
  assert.deepEqual(input.comments[0]!.by, { login: "wes", isBot: false, permission: "write" });
  assert.ok(input.comments[0]!.body.length <= 1000);
});

test("collect of a push reads no review comments", async () => {
  const { gh, commentCalls } = fakeGh({ comments: [comment("C1", "wes")], perms: { wes: "write" } });
  const input = await collectReview(sampleContext({ trigger: "pr_pushed" }), gh, SLUG);
  assert.equal(commentCalls.length, 0);
  assert.deepEqual(input.comments, []);
});

test("collect at close keeps the first 30 review comments of writers", async () => {
  const comments = Array.from({ length: 31 }, (_, i) => comment(`C${i}`, "wes"));
  const { gh } = fakeGh({ perms: { wes: "write" }, comments });
  const input = await collectReview(sampleContext({ trigger: "pr_closed" }), gh, SLUG);
  assert.equal(input.comments.length, 30);
  assert.equal(input.comments.at(-1)!.githubId, "C29");
});
