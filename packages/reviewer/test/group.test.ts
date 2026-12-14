import assert from "node:assert/strict";
import { test } from "node:test";
import { Stop } from "../src/ask.ts";
import { group } from "../src/group.ts";
import { sharedPrompt } from "../src/prompt.ts";
import { fakeRunner, sampleCandidate as candidate, sampleKnown as known, sampleShared } from "./samples.ts";

const [open, withdrawn, person, fixed] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"];

test("the candidate with the highest severity leads, and a forgotten candidate is its own group", async () => {
  const [a, b, c] = [candidate({ severity: "nit", title: "a" }), candidate({ title: "b" }), candidate({ line: 12, title: "c" })];
  // 7 does not exist, and 1 is already in a group.
  const { oc, asks } = fakeRunner(() => ({ groups: [{ candidates: [0, 1, 7], known: null }, { candidates: [1], known: null }] }));
  const s = sampleShared();
  assert.deepEqual(await group(oc, s, [a, b, c]), { groups: [{ candidate: b, returnOf: null }, { candidate: c, returnOf: null }], stillOpen: [] });
  assert.equal(asks[0]!.name, "group");
  assert.deepEqual(asks[0]!.model, s.context.config.models["reviewer.rank"]);
  assert.ok(asks[0]!.prompt.startsWith(sharedPrompt(s)));
});

test("group drops candidates in files outside the diff, without a session when nothing is left", async () => {
  const { oc, asks } = fakeRunner(() => ({ groups: [] }));
  assert.deepEqual(await group(oc, sampleShared(), [candidate({ path: "src/other.ts" })]), { groups: [], stillOpen: [] });
  assert.deepEqual(await group(oc, sampleShared(), []), { groups: [], stillOpen: [] });
  assert.equal(asks.length, 0);
  const inside = candidate();
  assert.deepEqual((await group(oc, sampleShared(), [candidate({ path: "src/other.ts" }), inside])).groups, [{ candidate: inside, returnOf: null }]);
});

test("a match with an open, withdrawn or person-resolved finding is dropped", async () => {
  const { oc } = fakeRunner(() => ({ groups: [open, withdrawn, person].map((id, i) => ({ candidates: [i], known: id })) }));
  const s = sampleShared({ input: { known: [
    known({ id: open }), known({ id: withdrawn, status: "withdrawn" }), known({ id: person, status: "resolved_by_person" }),
  ] } });
  assert.deepEqual(await group(oc, s, [candidate(), candidate(), candidate()]), { groups: [], stillOpen: [open] });
});

test("a match with a fixed finding comes back with returnOf", async () => {
  const { oc } = fakeRunner(() => ({ groups: [{ candidates: [0], known: fixed }] }));
  const c = candidate();
  const s = sampleShared({ input: { known: [known({ id: fixed, status: "fixed" })] } });
  assert.deepEqual(await group(oc, s, [c]), { groups: [{ candidate: c, returnOf: fixed }], stillOpen: [] });
});

test("a match in another file is refused", async () => {
  const { oc, asks } = fakeRunner(() => ({ groups: [{ candidates: [0, 1], known: open }, { candidates: [2], known: "nothing" }] }));
  const [a, b, c] = [candidate(), candidate({ path: "src/b.ts" }), candidate({ title: "c" })];
  const s = sampleShared({ input: { known: [known({ id: open }), known({ id: fixed, path: "src/z.ts", title: "far away" })] } });
  // Only the candidate in the file of the known finding is dropped.
  assert.deepEqual(await group(oc, s, [a, b, c]), { groups: [{ candidate: b, returnOf: null }, { candidate: c, returnOf: null }], stillOpen: [open] });
  assert.doesNotMatch(asks[0]!.prompt, /far away/);
});

test("when the session fails, candidates in the same file within 3 lines join", async () => {
  const at = (line: number, over = {}) => candidate({ line, title: `line ${line}`, ...over });
  const all = [at(16), at(10, { severity: "nit" }), at(13), at(13, { path: "src/b.ts", title: "b" })];
  for (const error of [new Error("broken"), new Stop("cost")]) {
    const { oc } = fakeRunner(() => error);
    const { groups, stillOpen } = await group(oc, sampleShared(), all);
    // 16 is 6 lines from the first line of the group, so it stays alone.
    assert.deepEqual(groups.map((g) => g.candidate.title).sort(), ["b", "line 13", "line 16"]);
    assert.deepEqual(stillOpen, []);
  }
});

test("when the session fails, a known finding in the same file within 3 lines matches", async () => {
  const run = (found: ReturnType<typeof candidate>[], ...list: ReturnType<typeof known>[]) =>
    group(fakeRunner(() => new Error("broken")).oc, sampleShared({ input: { known: list } }), found);
  const c = candidate({ line: 11 });
  const none = { groups: [], stillOpen: [] };
  const posted = { groups: [{ candidate: c, returnOf: null }], stillOpen: [] };

  assert.deepEqual(await run([c], known({ id: open, line: 14 })), { groups: [], stillOpen: [open] });
  assert.deepEqual(await run([c], known({ id: open, line: 8 })), { groups: [], stillOpen: [open] });
  assert.deepEqual(await run([c], known({ id: withdrawn, status: "withdrawn" })), none);
  assert.deepEqual(await run([c], known({ id: person, status: "resolved_by_person" })), none);
  assert.deepEqual(await run([c], known({ id: open, line: 15 })), posted);
  assert.deepEqual(await run([c], known({ id: open, path: "src/b.ts" })), posted);
  assert.deepEqual(await run([c], known({ id: fixed, status: "fixed" })), { groups: [{ candidate: c, returnOf: fixed }], stillOpen: [] });
  // A finding that is not fixed wins, also when the fixed one is nearer.
  assert.deepEqual(await run([c], known({ id: fixed, status: "fixed" }), known({ id: open, line: 13 })), { groups: [], stillOpen: [open] });
  // Each line of the group counts: 13 joins 11 and is 3 lines from 16.
  assert.deepEqual(await run([c, candidate({ line: 13 })], known({ id: open, line: 16 })), { groups: [], stillOpen: [open] });
});
