import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readArtifact } from "../src/artifacts.ts";
import type { PrData } from "../src/github.ts";
import type { Handler } from "../src/handlers.ts";
import { prepare, type PrepareInput } from "../src/jobs/prepare.ts";
import { applySteward, checkConflicts } from "../src/steward-prepare.ts";
import type { Watch } from "../src/steward.ts";

const prData = (over: Partial<PrData> = {}): PrData => ({
  number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "", author: { login: "ann", isBot: false },
  headSha: "h", headRef: "feat", baseSha: "b", baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: [], reviewers: [], ...over,
});
const row = (over: Partial<Watch> = {}): Watch => ({ status: "watching", by_person: false, person_at: "t", person_sha: "a", fix_at: "t", comment_id: null, instruction: null, instruction_id: null, ...over });
const now = new Date("2026-12-14T10:00:00Z");

/** Records each write in the order of the calls. */
function fakes(over: { watch?: Watch | "none" | null; saved?: boolean; prs?: PrData[]; merge?: Record<number, (boolean | null)[]>; permission?: string } = {}) {
  const log: [string, ...unknown[]][] = [];
  const add = (name: string) => async (...args: unknown[]) => void log.push([name, ...args]);
  const asked: number[] = [];
  const gh = {
    pr: async () => over.prs?.[0] ?? prData(),
    permission: async () => (over.permission ?? "write") as any,
    comment: add("comment"), addLabel: add("addLabel"), removeLabel: add("removeLabel"), dispatch: add("dispatch"),
    openPrs: async () => over.prs ?? [],
    mergeable: async (n: number) => { asked.push(n); const answers = over.merge?.[n] ?? [false]; return answers.length > 1 ? answers.shift()! : answers[0]!; },
  };
  const store = {
    watch: async () => (over.watch === undefined ? "none" : over.watch),
    saveWatch: async (...args: unknown[]) => { log.push(["saveWatch", ...args]); return over.saved ?? true; },
  };
  return { log, names: () => log.map((l) => l[0]), asked, gh, store };
}
const apply = (d: Parameters<typeof applySteward>[0], f: ReturnType<typeof fakes>, over: { watch?: Watch | "none" | null; pushSha?: string | null } = {}) =>
  applySteward(d, { repo: "o/r", pr: prData(), watch: over.watch === undefined ? "none" : over.watch, pushSha: over.pushSha ?? null, gh: f.gh as any, store: f.store as any, now });

test("stop is saved before the queue, removes both labels and confirms", async () => {
  const f = fakes();
  assert.equal(await apply({ act: "stop" }, f, { watch: row() }), false);
  assert.deepEqual(f.log, [
    ["saveWatch", "o/r", 7, { status: "stopped" }],
    ["removeLabel", 7, "pr-agents-steward-watching"],
    ["removeLabel", 7, "pr-agents-steward-working"],
    ["comment", 7, "Stopped. I push nothing more to this PR. To start me again, comment `@pr-agents fix`."],
  ]);
});

test("stop without a store says that it is not saved", async () => {
  const f = fakes({ saved: false });
  await apply({ act: "stop" }, f, { watch: null });
  assert.deepEqual(f.names(), ["saveWatch", "removeLabel", "removeLabel", "comment"]);
  assert.equal(f.log[3]![2], "Not saved: the store did not answer. The Steward does not push until it answers. Send `@pr-agents stop` again later.");
});

test("start adds the label before it saves the row", async () => {
  const f = fakes();
  assert.equal(await apply({ act: "run", change: "start" }, f, { pushSha: "s" }), true);
  assert.deepEqual(f.names(), ["addLabel", "saveWatch"]);
  assert.deepEqual(f.log[1]!.slice(1), ["o/r", 7, { status: "watching", person_at: now.toISOString(), person_sha: "s", by_person: false, fix_at: now.toISOString() }, true]);
});

test("start of an old row keeps by_person and fix_at", async () => {
  const f = fakes();
  await apply({ act: "run", change: "start" }, f, { watch: row({ status: "closed", by_person: true }) });
  assert.deepEqual(f.log[1]![3], { status: "watching", person_at: now.toISOString(), person_sha: null });
});

test("restart starts the counts again and marks the person", async () => {
  const f = fakes();
  assert.equal(await apply({ act: "run", change: "restart" }, f, { watch: row({ status: "stopped" }) }), true);
  assert.deepEqual(f.names(), ["addLabel", "saveWatch"]);
  assert.deepEqual(f.log[1]!.slice(3), [{ status: "watching", by_person: true, person_at: now.toISOString(), fix_at: now.toISOString(), instruction: null, instruction_id: null }]);
});

test("restart with an instruction saves it", async () => {
  const f = fakes();
  await apply({ act: "run", change: "restart", instruction: { id: 55, text: "rename it" } }, f, { watch: "none" });
  assert.deepEqual(f.log[1]!.slice(3), [{ status: "watching", by_person: true, person_at: now.toISOString(), fix_at: now.toISOString(), instruction: "rename it", instruction_id: 55 }]);
});

test("a person push saves only its time and commit; none saves nothing", async () => {
  const f = fakes();
  assert.equal(await apply({ act: "run", change: "person_push" }, f, { watch: row(), pushSha: "s" }), true);
  assert.deepEqual(f.log, [["saveWatch", "o/r", 7, { person_at: now.toISOString(), person_sha: "s" }, true]]);
  const g = fakes();
  assert.equal(await apply({ act: "run", change: "none" }, g, { watch: row() }), true);
  assert.deepEqual(g.log, []);
});

test("close keeps a stop", async () => {
  const labels = ["removeLabel", "removeLabel"];
  const watching = fakes();
  assert.equal(await apply({ act: "close" }, watching, { watch: row() }), false);
  assert.deepEqual(watching.names(), [...labels, "saveWatch"]);
  assert.deepEqual(watching.log[2]!.slice(1), ["o/r", 7, { status: "closed" }, true]);
  for (const watch of [row({ status: "stopped" }), "none", null] as const) {
    const f = fakes();
    await apply({ act: "close" }, f, { watch });
    assert.deepEqual(f.names(), labels);
  }
});

test("without a store, an automatic event ends silently and fix gets a reply", async () => {
  const auto = fakes({ saved: false });
  assert.equal(await apply({ act: "run", change: "start" }, auto, { watch: null }), false);
  assert.ok(!auto.names().includes("comment"));
  const cmd = fakes({ saved: false });
  assert.equal(await apply({ act: "run", change: "restart" }, cmd, { watch: null }), false);
  assert.deepEqual(cmd.log.at(-1), ["comment", 7, "The store did not answer, so the Steward did not start. Try again later."]);
  const none = fakes();
  assert.equal(await apply({ act: "run", change: "none" }, none, { watch: null }), false);
});

test("a skip posts its reply only when it has one", async () => {
  const f = fakes();
  assert.equal(await apply({ act: "skip", reason: "x", reply: "Hello." }, f), false);
  await apply({ act: "skip", reason: "x", reply: null }, f);
  assert.deepEqual(f.log, [["comment", 7, "Hello."]]);
});

const push = (over: object = {}) => ({ ref: "refs/heads/main", before: "b0", after: "a1", sender: { login: "ann", type: "User" }, ...over });
const prs = (...nums: number[]) => nums.map((n) => prData({ number: n, headRef: `f${n}`, baseRef: "main" }));
const conflicts = (f: ReturnType<typeof fakes>, payload: object, wait: (ms: number) => Promise<void> = async () => {}) =>
  checkConflicts({ payload, repo: "o/r", steward: { mode: "auto", comments: true, checks: true, findings: true, drafts: false, update: "only_on_conflicts", workflows: false }, gh: f.gh as any, store: f.store as any, wait });

test("a push to the base finds the PRs with a conflict and starts 3 runs at most", async () => {
  const f = fakes({ prs: prs(9, 8, 7, 6, 5), merge: { 9: [false], 8: [false], 7: [false], 6: [false], 5: [false] } });
  const logs: string[] = [];
  const log = console.log;
  console.log = (m: string) => void logs.push(m);
  try {
    assert.deepEqual(await conflicts(f, push()), [9, 8, 7]);
  } finally {
    console.log = log;
  }
  assert.deepEqual(f.log.map((l) => (l[2] as any).pr), [9, 8, 7]);
  assert.ok(logs.some((l) => l.includes("6, 5") && /wait/.test(l)));
});

test("a merge state that is not known yet is asked again, for all PRs in 1 wait loop", async () => {
  const f = fakes({ prs: prs(9, 8), merge: { 9: [null, null, false], 8: [null, true] } });
  const waits: number[] = [];
  assert.deepEqual(await conflicts(f, push(), async (ms) => void waits.push(ms)), [9]);
  assert.deepEqual(waits, [5000, 5000]);
  assert.deepEqual(f.asked, [9, 8, 9, 8, 9]);
});

test("a state that stays unknown starts nothing", async () => {
  const f = fakes({ prs: prs(9), merge: { 9: [null] } });
  assert.deepEqual(await conflicts(f, push()), []);
  assert.equal(f.asked.length, 12);
});

test("tags and deleted branches start nothing and ask nothing", async () => {
  const f = fakes({ prs: prs(9) });
  assert.deepEqual(await conflicts(f, push({ ref: "refs/tags/v1" })), []);
  assert.deepEqual(await conflicts(f, push({ deleted: true })), []);
  assert.deepEqual(f.asked, []);
});

test("stopped PRs, drafts and a missing store use no place", async () => {
  const all = [prData({ number: 9, isDraft: true }), ...prs(8, 7)];
  const watches: Record<number, Watch | "none" | null> = { 9: "none", 8: row({ status: "stopped" }), 7: null };
  const f = fakes({ prs: all });
  (f.store as any).watch = async (_r: string, n: number) => watches[n]!;
  assert.deepEqual(await conflicts(f, push()), []);
  assert.deepEqual(f.asked, []);
});

test("with steward.drafts a conflicting draft PR gets a run", async () => {
  const f = fakes({ prs: [prData({ number: 9, isDraft: true, headRef: "f9", baseRef: "main" })], merge: { 9: [false] } });
  const steward = { mode: "auto", comments: true, checks: true, findings: true, drafts: true, update: "only_on_conflicts", workflows: false } as const;
  assert.deepEqual(await checkConflicts({ payload: push(), repo: "o/r", steward, gh: f.gh as any, store: f.store as any, wait: async () => {} }), [9]);
});

test("with update when_behind a push to the base also starts the PRs without a conflict, conflicts first", async () => {
  const steward = (update: "when_behind" | "only_on_conflicts", checks = true) =>
    ({ mode: "auto", comments: true, checks, findings: true, drafts: false, update, workflows: false }) as const;
  const run = (f: ReturnType<typeof fakes>, s: ReturnType<typeof steward>) =>
    checkConflicts({ payload: push(), repo: "o/r", steward: s, gh: f.gh as any, store: f.store as any, wait: async () => {} });
  const abc = () => [prData({ number: 1, headRef: "a", baseRef: "main" }), prData({ number: 2, headRef: "b", baseRef: "main" }), prData({ number: 3, headRef: "main", baseRef: "release" })];
  const merge = { 1: [true], 2: [false], 3: [true] };
  assert.deepEqual(await run(fakes({ prs: abc(), merge }), steward("when_behind")), [2, 1]);
  assert.deepEqual(await run(fakes({ prs: abc(), merge }), steward("only_on_conflicts")), [2]);
  // An update is not a check.
  assert.deepEqual(await run(fakes({ prs: abc(), merge }), steward("when_behind", false)), [1]);
  const five = fakes({ prs: prs(9, 8, 7, 6, 5), merge: { 9: [true], 8: [true], 7: [true], 6: [false], 5: [true] } });
  const log = console.log;
  console.log = () => {};
  try {
    assert.deepEqual(await run(five, steward("when_behind")), [6, 5, 7]);
  } finally {
    console.log = log;
  }
});

test("when_behind starts the oldest PRs first", async () => {
  const f = fakes({ prs: prs(9, 8, 7, 6, 5), merge: { 9: [true], 8: [true], 7: [true], 6: [true], 5: [true] } });
  const steward = { mode: "auto", comments: true, checks: true, findings: true, drafts: false, update: "when_behind", workflows: false } as const;
  const log = console.log;
  console.log = () => {};
  try {
    assert.deepEqual(await checkConflicts({ payload: push(), repo: "o/r", steward, gh: f.gh as any, store: f.store as any, wait: async () => {} }), [5, 6, 7]);
  } finally {
    console.log = log;
  }
});

test("when_behind never updates a PR whose head is the default branch", async () => {
  const steward = { mode: "auto", comments: true, checks: true, findings: true, drafts: false, update: "when_behind", workflows: false } as const;
  const payload = push({ ref: "refs/heads/develop", repository: { default_branch: "main" } });
  const run = (merge: boolean) => {
    const f = fakes({ prs: [prData({ number: 4, headRef: "main", baseRef: "develop" })], merge: { 4: [merge] } });
    return checkConflicts({ payload, repo: "o/r", steward, gh: f.gh as any, store: f.store as any, wait: async () => {} });
  };
  assert.deepEqual(await run(true), []);
  assert.deepEqual(await run(false), [4]);
});

test("only a push by a person to the head branch goes with the event", async () => {
  const head = prData({ number: 9, headRef: "main", baseRef: "dev" });
  const base = prData({ number: 8, headRef: "x", baseRef: "main" });
  const f = fakes({ prs: [head, base] });
  await conflicts(f, push());
  assert.deepEqual(f.log.map((l) => l[2]), [{ pr: 9, push: { before: "b0", after: "a1" } }, { pr: 8, push: null }]);
  const g = fakes({ prs: [head] });
  await conflicts(g, push({ sender: { login: "x[bot]", type: "Bot" } }));
  assert.deepEqual(g.log.map((l) => l[2]), [{ pr: 9, push: null }]);
});

// prepare, with the Steward path
const noop: Handler = { stage: "steward", plans: true, run: async () => ({ actions: [] }) };
function setup(eventName: string, payload: object, f: ReturnType<typeof fakes>, handlers: Record<string, Handler> = { "steward:pr_pushed": noop, "steward:conflict": noop, "steward:ci_completed": noop }) {
  const started: unknown[] = [];
  const input: PrepareInput = {
    agent: "steward", eventName, payload, repo: "o/r", ownAppIds: [1], agentVersion: "v", configVariable: null,
    contextDir: mkdtempSync(join(tmpdir(), "sp-")),
    gh: { ...f.gh, prForSha: async () => 7, defaultBranchFile: async () => null, readState: async () => null, react: async () => {}, checkRun: async () => {} } as any,
    store: { ...f.store, monthCost: async () => assert.fail("monthCost"), startRun: async (r: unknown) => void started.push(r) } as any,
    handlers,
  };
  return { input, started };
}
const B0 = "b".repeat(40), A1 = "a".repeat(40);
const person = { login: "ann", type: "User" };

test("prepare starts no run row for a handler that plans, and gives the context the push", async () => {
  const f = fakes({ watch: row(), prs: [prData({ headSha: A1 })] });
  const { input, started } = setup("pull_request", { action: "synchronize", sender: person, before: B0, after: A1, pull_request: { number: 7 } }, f);
  const out = await prepare(input);
  assert.deepEqual([out.run, out.concurrency_group, out.cancel], ["true", "agent-steward-pr-7", "false"]);
  assert.deepEqual(started, []);
  assert.deepEqual(readArtifact(input.contextDir, "context").push, { before: B0, after: A1 });
  assert.deepEqual(f.log.map((l) => l[0]), ["saveWatch"]);
});

test("prepare reads the push from a dispatch event", async () => {
  const f = fakes({ watch: row({ person_sha: A1 }) });
  const payload = { action: "pr-agents-steward", sender: person, client_payload: { pr: 7, push: { before: B0, after: A1 } } };
  const { input } = setup("repository_dispatch", payload, f);
  assert.equal((await prepare(input)).run, "true");
  assert.deepEqual(readArtifact(input.contextDir, "context").push, { before: B0, after: A1 });
  assert.deepEqual(f.log, []);
});

test("a dispatch push that is not 2 commit IDs is dropped", async () => {
  for (const push of [{ before: "b0", after: A1 }, { before: B0, after: "x".repeat(40) }, "x", { before: B0 }]) {
    const f = fakes({ watch: row({ person_sha: A1 }) });
    const { input } = setup("repository_dispatch", { action: "pr-agents-steward", sender: person, client_payload: { pr: 7, push } }, f);
    assert.equal((await prepare(input)).run, "true");
    assert.equal(readArtifact(input.contextDir, "context").push, undefined, JSON.stringify(push));
    assert.deepEqual(f.log, []);
  }
});

test("stop, a removed label and a close need no config", async () => {
  const stop = { action: "created", sender: person, issue: { number: 7, pull_request: {} }, comment: { id: 5, node_id: "n", body: "@pr-agents stop", user: person } };
  const cases: [string, object][] = [
    ["issue_comment", stop],
    ["pull_request", { action: "unlabeled", sender: person, label: { name: "pr-agents-steward-watching" }, pull_request: { number: 7 } }],
    ["pull_request", { action: "closed", sender: person, pull_request: { number: 7 } }],
  ];
  for (const [name, payload] of cases) {
    const f = fakes({ watch: row() });
    const { input } = setup(name, payload, f, {});
    input.gh = { ...input.gh, defaultBranchFile: async () => "capUsd: 1" } as any;
    assert.deepEqual(await prepare(input), { run: "false" });
    assert.ok(f.log.length >= 3, name);
  }
});

test("a stop that another job saved after our read is kept by close, start and a person push", async () => {
  for (const [d, watch] of [
    [{ act: "close" }, row()], [{ act: "run", change: "start" }, "none"], [{ act: "run", change: "person_push" }, row()],
  ] as const) {
    const f = fakes({ watch });
    // The database row is stopped, as the other job saved it. The conditional save changes nothing then.
    let status = "stopped";
    (f.store as any).saveWatch = async (_r: string, _n: number, change: Partial<Watch>, unlessStopped?: true) => {
      if (!(unlessStopped && status === "stopped") && change.status) status = change.status;
      return true;
    };
    await apply(d, f, { watch, pushSha: "s" });
    assert.equal(status, "stopped", JSON.stringify(d));
  }
});

test("when the save fails after the label, the label is removed again", async () => {
  for (const change of ["start", "restart"] as const) {
    const f = fakes({ saved: false });
    assert.equal(await apply({ act: "run", change }, f, { watch: "none" }), false);
    assert.deepEqual(f.names().slice(0, 3), ["addLabel", "saveWatch", "removeLabel"], change);
    assert.deepEqual(f.log[2], ["removeLabel", 7, "pr-agents-steward-watching"]);
  }
});

test("checks off checks no PR", async () => {
  const f = fakes({ prs: prs(9) });
  assert.deepEqual(await checkConflicts({ payload: push(), repo: "o/r", steward: { mode: "auto", comments: true, checks: false, findings: true, drafts: false, update: "only_on_conflicts", workflows: false }, gh: f.gh as any, store: f.store as any }), []);
  assert.deepEqual([f.asked, f.log], [[], []]);
});

test("a mode off checks no PR", async () => {
  const f = fakes({ prs: prs(9) });
  assert.deepEqual(await checkConflicts({ payload: push(), repo: "o/r", steward: { mode: "off", comments: true, checks: true, findings: true, drafts: false, update: "only_on_conflicts", workflows: false }, gh: f.gh as any, store: f.store as any }), []);
  assert.deepEqual([f.asked, f.log], [[], []]);
});

test("the check ends at the first missing answer of the store", async () => {
  const f = fakes({ prs: prs(9, 8, 7) });
  let reads = 0;
  (f.store as any).watch = async () => (++reads, null);
  assert.deepEqual(await conflicts(f, push()), []);
  assert.equal(reads, 1);
});

test("the merge state has 1 deadline, and a round asks all PRs at the same time", async () => {
  const f = fakes({ prs: prs(9, 8) });
  const open: number[] = [];
  let max = 0;
  (f.gh as any).mergeable = async (n: number) => { open.push(n); max = Math.max(max, open.length); await new Promise((r) => setTimeout(r, 5)); open.pop(); return n === 9 ? null : false; };
  const started = Date.now();
  const out = await checkConflicts({ payload: push(), repo: "o/r", steward: { mode: "auto", comments: true, checks: true, findings: true, drafts: false, update: "only_on_conflicts", workflows: false }, gh: f.gh as any, store: f.store as any, wait: async () => {}, deadlineMs: 50 });
  assert.deepEqual(out, [8]);
  assert.equal(max, 2);
  assert.ok(Date.now() - started < 1000);
  // A call that never answers is cut at the deadline.
  const g = fakes({ prs: prs(9) });
  (g.gh as any).mergeable = () => new Promise(() => {});
  assert.deepEqual(await checkConflicts({ payload: push(), repo: "o/r", steward: { mode: "auto", comments: true, checks: true, findings: true, drafts: false, update: "only_on_conflicts", workflows: false }, gh: g.gh as any, store: g.store as any, wait: async () => {}, deadlineMs: 30 }), []);
});

test("an API error for 1 PR does not stop the others", async () => {
  const f = fakes({ prs: prs(9, 8, 7) });
  const watch = f.store.watch;
  (f.store as any).watch = async (r: string, n: number) => { if (n === 9) throw new Error("boom"); return (watch as any)(); };
  const merge = f.gh.mergeable;
  (f.gh as any).mergeable = async (n: number) => { if (n === 8) throw new Error("boom"); return merge(n); };
  const warn = console.warn, log = console.log;
  console.warn = console.log = () => {};
  try {
    assert.deepEqual(await conflicts(f, push()), [7]);
  } finally {
    console.warn = warn; console.log = log;
  }
});

test("prepare handles a push event before it needs a PR", async () => {
  const f = fakes({ prs: prs(9), watch: row() });
  const { input } = setup("push", push(), f, {});
  input.gh = { ...input.gh, pr: () => assert.fail("pr") } as any;
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(f.log.map((l) => l[0]), ["dispatch"]);
  assert.equal(f.log[0]![1], "pr-agents-steward");
  assert.deepEqual(f.log[0]![2], { pr: 9, push: null });
});

test("a push event does nothing for the other agents", async () => {
  const f = fakes({ prs: prs(9) });
  const { input } = setup("push", push(), f, {});
  assert.deepEqual(await prepare({ ...input, agent: "reviewer" }), { run: "false" });
  assert.deepEqual(f.log, []);
});

test("prepare stops without a handler, and the stop answer comes before any run", async () => {
  const f = fakes({ watch: row() });
  const payload = { action: "created", sender: person, issue: { number: 7, pull_request: {} }, comment: { id: 5, node_id: "n", body: "@pr-agents stop", user: person } };
  const { input, started } = setup("issue_comment", payload, f, {});
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(f.log.map((l) => l[0]), ["saveWatch", "removeLabel", "removeLabel", "comment"]);
  assert.deepEqual(started, []);
});

test("a closed PR ends the watch in prepare", async () => {
  const f = fakes({ watch: row() });
  const { input } = setup("pull_request", { action: "closed", sender: person, pull_request: { number: 7 } }, f, {});
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(f.log.map((l) => l[0]), ["removeLabel", "removeLabel", "saveWatch"]);
});

test("an event without a handler starts no watch", async () => {
  const f = fakes();
  const { input } = setup("status", { state: "failure", sha: "x", sender: person }, f, {});
  assert.deepEqual(await prepare(input), { run: "false" });
  assert.deepEqual(f.log, []);
});
