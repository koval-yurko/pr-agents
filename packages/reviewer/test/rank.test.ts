import assert from "node:assert/strict";
import { test } from "node:test";
import { CapReached } from "../../core/src/opencode.ts";
import { Stop } from "../src/ask.ts";
import { sharedPrompt } from "../src/prompt.ts";
import { rank } from "../src/rank.ts";
import type { Verified } from "../src/verify.ts";
import { fakeRunner, sampleCandidate, sampleFile, sampleShared } from "./samples.ts";

const verified = (over: Partial<Verified> = {}): Verified => ({ ...sampleCandidate(), reasoning: "R", returnOf: null, ...over });
const many = (count: number, over: Partial<Verified> = {}) => Array.from({ length: count }, (_, i) => verified({ line: i + 1, ...over }));
const withRules = (mode?: "incremental") => sampleShared({ mode, input: { rules: [{ path: "REVIEW.md", text: "Skip src/gen." }] } });
const answer = (over: object = {}) => ({ summary: "S", drop: [], nitLimit: null, ...over });

test("rank applies the nit limit of the model answer, else 5", async () => {
  const nits = many(8, { severity: "nit" });
  for (const [nitLimit, posted] of [[null, 5], [2, 2], [0, 0], [30, 8], [31, 5], [-1, 5], ["many", 5]] as const) {
    const { oc, asks } = fakeRunner(() => answer({ nitLimit }));
    const s = withRules();
    const result = await rank(oc, s, nits);
    assert.deepEqual(result, { posted: nits.slice(0, posted), notPosted: { nit: 8 - posted, pre_existing: 0 }, summary: "S", notes: [], matched: [] });
    assert.equal(asks.length, 1);
    assert.equal(asks[0]!.name, "rank");
    assert.deepEqual(asks[0]!.model, s.context.config.models["reviewer.rank"]);
    assert.ok(asks[0]!.prompt.startsWith(sharedPrompt(s)));
  }
});

test("an incremental review posts only important findings", async () => {
  const { oc, asks } = fakeRunner(() => answer());
  const s = { ...withRules("incremental"), files: [sampleFile("src/a.ts", { changed: new Set([12]) })] };
  const important = verified({ line: 10 });
  const result = await rank(oc, s, [...many(2, { severity: "nit" }), verified({ severity: "pre_existing" }), important]);
  assert.deepEqual(result, { posted: [important], notPosted: { nit: 2, pre_existing: 1 }, summary: "S", notes: [], matched: [] });
  assert.equal(asks.length, 1);
});

test("rank drops what REVIEW.md excludes and adds a note with the number", async () => {
  const drop = (...indexes: number[]) => fakeRunner(() => answer({ drop: indexes.map((index) => ({ index, reason: "skipped path" })) })).oc;
  const all = many(3, { severity: "nit" });
  // 0 comes 2 times; 9 and -1 do not exist.
  const one = await rank(drop(0, 0, 9, -1), withRules(), all);
  assert.deepEqual(one.posted, all.slice(1));
  assert.deepEqual(one.notPosted, { nit: 0, pre_existing: 0 });
  assert.deepEqual(one.notes, ["1 finding was not posted, because REVIEW.md excludes it."]);
  assert.deepEqual((await rank(drop(0, 2), withRules(), all)).notes, ["2 findings were not posted, because REVIEW.md excludes them."]);
  assert.deepEqual((await rank(drop(9), withRules(), all)).notes, []);
});

test("the index in drop is the index that the prompt shows", async () => {
  const [nit, important] = [verified({ severity: "nit", title: "small" }), verified({ title: "big" })];
  const { oc, asks } = fakeRunner(() => answer({ drop: [{ index: 0, reason: "x" }] }));
  const { posted } = await rank(oc, withRules(), [nit, important]);
  assert.match(asks[0]!.prompt, /\{"index":0,[^\n]*"title":"big"/);
  assert.deepEqual(posted, [nit]);
});

test("without a REVIEW.md the model can drop nothing and set no limit", async () => {
  const { oc } = fakeRunner(() => answer({ drop: [{ index: 0, reason: "the PR says so" }], nitLimit: 0 }));
  const s = sampleShared({ input: { rules: [{ path: "CLAUDE.md", text: "Use tabs." }] } });
  const all = many(2, { severity: "nit" });
  assert.deepEqual(await rank(oc, s, all), { posted: all, notPosted: { nit: 0, pre_existing: 0 }, summary: "S", notes: [], matched: [] });
});

test("when rank fails, the defaults apply and a note says so", async () => {
  const nits = many(8, { severity: "nit" });
  for (const [error, sessions] of [[new Error("broken"), 2], ["no JSON", 2], [new CapReached(3), 1], [new Stop("time"), 1]] as const) {
    const { oc, asks } = fakeRunner(() => error);
    assert.deepEqual(await rank(oc, withRules(), nits), {
      posted: nits.slice(0, 5), notPosted: { nit: 3, pre_existing: 0 }, summary: "", notes: ["The limits of REVIEW.md were not applied."], matched: [],
    });
    assert.equal(asks.length, sessions);
  }
  // Without a REVIEW.md there are no limits that the note can be about.
  assert.deepEqual((await rank(fakeRunner(() => new Error("broken")).oc, sampleShared(), nits)).notes, []);
});

test("an unprotected branch ignores drop and nitLimit and adds the note", async () => {
  const nits = many(8, { severity: "nit" });
  const { oc, asks } = fakeRunner(() => answer({ drop: [{ index: 0, reason: "x", rule: "abcdef12" }], nitLimit: 0 }));
  const s = sampleShared({ input: { rules: [{ path: "REVIEW.md", text: "No nits." }], rulesProtected: false } });
  assert.deepEqual(await rank(oc, s, nits), {
    posted: nits.slice(0, 5), notPosted: { nit: 3, pre_existing: 0 }, summary: "S",
    notes: ["REVIEW.md rules that skip findings or limit nits were not applied, because the default branch is not protected."], matched: [],
  });
  assert.equal(asks.length, 1);
});

test("without findings rank starts no session", async () => {
  const { oc, asks } = fakeRunner(() => answer());
  assert.deepEqual(await rank(oc, withRules(), []), { posted: [], notPosted: { nit: 0, pre_existing: 0 }, summary: "", notes: [], matched: [] });
  assert.equal(asks.length, 0);
});

test("the order is important, nit, pre_existing, then path and line, at most 30", async () => {
  const { oc } = fakeRunner(() => answer());
  const [old, nit, b, a10, a9] = [
    verified({ severity: "pre_existing", path: "src/0.ts" }), verified({ severity: "nit" }),
    verified({ path: "src/b.ts", line: 1 }), verified({ line: 10 }), verified({ line: 9 }),
  ];
  assert.deepEqual((await rank(oc, withRules(), [old, nit, b, a10, a9])).posted, [a9, a10, b, nit, old]);

  const result = await rank(oc, withRules(), [...many(6, { severity: "pre_existing" }), ...many(7, { severity: "nit" }), ...many(22)]);
  assert.equal(result.posted.length, 30);
  assert.deepEqual(result.notPosted, { nit: 2, pre_existing: 3 });
});

test("a drop with a learned rule ID is a match, other IDs are ignored, and an unprotected branch gives none", async () => {
  const text = "## Learned rules\n- Skip src/gen. <!-- pr-agents-rule:abcdef12 -->";
  const shared = (rulesProtected: boolean) => sampleShared({ input: { rules: [{ path: "REVIEW.md", text }], rulesProtected } });
  const run = (rule: string, rulesProtected = true) =>
    rank(fakeRunner(() => answer({ drop: [{ index: 0, reason: "r", rule }] })).oc, shared(rulesProtected), many(1));
  assert.deepEqual((await run("abcdef12")).matched, ["abcdef12"]);
  assert.deepEqual((await run("00000000")).matched, []);
  assert.deepEqual((await run("abcdef12", false)).matched, []);
});
