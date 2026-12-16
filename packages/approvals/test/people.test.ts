import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTHOR } from "../../core/src/steward.ts";
import { account, addPush, inList, prAuthors, UNKNOWN, ZERO_SHA, type PushRecord } from "../src/people.ts";

const rec = (head: string, pushers: string[], gap = false): PushRecord => ({ head, pushers, gap });

test("account", () => {
  assert.equal(account("Octocat"), "octocat");
  assert.equal(account("pr-agents-steward[bot]"), "bot:steward");
  assert.equal(account("pr-agents-reviewer[bot]"), "bot:reviewer");
  assert.equal(account("pr-agents-approvals[bot]"), "bot:approvals");
  assert.equal(account("Dependabot[bot]"), "bot:dependabot");
});

test("addPush", () => {
  assert.deepEqual(addPush(null, { before: ZERO_SHA, after: "a", by: "dependabot[bot]" }), rec("a", ["bot:dependabot"]));
  assert.deepEqual(addPush(rec("a", ["bot:dependabot"]), { before: "a", after: "b", by: "ann" }), rec("b", ["bot:dependabot", "ann"]));
  assert.equal(addPush(rec("a", []), { before: "x", after: "b", by: "ann" }).gap, true);
  assert.equal(addPush(null, { before: "a", after: "b", by: "ann" }).gap, true);
  assert.equal(addPush(rec("a", ["ann"], true), { before: "a", after: "b", by: "ann" }).gap, true);
  // A late `opened` after a push keeps the pushers and marks a gap, so it cannot wipe a person.
  assert.deepEqual(addPush(rec("b", ["bot:dependabot", "ann"]), { before: ZERO_SHA, after: "a", by: "dependabot[bot]" }), rec("a", ["bot:dependabot", "ann"], true));
});

const base = { openedBy: "ann", commits: [], record: rec("h", []), headSha: "h" };

test("prAuthors", () => {
  const dep = { authorLogin: "dependabot[bot]", committerLogin: "web-flow", authorEmail: "x@y" };
  const a = prAuthors({ ...base, openedBy: "bot:dependabot", commits: [dep], record: rec("h", ["ann"]) });
  assert.deepEqual(a.sort(), ["ann", "bot:dependabot"]);
  const steward = { authorLogin: null, committerLogin: null, authorEmail: AUTHOR.email };
  assert.deepEqual(prAuthors({ ...base, openedBy: "bot:steward", commits: [steward], record: rec("h", ["bot:steward"]) }), ["bot:steward"]);
  assert.ok(prAuthors({ ...base, record: rec("old", []) }).includes(UNKNOWN));
  assert.ok(prAuthors({ ...base, record: null }).includes(UNKNOWN));
  assert.ok(prAuthors({ ...base, record: rec("h", [], true) }).includes(UNKNOWN));
  assert.ok(!prAuthors(base).includes(UNKNOWN));
});

const ctx = { authors: ["ann"], openedBy: "ann", canWrite: (a: string) => a !== "eve", forSeat: false };

test("inList", () => {
  assert.equal(inList("unknown", ["humans"], ctx), true);
  assert.equal(inList("unknown", ["everyone"], ctx), true);
  assert.equal(inList("unknown", ["bot:dependabot"], ctx), false);
  assert.equal(inList("unknown", ["humans"], { ...ctx, forSeat: true }), false);
  assert.equal(inList("ann", ["humans", "!pr/authors"], ctx), false);
  assert.equal(inList("bob", ["humans", "!pr/authors"], ctx), true);
  assert.equal(inList("eve", ["humans"], ctx), false);
  assert.equal(inList("bot:dependabot", ["bots"], ctx), true);
  assert.equal(inList("bot:dependabot", ["bot:dependabot"], ctx), true);
  assert.equal(inList("bot:dependabot", ["bots"], { ...ctx, forSeat: true }), false);
  assert.equal(inList("bot:dependabot", ["everyone"], { ...ctx, forSeat: true }), false);
  assert.equal(inList("ann", ["pr/opened_by"], ctx), true);
  assert.equal(inList("ann", ["nobody"], ctx), false);
  assert.equal(inList("eve", ["eve"], { ...ctx, forSeat: true }), false);
  assert.equal(inList("eve", ["pr/opened_by"], { ...ctx, openedBy: "eve", forSeat: true }), false);
  assert.equal(inList(account("Octocat"), ["octocat"], ctx), true);
  assert.equal(inList("octocat", ["Octocat"], ctx), true);
  assert.equal(inList("octocat", ["humans", "!Octocat"], ctx), false);
  assert.equal(inList("bot:dependabot", ["bot:Dependabot"], ctx), true);
});
