import assert from "node:assert/strict";
import { test } from "node:test";
import { guard, isAttempt, type History } from "../src/steward-guard.ts";
import { problemSchema, stewardPlanSchema, stewardResultSchema } from "../src/steward.ts";
import { sampleAttempt, samplePlan, sampleWatch } from "./samples.ts";

const T0 = Date.parse("2026-12-15T10:00:00Z");
const at = (n: number) => new Date(T0 + n * 60_000).toISOString();
const NOW = new Date(T0 + 30 * 60_000);
type Row = Parameters<typeof sampleAttempt>[0];
/** One row for each run, 1 minute apart, starting at minute 1. */
const rows = (n: number, over: Row = {}, from = 1) =>
  Array.from({ length: n }, (_, i) => sampleAttempt({ run_id: `run-${from + i}`, created_at: at(from + i), commit_sha: String(from + i).padStart(40, "0"), ...over }));
const hist = (attempts: History["attempts"], watch: Partial<History["watch"]> = {}, signals: History["signals"] = []): History =>
  ({ watch: sampleWatch(watch), attempts, signals });

test("3 pushed or failed attempts block a problem, and 2 do not", () => {
  assert.equal(guard(hist(rows(2)), NOW).blocked("check:test"), null);
  assert.equal(guard(hist(rows(3)), NOW).blocked("check:test"), "limit");
  assert.equal(guard(hist([...rows(1), ...rows(2, { result: "failed" }, 2)]), NOW).blocked("check:test"), "limit");
  assert.equal(guard(hist(rows(3)), NOW).blocked("check:other"), null);
});

test("flaky, dropped and explained do not count as attempts", () => {
  assert.equal(guard(hist(rows(3, { result: "flaky" })), NOW).blocked("check:test"), null);
  assert.equal(guard(hist(rows(3, { result: "dropped" })), NOW).blocked("check:test"), null);
});

test("a solved conflict does not count, but a failed one does", () => {
  const conflict = { key: "conflict", kind: "conflict" } as const;
  const solved = guard(hist(rows(3, conflict)), NOW);
  assert.equal(solved.blocked("conflict"), null);
  assert.equal(solved.pushesInRow, 3);
  assert.equal(guard(hist(rows(3, { ...conflict, result: "failed" })), NOW).blocked("conflict"), "limit");
});

test("an explanation blocks until a person pushes or uses fix", () => {
  const h = hist(rows(1, { result: "explained" }));
  assert.equal(guard(h, NOW).blocked("check:test"), "explained");
  assert.equal(guard({ ...h, watch: sampleWatch({ person_at: at(2) }) }, NOW).blocked("check:test"), null);
  assert.equal(guard({ ...h, watch: sampleWatch({ fix_at: at(2) }) }, NOW).blocked("check:test"), null);
});

test("a push by a person starts the attempts and the pushes in a row again, but not the hour", () => {
  const h = hist(rows(5), { person_at: at(6) });
  const g = guard(h, NOW);
  assert.equal(g.blocked("check:test"), null);
  assert.equal(g.pushesInRow, 0);
  assert.equal(g.pause, "in_hour");
});

test("fix starts all 3 counts again", () => {
  const g = guard(hist(rows(5), { fix_at: at(6) }), NOW);
  assert.deepEqual([g.blocked("check:test"), g.pushesInRow, g.pause], [null, 0, null]);
});

test("2 commits of 1 run are 1 push", () => {
  const two = [sampleAttempt({ key: "a" }), sampleAttempt({ key: "b" })];
  assert.equal(guard(hist(two), NOW).pushesInRow, 1);
});

test("5 pushes in a row pause, 4 do not; 5 in 61 minutes do not pause for the hour", () => {
  assert.equal(guard(hist(rows(4)), NOW).pause, null);
  assert.equal(guard(hist(rows(5)), NOW).pause, "in_row");
  // The person pushed at minute 100, so in_row is 0. The 5 pushes are 61 to 65 minutes before now.
  const old = rows(5, {}, 1);
  const later = new Date(T0 + 66 * 60_000);
  assert.equal(guard(hist(old, { person_at: at(0) }), later).pause, "in_row");
  assert.equal(guard(hist(old, { person_at: at(10) }), later).pause, null);
  assert.equal(guard(hist(old, { person_at: at(10) }), new Date(T0 + 60 * 60_000)).pause, "in_hour");
});

test("a revert blocks its problem also after a push by a person, until fix", () => {
  const attempts = rows(1);
  const signals = [{ repo: "o/r", pr: 7, commit_sha: attempts[0]!.commit_sha!, kind: "reverted" as const, at: at(5) }];
  const h = hist(attempts, { person_at: at(6) }, signals);
  assert.equal(guard(h, NOW).blocked("check:test"), "reverted");
  assert.equal(guard(h, NOW).blocked("check:other"), null);
  assert.equal(guard({ ...h, watch: sampleWatch({ fix_at: at(7) }) }, NOW).blocked("check:test"), null);
});

test("a limit comment is posted 1 time for each start of the counts", () => {
  const h = hist([...rows(3), ...rows(1, { result: "limit" }, 4), ...rows(1, { result: "limit", key: "pause:in_row", kind: "pause" }, 5)]);
  assert.equal(guard(h, NOW).limitPosted("check:test"), true);
  assert.equal(guard(h, NOW).limitPosted("pause:in_row"), true);
  assert.equal(guard(h, NOW).limitPosted("pause:in_hour"), false);
  assert.equal(guard({ ...h, watch: sampleWatch({ fix_at: at(6) }) }, NOW).limitPosted("check:test"), false);
});

test("a push by a person gives no second comment for the pause of the hour", () => {
  const posted = { result: "limit", kind: "pause" } as const;
  const h = hist([...rows(5), ...rows(1, { ...posted, key: "pause:in_hour" }, 6), ...rows(1, { ...posted, key: "pause:in_row" }, 6)], { person_at: at(7) });
  assert.equal(guard(h, NOW).limitPosted("pause:in_hour"), true);
  assert.equal(guard(h, NOW).limitPosted("pause:in_row"), false);
  assert.equal(guard(h, new Date(T0 + 67 * 60_000)).limitPosted("pause:in_hour"), false);
  assert.equal(guard({ ...h, watch: sampleWatch({ fix_at: at(7) }) }, NOW).limitPosted("pause:in_hour"), false);
});

test("a time that does not parse blocks and does not open the guard", () => {
  for (const g of [guard(hist(rows(5, { created_at: "bad" })), NOW), guard(hist(rows(5), { fix_at: "bad" }), NOW), guard(hist(rows(5), { person_at: "bad" }), NOW)]) {
    assert.equal(g.blocked("check:test"), "limit");
    assert.equal(g.pause, "in_row");
  }
  const attempts = rows(1);
  const signals = [{ repo: "o/r", pr: 7, commit_sha: attempts[0]!.commit_sha!, kind: "reverted" as const, at: "bad" }];
  assert.equal(guard(hist(attempts, {}, signals), NOW).blocked("check:test"), "reverted");
});

test("times are compared as times, not as text", () => {
  const h = hist(rows(3), { person_at: "2026-12-15T10:02:30+00:00" });
  assert.equal(guard(h, NOW).blocked("check:test"), null);
});

test("the Steward result refuses a commit that is no SHA, and long texts", () => {
  const ok = { key: "k", answer: "fixed", commit: "a".repeat(40), subject: "s", text: "t" };
  assert.ok(stewardResultSchema.parse({ problems: [ok] }));
  for (const bad of [{ commit: "HEAD" }, { commit: "--x" }, { subject: "s".repeat(101) }, { text: "t".repeat(2001) }])
    assert.throws(() => stewardResultSchema.parse({ problems: [{ ...ok, ...bad }] }));
});

test("the plan has 1 to 10 problems", () => {
  assert.ok(stewardPlanSchema.parse(samplePlan()));
  assert.throws(() => stewardPlanSchema.parse(samplePlan({ problems: [] })));
});

const commentProblem = {
  key: "comment:7", label: "review comment in a.ts:3", earlier: [], kind: "comment", threadId: "T1", commentId: 7, newestId: 9,
  path: "a.ts", line: 3, outdated: false, hunk: "@@ -1 +1 @@", comments: [{ id: 7, author: "ann", body: "rename this" }],
};

test("problemSchema parses a comment problem", () => {
  assert.equal(problemSchema.parse(commentProblem).kind, "comment");
});

test("a comment problem without comments is refused", () => {
  assert.throws(() => problemSchema.parse({ ...commentProblem, comments: [] }));
});

test("stewardResultSchema accepts too_large and no_change", () => {
  for (const answer of ["too_large", "no_change"]) {
    stewardResultSchema.parse({ problems: [{ key: "k", answer, commit: null, subject: "", text: "t" }] });
  }
});

test("a new person comment starts the counts of the thread again", () => {
  const h = hist(rows(3, { key: "comment:5", kind: "comment", result: "failed", comment_id: 10 }));
  assert.equal(guard(h, NOW).blocked("comment:5", 10), "limit");
  assert.equal(guard(h, NOW).blocked("comment:5", 11), null);
});

test("a new person comment removes the explained block", () => {
  const h = hist(rows(1, { key: "comment:5", kind: "comment", result: "explained", comment_id: 10 }));
  assert.equal(guard(h, NOW).blocked("comment:5", 10), "explained");
  assert.equal(guard(h, NOW).blocked("comment:5", 12), null);
});

test("handled stays after a push by a person", () => {
  const h = hist(rows(1, { key: "comment:5", kind: "comment", result: "explained", comment_id: 10 }), { person_at: at(5) });
  assert.equal(guard(h, NOW).handled("comment:5", 10), true);
  assert.equal(guard(h, NOW).handled("comment:5", 11), false);
});

test("a failed row does not handle a thread", () => {
  const h = hist(rows(2, { key: "comment:5", kind: "comment", result: "failed", comment_id: 10 }));
  assert.equal(guard(h, NOW).handled("comment:5", 10), false);
});

test("a reverted fix stays blocked after a newer person comment", () => {
  const sha = "7".repeat(40);
  const h = hist(rows(1, { key: "comment:5", kind: "comment", comment_id: 10, commit_sha: sha }), {}, [{ kind: "reverted", commit_sha: sha, at: at(3) } as History["signals"][number]]);
  assert.equal(guard(h, NOW).blocked("comment:5", 12), "reverted");
});

test("blocked with a newest comment still respects person_at", () => {
  const h = hist(rows(3, { key: "comment:5", kind: "comment", result: "failed", comment_id: 10 }), { person_at: at(5) });
  assert.equal(guard(h, NOW).blocked("comment:5", 10), null);
});

test("a pushed row handles a thread", () => {
  const h = hist(rows(1, { key: "comment:5", kind: "comment", result: "pushed", comment_id: 10 }));
  assert.equal(guard(h, NOW).handled("comment:5", 10), true);
});

test("skipped and steering rows are not attempts and not pushes", () => {
  assert.equal(isAttempt(sampleAttempt({ result: "skipped" })), false);
  assert.equal(isAttempt(sampleAttempt({ result: "steering" })), false);
  assert.equal(guard(hist(rows(3, { result: "skipped" })), NOW).blocked("check:test"), null);
  assert.equal(guard(hist(rows(5, { result: "steering" })), NOW).pushesInRow, 0);
});

test("a plan without stewardRules and steering parses with both null", () => {
  const plan = stewardPlanSchema.parse(samplePlan());
  assert.equal(plan.stewardRules, null);
  assert.equal(plan.steering, null);
});
