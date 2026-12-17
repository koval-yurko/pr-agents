import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { RunContext } from "../../core/src/artifacts.ts";
import { type KnownFinding, type ReviewInput, type ReviewResult, reviewResultSchema, type ReviewState } from "../../core/src/findings.ts";
import { openGitHub } from "../../core/src/github.ts";
import { handlers } from "../../core/src/handlers.ts";
import { CapReached, type Runner } from "../../core/src/opencode.ts";
import { publishReview } from "../../core/src/review-publish.ts";
import { sampleContext } from "../../core/test/samples.ts";
import { Stop } from "../src/ask.ts";
import { collectReview } from "../src/collect.ts";
import { readDiff } from "../src/diff.ts";
import { findingId, limited, reviewerHandlers, runFinal, runReview } from "../src/handler.ts";
import { fakeRunner, sampleCandidate, sampleInput, sampleKnown } from "./samples.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, env: ENV, encoding: "utf8" }).trim();
function commit(dir: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "c");
  return git(dir, "rev-parse", "HEAD");
}
const code = (...changed: number[]) => Array.from({ length: 40 }, (_, i) => `line ${i + 1}${changed.includes(i + 1) ? " changed" : ""}\n`).join("");

/** A PR that changes these files. Without files it changes line 11 of src/a.ts. */
function pr(files: Record<string, string> = { "src/a.ts": code(11) }) {
  const dir = mkdtempSync(join(tmpdir(), "handler-test-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  const baseSha = commit(dir, { "src/a.ts": code() });
  git(dir, "update-ref", "refs/remotes/origin/main", baseSha);
  git(dir, "checkout", "-q", "-b", "feat");
  commit(dir, files);
  const context = (input: Partial<ReviewInput> = {}, over: Partial<RunContext> = {}): RunContext => {
    const sample = sampleContext();
    return {
      ...sample, trigger: "pr_pushed", command: null, input: sampleInput(input),
      pr: { ...sample.pr, headSha: git(dir, "rev-parse", "HEAD"), baseSha }, ...over,
    };
  };
  /** The state after a complete review of the commit of today. */
  const state = (openImportant: string[] = []): ReviewState => {
    const { pr } = context();
    return { v: 1, reviewed: { sha: pr.headSha, baseRef: "main", fingerprint: readDiff(dir, pr, null).fingerprint }, incomplete: 0, openImportant, findings: [] };
  };
  return { dir, context, state };
}

const idOf = (n: number) => n.toString(16).padStart(12, "0");
const command: Partial<RunContext> = { trigger: "command", command: { name: "review", agent: "reviewer", arg: "" } };

/** The answers of a run with 1 bug from the logic finder. `over` replaces the answer of a step. */
function runner(over: Record<string, (name: string) => unknown> = {}) {
  const steps: Record<string, (name: string) => unknown> = {
    "find:logic": () => ({ candidates: [sampleCandidate()] }),
    find: () => ({ candidates: [] }),
    group: () => ({ groups: [] }),
    verify: () => ({ verdict: "confirmed", severity: "important", reasoning: "R" }),
    rank: () => ({ summary: "S", drop: [], nitLimit: null }),
    recheck: () => ({ verdict: "fixed", reason: "R", reply: null }),
    missed: () => ({ comments: [] }),
    ...over,
  };
  return fakeRunner((name) => (steps[name] ?? steps[name.split(":")[0]!]!)(name));
}
async function review(...args: Parameters<typeof runReview>): Promise<Extract<ReviewResult, { kind: "review" }>> {
  const result = reviewResultSchema.parse(await runReview(...args));
  assert.ok(result.kind === "review");
  return result;
}

test("the same fingerprint gives kept, without a session", async () => {
  const { dir, context, state } = pr();
  const before = state();
  const { oc, asks } = runner();
  // A rebase or an empty commit moves the head, but not the fingerprint.
  commit(dir, {});
  for (const trigger of ["pr_pushed", "pr_opened"] as const) {
    const known = [sampleKnown()];
    const result = await runReview(context({ state: { ...before, openImportant: [known[0]!.id] }, known }, { trigger }), oc, dir);
    assert.deepEqual(reviewResultSchema.parse(result), { kind: "kept", fingerprint: before.reviewed!.fingerprint });
  }
  assert.equal(asks.length, 0);
});

test("a command, or a person who resolved an important finding since the review, gives a full review", async () => {
  const { dir, context, state } = pr();
  const known = [sampleKnown({ status: "resolved_by_person", line: 30 })];
  for (const c of [context({ state: state() }, command), context({ state: state([known[0]!.id]), known })]) {
    const result = await review(c, runner().oc, dir);
    assert.equal(result.mode, "full");
    assert.equal(result.incomplete, null);
    assert.equal(result.summary, "S");
    assert.equal(result.findings.length, 1);
    assert.equal(result.fingerprint, state().reviewed!.fingerprint);
  }
  // A finding that a person resolved before the last complete review is not in openImportant.
  assert.equal((await runReview(context({ state: state(), known }), runner().oc, dir)).kind, "kept");
});

test("review always, review once and a retry run a full review, never kept", async () => {
  const { dir, context, state } = pr();
  const known = [sampleKnown({ line: 30 })];
  const cases: Partial<RunContext>[] = [
    { trigger: "command", command: { name: "review always", agent: "reviewer", arg: "" } },
    { trigger: "command", command: { name: "review once", agent: "reviewer", arg: "" } },
    { trigger: "retry" },
  ];
  for (const over of cases) {
    // The same fingerprint as the state: a push would be kept.
    const result = await review(context({ state: state([known[0]!.id]), known }, over), runner().oc, dir);
    assert.equal(result.mode, "full");
  }
});

test("a push with new changes is incremental, also after a person resolved a finding", async () => {
  const { dir, context, state } = pr();
  const known = [sampleKnown({ status: "resolved_by_person", line: 30 })];
  const before = state([known[0]!.id]);
  commit(dir, { "src/a.ts": code(11, 25) });
  const { oc } = runner({ verify: () => ({ verdict: "confirmed", severity: "nit", reasoning: "R" }) });
  const result = await review(context({ state: before, known }), oc, dir);
  assert.equal(result.mode, "incremental");
  assert.deepEqual([result.findings, result.notPosted], [[], { nit: 1, pre_existing: 0 }]);
});

test("an opened, reopened or ready PR with new changes gets a full review", async () => {
  const { dir, context, state } = pr();
  const before = state();
  commit(dir, { "src/a.ts": code(11, 25) });
  const { oc } = runner({ verify: () => ({ verdict: "confirmed", severity: "nit", reasoning: "R" }) });
  const result = await review(context({ state: before }, { trigger: "pr_opened" }), oc, dir);
  assert.equal(result.mode, "full");
  assert.equal(result.findings.length, 1);
});

test("a PR with only files over the size limit is not complete", async () => {
  const { dir, context } = pr({ "big.ts": "x".repeat(200 * 1024) });
  const { oc, asks } = runner();
  const result = await review(context(), oc, dir);
  assert.equal(result.incomplete, "error");
  assert.deepEqual(result.notes, ["Not reviewed, because the diff or the path is too long: big.ts."]);
  assert.equal(asks.length, 0);
});

test("a file with a path that is too long for the contract is left out, and the note names it", async () => {
  const { dir, context } = pr();
  const path = `${"d".repeat(200)}/`.repeat(5) + "a.ts";
  // Only in the index: some systems cannot write such a path.
  git(dir, "update-index", "--add", "--cacheinfo", `100644,${git(dir, "rev-parse", "HEAD:src/a.ts")},${path}`);
  git(dir, "commit", "-q", "-m", "long");
  const { oc } = runner({ "find:logic": () => ({ candidates: [sampleCandidate(), sampleCandidate({ path })] }) });
  const result = await review(context(), oc, dir);
  assert.deepEqual(result.findings.map((f) => f.path), ["src/a.ts"]);
  assert.deepEqual(result.notes, [`Not reviewed, because the diff or the path is too long: ${"d".repeat(200)}.`]);
});

test("a PR with only lock files starts no session", async () => {
  const { dir, context } = pr({ "package-lock.json": "{}\n" });
  const { oc, asks } = runner();
  const result = await review(context(), oc, dir);
  assert.deepEqual([result.findings, result.notes, result.incomplete], [[], ["There are no files to review.", "1 generated or binary file was not reviewed."], null]);
  assert.equal(asks.length, 0);
  // An open finding of an earlier commit is still checked.
  assert.equal((await review(context({ known: [sampleKnown()] }), oc, dir)).rechecks.length, 1);
  assert.deepEqual(asks.map((a) => a.name), [`recheck:${sampleKnown().id}`]);
});

test("only open findings get a recheck, at most 30, with the changes since the reviewed commit", async () => {
  const { dir, context, state } = pr();
  const before = state();
  commit(dir, { "src/a.ts": code(11, 25) });
  const open = Array.from({ length: 31 }, (_, i) => sampleKnown({ id: idOf(i), line: 30 }));
  const closed = (["fixed", "withdrawn", "resolved_by_person"] as const).map((status, i) => sampleKnown({ id: idOf(100 + i), status, line: 30 }));
  const { oc, asks } = runner({ "find:logic": () => ({ candidates: [] }) });
  const result = await review(context({ state: before, known: [...closed, ...open] }), oc, dir);
  assert.deepEqual(result.rechecks.map((r) => r.id), open.slice(0, 30).map((f) => f.id));
  const prompt = asks.find((a) => a.name.startsWith("recheck:"))!.prompt;
  assert.match(prompt, /\+line 25 changed/);
  assert.doesNotMatch(prompt, /\+line 11 changed/);

  // Without a reviewed commit there are no changes to show.
  const first = runner();
  await review(context({ known: [open[0]!] }), first.oc, dir);
  assert.match(first.asks.find((a) => a.name.startsWith("recheck:"))!.prompt, /There is no diff/);
});

test("a recheck says fixed but a finder still sees the bug: not_fixed", async () => {
  const { dir, context } = pr();
  const writer = { githubId: "g", by: { login: "ann", isBot: false, permission: "write" as const }, isReviewer: false, body: "wanted" };
  const known = [sampleKnown({ replies: [writer] })];
  for (const [answer, verdict] of [["fixed", "not_fixed"], ["withdrawn", "withdrawn"], ["unclear", "unclear"]]) {
    const { oc } = runner({
      group: () => ({ groups: [{ candidates: [0], known: known[0]!.id }] }),
      recheck: () => ({ verdict: answer, reason: "R", reply: null }),
    });
    const result = await review(context({ known }), oc, dir);
    assert.deepEqual(result.findings, []);
    assert.equal(result.rechecks[0]!.verdict, verdict);
    assert.equal(result.rechecks[0]!.reason, answer === "fixed" ? "The review of this commit found the same bug again." : "R");
    // The thread stays open, so the person who wrote last gets an answer.
    assert.equal(result.rechecks[0]!.reply, answer === "fixed"
      ? "Thank you for your comment. The review of the latest commit found the same bug again, so this thread stays open." : null);
  }
  for (const replies of [[], [writer, { ...writer, isReviewer: true }], [{ ...writer, by: { ...writer.by, permission: "read" as const } }]]) {
    const { oc } = runner({ group: () => ({ groups: [{ candidates: [0], known: known[0]!.id }] }) });
    const [r] = (await review(context({ known: [{ ...known[0]!, replies }] }), oc, dir)).rechecks;
    assert.deepEqual([r!.verdict, r!.reply], ["not_fixed", null]);
  }
});

test("a finding on a line outside the hunks has inline false", async () => {
  const { dir, context } = pr();
  const { oc } = runner({ "find:logic": () => ({ candidates: [sampleCandidate({ line: 11 }), sampleCandidate({ line: 30 })] }) });
  const { findings } = await review(context(), oc, dir);
  assert.deepEqual(findings.map((f) => [f.line, f.inline]), [[11, true], [30, false]]);
  assert.deepEqual(findings[0], {
    id: findingId("src/a.ts", "line 11 changed", "logic", new Set()), path: "src/a.ts", line: 11, severity: "important", category: "logic",
    title: "T", explanation: "E", fix: null, reasoning: "R", inline: true,
  });
});

test("findingId ignores spaces in the line and adds -2 for a taken ID", () => {
  const id = findingId("a.ts", "if (a) b();", "logic", new Set());
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(findingId("a.ts", "\t if(a)  b();\r", "logic", new Set()), id);
  assert.equal(findingId("a.ts", "if (a) b();", "logic", new Set([id])), `${id}-2`);
  assert.equal(findingId("a.ts", "if (a) b();", "logic", new Set([id, `${id}-2`])), `${id}-3`);
  for (const other of [findingId("b.ts", "if (a) b();", "logic", new Set()), findingId("a.ts", "if (a) c();", "logic", new Set()), findingId("a.ts", "if (a) b();", "api", new Set())]) {
    assert.notEqual(other, id);
  }
});

test("2 bugs on 1 line and a known ID of each status never share an ID", async () => {
  const { dir, context } = pr();
  const id = findingId("src/a.ts", "line 11 changed", "logic", new Set());
  const { oc } = runner({ "find:logic": () => ({ candidates: [sampleCandidate(), sampleCandidate({ title: "U" })] }) });
  const { findings } = await review(context({ known: [sampleKnown({ id, status: "withdrawn", path: "src/old.ts" })] }), oc, dir);
  assert.deepEqual(findings.map((f) => f.id), [`${id}-2`, `${id}-3`]);
});

test("a line that cannot be read gives an ID from the title", async () => {
  const { dir, context } = pr();
  const { oc } = runner({ "find:logic": () => ({ candidates: [sampleCandidate({ line: 999 })] }) });
  const { findings } = await review(context(), oc, dir);
  assert.equal(findings[0]!.id, findingId("src/a.ts", "T", "logic", new Set()));
});

test("a bug that came back gets a new ID", async () => {
  const { dir, context } = pr();
  for (const [old, next] of [[idOf(5), `${idOf(5)}-2`], [`${idOf(5)}-2`, `${idOf(5)}-3`]] as const) {
    // The first ID is known too when the bug came back before.
    const known = [...new Set([idOf(5), old])].map((id) => sampleKnown({ id, status: "fixed" }));
    const { oc } = runner({ group: () => ({ groups: [{ candidates: [0], known: old }] }) });
    const { findings } = await review(context({ known }), oc, dir);
    assert.deepEqual(findings.map((f) => f.id), [next]);
  }
});

test("limited refuses only new sessions and remembers the first limit", async () => {
  let cost = 0;
  let time = 0;
  let answer: unknown = "ok";
  const { oc } = fakeRunner(() => answer);
  const input = { name: "x", model: { model: "m" }, prompt: "" };
  const open = () => limited({ ...oc, costUsd: () => cost }, 3, 100, () => time);
  const stop = (reason: string) => (e: unknown) => e instanceof Stop && e.reason === reason;

  const a = open();
  cost = 1.79;
  assert.equal(await a.early.ask(input), "ok");
  assert.equal(a.early.costUsd(), 1.79);
  assert.equal(a.stopped(), null);
  cost = 1.8;
  await assert.rejects(a.early.ask(input), stop("cost"));
  assert.equal(await a.late.ask(input), "ok");
  time = 101;
  await assert.rejects(a.late.ask(input), stop("time"));
  assert.equal(a.stopped(), "cost");

  const b = open();
  await assert.rejects(b.early.ask(input), stop("time"));
  assert.equal(b.stopped(), "time");

  time = 0;
  cost = 3;
  const c = open();
  await assert.rejects(c.late.ask(input), stop("cost"));

  cost = 0;
  const d = open();
  answer = new Error("broken");
  await assert.rejects(d.late.ask(input), /broken/);
  assert.equal(d.stopped(), null);
  answer = new CapReached(3);
  await assert.rejects(d.late.ask(input), CapReached);
  assert.equal(d.stopped(), "cost");
});

test("limits stop new sessions at 60% for the first steps, and the result says cost", async () => {
  const { dir, context } = pr();
  let cost = 0;
  const { oc, asks } = runner({ "find:logic": () => { cost = 1.8; return { candidates: [sampleCandidate()] }; } });
  const result = await review(context({ known: [sampleKnown({ line: 30 })] }), { ...oc, costUsd: () => cost }, dir);
  assert.deepEqual(asks.map((a) => a.name), ["find:logic", "verify:src/a.ts:11", "rank"]);
  assert.equal(result.incomplete, "cost");
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.rechecks, []);

  // A limit that stops all finders is an incomplete review, not a failed run.
  const none = await review(context(), { ...oc, costUsd: () => 1.8 }, dir);
  assert.deepEqual([none.incomplete, none.findings], ["cost", []]);
  const capped = await review(context(), runner({ "find:logic": () => new CapReached(3), find: () => new CapReached(3) }).oc, dir);
  assert.equal(capped.incomplete, "cost");
});

test("after 20 minutes the result says time, with the findings until then", async () => {
  const { dir, context } = pr();
  let time = 0;
  const lines = [2, 8, 11, 17, 23, 29];
  const { oc, asks } = runner({
    "find:logic": () => ({ candidates: lines.map((line) => sampleCandidate({ line })) }),
    verify: () => { time = 20 * 60_000; return { verdict: "confirmed", severity: "important", reasoning: "R" }; },
  });
  const result = await review(context(), oc, dir, () => time);
  assert.equal(result.incomplete, "time");
  assert.equal(result.findings.length, 1);
  assert.equal(asks.filter((a) => a.name.startsWith("verify:")).length, 1);
  assert.ok(result.notes.includes("Possible findings that were not checked because of the limits of a review: 5."));
});

test("a failed finder gives incomplete error; all failed finders throw", async () => {
  const { dir, context } = pr();
  const broken = () => new Error("broken");
  const one = await review(context(), runner({ "find:api": broken }).oc, dir);
  assert.equal(one.incomplete, "error");
  assert.equal(one.findings.length, 1);
  assert.deepEqual(one.notes, ["The search for bugs did not finish for these topics: api."]);
  await assert.rejects(runReview(context(), runner({ "find:logic": broken, find: broken }).oc, dir), /broken/);
});

test("after all finders failed, no new recheck session starts", async () => {
  const { dir, context } = pr();
  const broken = () => new Error("broken");
  const { oc, asks } = runner({ "find:logic": broken, find: broken });
  let release = () => {};
  const finders = new Promise<void>((resolve) => { release = resolve; });
  const slow: Runner = { ...oc, async ask(input) {
    const answer = oc.ask(input);
    if (input.name.startsWith("recheck:")) await finders;
    return answer;
  } };
  const known = Array.from({ length: 10 }, (_, i) => sampleKnown({ id: idOf(i) }));
  await assert.rejects(runReview(context({ known }), slow, dir), /broken/);
  release();
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(asks.filter((a) => a.name.startsWith("recheck:")).length, 4);
});

test("a failed verifier gives incomplete error, a failed recheck alone does not", async () => {
  const { dir, context } = pr();
  const broken = () => new Error("broken");
  const verifier = await review(context(), runner({ verify: broken }).oc, dir);
  assert.equal(verifier.incomplete, "error");
  assert.deepEqual(verifier.notes, ["Possible findings whose check failed: 1."]);
  const recheck = await review(context({ known: [sampleKnown({ line: 30 })] }), runner({ recheck: broken }).oc, dir);
  assert.equal(recheck.incomplete, null);
  assert.equal(recheck.rechecks[0]!.verdict, "unclear");
});

test("more than 20 groups give a note and a count, not an incomplete review", async () => {
  const { dir, context } = pr();
  const some = (from: number) => () => ({ candidates: Array.from({ length: 10 }, (_, i) => sampleCandidate({ line: from + i })) });
  const { oc } = runner({ "find:logic": some(1), "find:api": some(11), "find:security": () => ({ candidates: [sampleCandidate({ line: 21 }), sampleCandidate({ line: 22 })] }) });
  const result = await review(context(), oc, dir);
  assert.equal(result.incomplete, null);
  assert.equal(result.findings.length, 20);
  assert.equal(result.unchecked, 2);
  assert.equal((await review(context(), runner().oc, dir)).unchecked, 0);
  assert.deepEqual(result.notes, ["Possible findings that were not checked because of the limits of a review: 2."]);
});

test("the note has the number of generated and binary files, only when there are some", async () => {
  const { dir, context } = pr({ "src/a.ts": code(11), "dist/a.js": "x", "yarn.lock": "x", "a.png": "\0" });
  assert.deepEqual((await review(context(), runner().oc, dir)).notes, ["3 generated or binary files were not reviewed."]);
});

test("files over the size limit and rules that were left out are in the notes", async () => {
  const { dir, context } = pr({ "src/a.ts": code(11), "big.ts": "x".repeat(200 * 1024) });
  const one = await review(context({ rulesLeftOut: ["docs/CLAUDE.md"] }), runner().oc, dir);
  assert.deepEqual(one.notes, ["Not reviewed, because the diff or the path is too long: big.ts.", "Rules that were not used, because they are too large: docs/CLAUDE.md."]);
  assert.equal(one.incomplete, null);

  // A long list is cut between 2 names, and a long name in itself.
  const names = Array.from({ length: 1000 }, (_, i) => `folder-${i}/CLAUDE.md`);
  const { notes } = await review(context({ rulesLeftOut: names }), runner().oc, dir);
  const shown = /too large: (.*) and (\d+) more\.$/.exec(notes[1]!)!;
  const count = shown[1]!.split(", ").length;
  assert.deepEqual(shown[1]!.split(", "), names.slice(0, count));
  assert.ok(count > 5);
  assert.equal(count + Number(shown[2]), 1000);
  const long = await review(context({ rulesLeftOut: ["d".repeat(900), "e".repeat(900)] }), runner().oc, dir);
  assert.match(long.notes[1]!, /: d+ and 1 more\.$/);
});

test("missing included files are named in the notes", async () => {
  const { dir, context } = pr();
  const { notes } = await review(context({ includesMissing: ["A.md", "B.md"] }), runner().oc, dir);
  assert.ok(notes.includes("Included files that were not found: A.md, B.md."));
});

test("the final judgement gives an outcome for each known finding", async () => {
  const { dir, context } = pr();
  const statuses: KnownFinding["status"][] = ["open", "fixed", "withdrawn", "resolved_by_person"];
  // More than the 30 of a normal review.
  const known = Array.from({ length: 32 }, (_, i) => sampleKnown({ id: idOf(i), status: statuses[i % 4]! }));
  const { oc, asks } = runner({
    recheck: (name) => (name.endsWith(idOf(1)) ? { verdict: "withdrawn", reason: "R" } : name.endsWith(idOf(31)) ? new CapReached(3) : { verdict: "fixed", reason: "R" }),
  });
  const result = reviewResultSchema.parse(await runFinal(context({ reviewed: true, known }, { trigger: "pr_closed" }), oc, dir));
  assert.ok(result.kind === "final");
  assert.deepEqual(result.outcomes.map((o) => o.id), known.map((f) => f.id));
  assert.deepEqual(result.outcomes[0], { id: idOf(0), outcome: "fixed", reason: "R", disputed: false });
  assert.equal(result.outcomes[1]!.outcome, "not_fixed");
  assert.deepEqual(result.outcomes[31], { id: idOf(31), outcome: "unclear", reason: "The run reached its limit before the check of this finding.", disputed: false });
  assert.equal(asks.length, 32);

  for (const input of [{ reviewed: false }, { reviewed: true }]) {
    assert.deepEqual(await runFinal(context(input), runner().oc, dir), { kind: "final", outcomes: [], missed: [] });
  }
});

test("runFinal returns disputed and missed", async () => {
  const { dir, context } = pr();
  const writer = { githubId: "r1", by: { login: "ann", isBot: false, permission: "write" as const }, isReviewer: false, body: "Not a bug." };
  const known = [sampleKnown({ id: idOf(0), replies: [writer] }), sampleKnown({ id: idOf(1) })];
  const comments = [{ githubId: "c1", by: writer.by, path: "src/a.ts", line: 3, commitId: "c1", body: "This loses data." }];
  const { oc, asks } = runner({
    recheck: (name) => (name.endsWith(idOf(1)) ? new Stop("cost") : { verdict: "not_fixed", reason: "R", disputed: true }),
    missed: () => ({ comments: [{ id: "c1", bug: true, coveredBy: null, reason: "M" }] }),
  });
  const result = reviewResultSchema.parse(await runFinal(context({ reviewed: true, known, comments }, { trigger: "pr_closed" }), oc, dir));
  assert.ok(result.kind === "final");
  assert.deepEqual(result.outcomes.map((o) => o.disputed), [true, false]);
  assert.deepEqual(result.missed, [{ commentId: "c1", reason: "M" }]);
  // The missed bugs are found after the rechecks, also after a limit of the early part.
  assert.equal(asks.at(-1)!.name, "missed");
  // Without a review there is no missed bug.
  const unreviewed = runner();
  assert.deepEqual(await runFinal(context({ comments }), unreviewed.oc, dir), { kind: "final", outcomes: [], missed: [] });
  assert.equal(unreviewed.asks.length, 0);
});

test("the final judgement also starts no session after 20 minutes", async (t) => {
  const { dir, context } = pr();
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const known = Array.from({ length: 6 }, (_, i) => sampleKnown({ id: idOf(i) }));
  const { oc, asks } = runner({ recheck: () => { t.mock.timers.setTime(20 * 60_000); return { verdict: "fixed", reason: "R" }; } });
  const result = await runFinal(context({ reviewed: true, known }), oc, dir);
  assert.ok(result.kind === "final");
  assert.deepEqual(result.outcomes.map((o) => o.outcome), ["fixed", ...Array(5).fill("unclear")]);
  assert.equal(asks.length, 1);
});

test("texts over the limits of the contract are cut, so the result is valid", async () => {
  const { dir, context } = pr();
  // An emoji has 2 halves; the offset puts the cut in the middle of one.
  const long = "x" + "😀".repeat(3000);
  const { oc } = runner({
    "find:logic": () => ({ candidates: [sampleCandidate({ title: long, explanation: long, fix: long })] }),
    verify: () => ({ verdict: "confirmed", severity: "important", reasoning: long }),
    rank: () => ({ summary: long, drop: [], nitLimit: null }),
    recheck: () => ({ verdict: "not_fixed", reason: long, reply: null }),
  });
  const result = await review(context({ known: [sampleKnown({ line: 30 })] }), oc, dir);
  const [f] = result.findings;
  assert.deepEqual([f!.title, f!.explanation, f!.fix!, f!.reasoning, result.summary, result.rechecks[0]!.reason].map((t) => t.length), [119, 1999, 1999, 1999, 1499, 999]);
  assert.ok(JSON.stringify(result).isWellFormed() && !JSON.stringify(result).includes("\\ud83d"));
});

test("core has the handlers of the Reviewer, and each one gives its kind of result", async () => {
  const { dir, context } = pr();
  for (const [key, kind] of [["reviewer:pr_opened", "review"], ["reviewer:pr_pushed", "review"], ["command:review", "review"], ["command:review always", "review"], ["command:review once", "review"], ["reviewer:retry", "review"], ["reviewer:pr_closed", "final"], ["command:feedback", "feedback"]] as const) {
    assert.equal(handlers[key], reviewerHandlers[key]);
    const { oc, asks } = runner();
    const { actions, review } = await handlers[key]!.run(context(), oc, dir, "/result");
    assert.deepEqual([actions, review!.kind], [[], kind]);
    assert.equal(handlers[key]!.collect === undefined, kind === "feedback");
    if (kind === "feedback") assert.equal(asks.length, 0);
  }
  assert.equal(Object.keys(reviewerHandlers).length, 8);
  await assert.rejects(runReview(context({}, { input: { reviewed: true } }), runner().oc, dir));
  await assert.rejects(runFinal(context({}, { input: undefined }), runner().oc, dir));
});

test("collect of the handlers reads the PR with the name of the App", async () => {
  const { context } = pr();
  const slugs: string[] = [];
  const gh = {
    appSlug: "our-app", readState: async () => null, reviewThreads: async (_: number, slug: string) => { slugs.push(slug); return []; },
    pr: async () => ({ merged: true }), defaultBranchProtected: async () => true, changedPaths: async () => [], defaultBranchPaths: async () => [],
  };
  const out = await reviewerHandlers["reviewer:pr_closed"]!.collect!(context(), gh as never, {} as never);
  assert.deepEqual(out, { input: sampleInput({ merged: true }) });
  assert.deepEqual(slugs, ["our-app"]);
});

/** The whole way of a push, from collect to publish, with a GitHub that keeps its threads and checks. Each changed line 11 with "changed" is the bug. */
function wholeRun() {
  const { dir, context } = pr();
  const bot = { __typename: "Bot", login: "app" };
  const comment = (id: number, body: string, author: object = bot) => ({ id: `C${id}`, databaseId: id, body, author, reactions: { nodes: [] } });
  const threads: { id: string; isResolved: boolean; path: string; line: number; originalLine: number; comments: { nodes: ReturnType<typeof comment>[] } }[] = [];
  const checks: { id: number; sha: string; title: string; text: string }[] = [];
  const removed: string[] = [];
  const answer = (method: string, path: string, body: any): unknown => {
    if (path.endsWith("/pulls/7")) return { number: 7, user: { login: "ann" }, labels: [], head: { sha: "h", ref: "feat", repo: null }, base: { sha: "b", ref: "main" }, merged: false };
    if (path.endsWith("/pulls/7/commits")) return git(dir, "rev-list", "--reverse", "main..HEAD").split("\n").map((sha) => ({ sha }));
    if (path.endsWith("/pulls/7/files")) return [];
    if (path.endsWith("/permission")) return { permission: "write" };
    if (path.endsWith("/repos/o/r")) return { default_branch: "main" };
    if (path.includes("/git/trees/")) return { tree: [] };
    if (path.endsWith("/pulls/7/reviews")) {
      for (const c of body.comments) {
        const id = threads.length + 1;
        threads.push({ id: `T${id}`, isResolved: false, path: c.path, line: c.line, originalLine: c.line, comments: { nodes: [comment(id, c.body)] } });
      }
      return {};
    }
    if (method === "PATCH") return (threads[Number(path.split("/").pop()) - 1]!.comments.nodes[0]!.body = body.body, {});
    if (method === "POST" && path.endsWith("/check-runs")) return (checks.push({ id: checks.length, sha: body.head_sha, ...body.output }), {});
    if (path.endsWith("/check-runs")) {
      const runs = checks.filter((c) => path.includes(c.sha)).map((c) => ({ id: c.id, app: { id: 1 }, output: { text: c.text } }));
      return { total_count: runs.length, check_runs: runs };
    }
    assert.ok(path.endsWith("/graphql"), `${method} ${path}`);
    if (body.query.startsWith("mutation")) return (threads.find((t) => t.id === body.variables.id)!.isResolved = true, { data: {} });
    return { data: { repository: { pullRequest: {
      reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: structuredClone(threads) },
      timelineItems: { nodes: removed.map((oid) => ({ beforeCommit: { oid } })) },
    } } } };
  };
  const fetch = async (url: string | URL | Request, init?: RequestInit) => new Response(JSON.stringify(
    answer(init?.method ?? "GET", decodeURIComponent(new URL(String(url)).pathname), init?.body && JSON.parse(String(init.body)))),
  { headers: { "content-type": "application/json" } });
  const gh = openGitHub("t", "o/r", 1, fetch, "second", "app");
  const hasBug = () => readFileSync(join(dir, "src/a.ts"), "utf8").includes("line 11 changed\n");

  return {
    dir, threads, checks, hasBug,
    /** Returns the review and the title of its check. */
    async push(over: Parameters<typeof runner>[0] = {}) {
      const c = context();
      c.input = await collectReview(c, gh, "app");
      const { oc, asks } = runner({
        "find:logic": () => ({ candidates: hasBug() ? [sampleCandidate()] : [] }),
        recheck: () => ({ verdict: hasBug() ? "not_fixed" : "fixed", reason: "R", reply: null }), ...over,
      });
      const review = reviewResultSchema.parse(await runReview(c, oc, dir));
      assert.equal((await publishReview(c, review, gh)).githubError, undefined);
      return { review, asks, check: checks.at(-1)! };
    },
    forcePush(sha: string) {
      removed.push(git(dir, "rev-parse", "HEAD"));
      git(dir, "reset", "-q", "--hard", sha);
    },
    open: () => threads.filter((t) => !t.isResolved).map((t) => t.id),
  };
}
const FIXED = { "src/a.ts": code().replace("line 11\n", "line 11 correct\n") };

test("a force push back to the commit with the bug posts the bug again, and the next empty commit keeps that", async () => {
  const { dir, push, forcePush, open } = wholeRun();
  const bug = git(dir, "rev-parse", "HEAD");
  assert.equal((await push()).check.title, "1 important");
  commit(dir, FIXED);
  assert.equal((await push()).check.title, "Found no issues");
  assert.deepEqual(open(), []);

  forcePush(bug);
  const back = await push();
  assert.equal(back.review.kind, "review");
  assert.equal(back.check.title, "1 important");
  assert.deepEqual(open(), ["T2"]);

  commit(dir, {});
  const empty = await push();
  assert.deepEqual([empty.review.kind, empty.asks.length, empty.check.title], ["kept", 0, "Review not repeated: earlier findings are still open"]);
});

test("a revert after an incomplete review that resolved the thread posts the bug again", async () => {
  const { dir, push, open } = wholeRun();
  await push();
  commit(dir, FIXED);
  assert.match((await push({ "find:api": () => new Error("broken") })).check.title, /^Review did not finish/);
  assert.deepEqual(open(), []);

  commit(dir, { "src/a.ts": code(11) });
  assert.equal((await push()).check.title, "1 important");
  assert.deepEqual(open(), ["T2"]);
  commit(dir, {});
  assert.equal((await push()).review.kind, "kept");
});

test("a force push back to the bug with a new commit on top gets a full review", async () => {
  const { dir, push, forcePush, open } = wholeRun();
  const bug = git(dir, "rev-parse", "HEAD");
  await push();
  commit(dir, FIXED);
  await push();

  forcePush(bug);
  commit(dir, { "src/a.ts": code(11, 25) });
  const { review, check } = await push();
  assert.ok(review.kind === "review");
  assert.deepEqual([review.mode, check.title, open()], ["full", "1 important", ["T2"]]);
  commit(dir, { "src/a.ts": code(11, 25, 30) });
  const next = (await push({ group: () => ({ groups: [{ candidates: [0], known: review.findings[0]!.id }] }) })).review;
  assert.deepEqual(next.kind === "review" && [next.mode, next.findings], ["incremental", []]);
});

test("an answer without the match does not post a known finding again", async () => {
  const { dir, push, threads } = wholeRun();
  await push();
  commit(dir, { "src/a.ts": code(11, 25) });
  // The answer of the group session has no group at all.
  const { review, check } = await push();
  assert.deepEqual([review.kind === "review" && review.findings, check.title, threads.length], [[], "1 important", 1]);
});

test("2 equal lines at different places are 2 findings", async () => {
  const id = findingId("src/a.ts", "same", "logic", new Set());
  for (const line of [13, 25]) {
    const { dir, context } = pr({ "src/a.ts": code().replace("line 11\n", "same\n").replace(`line ${line}\n`, "same\n") });
    const { oc } = runner({ "find:logic": () => ({ candidates: [sampleCandidate({ line }), sampleCandidate()] }) });
    assert.deepEqual((await review(context(), oc, dir)).findings.map((f) => [f.id, f.line]), [[id, 11], [`${id}-2`, line]]);
    const second = await review(context({ known: [sampleKnown({ id })] }), oc, dir);
    assert.deepEqual(second.findings.map((f) => [f.id, f.line]), [[`${id}-2`, line]]);
    const third = await review(context({ known: [sampleKnown({ id }), sampleKnown({ id: `${id}-2`, line })] }), oc, dir);
    assert.deepEqual(third.findings, []);
  }
});

test("a person who resolved a thread causes 1 full review, and then the result is kept", async () => {
  const { dir, push, threads } = wholeRun();
  const { review } = await push();
  assert.ok(review.kind === "review");
  threads[0]!.isResolved = true;
  const same = { group: () => ({ groups: [{ candidates: [0], known: review.findings[0]!.id }] }) };
  for (const kind of ["review", "kept"]) {
    commit(dir, {});
    assert.equal((await push(same)).review.kind, kind);
  }
  assert.equal(threads.length, 1);
});

test("a withdrawn finding keeps the result, a finding whose comment is gone does not", async () => {
  const { dir, context, state } = pr();
  const id = sampleKnown().id;
  const { oc, asks } = runner();
  assert.equal((await runReview(context({ state: state([id]), known: [sampleKnown({ status: "withdrawn" })] }), oc, dir)).kind, "kept");
  assert.equal(asks.length, 0);
  assert.equal((await runReview(context({ state: state([id]) }), oc, dir)).kind, "review");
});
