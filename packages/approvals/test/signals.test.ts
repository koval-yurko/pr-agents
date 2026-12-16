import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleContext } from "../../core/test/samples.ts";
import { approvalsHandlers } from "../src/handler.ts";
import { revertedPrs } from "../src/signals.ts";

const sha = (c: string) => c.repeat(40);
const map = (m: Record<string, number>) => async (s: string) => m[s] ?? null;
const input = (over: Partial<Parameters<typeof revertedPrs>[0]>) => ({ body: "", commitMessages: [], repo: "o/r", mergedShasToPr: map({}), ...over });

test("the body of the GitHub Revert button gives the PR", async () => {
  assert.deepEqual(await revertedPrs(input({ body: "Reverts o/r#12\n\nmore text" })), [12]);
  assert.deepEqual(await revertedPrs(input({ body: "Reverts O/R#12" })), [12]);
});

test("the body counts only at the start, for this repo, with a whole number", async () => {
  for (const body of ["See Reverts o/r#12", "Reverts other/r#12", "Reverts o/r#12x", "Reverts o/r#"]) assert.deepEqual(await revertedPrs(input({ body })), [], body);
});

test("a reverted commit gives its merged PR, and a commit without one gives nothing", async () => {
  const out = await revertedPrs(input({
    commitMessages: [`Revert "x"\n\nThis reverts commit ${sha("a")}.`, `This reverts commit ${sha("b")}.`, `see: This reverts commit ${sha("c")}`],
    mergedShasToPr: map({ [sha("a")]: 5, [sha("c")]: 9 }),
  }));
  assert.deepEqual(out, [5]);
});

test("the same PR from the body and a commit is listed once", async () => {
  const out = await revertedPrs(input({ body: "Reverts o/r#5", commitMessages: [`This reverts commit ${sha("a")}.`], mergedShasToPr: map({ [sha("a")]: 5 }) }));
  assert.deepEqual(out, [5]);
});

test("at most 20 reverted commits are looked up", async () => {
  const looked: string[] = [];
  const commitMessages = Array.from({ length: 30 }, (_, k) => `This reverts commit ${k.toString(16).padStart(40, "0")}.`);
  await revertedPrs(input({ body: "Reverts o/r#5", commitMessages, mergedShasToPr: async (s) => (looked.push(s), null) }));
  assert.equal(looked.length, 20);
});

const collect = approvalsHandlers["approvals:pr_closed"]!.collect!;
const tools = (log: unknown[], ok = true) => ({ store: { markReverted: async (...a: unknown[]) => (log.push(a), ok) } }) as any;
const gh = (merged: boolean) => ({
  pr: async () => ({ merged, body: "Reverts o/r#6", number: 7, headSha: sha("h") }), prCommitMessages: async (n: number) => (n === 7 ? [`This reverts commit ${sha("a")}.`] : [`This reverts commit ${sha("z")}.`]),
  mergedPrForSha: async (s: string) => (s === sha("a") ? 5 : null),
}) as any;
const context = sampleContext({ agent: "approvals", trigger: "pr_closed", pr: { ...sampleContext().pr, body: "Reverts o/r#6" } });

test("a merged PR marks the reverted PRs and gives no work", async () => {
  const log: unknown[] = [];
  assert.equal(await collect(context, gh(true), tools(log)), null);
  assert.deepEqual(log, [["o/r", 6], ["o/r", 5]]);
});

test("a PR closed without a merge makes no store call", async () => {
  const log: unknown[] = [];
  assert.equal(await collect(context, gh(false), tools(log)), null);
  assert.deepEqual(log, []);
});

test("a store that does not save does not fail the job", async () => {
  const log: unknown[] = [];
  assert.equal(await collect(context, gh(true), tools(log, false)), null);
  assert.deepEqual(log, [["o/r", 6], ["o/r", 5]]);
});
