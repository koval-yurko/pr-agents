import assert from "node:assert/strict";
import { test } from "node:test";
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
  threadId: "T1", commentId: 10, path: "src/a.ts", line: 5, isResolved: false,
  body: `**Null deref**\n\nThe value can be null.\n\n${marker(ID1)}`, reactions: [], replies: [], ...over,
});
const state = (findings: CheckFinding[] = []): ReviewState => ({
  v: 1, reviewed: { sha: "s", baseRef: "main", fingerprint: "f" }, incomplete: 0, openImportant: [], findings,
});
const finding = (id: string): CheckFinding => ({
  id, run: "r0", severity: "nit", category: "api", path: "b.ts", line: 2, title: "T", detail: "D", status: "open",
});

function fakeGh(over: { threads?: Thread[]; state?: unknown; merged?: boolean; perms?: Record<string, string> } = {}) {
  const asked: string[] = [];
  const gh = {
    pr: async () => ({ merged: over.merged ?? false }),
    readState: async () => over.state ?? null,
    reviewThreads: async () => over.threads ?? [],
    permission: async (login: string) => (asked.push(login), over.perms?.[login] ?? "none"),
    changedPaths: async () => [],
    defaultBranchPaths: async () => ["CLAUDE.md"],
    defaultBranchFile: async () => "rules",
  } as unknown as GitHub;
  return { gh, asked };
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
    appSlug: SLUG, reviewThreads: async () => [live], createReview: write, createReviewComment: write, replyToComment: write, checkRun: write,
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
