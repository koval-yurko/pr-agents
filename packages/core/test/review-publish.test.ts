import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunContext } from "../src/artifacts.ts";
import { type CheckFinding, decodeFindingMarker, encodeFindingMarker, type KnownFinding, type Recheck, type Reply, type ReviewResult, type ReviewState } from "../src/findings.ts";
import { type Annotation, InvalidReviewComment, type Thread } from "../src/github.ts";
import { InvalidResult } from "../src/publish-validate.ts";
import { publishReview, type ReviewGitHub } from "../src/review-publish.ts";
import { decodeState } from "../src/state.ts";
import { reviewContext, sampleFinding, sampleKnown, sampleReview, sampleState } from "./samples.ts";

const A = "a".repeat(12), B = "b".repeat(12), C = "c".repeat(12);
const reply = (over: Partial<Reply> = {}): Reply =>
  ({ githubId: "c1", by: { login: "ann", isBot: false, permission: "write" }, isReviewer: false, body: "Why?", ...over });
const recheck = (over: Partial<Recheck> = {}): Recheck => ({ id: A, verdict: "fixed", reason: "r", reply: null, ...over });

/** The live thread of a known finding. */
const threadOf = (f: KnownFinding, over: Partial<Thread> = {}): Thread => ({
  threadId: `T-${f.id}`, commentId: parseInt(f.id[0]!, 16), path: f.path, line: f.line, isResolved: false, resolvedBy: null, reactions: [],
  body: `🔴 **${f.title}**\n\n${encodeFindingMarker({ id: f.id, severity: f.severity, category: f.category, run: f.run })}`,
  replies: f.replies.map((r) => ({ githubId: r.githubId, login: r.by.login, isBot: r.by.isBot, body: r.body })), ...over,
});

interface Check { name: string; title: string; summary: string; text: string; conclusion: string; annotations: Annotation[] }
async function run(context: RunContext, review: ReviewResult, over: Partial<ReviewGitHub> & { threads?: Thread[] } = {}) {
  const log: [string, ...any[]][] = [];
  const add = (name: string) => async (...args: unknown[]) => void log.push([name, ...args]);
  const known = (context.input as { known: KnownFinding[] }).known;
  const { threads = known.filter((f) => f.inline).map((f) => threadOf(f)), ...rest } = over;
  const gh: ReviewGitHub = {
    appSlug: "app", reviewThreads: async () => threads, createReview: add("review"), createReviewComment: add("comment"),
    replyToComment: add("reply"), editReviewComment: add("edit"), resolveThread: add("resolve"), checkRun: add("check"),
    readState: async () => null, ...rest,
  };
  const published = await publishReview(context, review, gh);
  const check = log.find((l) => l[0] === "check")?.[2] as Check;
  return { log, names: log.map((l) => l[0]), published, check, state: check && decodeState(check.text) as ReviewState };
}

test("the order is review, replies, resolved threads, check", async () => {
  const known = [sampleKnown(), sampleKnown({ id: B, replies: [reply()] })];
  const { names, log, check, published } = await run(reviewContext({ known }), sampleReview({
    findings: [sampleFinding()], rechecks: [recheck(), recheck({ id: B, verdict: "not_fixed", reply: "Ask @ann." })],
  }));
  assert.deepEqual(names, ["review", "reply", "edit", "resolve", "check"]);
  assert.deepEqual(log[0]!.slice(1, 4), [7, "a".repeat(40), "The PR adds a cart."]);
  assert.deepEqual(log[0]![4].map((c: any) => [c.path, c.line]), [["src/cart.js", 13]]);
  assert.deepEqual(log[1], ["reply", 7, 11, "Ask @\u200bann."]);
  assert.deepEqual([check.name, check.conclusion, check.title], ["PR Agents Review", "neutral", "2 important"]);
  assert.match(check.text, /Resolved in this review: 1/);
  assert.deepEqual(published, { findings: [sampleFinding()], githubError: undefined });
});

test("without new findings there is no PR review", async () => {
  const { names, check } = await run(reviewContext(), sampleReview());
  assert.deepEqual(names, ["check"]);
  assert.equal(check.title, "Found no issues");
  assert.match(check.text, /The PR adds a cart\./);
});

test("422 on the review posts the comments 1 by 1, and the refused one goes to the table and the state", async () => {
  const refuse = async () => { throw new InvalidReviewComment("422"); };
  const posted: number[] = [];
  const { check, state, published } = await run(reviewContext(), sampleReview({
    findings: [sampleFinding({ id: A, line: 1 }), sampleFinding({ id: B, line: 2, severity: "nit", title: "Bad line" })],
  }), { createReview: refuse, createReviewComment: async (_pr, _sha, c) => (c.line === 2 ? refuse() : void posted.push(c.line)) });
  assert.deepEqual(posted, [1]);
  assert.match(check.text, /src\/cart\.js:2 \| Bad line/);
  assert.deepEqual(state.findings.map((f) => [f.id, f.status, f.title]), [[B, "open", "Bad line"]]);
  assert.deepEqual(check.annotations.map((a) => [a.line, a.level]), [[2, "notice"]]);
  assert.deepEqual(published.findings.map((f) => [f.id, f.inline]), [[A, true], [B, false]]);
});

test("resolve marks the comment first, then resolves the thread", async () => {
  const { log, check } = await run(reviewContext({ known: [sampleKnown()] }), sampleReview({ rechecks: [recheck()] }));
  assert.deepEqual(log.map((l) => l[0]), ["edit", "resolve", "check"]);
  assert.equal(log[0]![1], 10);
  assert.ok(log[0]![2].startsWith("🔴 **Old bug**\n\n"));
  assert.deepEqual(decodeFindingMarker(log[0]![2]), { id: A, severity: "important", category: "logic", run: "r0", closed: "fixed" });
  assert.equal(log[0]![2].match(/<!--/g).length, 1);
  assert.equal(log[1]![1], `T-${A}`);
  assert.equal(check.title, "Found no issues");
});

test("when a thread cannot be resolved it stays in the table with a note", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { check, state, published } = await run(reviewContext({ known: [sampleKnown()] }), sampleReview({ rechecks: [recheck()] }),
    { resolveThread: async () => { throw new Error("no\ntoken"); } });
  assert.equal(check.title, "1 important");
  assert.match(check.text, /Old bug \(fixed, but the thread could not be resolved\)/);
  assert.deepEqual(state.openImportant, [A]);
  assert.equal(published.githubError, undefined);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /^::warning::.*no token$/);
});

test("a thread that stays open after its recheck has no closed marker", async () => {
  const f = sampleKnown();
  const stale = encodeFindingMarker({ id: A, severity: "important", category: "logic", run: "r0", closed: "fixed" });
  for (const verdict of ["not_fixed", "unclear"] as const) {
    const { log } = await run(reviewContext({ known: [f] }), sampleReview({ rechecks: [recheck({ verdict })] }), { threads: [threadOf(f, { body: `**Old bug**\n\n${stale}` })] });
    assert.deepEqual(log.map((l) => l[0]), ["edit", "check"]);
    assert.ok(decodeFindingMarker(log[0]![2]) && !log[0]![2].includes("closed"));
  }
});

test("when both edits of the marker are a problem, the review still ends", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let edits = 0;
  const { check, published } = await run(reviewContext({ known: [sampleKnown()] }), sampleReview({ rechecks: [recheck()] }), {
    resolveThread: async () => { throw new Error("no token"); },
    editReviewComment: async () => { if (++edits === 2) throw new Error("500"); },
  });
  assert.deepEqual([edits, warn.mock.callCount(), check.title, published.githubError], [2, 2, "1 important", undefined]);
});

test("a thread with a new comment after collect is not resolved", async () => {
  const f = sampleKnown();
  const { names, check } = await run(reviewContext({ known: [f] }), sampleReview({ rechecks: [recheck()] }),
    { threads: [threadOf(f, { replies: [{ githubId: "c9", login: "ann", isBot: false, body: "Still broken" }] })] });
  assert.deepEqual(names, ["check"]);
  assert.equal(check.title, "1 important");
});

test("an ID that is not in the context is refused, and nothing is written", async () => {
  const state = sampleState({ reviewed: { sha: "s", baseRef: "main", fingerprint: "f".repeat(64) } });
  const context = reviewContext({ state, known: [sampleKnown(), sampleKnown({ id: B, status: "fixed" })] });
  const closed = { ...context, trigger: "pr_closed" as const };
  const command = { ...context, trigger: "command" as const, command: { name: "review" as const, agent: "reviewer" as const, arg: "" } };
  const kept = { kind: "kept" as const, fingerprint: "f".repeat(64) };
  const outcome = { id: A, outcome: "fixed" as const, reason: "", disputed: false };
  const refused: [string, RunContext, ReviewResult][] = [
    ["unknown recheck", context, sampleReview({ rechecks: [recheck({ id: C })] })],
    ["recheck of a closed one", context, sampleReview({ rechecks: [recheck({ id: B })] })],
    ["double recheck", context, sampleReview({ rechecks: [recheck(), recheck()] })],
    ["withdrawn without a word of a writer", context, sampleReview({ rechecks: [recheck({ verdict: "withdrawn" })] })],
    ["known ID for a new finding", context, sampleReview({ findings: [sampleFinding({ id: B })] })],
    ["double new ID", context, sampleReview({ findings: [sampleFinding(), sampleFinding()] })],
    ["path outside the repo", context, sampleReview({ findings: [sampleFinding({ path: "../x" })] })],
    ["kept with another fingerprint", context, { ...kept, fingerprint: "0".repeat(64) }],
    ["kept without a state", reviewContext(), kept],
    ["kept for a command", command, kept],
    ["final for a push", context, { kind: "final", outcomes: [], missed: [] }],
    ["feedback for a push", context, { kind: "feedback" }],
    ["review for a closed PR", closed, sampleReview()],
    ["unknown outcome", closed, { kind: "final", outcomes: [{ ...outcome, id: C }], missed: [] }],
    ["double outcome", closed, { kind: "final", outcomes: [outcome, outcome], missed: [] }],
    ["no input", { ...context, input: undefined }, sampleReview()],
  ];
  const any = async () => assert.fail("a call to GitHub");
  const gh = { appSlug: "app", reviewThreads: any, createReview: any, createReviewComment: any, replyToComment: any, editReviewComment: any, resolveThread: any, checkRun: any, readState: any };
  for (const [name, c, review] of refused) await assert.rejects(publishReview(c, review, gh), InvalidResult, name);
  assert.deepEqual(await publishReview(closed, { kind: "final", outcomes: [outcome], missed: [] }, gh), { findings: [], githubError: undefined });
});

test("a thread that is gone or already resolved is left alone", async () => {
  const known = [sampleKnown({ replies: [reply()] }), sampleKnown({ id: B, replies: [reply()] }), sampleKnown({ id: C })];
  const { names, check } = await run(reviewContext({ known }), sampleReview({
    rechecks: [recheck(), recheck({ id: B, verdict: "not_fixed", reply: "no" })],
  }), { threads: [threadOf(known[1]!, { isResolved: true }), threadOf(known[2]!)] });
  assert.deepEqual(names, ["check"]);
  assert.equal(check.title, "1 important");
});

test("a reply is only for an open thread whose last comment is from a writer", async () => {
  const answered = (over: Partial<KnownFinding>, live: Partial<Thread> = {}) => {
    const f = sampleKnown({ replies: [reply()], ...over });
    return run(reviewContext({ known: [f] }), sampleReview({ rechecks: [recheck({ verdict: "unclear", reply: "x" })] }), { threads: [threadOf(f, live)] });
  };
  assert.deepEqual((await answered({})).names, ["reply", "check"]);
  assert.deepEqual((await answered({ replies: [] })).names, ["check"]);
  assert.deepEqual((await answered({ replies: [reply({ by: { login: "x", isBot: false, permission: "read" } })] })).names, ["check"]);
  assert.deepEqual((await answered({ replies: [reply(), reply({ githubId: "c2", isReviewer: true })] })).names, ["check"]);
  // Somebody wrote after collect, for example our own App in the first try of this job.
  assert.deepEqual((await answered({}, { replies: [{ githubId: "c9", login: "app", isBot: true, body: "" }] })).names, ["check"]);
});

test("a second try of the job does not post the same comment again", async () => {
  const { names, check } = await run(reviewContext(), sampleReview({ findings: [sampleFinding({ id: A })] }), { threads: [threadOf(sampleKnown())] });
  assert.deepEqual(names, ["check"]);
  assert.equal(check.title, "1 important");
  // A finished review never blocks by itself.
  assert.equal(check.conclusion, "neutral");
});

test("a complete review moves the reviewed commit; an incomplete one does not", async () => {
  const old = sampleState({ incomplete: 1, partial: true, openImportant: [B] });
  const context = reviewContext({ state: old });
  const findings = [sampleFinding({ id: A, inline: false })];
  const complete = (await run(context, sampleReview({ findings }))).state;
  assert.deepEqual({ ...complete, findings: 0 }, {
    v: 1, reviewed: { sha: "a".repeat(40), baseRef: "main", fingerprint: "f".repeat(64) }, incomplete: 0, openImportant: [A], findings: 0,
  });
  const first = (await run(reviewContext({ state: { ...old, incomplete: 0 } }), sampleReview({ findings, incomplete: "cost" }))).state;
  assert.deepEqual({ ...first, findings: first.findings.map((f) => f.id) }, { ...old, incomplete: 1, findings: [A] });
  const none = (await run(reviewContext(), sampleReview({ incomplete: "time" }))).state;
  assert.deepEqual(none, { v: 1, reviewed: null, incomplete: 1, openImportant: [], findings: [] });
});

test("the second incomplete review in a row because of cost or time moves it, with a note", async () => {
  const context = reviewContext({ state: sampleState({ incomplete: 1 }) });
  const { check, state } = await run(context, sampleReview({ incomplete: "time" }));
  assert.match(check.text, /^A part of this PR was not reviewed\.$/m);
  assert.equal(check.conclusion, "action_required");
  assert.deepEqual([state.incomplete, state.partial, state.reviewed!.sha], [0, true, "a".repeat(40)]);
  const error = await run(context, sampleReview({ incomplete: "error" }));
  assert.deepEqual(error.state, sampleState({ incomplete: 1 }));
});

test("only a complete full review clears partial", async () => {
  const context = reviewContext({ state: sampleState({ partial: true }) });
  const next = await run(context, sampleReview({ mode: "incremental" }));
  assert.deepEqual([next.state.partial, next.state.reviewed!.sha], [true, "a".repeat(40)]);
  assert.equal(next.check.title, "Found no issues in the new changes");
  assert.match(next.check.text, /^A part of this PR was not reviewed\.$/m);
  assert.ok(!next.check.text.includes("pr-agents-severity"));
  assert.equal((await run(context, sampleReview({ mode: "incremental", findings: [sampleFinding()] }))).check.title, "1 important");
  const full = await run(context, sampleReview({ mode: "full" }));
  assert.equal(full.state.partial, undefined);
  assert.equal(full.check.title, "Found no issues");
  assert.ok(full.check.text.includes("pr-agents-severity") && !full.check.text.includes("A part of this PR"));
});

test("possible findings that were not checked: the check is not clean until a full review checks all", async () => {
  const first = await run(reviewContext(), sampleReview({ unchecked: 2 }));
  assert.equal(first.check.title, "No confirmed issues, but not all possible issues were checked");
  assert.ok(!first.check.text.includes("pr-agents-severity"));
  // Not an incomplete review: the next push covers only its own changes.
  assert.deepEqual([first.state.incomplete, first.state.reviewed!.sha, first.state.partial], [0, "a".repeat(40), true]);

  // The findings of this review are fixed later, but nobody checked the other 2.
  const found = await run(reviewContext(), sampleReview({ unchecked: 2, findings: [sampleFinding()] }));
  assert.equal(found.check.title, "1 important");
  const next = await run(reviewContext({ state: found.state }), sampleReview({ mode: "incremental" }));
  assert.equal(next.check.title, "Found no issues in the new changes");
  const full = await run(reviewContext({ state: next.state }), sampleReview());
  assert.deepEqual([full.check.title, full.state.partial], ["Found no issues", undefined]);
});

test("an incomplete review has no severity line", async () => {
  for (const [incomplete, title] of [["cost", /^Review did not finish: .*cost/], ["time", /^Review did not finish: .*time/], ["error", /^Review did not finish: /]] as const) {
    const { check } = await run(reviewContext(), sampleReview({ incomplete }));
    assert.match(check.title, title);
    assert.ok(!check.text.includes("pr-agents-severity"));
  }
});

test("each check Review did not finish ends with the line about @pr-agents review", async () => {
  for (const incomplete of ["cost", "time", "error"] as const) {
    const { check } = await run(reviewContext(), sampleReview({ incomplete }));
    assert.ok(check.summary.endsWith("Comment `@pr-agents review` to run the review again."), incomplete);
  }
});

test("each new finding without a thread becomes an annotation", async () => {
  const { names, check } = await run(reviewContext(), sampleReview({ findings: [
    sampleFinding({ id: A, inline: false }), sampleFinding({ id: B, inline: false, severity: "nit", fix: null }),
  ] }));
  assert.deepEqual(names, ["check"]);
  assert.deepEqual(check.annotations, [
    { path: "src/cart.js", line: 13, level: "warning", title: "`lastItems` returns one item too many", message: "`items.length - n - 1` starts too early.\n\nSuggested fix: use `items.slice(items.length - n)`." },
    { path: "src/cart.js", line: 13, level: "notice", title: "`lastItems` returns one item too many", message: "`items.length - n - 1` starts too early." },
  ]);
});

test("an annotation is never empty, because GitHub then refuses the check", async () => {
  const { check } = await run(reviewContext(), sampleReview({ findings: [sampleFinding({ inline: false, title: " ", explanation: "", fix: null })] }));
  assert.ok(check.annotations[0]!.title && check.annotations[0]!.message);
});

test("kept writes the check with the 2 titles of the design and keeps the state", async () => {
  const kept = { kind: "kept" as const, fingerprint: "f".repeat(64) };
  const state = sampleState({ reviewed: { sha: "s", baseRef: "main", fingerprint: "f".repeat(64) }, openImportant: [A] });
  const open = await run(reviewContext({ state, known: [sampleKnown()] }), kept);
  assert.deepEqual([open.names, open.check.title, open.state], 
    [["check"], "Review not repeated: earlier findings are still open", { ...state, reviewed: { ...state.reviewed, sha: "a".repeat(40) } }]);
  assert.match(open.check.text, /"important":1,"nit":0,"pre_existing":0} -->$/);
  const nit = await run(reviewContext({ state, known: [sampleKnown({ severity: "nit" })] }), kept);
  assert.equal(nit.check.title, "Review skipped: no new changes");
  const partial = await run(reviewContext({ state: { ...state, partial: true } }), kept);
  assert.equal(partial.check.title, "Review not repeated: a part of this PR was not reviewed");
  assert.ok(!partial.check.text.includes("pr-agents-severity"));
  assert.match(partial.check.text, /^A part of this PR was not reviewed\.$/m);
  assert.equal(partial.state.partial, true);
});

test("a finding without a thread that is fixed stays in the state, not in the table", async () => {
  const stored = (n: number, status: CheckFinding["status"]): CheckFinding => ({
    id: String(n).padStart(12, "0"), run: "r0", severity: "nit", category: "api", path: "b.js", line: n + 1, title: `Title ${n}`, detail: "D", status });
  const findings = [stored(0, "open"), stored(1, "fixed"), stored(2, "open")];
  const known = findings.map(({ detail, ...f }) => sampleKnown({ ...f, body: detail, inline: false }));
  const { names, check, state } = await run(reviewContext({ state: sampleState({ findings }), known }), sampleReview({ rechecks: [recheck({ id: findings[0]!.id })] }));
  assert.deepEqual(names, ["check"]);
  assert.equal(check.title, "1 nit");
  assert.ok(!check.text.includes("| Title 0 |") && check.text.includes("| Title 2 |"));
  assert.deepEqual(state.findings, [findings[2], { ...findings[0], status: "fixed" }, findings[1]]);

  const many = Array.from({ length: 29 }, (_, n) => sampleFinding({ id: String(100 + n).padStart(12, "0"), inline: false }));
  const full = await run(reviewContext({ state: sampleState({ findings }), known }), sampleReview({ findings: many }));
  assert.equal(full.state.findings.length, 30);
  assert.ok(full.state.findings.every((f) => f.status === "open"));
  // 2 open nits were there first. The limit drops one of them, not an important one.
  assert.deepEqual(full.state.findings.map((f) => f.severity), [...Array(29).fill("important"), "nit"]);
});

test("notes with file names are plain text", async () => {
  const { check } = await run(reviewContext(), sampleReview({ notes: ["Not reviewed: __x__/@ann/<b>.ts."], notPosted: { nit: 2, pre_existing: 0 } }));
  assert.ok(check.text.includes("- Not reviewed: \\_\\_x\\_\\_/@\u200bann/\\<\u200bb>.ts."));
  assert.match(check.text, /^Not posted: 2 nits$/m);
});

test("a GitHub error stops the writes, and the result says what was posted", async () => {
  const context = reviewContext({ known: [sampleKnown({ replies: [reply()] })] });
  const review = sampleReview({ findings: [sampleFinding(), sampleFinding({ id: B, inline: false })], rechecks: [recheck({ verdict: "not_fixed", reply: "x" })] });
  const down = new Error("500");
  const { names, published } = await run(context, review, { replyToComment: async () => { throw down; } });
  assert.deepEqual(names, ["review"]);
  assert.deepEqual(published, { findings: [sampleFinding()], githubError: down });
  // Without the name of the App each thread would look gone, and the check would say that there are no issues.
  const noSlug = await run(context, review, { appSlug: "" });
  assert.deepEqual(noSlug.names, []);
  assert.match(String(noSlug.published.githubError), /APP_SLUG/);
});

const cmd = (name: "review always" | "review once") => ({ trigger: "command" as const, command: { name, agent: "reviewer" as const, arg: "" } });
const sub = async (old: ReviewState | null, over: Partial<RunContext> = {}, fresh?: unknown) =>
  (await run(reviewContext({ state: old }, over), sampleReview(), fresh === undefined ? {} : { readState: async () => fresh })).state.subscription;

test("review always writes the subscription always, review once writes stopped", async () => {
  assert.equal(await sub(null, cmd("review always")), "always");
  assert.equal(await sub(sampleState({ subscription: "stopped" }), cmd("review always")), "always");
  assert.equal(await sub(sampleState({ subscription: "always" }), cmd("review once")), "stopped");
});

test("a push review keeps the old subscription, and leaves the field out when it is default", async () => {
  assert.equal(await sub(sampleState({ subscription: "always" })), "always");
  assert.equal(await sub(sampleState()), undefined);
  assert.equal(await sub(sampleState({ subscription: "default" })), undefined);
});

test("a complete review after incomplete ones keeps the subscription", async () => {
  const old = sampleState({ subscription: "always", incomplete: 1 });
  const { state } = await run(reviewContext({ state: old }), sampleReview({ incomplete: "cost" }));
  assert.equal(state.subscription, "always");
  assert.equal(await sub(old), "always");
});

test("a kept review keeps the subscription", async () => {
  const { state } = await run(reviewContext({ state: sampleState({ subscription: "always" }) }), { kind: "kept", fingerprint: sampleState().reviewed!.fingerprint });
  assert.equal(state.subscription, "always");
});

test("publish keeps a subscription that changed during the run", async (t) => {
  const fresh = sampleState({ subscription: "stopped" });
  assert.equal(await sub(sampleState(), {}, fresh), "stopped");
  // A command is newer than the marker.
  assert.equal(await sub(sampleState(), cmd("review always"), fresh), "always");
  // A stop that came during a kept run.
  const { state } = await run(reviewContext({ state: sampleState({ subscription: "always" }) }),
    { kind: "kept", fingerprint: sampleState().reviewed!.fingerprint }, { readState: async () => fresh });
  assert.equal(state.subscription, "stopped");
  // The read fails: keep the value of the context, and still publish.
  t.mock.method(console, "warn", () => {});
  const failed = await run(reviewContext({ state: sampleState({ subscription: "always" }) }), sampleReview(), { readState: async () => { throw new Error("down"); } });
  assert.equal(failed.state.subscription, "always");
  assert.equal(failed.published.githubError, undefined);
});
