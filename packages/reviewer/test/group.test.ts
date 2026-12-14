import assert from "node:assert/strict";
import { test } from "node:test";
import { Stop } from "../src/ask.ts";
import { group as groupWithIds } from "../src/group.ts";
import { sharedPrompt } from "../src/prompt.ts";
import { fakeRunner, sampleCandidate as candidate, sampleKnown as known, sampleShared } from "./samples.ts";

const [open, withdrawn, person, fixed] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"];
/** Without an ID for the candidates, only the answer of the session matches. */
const group = (oc: Parameters<typeof groupWithIds>[0], s: Parameters<typeof groupWithIds>[1], candidates: Parameters<typeof groupWithIds>[2], id = "000000000000") =>
  groupWithIds(oc, s, candidates, () => id);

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
  const { oc, asks } = fakeRunner(() => ({ groups: [{ candidates: [0, 1], known: open }, { candidates: [2], known: null }] }));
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

test("an unknown ID of a known finding is a wrong answer, so the session runs again", async () => {
  const s = sampleShared({ input: { known: [known({ id: open }), known({ id: fixed, path: "src/z.ts" })] } });
  for (const wrong of ["nothing", fixed]) {
    const { oc, asks } = fakeRunner((_, nth) => ({ groups: [{ candidates: [0], known: nth === 1 ? wrong : open }] }));
    assert.deepEqual(await group(oc, s, [candidate()]), { groups: [], stillOpen: [open] });
    assert.equal(asks.length, 2);
  }
});

test("a candidate without a match gets the near known finding with the same ID that is not fixed", async () => {
  const run = (answer: object[], list: ReturnType<typeof known>[], found = [candidate({ line: 11 })], id = open) =>
    group(fakeRunner(() => ({ groups: answer })).oc, sampleShared({ input: { known: list } }), found, id);
  const none = { groups: [], stillOpen: [] };
  const posted = (returnOf: string | null = null) => ({ groups: [{ candidate: candidate({ line: 11 }), returnOf }], stillOpen: [] });
  // The answer says null, or it leaves the candidate out.
  for (const answer of [[{ candidates: [0], known: null }], []]) {
    assert.deepEqual(await run(answer, [known({ id: open, line: 14 })]), { groups: [], stillOpen: [open] });
    assert.deepEqual(await run(answer, [known({ id: `${open}-2`, line: 8 })]), { groups: [], stillOpen: [`${open}-2`] });
    assert.deepEqual(await run(answer, [known({ id: open, status: "withdrawn" })]), none);
    assert.deepEqual(await run(answer, [known({ id: open, status: "resolved_by_person" })]), none);
    // The same line of code at another place is another bug.
    assert.deepEqual(await run(answer, [known({ id: open, line: 15 })]), posted());
    assert.deepEqual(await run(answer, [known({ id: withdrawn })]), posted());
    assert.deepEqual(await run(answer, [known({ id: open, status: "fixed" })]), posted());
  }
  // The nearest one wins.
  assert.deepEqual((await run([], [known({ id: open, line: 13 }), known({ id: `${open}-2`, line: 12 })])).stillOpen, [`${open}-2`]);
  // In a group of 2 files, only the candidate in the file of the known finding is dropped.
  const b = candidate({ path: "src/b.ts" });
  assert.deepEqual(await run([{ candidates: [0, 1], known: null }], [known({ id: open })], [candidate(), b]), { groups: [{ candidate: b, returnOf: null }], stillOpen: [open] });
});

test("a near known finding that is not fixed wins over a match with its fixed one", async () => {
  const run = (id: string, ...list: ReturnType<typeof known>[]) => group(
    fakeRunner(() => ({ groups: [{ candidates: [0], known: fixed }] })).oc, sampleShared({ input: { known: [known({ id: fixed, status: "fixed" }), ...list] } }), [candidate()], id);
  const back = { groups: [{ candidate: candidate(), returnOf: fixed }], stillOpen: [] };
  // Also when the candidate has another category and so another ID.
  for (const id of [fixed, withdrawn]) {
    assert.deepEqual(await run(id, known({ id: `${fixed}-2`, line: 13 })), { groups: [], stillOpen: [`${fixed}-2`] });
    assert.deepEqual(await run(id, known({ id: `${fixed}-2`, line: 15 })), back);
    assert.deepEqual(await run(id, known({ id: `${fixed}-2`, status: "fixed" })), back);
  }
});

test("a second bug on the line of a known finding stays, when another group of the answer has this known finding", async () => {
  const [a, b] = [candidate({ title: "a" }), candidate({ title: "b" })];
  const s = sampleShared({ input: { known: [known({ id: open })] } });
  const groups = [{ candidates: [0], known: null }, { candidates: [1], known: open }];
  for (const answer of [groups, [...groups].reverse()]) {
    assert.deepEqual(await group(fakeRunner(() => ({ groups: answer })).oc, s, [a, b], open), { groups: [{ candidate: a, returnOf: null }], stillOpen: [open] });
  }
  // A group without a candidate does not have the known finding.
  const empty = fakeRunner(() => ({ groups: [{ candidates: [0], known: null }, { candidates: [], known: open }] }));
  assert.deepEqual(await group(empty.oc, s, [a], open), { groups: [], stillOpen: [open] });
});

test("without known findings each value of known is null, so the session does not run again", async () => {
  // The fallback would join these 2 candidates.
  const [a, b] = [candidate({ title: "a" }), candidate({ line: 12, title: "b" })];
  for (const value of ["none", "", 0, undefined]) {
    const { oc, asks } = fakeRunner(() => ({ groups: [{ candidates: [0], known: value }, { candidates: [1], known: value }] }));
    assert.deepEqual((await group(oc, sampleShared(), [a, b])).groups.map((g) => g.candidate.title), ["a", "b"]);
    assert.equal(asks.length, 1);
  }
});
