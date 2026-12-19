import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { PrData } from "../src/github.ts";
import { type AttemptRow, InvalidResult, type Problem, type StewardResult, type Watch, WATCH_LABEL, WORK_LABEL } from "../src/steward.ts";
import type { checkBundle, pushHead } from "../src/steward-git.ts";
import { guard } from "../src/steward-guard.ts";
import { publishSteward, type StewardPublishInput } from "../src/steward-publish.ts";
import { sampleAttempt, sampleContext, samplePlan, sampleWatch } from "./samples.ts";

const HEAD = "a".repeat(40);
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const STARTED = "2026-12-15T11:00:00.000Z";
const NOW = new Date("2026-12-15T11:20:00Z");
const quiet = (t: TestContext) => t.mock.method(console, "warn", () => {});

const check = (name: string, jobIds = [11]): Problem => ({
  kind: "check", key: `check:1:${name}`, label: `check \`${name}\``, earlier: [], title: "t", summary: "s", url: "u", workflow: "CI",
  failsOnBase: false, passedBefore: false, jobIds, log: "",
});
type Answer = StewardResult["problems"][number];
const answer = (name: string, a: Answer["answer"], o: Partial<Answer> = {}): Answer =>
  ({ key: `check:1:${name}`, answer: a, commit: null, subject: "", text: `Text of ${name}.`, ...o });
const fixed = (name: string, commit: string) => answer(name, "fixed", { commit, subject: "model subject" });

interface Over {
  problems?: Problem[];
  answers?: Answer[];
  result?: null;
  cancelled?: boolean;
  pr?: Partial<PrData>;
  watch?: Partial<Watch> | "none" | null;
  history?: { attempts: AttemptRow[] } | null;
  saved?: boolean;
  /** The answer of each save in turn; `saved` after the end of the list. */
  saves?: boolean[];
  check?: typeof checkBundle;
  push?: ReturnType<typeof pushHead> | Error;
  commits?: ReturnType<typeof checkBundle>;
  resolveFails?: boolean;
  replyFailsFirst?: boolean;
  commentFails?: boolean;
}

function setup(o: Over = {}) {
  const log: [string, ...any[]][] = [];
  const add = (name: string, value?: unknown) => async (...args: unknown[]): Promise<any> => (log.push([name, ...args]), value);
  const problems = o.problems ?? [check("a"), check("b")];
  const plan = samplePlan({ problems, startedAt: STARTED });
  const commits = o.commits ?? [{ sha: C1, subject: "fix: the commit subject", key: "check:1:a", merge: false }];
  const watch = () => (o.watch === null || o.watch === "none" ? o.watch : sampleWatch({ comment_id: 99, ...o.watch }));
  const input: StewardPublishInput = {
    context: sampleContext({ agent: "steward", trigger: "ci_completed", command: null, commentText: "", commentId: null, input: plan }),
    plan,
    result: o.result === null ? null : { problems: o.answers ?? [fixed("a", C1), answer("b", "failed")] },
    cancelled: o.cancelled ?? false, resultDir: "/tmp/none", runUrl: "https://run",
    gh: {
      pr: async () => ({
        number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "B", author: { login: "ann", isBot: false }, headSha: HEAD, headRef: "feat",
        baseSha: "b".repeat(40), baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: [WATCH_LABEL, WORK_LABEL], reviewers: [], ...o.pr,
      }),
      comment: async (...args: unknown[]) => { log.push(["comment", ...args]); if (o.commentFails) throw new Error("503"); },
      removeLabel: add("removeLabel"), upsertComment: add("upsertComment", 99), rerunJob: add("rerunJob"),
      replyToComment: async (...args: unknown[]) => { log.push(["replyToComment", ...args]); if (o.replyFailsFirst && log.filter((l) => l[0] === "replyToComment").length === 1) throw new Error("503"); },
      resolveThread: async (id: string) => { log.push(["resolveThread", id]); if (o.resolveFails) throw new Error("no"); },
    },
    store: {
      watch: async () => watch(),
      history: async () => (o.history === null ? null : { attempts: [], signals: [], ...o.history }),
      // A copy: publish changes the rows after a save.
      saveAttempts: async (rows: AttemptRow[]) => {
        const i = log.filter((l) => l[0] === "saveAttempts").length;
        log.push(["saveAttempts", structuredClone(rows)]);
        return o.saves?.[i] ?? o.saved ?? true;
      },
      saveWatch: async () => true,
    },
    remote: { url: "https://github.com/o/r.git", token: null },
    now: () => NOW,
    checkBundle: o.check ?? (() => commits),
    pushHead: (_job, sha) => {
      log.push(["pushHead", sha]);
      if (o.push instanceof Error) throw o.push;
      return o.push ?? { state: "pushed" };
    },
  };
  const names = () => log.map((l) => l[0]);
  const rows = (i = 0): Pick<AttemptRow, "key" | "result" | "commit_sha">[] =>
    log.filter((l) => l[0] === "saveAttempts")[i]![1].map((r: AttemptRow) => ({ key: r.key, result: r.result, commit_sha: r.commit_sha }));
  const comments = () => log.filter((l) => l[0] === "comment").map((l) => l[2] as string);
  const status = () => /\*\*Now:\*\* (.*)/.exec(log.find((l) => l[0] === "upsertComment")![3].replaceAll("​", ""))![1];
  return { input, log, names, rows, comments, status, run: () => publishSteward(input) };
}

test("a fix is saved, pushed and reported in this order", async () => {
  const s = setup();
  assert.deepEqual(await s.run(), { status: "done", githubError: undefined });
  assert.deepEqual(s.names(), ["saveAttempts", "pushHead", "comment", "removeLabel", "upsertComment"]);
  assert.deepEqual(s.rows(), [{ key: "check:1:a", result: "pushed", commit_sha: C1 }, { key: "check:1:b", result: "failed", commit_sha: null }]);
  const saved = s.log[0]![1] as AttemptRow[];
  // The start of the run: a person who pushed during the run starts the counts after these rows.
  assert.ok(saved.every((r) => r.created_at === STARTED && r.head_sha === HEAD && r.run_id === s.input.context.runId));
  assert.deepEqual(s.log[1], ["pushHead", C1]);
  // The subject comes from the commit, not from the result.
  assert.match(s.comments()[0]!, /^Pushed 1 fix:\n- `1111111` fix: the commit subject \(check `a`\)/);
  assert.deepEqual(s.log[3], ["removeLabel", 7, WORK_LABEL]);
  assert.equal(s.status(), "waiting for the checks of my push");
  assert.match(s.log[4]![3], /1 of 5/);
});

test("no push when the state changed", async () => {
  const rows: [string, Over][] = [
    ["stopped during the run", { watch: { status: "stopped" } }],
    ["label gone", { pr: { labels: [WORK_LABEL] } }],
    ["PR closed", { pr: { state: "closed" } }],
    ["opt-out marker added", { pr: { body: "x <!-- pr-agents-disable: steward -->" } }],
    ["another head commit", { pr: { headSha: "f".repeat(40) } }],
    ["a pause", { history: { attempts: [1, 2, 3, 4, 5].map((i) => sampleAttempt({ run_id: `r${i}`, created_at: `2026-12-15T11:1${i}:00Z` })) } }],
    ["the store gives null", { history: null }],
    ["the watch gives null", { watch: null }],
    ["saveAttempts gives false", { saved: false }],
  ];
  for (const [name, over] of rows) {
    const s = setup(over);
    await s.run();
    assert.ok(!s.names().includes("pushHead"), name);
    assert.ok(!s.names().includes("comment"), name);
    assert.ok(s.names().includes("removeLabel"), name);
    if (name !== "saveAttempts gives false") assert.deepEqual(s.rows()[0], { key: "check:1:a", result: "dropped", commit_sha: C1 }, name);
  }
});

test("a push by a person in between drops the fixes and counts no attempt", async () => {
  const s = setup({ push: { state: "moved" } });
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "pushHead", "saveAttempts", "removeLabel", "upsertComment"]);
  assert.deepEqual(s.rows(1)[0], { key: "check:1:a", result: "dropped", commit_sha: C1 });
});

test("a push that GitHub refuses counts and gets a comment", async (t) => {
  quiet(t);
  const s = setup({ push: { state: "refused", reason: "[remote rejected] protected branch @ann" } });
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "pushHead", "saveAttempts", "comment", "removeLabel", "upsertComment"]);
  assert.deepEqual(s.rows(1)[0], { key: "check:1:a", result: "failed", commit_sha: C1 });
  assert.match(s.comments()[0]!, /refused my push/);
  assert.match(s.comments()[0]!, /protected branch/);
  assert.ok(!s.comments()[0]!.includes("@ann"));
  // A push that throws is not known to be on the branch, so it counts the same way.
  const thrown = setup({ push: new Error("network") });
  await thrown.run();
  assert.equal(thrown.rows(1)[0]!.result, "failed");
});

test("a hostile bundle counts for each problem and gets 1 comment", async (t) => {
  quiet(t);
  const s = setup({ check: () => { throw new InvalidResult("bad"); } });
  assert.deepEqual(await s.run(), { status: "invalid_result", githubError: undefined });
  assert.deepEqual(s.names(), ["saveAttempts", "comment", "removeLabel", "upsertComment"]);
  assert.deepEqual(s.rows().map((r) => r.result), ["failed", "failed"]);
  assert.deepEqual(s.comments(), ["The Steward run failed. Nothing was pushed. See the [log](https://run)."]);
  assert.equal(s.status(), "the last run failed");
});

test("another error of the bundle check is a failed run, or a move when the branch moved", async (t) => {
  quiet(t);
  const error = new Error("fetch failed");
  const s = setup({ check: () => { throw error; } });
  assert.deepEqual(await s.run(), { status: "done", githubError: error });
  assert.deepEqual(s.names(), ["saveAttempts", "comment", "removeLabel", "upsertComment"]);
  assert.deepEqual(s.rows().map((r) => r.result), ["failed", "failed"]);
  const moved = setup({ check: () => { throw error; }, pr: { headSha: "f".repeat(40) } });
  assert.deepEqual(await moved.run(), { status: "done", githubError: undefined });
  assert.deepEqual(moved.names(), ["saveAttempts", "removeLabel", "upsertComment"]);
  // The commit was not checked, so the row does not name it.
  assert.deepEqual(moved.rows(), [{ key: "check:1:a", result: "dropped", commit_sha: null }, { key: "check:1:b", result: "failed", commit_sha: null }]);
});

test("a run without a result counts for each problem", async () => {
  const s = setup({ result: null, check: () => assert.fail("checkBundle") });
  assert.deepEqual(await s.run(), { status: "done", githubError: undefined });
  assert.deepEqual(s.rows().map((r) => r.result), ["failed", "failed"]);
  assert.deepEqual(s.names(), ["saveAttempts", "comment", "removeLabel", "upsertComment"]);
});

test("a result that says not_started for all counts for the first problem", async () => {
  const s = setup({ answers: [answer("a", "not_started"), answer("b", "not_started")], check: () => assert.fail("checkBundle") });
  await s.run();
  assert.deepEqual(s.rows(), [{ key: "check:1:a", result: "failed", commit_sha: null }]);
  assert.deepEqual(s.names(), ["saveAttempts", "removeLabel", "upsertComment"]);
  // already_fixed counts nothing, but an explanation is enough.
  const t = setup({ answers: [answer("a", "already_fixed"), answer("b", "cannot_fix")] });
  await t.run();
  assert.deepEqual(t.rows(), [{ key: "check:1:b", result: "explained", commit_sha: null }]);
});

test("a push after a fix command during the run counts after that fix", async () => {
  const fixAt = "2026-12-15T11:05:00.000Z";
  const s = setup({ watch: { fix_at: fixAt, person_at: "2026-12-15T10:00:00Z" } });
  await s.run();
  const saved = s.log[0]![1] as AttemptRow[];
  assert.ok(saved.every((r) => Date.parse(r.created_at) > Date.parse(fixAt)), JSON.stringify(saved.map((r) => r.created_at)));
  const { pushesInRow } = guard({ watch: sampleWatch({ fix_at: fixAt }), attempts: saved, signals: [] }, new Date("2026-12-15T11:10:00Z"));
  assert.equal(pushesInRow, 1);
});

test("flaky for a check without Actions jobs restarts nothing and is explained", async () => {
  const s = setup({ problems: [check("a", [])], answers: [answer("a", "flaky")] });
  await s.run();
  assert.deepEqual(s.rows(), [{ key: "check:1:a", result: "explained", commit_sha: null }]);
  assert.ok(!s.names().includes("rerunJob"));
  assert.match(s.comments()[0]!, /A person must decide/);
});

test("flaky restarts the jobs 1 time, and the second time it is explained", async () => {
  const problems = [check("a", [11, 12])];
  const first = setup({ problems, answers: [answer("a", "flaky")] });
  await first.run();
  assert.deepEqual(first.rows(), [{ key: "check:1:a", result: "flaky", commit_sha: null }]);
  assert.deepEqual(first.names(), ["saveAttempts", "rerunJob", "rerunJob", "removeLabel", "upsertComment"]);
  assert.deepEqual(first.log.filter((l) => l[0] === "rerunJob").map((l) => l[1]), [11, 12]);
  assert.equal(first.status(), "waiting for the jobs that I started again");

  const before = { attempts: [sampleAttempt({ key: "check:1:a", result: "flaky", head_sha: HEAD, commit_sha: null, created_at: "2026-12-15T10:59:00Z" })] };
  const second = setup({ problems, answers: [answer("a", "flaky")], history: before });
  await second.run();
  assert.deepEqual(second.rows(), [{ key: "check:1:a", result: "explained", commit_sha: null }]);
  assert.deepEqual(second.names(), ["saveAttempts", "comment", "removeLabel", "upsertComment"]);
  assert.match(second.comments()[0]!, /failed again after I started it again/);
  // On a new head commit, the check can be flaky again.
  const other = setup({ problems, answers: [answer("a", "flaky")], history: { attempts: [{ ...before.attempts[0]!, head_sha: "e".repeat(40) }] } });
  await other.run();
  assert.equal(other.rows()[0]!.result, "flaky");
});

test("all explanations are in 1 comment", async () => {
  const s = setup({
    problems: [check("a"), check("b"), check("c")],
    answers: [fixed("a", C1), answer("b", "not_ours", { text: "Ask @bob. <!-- pr-agents-state:v1 {} -->" }), answer("c", "cannot_fix")],
  });
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "pushHead", "comment", "comment", "removeLabel", "upsertComment"]);
  const [pushed, explained] = s.comments();
  assert.match(pushed!, /^Pushed 1 fix/);
  for (const part of ["check `b`", "check `c`", "Text of c.", "not in the code of this PR", "A person must decide"]) assert.ok(explained!.includes(part), part);
  assert.ok(!explained!.includes("@bob") && !explained!.includes("<!--"));
});

test("the working label goes away after a success, a failure and a cancel", async () => {
  const boom = new Error("500");
  for (const over of [{}, { result: null }, { cancelled: true }, { pr: { state: "closed" as const } }] as Over[]) {
    const s = setup(over);
    await s.run();
    assert.deepEqual(s.log.filter((l) => l[0] === "removeLabel"), [["removeLabel", 7, WORK_LABEL]]);
  }
  // A GitHub error comes back after the label is gone and the status is written.
  const s = setup();
  s.input.gh.comment = async () => { throw boom; };
  assert.deepEqual(await s.run(), { status: "done", githubError: boom });
  assert.deepEqual(s.names(), ["saveAttempts", "pushHead", "removeLabel", "upsertComment"]);
});

test("a cancelled run pushes nothing and counts nothing", async () => {
  const s = setup({ cancelled: true, check: () => assert.fail("checkBundle") });
  assert.deepEqual(await s.run(), { status: "done", githubError: undefined });
  assert.deepEqual(s.names(), ["removeLabel", "upsertComment"]);
  assert.equal(s.status(), "the last run was cancelled");
});

test("a status comment that is gone is posted again, and a watch that is gone gets none", async () => {
  const saved: unknown[] = [];
  const s = setup();
  s.input.gh.upsertComment = async () => 123;
  s.input.store.saveWatch = async (_repo, _pr, change) => (saved.push(change), true);
  await s.run();
  assert.deepEqual(saved.at(-1), { comment_id: 123 });
  const none = setup({ watch: "none" });
  await none.run();
  assert.ok(!none.names().includes("upsertComment"));
});

const thread = (): Problem => ({
  kind: "comment", key: "comment:5", label: "review comment in src/cart.js:12", earlier: [], threadId: "T_1", commentId: 5, newestId: 8,
  path: "src/cart.js", line: 12, outdated: false, hunk: "@@", comments: [{ id: 5, author: "ann", body: "rename" }],
});
const said = (a: Answer["answer"], o: Partial<Answer> = {}): Answer => ({ key: "comment:5", answer: a, commit: null, subject: "", text: "Renamed `total`.", ...o });
const COMMIT = [{ sha: C1, subject: "fix: rename", key: "comment:5", merge: false }];
const rowsFull = (s: ReturnType<typeof setup>, i = 0): AttemptRow[] => s.log.filter((l) => l[0] === "saveAttempts")[i]![1];

test("a fixed comment is pushed, then answered in the thread, and the thread is resolved", async () => {
  const s = setup({ problems: [thread()], answers: [said("fixed", { commit: C1, subject: "fix: rename" })], commits: COMMIT });
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "pushHead", "saveAttempts", "comment", "replyToComment", "resolveThread", "removeLabel", "upsertComment"]);
  assert.match(s.comments()[0]!, /review comment in src\/cart\.js:12/);
  assert.deepEqual(s.log[4]!.slice(0, 3), ["replyToComment", 7, 5]);
  assert.match(s.log[4]![3], /^Done in `1111111`: Renamed `total`\.\nTo undo: `git revert 1111111`, then push\./);
  assert.deepEqual(s.log[5], ["resolveThread", "T_1"]);
  // Failed until the push works, then pushed.
  assert.equal(rowsFull(s, 0)[0]!.result, "failed");
  assert.equal(rowsFull(s, 1)[0]!.result, "pushed");
  assert.equal(rowsFull(s, 1)[0]!.comment_id, 8);
});

test("a comment that is too large gets 1 reply in the thread, no push, no resolve and no comment on the PR", async () => {
  const s = setup({ problems: [thread()], answers: [said("too_large", { text: "It touches 30 files." })], commits: [] });
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "replyToComment", "removeLabel", "upsertComment"]);
  assert.match(s.log[1]![3], /^I did not change the code\. This is larger than a small fix\./);
  assert.equal(rowsFull(s)[0]!.result, "explained");
  assert.equal(rowsFull(s)[0]!.comment_id, 8);
});

test("no_change with an empty text gets the fallback reply, and the row is explained", async () => {
  const s = setup({ problems: [thread()], answers: [said("no_change", { text: "" })], commits: [] });
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "replyToComment", "removeLabel", "upsertComment"]);
  assert.equal(s.log[1]![3], "I made no change.");
  assert.equal(rowsFull(s)[0]!.result, "explained");
});

test("a failed push comment does not skip the thread reply and the resolve, and the error is reported", async () => {
  const s = setup({ problems: [thread()], answers: [said("fixed", { commit: C1, subject: "fix: rename" })], commits: COMMIT, commentFails: true });
  const r = await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "pushHead", "saveAttempts", "comment", "replyToComment", "resolveThread", "removeLabel", "upsertComment"]);
  assert.equal((r.githubError as Error).message, "503");
});

test("a refused push gives no reply and no resolve, and the row is failed", async (t) => {
  quiet(t);
  const s = setup({ problems: [thread()], answers: [said("fixed", { commit: C1 })], commits: COMMIT, push: { state: "refused", reason: "no" } });
  await s.run();
  assert.ok(!s.names().includes("replyToComment") && !s.names().includes("resolveThread"));
  assert.equal(rowsFull(s, 1)[0]!.result, "failed");
});

test("a comment fix is dropped, with no reply, when a person pushed during the run", async () => {
  const s = setup({ problems: [thread()], answers: [said("fixed", { commit: C1 })], commits: COMMIT, pr: { headSha: "f".repeat(40) } });
  await s.run();
  assert.ok(!s.names().includes("replyToComment"));
  assert.equal(rowsFull(s)[0]!.result, "dropped");
});

test("a resolve that fails is logged and does not fail the run", async (t) => {
  quiet(t);
  const s = setup({ problems: [thread()], answers: [said("fixed", { commit: C1 })], commits: COMMIT, resolveFails: true });
  assert.deepEqual(await s.run(), { status: "done", githubError: undefined });
  assert.ok(s.names().includes("upsertComment"));
});

test("a failing reply does not stop the other replies, the resolves and the reruns", async (t) => {
  quiet(t);
  const second: Problem = { ...(thread() as Extract<Problem, { kind: "comment" }>), key: "comment:6", threadId: "T_2", commentId: 6, newestId: 9 };
  const s = setup({
    problems: [thread(), second, check("a")], replyFailsFirst: true,
    answers: [said("fixed", { commit: C1 }), { ...said("fixed", { commit: C2 }), key: "comment:6" }, answer("a", "flaky")],
    commits: [{ sha: C1, subject: "fix: one", key: "comment:5", merge: false }, { sha: C2, subject: "fix: two", key: "comment:6", merge: false }],
  });
  assert.deepEqual(await s.run(), { status: "done", githubError: undefined });
  assert.deepEqual(s.names().filter((n) => ["replyToComment", "resolveThread", "rerunJob"].includes(n)),
    ["replyToComment", "resolveThread", "replyToComment", "resolveThread", "rerunJob"]);
});

const instr = (): Problem => ({ kind: "instruction", key: "instruction:9", label: "your instruction", earlier: [], commentId: 9, text: "rename @alice's lastItems" });
const iSaid = (a: Answer["answer"], o: Partial<Answer> = {}): Answer => ({ key: "instruction:9", answer: a, commit: null, subject: "", text: "Done.", ...o });
const ICOMMIT = [{ sha: C1, subject: "fix: rename", key: "instruction:9", merge: false }];

test("a fixed instruction is pushed, then answered in 1 new PR comment", async () => {
  const s = setup({ problems: [instr()], answers: [iSaid("fixed", { commit: C1 })], commits: ICOMMIT });
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "pushHead", "comment", "comment", "removeLabel", "upsertComment"]);
  assert.match(s.comments()[0]!, /your instruction/);
  assert.match(s.comments()[1]!, /^\*\*Your instruction:\*\* rename @\u200balice's lastItems\n\nDone in `1111111`/);
  assert.equal(rowsFull(s)[0]!.result, "pushed");
  assert.equal(rowsFull(s)[0]!.instruction_id, 9);
});

test("steering gives a steering row and 1 reply, no push", async () => {
  const s = setup({ problems: [instr()], answers: [iSaid("steering")], commits: [] });
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "comment", "removeLabel", "upsertComment"]);
  assert.match(s.comments()[0]!, /I follow this instruction in the next runs/);
  assert.equal(rowsFull(s)[0]!.result, "steering");
  assert.equal(rowsFull(s)[0]!.instruction_id, 9);
});

test("a skipped problem gets a row with the instruction id, no comment and no explanation", async () => {
  const s = setup({ problems: [check("a")], answers: [answer("a", "skipped")], commits: [] });
  s.input.plan.steering = { id: 9, text: "only tests" };
  await s.run();
  assert.deepEqual(s.names(), ["saveAttempts", "removeLabel", "upsertComment"]);
  assert.equal(rowsFull(s)[0]!.result, "skipped");
  assert.equal(rowsFull(s)[0]!.instruction_id, 9);
});

test("a refused push gives no instruction reply and a failed row", async (t) => {
  quiet(t);
  const s = setup({ problems: [instr()], answers: [iSaid("fixed", { commit: C1 })], commits: ICOMMIT, push: { state: "refused", reason: "no" } });
  await s.run();
  assert.equal(s.comments().length, 1);
  assert.equal(rowsFull(s, 1)[0]!.result, "failed");
});

test("an instruction run that is not live is dropped, with no reply", async () => {
  const s = setup({ problems: [instr()], answers: [iSaid("no_change")], commits: [], pr: { headSha: "f".repeat(40) } });
  await s.run();
  assert.ok(!s.names().includes("comment"));
  assert.equal(rowsFull(s)[0]!.result, "dropped");
});

test("a failing instruction reply does not stop the steps after it", async (t) => {
  quiet(t);
  const s = setup({ problems: [instr(), check("a")], answers: [iSaid("no_change"), answer("a", "flaky")], commits: [], commentFails: true });
  await s.run();
  assert.ok(s.names().includes("rerunJob"));
});

test("steering and skipped answers of a run that is not live are saved without a comment", async () => {
  const off = { pr: { headSha: "f".repeat(40) } };
  const a = setup({ problems: [check("a")], answers: [answer("a", "skipped")], commits: [], ...off });
  a.input.plan.steering = { id: 9, text: "only tests" };
  await a.run();
  assert.ok(!a.names().includes("comment"));
  assert.deepEqual([rowsFull(a)[0]!.result, rowsFull(a)[0]!.instruction_id], ["skipped", 9]);
  const b = setup({ problems: [instr()], answers: [iSaid("steering")], commits: [], ...off });
  await b.run();
  assert.ok(!b.names().includes("comment"));
  assert.equal(rowsFull(b)[0]!.result, "dropped");
});

test("steering given in this run makes a later skipped answer a skipped row of that instruction", async () => {
  const s = setup({ problems: [instr(), check("a")], answers: [iSaid("steering"), answer("a", "skipped")], commits: [], watch: { instruction_id: 9, instruction: "rename" } });
  await s.run();
  assert.deepEqual(rowsFull(s).map((r) => [r.result, r.instruction_id]), [["steering", 9], ["skipped", 9]]);
  assert.equal(s.comments().length, 1);
  const status = s.log.find((l) => l[0] === "upsertComment")![3] as string;
  assert.match(status, /\*\*Instruction:\*\* rename/);
  assert.match(status, /skipped by the instruction: check `a`/);
});

test("the end-of-run status keeps the instruction files, the instruction and the skipped list", async () => {
  const s = setup({ problems: [check("a")], answers: [answer("a", "skipped")], commits: [], watch: { instruction_id: 9, instruction: "only tests" } });
  Object.assign(s.input.plan, { steering: { id: 9, text: "only tests" }, stewardRules: "rules", rules: [{ path: "CLAUDE.md", text: "x" }], skipped: ["check `old`"] });
  await s.run();
  const status = (s.log.find((l) => l[0] === "upsertComment")![3] as string).replaceAll("\u200b", "");
  assert.match(status, /I follow these instruction files: `\.pr-agents\/steward\.md`, `CLAUDE\.md`\./);
  assert.match(status, /\*\*Instruction:\*\* only tests/);
  assert.match(status, /skipped by the instruction: check `old`, check `a`/);
});

test("the end-of-run status leaves out a steering that a new fix command replaced during the run", async () => {
  for (const watch of [{ instruction_id: 12, instruction: "only lint" }, { instruction_id: null, instruction: null }]) {
    const s = setup({ problems: [check("a")], answers: [answer("a", "skipped")], commits: [], watch });
    s.input.plan.steering = { id: 9, text: "only tests" };
    await s.run();
    const status = s.log.find((l) => l[0] === "upsertComment")![3] as string;
    assert.doesNotMatch(status, /Instruction:/);
    assert.doesNotMatch(status, /only tests/);
  }
});

/** The guard of the next run, on the rows that the store kept: the last save that worked. */
const handledAfter = (s: ReturnType<typeof setup>, saves: boolean[]) => {
  const kept = s.log.filter((l) => l[0] === "saveAttempts").map((l) => l[1] as AttemptRow[]).filter((_, i) => saves[i] ?? true).at(-1)!;
  return guard({ watch: sampleWatch(), attempts: kept, signals: [] }, NOW).handled("comment:5", 8);
};

test("a refused push whose second save fails leaves the thread open for the next run, and logs an error", async (t) => {
  const warn = quiet(t);
  const saves = [true, false];
  const s = setup({ problems: [thread()], answers: [said("fixed", { commit: C1 })], commits: COMMIT, push: { state: "refused", reason: "no" }, saves });
  await s.run();
  assert.equal(rowsFull(s, 0)[0]!.result, "failed");
  assert.ok(!s.names().includes("replyToComment"));
  assert.equal(handledAfter(s, saves), false);
  assert.ok(warn.mock.calls.some((c) => /^::error::The save of the rows after the refused push failed/.test(c.arguments[0] as string)));
});

test("a push whose second save fails gives no reply and no resolve, so the next run answers the thread 1 time", async (t) => {
  quiet(t);
  const saves = [true, false];
  const s = setup({ problems: [thread()], answers: [said("fixed", { commit: C1 })], commits: COMMIT, saves });
  await s.run();
  assert.ok(s.names().includes("pushHead"));
  assert.ok(!s.names().includes("replyToComment") && !s.names().includes("resolveThread"));
  assert.equal(handledAfter(s, saves), false);
});

for (const a of ["too_large", "no_change", "cannot_fix"] as const) {
  test(`a failed reply for ${a} saves the row again as failed, so the next run plans the thread again`, async (t) => {
    quiet(t);
    const s = setup({ problems: [thread()], answers: [said(a)], commits: [], replyFailsFirst: true });
    await s.run();
    assert.deepEqual(s.names(), ["saveAttempts", "replyToComment", "saveAttempts", "removeLabel", "upsertComment"]);
    assert.equal(rowsFull(s, 0)[0]!.result, "explained");
    assert.equal(rowsFull(s, 1)[0]!.result, "failed");
    assert.equal(rowsFull(s, 1)[0]!.comment_id, 8);
    assert.equal(handledAfter(s, []), false);
  });
}

test("a reply that works saves no second time, and the thread stays handled", async () => {
  const s = setup({ problems: [thread()], answers: [said("too_large")], commits: [] });
  await s.run();
  assert.equal(s.names().filter((n) => n === "saveAttempts").length, 1);
  assert.equal(handledAfter(s, []), true);
});
