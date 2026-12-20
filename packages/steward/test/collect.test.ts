import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readArtifact, type RunContext, writeArtifact } from "../../core/src/artifacts.ts";
import { ACTIONS_APP_ID, type RawChecks } from "../../core/src/checks.ts";
import { encodeFindingMarker, type ReviewState, type Severity } from "../../core/src/findings.ts";
import type { GitHub, HumanThread, PrData, Thread } from "../../core/src/github.ts";
import type { CollectTools } from "../../core/src/handlers.ts";
import { type AttemptRow, type SignalRow, stewardPlanSchema, type StewardPlan, type Watch, WATCH_LABEL, WORK_LABEL } from "../../core/src/steward.ts";
import { renderUpdateNever } from "../../core/src/steward-render.ts";
import { sampleAttempt, sampleContext, sampleState, sampleWatch } from "../../core/test/samples.ts";
import { planSteward } from "../src/collect.ts";

const HEAD = "1".repeat(40);
const BASE = "2".repeat(40);
const OURS = "c".repeat(40);
const NOW = new Date("2026-12-15T10:30:00Z");
const prData = (over: Partial<PrData> = {}): PrData => ({
  number: 7, state: "open", isDraft: false, isFork: false, title: "New title", body: "", author: { login: "ann", isBot: false },
  headSha: HEAD, headRef: "feat", baseSha: BASE, baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: [WATCH_LABEL], reviewers: [], ...over,
});

let id = 0;
type Run = RawChecks["checkRuns"][number];
const run = (name: string, over: Partial<Run> = {}): Run => ({
  id: ++id, name, status: "completed", conclusion: "failure", startedAt: "2026-12-15T10:20:00Z", appId: ACTIONS_APP_ID, appSlug: "github-actions",
  suiteId: 1, title: `${name} failed`, summary: "", url: "https://x", ...over,
});
const running = { status: "in_progress", conclusion: null };
const reviewed = run("PR Agents Review", { appId: 10, appSlug: "rev", suiteId: 2, conclusion: "success" });
const reviewerJob = run("reviewer / execute / agent", { suiteId: 3, ...running });
const raw = (...checkRuns: Run[]): RawChecks => ({
  checkRuns, statuses: [],
  workflowRuns: [{ id: 1, name: "CI", suiteId: 1, event: "push" }, { id: 2, name: "PR Agents", suiteId: 3, event: "pull_request" }],
});
const key = (name: string) => `check:${ACTIONS_APP_ID}:${name}`;
const thread = (n: string, over: Partial<Thread> = {}, severity: Severity = "important"): Thread => ({
  threadId: n, commentId: 1, path: "src/a.js", line: 5, isResolved: false, resolvedBy: null, reactions: [], replies: [],
  body: `**Bug ${n}**\n\nWrong.\n\n${encodeFindingMarker({ id: n.repeat(12), severity, category: "logic", run: "r" })}`, ...over,
});

interface Over {
  pr?: Partial<PrData>; watch?: Partial<Watch> | "none" | null; history?: { attempts?: AttemptRow[]; signals?: SignalRow[] } | null;
  mergeable?: boolean | null; checks?: RawChecks[]; base?: RawChecks; threads?: Thread[]; state?: ReviewState | null; cost?: number | null;
  started?: boolean; push?: RunContext["push"]; commits?: object[]; commentId?: number; permission?: string; saved?: boolean; gh?: object;
  humanThreads?: HumanThread[]; permissions?: Record<string, string>;
}
/** Records each write in the order of the calls. */
function setup(over: Over = {}) {
  const log: [string, ...any[]][] = [];
  const add = (name: string, answer?: unknown) => async (...args: unknown[]) => { log.push([name, ...args]); return answer as any; };
  const waits: number[] = [];
  const reads: string[] = [];
  const threadReads: number[] = [];
  const checks = [...(over.checks ?? [raw()])];
  const gh = {
    pr: async () => prData(over.pr), waitMergeable: async () => (over.mergeable === undefined ? true : over.mergeable),
    rawChecks: async (sha: string) => { reads.push(sha); return sha === BASE ? over.base ?? raw() : checks.length > 1 ? checks.shift()! : checks[0]!; },
    jobLog: async (job: number, max: number) => `log ${job} ${max}`,
    prCommits: async () => over.commits ?? [], patches: async () => [], commitPatches: async () => [],
    changedPaths: async () => ["src/a.js"], defaultBranchPaths: async () => ["CLAUDE.md", "REVIEW.md"],
    defaultBranchFile: async (path: string) => (path.endsWith(".yml") ? 'on: { workflow_run: { workflows: ["CI"] } }' : `text of ${path}`),
    humanThreads: async () => { threadReads.push(1); return over.humanThreads ?? []; },
    permission: async (l: string) => over.permissions?.[l] ?? "write",
    comment: add("comment"), addLabel: add("addLabel"), upsertComment: add("status", over.commentId ?? 99), ...over.gh,
  } as unknown as GitHub;
  const state = over.state === undefined ? sampleState({ reviewed: { sha: HEAD, baseRef: "main", fingerprint: "f" } }) : over.state;
  const reviewerGh = { ...gh, defaultBranchProtected: async () => true, readState: async () => state, reviewThreads: async () => over.threads ?? [], permission: async () => over.permission ?? "write" } as unknown as GitHub;
  const opened: unknown[] = [];
  const history = over.history === null ? null : { attempts: [], signals: [], ...over.history };
  const tools: CollectTools = {
    ownAppIds: [10, 11, 12],
    as: (...args) => { opened.push(args); return reviewerGh; },
    store: {
      watch: async () => (over.watch === null || over.watch === "none" ? over.watch : sampleWatch({ comment_id: 99, ...over.watch })),
      history: async () => history,
      monthCost: async () => (over.cost === undefined ? 0 : over.cost),
      startRun: add("startRun", over.started ?? true), finishRun: add("finishRun"), saveWatch: add("saveWatch", over.saved ?? true), saveAttempts: add("saveAttempts", over.saved ?? true), saveSignals: add("saveSignals", over.saved ?? true),
    } as Partial<CollectTools["store"]> as CollectTools["store"],
  };
  const context = sampleContext({ agent: "steward", trigger: "ci_completed", command: null, commentText: "", commentId: null, ...(over.push ? { push: over.push } : {}) });
  const plan = async () => {
    const out = await planSteward(context, gh, tools, { now: () => NOW, wait: async (ms) => void waits.push(ms) });
    return out && { pr: out.pr!, plan: stewardPlanSchema.parse(out.input) };
  };
  return { plan, log, /** Without the write that proves that the store saves, see the status comment. */
    names: () => log.filter((l) => !(l[0] === "saveWatch" && l[3].comment_id === 99)).map((l) => l[0]), args: (name: string) => log.filter((l) => l[0] === name).map((l) => l.slice(1)), waits, reads, threadReads, opened, context, gh, store: tools.store };
}
/** The "Now" line of the status comment, without invisible characters. */
const now = (s: ReturnType<typeof setup>) => {
  assert.equal(s.args("status").length, 1);
  return /\*\*Now:\*\* (.*)/.exec(s.args("status")[0]![2].replaceAll("​", ""))![1]!;
};
const keys = (out: { plan: StewardPlan } | null) => out!.plan.problems.map((p) => p.key);
const failed = (n: number, over: Partial<AttemptRow> = {}) => Array.from({ length: n }, (_, i) =>
  sampleAttempt({ run_id: `r${i}`, key: key("test"), commit_sha: String(i).repeat(40), text: `Try ${i}`, created_at: `2026-12-15T10:0${i + 1}:00Z`, ...over }));
const quiet = (t: TestContext) => t.mock.method(console, "warn", () => {}).mock;

test("a conflict is the only problem, also with failing checks", async () => {
  const s = setup({ mergeable: false, checks: [raw(run("test"))] });
  const out = await s.plan();
  assert.deepEqual(keys(out), ["conflict"]);
  // The attempts of the run get this time.
  assert.equal(out!.plan.startedAt, NOW.toISOString());
  assert.equal(now(s), "working on the merge conflict");
});

test("with update when_behind a PR behind its base gets only the update problem, also with a failing check", async () => {
  const asked: string[][] = [];
  const behind = (answer: boolean) => ({ gh: { behind: async (...args: string[]) => (asked.push(args), answer) } });
  const update = (s: ReturnType<typeof setup>, mode: "when_behind" | "only_on_conflicts") => ((s.context.config.steward.update = mode), s);
  const failing = [raw(run("test", { conclusion: "failure" }))];
  const out = await update(setup({ checks: failing, ...behind(true) }), "when_behind").plan();
  assert.deepEqual(out!.plan.problems, [{ kind: "conflict", key: "conflict", label: "update with the base branch", earlier: [] }]);
  assert.deepEqual(asked, [["main", HEAD]]);
  assert.deepEqual(keys(await update(setup({ checks: failing, ...behind(false) }), "when_behind").plan()), [key("test")]);
  asked.length = 0;
  assert.deepEqual(keys(await update(setup({ checks: failing, ...behind(true) }), "only_on_conflicts").plan()), [key("test")]);
  assert.deepEqual(asked, []);
  // An update is not a check.
  const noChecks = update(setup({ ...behind(true) }), "when_behind");
  noChecks.context.config.steward.checks = false;
  assert.deepEqual(keys(await noChecks.plan()), ["conflict"]);
});

test("with update never a conflict gets 1 comment for each watch and waits for a person", async () => {
  const never = (s: ReturnType<typeof setup>) => ((s.context.config.steward.update = "never"), s);
  const s = never(setup({ mergeable: false, checks: [raw(run("test", { conclusion: "failure" }))] }));
  assert.equal(await s.plan(), null);
  assert.deepEqual(s.args("comment"), [[7, renderUpdateNever("main")]]);
  assert.equal(now(s), "waiting for a person: merge conflict (`steward.update` is `never`)");
  assert.deepEqual(s.names().slice(0, 2), ["saveAttempts", "comment"]);
  const rows = s.args("saveAttempts").flatMap((a) => a[0] as AttemptRow[]);
  const again = never(setup({ mergeable: false, history: { attempts: rows } }));
  assert.equal(await again.plan(), null);
  assert.deepEqual(again.args("comment"), []);
});

test("the plan waits for a running check and says so", async () => {
  const s = setup({ checks: [raw(run("test"), run("build", running))] });
  assert.equal(await s.plan(), null);
  assert.equal(now(s), "waiting for the checks: build");
  assert.deepEqual(s.names(), ["status"]);
});

test("the plan waits for a review for 2 minutes, then ends", async () => {
  const s = setup({ checks: [raw(run("test"), reviewerJob)] });
  assert.equal(await s.plan(), null);
  assert.deepEqual(s.waits, Array(12).fill(10_000));
  assert.equal(now(s), "waiting for the review");
  // The review ends in this time.
  const done = setup({ checks: [raw(reviewerJob), raw(reviewerJob, reviewed)], threads: [thread("a")] });
  assert.deepEqual(keys(await done.plan()), ["finding:aaaaaaaaaaaa"]);
  assert.equal(done.waits.length, 1);
});

test("an unfinished review gives no findings", async () => {
  for (const state of [sampleState(), null]) {
    const s = setup({ checks: [raw(run("test"), reviewed)], threads: [thread("a")], state });
    // It does not block the failing check.
    assert.deepEqual(keys(await s.plan()), [key("test")]);
    assert.deepEqual(s.opened, [[10, "rev"]]);
  }
  const none = setup({ checks: [raw(run("test"))], threads: [thread("a")] });
  assert.deepEqual(keys(await none.plan()), [key("test")]);
  assert.deepEqual(none.opened, []);
});

test("nits, resolved findings and findings with a reply of a writer are not in the plan", async () => {
  const reply = { githubId: "x", login: "bob", isBot: false, body: "no" };
  const threads = [thread("a"), thread("b", {}, "nit"), thread("c", { isResolved: true }), thread("d", { replies: [reply] })];
  assert.deepEqual(keys(await setup({ checks: [raw(reviewed)], threads }).plan()), ["finding:aaaaaaaaaaaa"]);
  assert.deepEqual(keys(await setup({ checks: [raw(reviewed)], threads, permission: "read" }).plan()), ["finding:aaaaaaaaaaaa", "finding:dddddddddddd"]);
});

test("a finding without a thread is in the plan", async () => {
  const state = sampleState({
    reviewed: { sha: HEAD, baseRef: "main", fingerprint: "f" },
    findings: ["f".repeat(12), `${"f".repeat(12)}-2`].map((id) => ({ id, run: "r", severity: "important", category: "logic", path: "b.js", line: 3, title: "T", detail: "D", status: "open" })),
  });
  const out = await setup({ checks: [raw(run("test"), reviewed)], state }).plan();
  // 2 findings with the same ID before the suffix are 1 problem: the key must be unique.
  assert.deepEqual(keys(out), [key("test"), "finding:ffffffffffff"]);
  assert.deepEqual(out!.plan.problems[1], { kind: "finding", key: "finding:ffffffffffff", label: "review finding in b.js:3", earlier: [], path: "b.js", line: 3, title: "T", body: "D" });
});

test("the Reviewer rules file is not in the rules", async () => {
  const big = async (path: string) => (path === "REVIEW.md" ? "x".repeat(100 * 1024) : `text of ${path}`);
  const gh = { defaultBranchPaths: async () => ["REVIEW.md", "CLAUDE.md", "src/AGENTS.md"], defaultBranchFile: big };
  const out = await setup({ checks: [raw(run("test"))], gh }).plan();
  // It also takes no space from the others.
  assert.deepEqual(out!.plan.rules, ["CLAUDE.md", "src/AGENTS.md"].map((path) => ({ path, text: `text of ${path}` })));
});

test("a problem at its limit gets 1 comment, and the others stay in the plan", async () => {
  const checks = [raw(run("test"), run("lint"))];
  const s = setup({ checks, history: { attempts: failed(3) } });
  assert.deepEqual(keys(await s.plan()), [key("lint")]);
  assert.equal(s.args("comment").length, 1);
  assert.match(s.args("comment")[0]![1], /check `test`[\s\S]*Try 0[\s\S]*Try 2/);
  const [rows] = s.args("saveAttempts")[0]!;
  const expected: AttemptRow[] = [{
    repo: "o/r", pr: 7, run_id: s.context.runId, key: key("test"), kind: "check", result: "limit", head_sha: HEAD, commit_sha: null, text: "", created_at: NOW.toISOString(),
  }];
  assert.deepEqual(rows, expected);
  const again = setup({ checks, history: { attempts: [...failed(3), { ...expected[0]!, run_id: "old", created_at: "2026-12-15T10:10:00Z" }] } });
  assert.deepEqual(keys(await again.plan()), [key("lint")]);
  assert.deepEqual(again.args("comment"), []);
  // A row that was not saved gives no comment, because each run would repeat it.
  const down = setup({ checks, history: { attempts: failed(3) }, saved: false });
  await down.plan();
  assert.deepEqual(down.args("comment"), []);
});

test("a finding on the lines of a blocked check is blocked too, and a finding on other lines is not", async () => {
  // The 3 attempts of the check changed lines 3 to 6 of src/a.js (with the context lines of the hunk).
  const gh = { commitPatches: async () => [{ path: "src/a.js", patch: "@@ -3,3 +3,4 @@\n a\n+b\n c\n d" }] };
  const near = thread("a", { path: "src/a.js", line: 5 });
  const other = thread("b", { path: "src/a.js", line: 9 });
  const elsewhere = thread("c", { path: "src/b.js", line: 5 });
  const s = setup({ gh, checks: [raw(run("test"), reviewed)], history: { attempts: failed(3) }, threads: [near, other, elsewhere] });
  assert.deepEqual(keys(await s.plan()), ["finding:bbbbbbbbbbbb", "finding:cccccccccccc"]);
  // Only the check gets the limit comment.
  assert.equal(s.args("comment").length, 1);
  const alone = setup({ gh, checks: [raw(run("test"), reviewed)], history: { attempts: failed(3) }, threads: [near] });
  assert.equal(await alone.plan(), null);
  assert.match(now(alone), /review finding in src\/a\.js:5 \(the same cause as the check `test`\)/);
  assert.deepEqual(alone.args("startRun"), []);
  // A check that is not blocked shares nothing.
  const open = setup({ gh, checks: [raw(run("test"), reviewed)], history: { attempts: failed(1) }, threads: [near] });
  assert.deepEqual(keys(await open.plan()), [key("test"), "finding:aaaaaaaaaaaa"]);
});

test("a pause gets 1 comment and starts no run", async () => {
  const attempts = failed(5, { key: "check:old" });
  const s = setup({ checks: [raw(run("test"))], history: { attempts } });
  assert.equal(await s.plan(), null);
  assert.equal(s.args("comment").length, 1);
  assert.equal(s.args("saveAttempts")[0]![0][0].key, "pause:in_row");
  assert.equal(s.args("saveAttempts")[0]![0][0].kind, "pause");
  assert.deepEqual(s.args("startRun"), []);
  assert.match(now(s), /^paused: /);
  const again = setup({ checks: [raw(run("test"))], history: { attempts: [...attempts, sampleAttempt({ key: "pause:in_row", kind: "pause", result: "limit", created_at: "2026-12-15T10:10:00Z" })] } });
  assert.equal(await again.plan(), null);
  assert.deepEqual(again.args("comment"), []);
  // Without a problem there is nothing to pause.
  const green = setup({ history: { attempts } });
  await green.plan();
  assert.deepEqual(green.args("comment"), []);
});

test("a revert found in this run already blocks its problem", async () => {
  const commits = [{ sha: "9", message: `This reverts commit ${OURS}.`, authorEmail: "ann@x", date: "2026-12-15T10:20:00Z" }];
  const s = setup({ checks: [raw(run("test"))], history: { attempts: [sampleAttempt({ key: key("test") })] }, commits });
  assert.equal(await s.plan(), null);
  assert.deepEqual(s.args("saveSignals")[0], [[{ repo: "o/r", pr: 7, commit_sha: OURS, kind: "reverted", at: "2026-12-15T10:20:00Z" }]]);
  assert.match(now(s), /check `test`/);
  // The first time of a known signal stays, so `fix` after it starts the problem again.
  const signals: SignalRow[] = [{ repo: "o/r", pr: 7, commit_sha: OURS, kind: "reverted", at: "2026-12-15T10:02:00Z" }];
  const known = setup({ checks: [raw(run("test"))], history: { attempts: [sampleAttempt({ key: key("test") })], signals }, commits, watch: { fix_at: "2026-12-15T10:05:00Z" } });
  assert.deepEqual(keys(await known.plan()), [key("test")]);
  assert.deepEqual(known.args("saveSignals"), []);
});

test("a signal that is not saved does not stop the run", async (t) => {
  quiet(t);
  const s = setup({ pr: { headSha: OURS }, checks: [raw(run("test"))], history: { attempts: [sampleAttempt({ key: key("test") })] }, saved: false });
  assert.deepEqual(keys(await s.plan()), [key("test")]);
  assert.equal(s.args("saveSignals")[0]![0][0].kind, "still_failing");
});

test("rewritten lines are read only after a push by a person, for commits of 24 hours without a revert", async () => {
  const asked: string[] = [];
  const line = (sign: string) => [{ path: "a.js", patch: `${sign}let a = 1;` }];
  const gh = { patches: async () => line("-"), commitPatches: async (sha: string) => { asked.push(sha); return line("+"); } };
  const attempts = [
    sampleAttempt(), sampleAttempt({ key: "old", commit_sha: "d".repeat(40), created_at: "2026-12-14T10:00:00Z" }), sampleAttempt({ key: "back", commit_sha: "e".repeat(40) }),
  ];
  const signals: SignalRow[] = [{ repo: "o/r", pr: 7, commit_sha: "e".repeat(40), kind: "reverted", at: "2026-12-15T10:02:00Z" }];
  const s = setup({ gh, history: { attempts, signals }, push: { before: OURS, after: HEAD } });
  await s.plan();
  assert.deepEqual(asked, [OURS]);
  assert.deepEqual(s.args("saveSignals")[0]![0].map((r: SignalRow) => [r.commit_sha, r.kind]), [[OURS, "rewritten"]]);
  await setup({ gh, history: { attempts, signals } }).plan();
  assert.equal(asked.length, 1);
});

test("a missing label counts as a stop", async () => {
  const s = setup({ pr: { labels: [] } });
  assert.equal(await s.plan(), null);
  assert.deepEqual(s.log, [["saveWatch", "o/r", 7, { status: "stopped" }], ["comment", 7, "Stopped. I push nothing more to this PR. To start me again, comment `@pr-agents fix`."]]);
});

test("a label that came back while we read the PR is no stop", async () => {
  const answers = [prData({ labels: [] })];
  const s = setup({ checks: [raw(run("test"))], gh: { pr: async () => answers.shift() ?? prData() } });
  assert.deepEqual(keys(await s.plan()), [key("test")]);
});

test("a closed PR and a PR that is not watched end silently", async () => {
  for (const over of [{ pr: { state: "closed" } }, { watch: "none" }, { watch: { status: "stopped" } }, { watch: { status: "closed" } }] as Over[]) {
    const s = setup({ checks: [raw(run("test"))], ...over });
    assert.equal(await s.plan(), null);
    assert.deepEqual(s.log, []);
  }
});

test("the opt-out marker ends the run with a status", async () => {
  const s = setup({ pr: { body: "<!-- pr-agents-disable: steward -->" }, checks: [raw(run("test"))] });
  assert.equal(await s.plan(), null);
  assert.match(now(s), /PR description/);
});

test("the status comment names a CI workflow that the thin workflow does not list", async () => {
  const checks = raw(run("test"));
  checks.workflowRuns.push({ id: 5, name: "Nightly", suiteId: 5, event: "push" });
  const s = setup({ checks: [checks] });
  await s.plan();
  assert.match(s.args("status")[0]![2], /: Nightly$/);
  // Without this file we cannot say what is missing in it.
  const other = setup({ checks: [checks], gh: { defaultBranchFile: async () => null } });
  await other.plan();
  assert.doesNotMatch(other.args("status")[0]![2], /Nightly/);
});

test("no work gives null, no run row and no working label", async () => {
  const s = setup();
  assert.equal(await s.plan(), null);
  assert.deepEqual(s.names(), ["status"]);
});

test("an explained problem is not in the plan, and the status names it", async () => {
  const s = setup({ checks: [raw(run("test"))], history: { attempts: failed(1, { result: "explained" }) } });
  assert.equal(await s.plan(), null);
  assert.match(now(s), /^waiting for a person: check `test`/);
});

test("a used budget starts no run", async () => {
  const s = setup({ checks: [raw(run("test"))], cost: 40 });
  assert.equal(await s.plan(), null);
  assert.equal(now(s), "paused: the monthly budget of $40 is used");
  assert.deepEqual(s.names(), ["status"]);
});

test("the plan has the head commit of now, not of the event", async () => {
  const s = setup({ checks: [raw(run("test"))] });
  const out = await s.plan();
  assert.notEqual(s.context.pr.headSha, HEAD);
  assert.deepEqual(out!.pr, { ...s.context.pr, title: "New title", body: "", headSha: HEAD, baseSha: BASE });
  assert.deepEqual(s.names(), ["startRun", "addLabel", "status"]);
  assert.deepEqual(s.args("startRun")[0], [{
    id: s.context.runId, repo: "o/r", pr: 7, agent: "steward", trigger: "ci_completed", head_sha: HEAD, agent_version: s.context.agentVersion,
    model: "claude-sonnet-5-5", level: null, review_md_hash: null, cap_usd: 6, trace_id: s.context.traceId,
  }]);
  assert.deepEqual(s.args("addLabel")[0], [7, WORK_LABEL]);
  assert.equal(now(s), "working on the check `test`");
});

test("a deleted status comment is posted again and its new ID is saved", async () => {
  const s = setup({ commentId: 100 });
  await s.plan();
  assert.deepEqual(s.args("status")[0]!.slice(0, 2), [7, 99]);
  assert.deepEqual(s.args("saveWatch"), [["o/r", 7, { comment_id: 99 }], ["o/r", 7, { comment_id: 100 }]]);
  const same = setup();
  await same.plan();
  assert.deepEqual(same.names(), ["status"]);
});

test("a store that cannot save gets no status comment, because each run would post a new one", async () => {
  const s = setup({ saved: false });
  await s.plan();
  assert.deepEqual(s.args("status"), []);
});

test("a change while the plan waits for the review ends the run without a write", async () => {
  const changes: [Partial<PrData>, Partial<Watch> | null][] = [
    [{}, { status: "stopped" }], [{}, { status: "closed" }], [{}, null], [{ headSha: "8".repeat(40) }, {}], [{ state: "closed" }, {}],
  ];
  // 5 pushes, so a missed change would also post a pause comment.
  for (const attempts of [[], failed(5, { key: "check:old" })]) for (const [pr, watch] of changes) for (const reviewEnds of [true, false]) {
    const s = setup({ checks: [raw(run("test"), reviewerJob), raw(run("test"), reviewerJob, ...(reviewEnds ? [reviewed] : []))], history: { attempts } });
    s.gh.pr = async () => prData(s.waits.length ? pr : {});
    s.store.watch = async () => (!s.waits.length ? sampleWatch({ comment_id: 99 }) : watch && sampleWatch({ comment_id: 99, ...watch }));
    assert.equal(await s.plan(), null);
    assert.deepEqual(s.log, [], JSON.stringify([pr, watch, reviewEnds]));
  }
});

test("a label or a marker that changed during the wait ends the run", async () => {
  for (const [pr, writes] of [[{ labels: [] }, ["saveWatch", "comment"]], [{ body: "<!-- pr-agents-disable: steward -->" }, ["status"]]] as const) {
    const s = setup({ checks: [raw(run("test"), reviewerJob), raw(run("test"), reviewed)] });
    s.gh.pr = async () => prData(s.waits.length ? pr as Partial<PrData> : {});
    assert.equal(await s.plan(), null);
    assert.deepEqual(s.names(), writes);
  }
});

test("a stop or a new head commit while the logs are read starts no run", async () => {
  for (const change of ["stop", "push"]) {
    let late = false;
    const s = setup({ checks: [raw(run("test"))], gh: { jobLog: async () => { late = true; return ""; } } });
    s.gh.pr = async () => prData(late && change === "push" ? { headSha: "8".repeat(40) } : {});
    s.store.watch = async () => sampleWatch({ comment_id: 99, status: late && change === "stop" ? "stopped" : "watching" });
    assert.equal(await s.plan(), null);
    assert.ok(late);
    assert.deepEqual(s.log, []);
  }
});

test("the checks are read after the merge state is known", async () => {
  const order: string[] = [];
  const s = setup({ gh: { waitMergeable: async () => { order.push("merge"); return true; }, rawChecks: async () => { order.push("checks"); return raw(); } } });
  await s.plan();
  assert.deepEqual(order, ["merge", "checks"]);
});

test("no answer for the budget or for the new run row starts no run", async () => {
  const cost = setup({ checks: [raw(run("test"))], cost: null });
  assert.equal(await cost.plan(), null);
  assert.deepEqual(cost.log, []);
  const row = setup({ checks: [raw(run("test"))], started: false });
  assert.equal(await row.plan(), null);
  // The row can be there after a lost answer, and an open row uses $6 of the budget.
  assert.deepEqual(row.names(), ["startRun", "finishRun"]);
  assert.deepEqual(row.args("finishRun")[0], [row.context.runId, { status: "cancelled", cost_usd: 0, cost_estimated: false }]);
});

test("a limit comment that GitHub refuses does not stop the other problems", async (t) => {
  const warn = quiet(t);
  const s = setup({ checks: [raw(run("test"), run("lint"))], history: { attempts: failed(3) }, gh: { comment: async () => { throw new Error("502"); } } });
  assert.deepEqual(keys(await s.plan()), [key("lint")]);
  assert.equal(warn.callCount(), 1);
});

test("an error of the patches is logged, an error of the commits ends the job", async (t) => {
  const warn = quiet(t);
  const broken = async () => { throw new Error("502"); };
  const over: Over = { checks: [raw(run("test"))], history: { attempts: [sampleAttempt()] }, push: { before: OURS, after: HEAD } };
  const line = async () => [{ path: "a.js", patch: "-let a = 1;" }];
  for (const gh of [{ patches: broken }, { patches: line, commitPatches: broken }]) assert.deepEqual(keys(await setup({ ...over, gh }).plan()), [key("test")]);
  assert.equal(warn.callCount(), 2);
  await assert.rejects(setup({ ...over, gh: { prCommits: broken } }).plan(), /502/);
});

test("a status comment that GitHub refuses does not stop the run", async (t) => {
  const warn = quiet(t);
  const s = setup({ checks: [raw(run("test"))], gh: { upsertComment: async () => { throw new Error("502"); } } });
  assert.deepEqual(keys(await s.plan()), [key("test")]);
  assert.equal(warn.callCount(), 1);
});

test("a store that does not answer gives null", async () => {
  for (const over of [{ watch: null }, { history: null }] as Over[]) {
    const s = setup({ checks: [raw(run("test"))], ...over });
    assert.equal(await s.plan(), null);
    assert.deepEqual(s.log, []);
  }
});

test("a check has its logs, its state on the base and its earlier attempts", async () => {
  const a = run("test");
  const b = run("test", { suiteId: 4 });
  const checks = raw(a, b, run("lint"));
  checks.workflowRuns.push({ id: 4, name: "CI", suiteId: 4, event: "pull_request" });
  const attempts = [
    ...failed(9, { result: "flaky" }), sampleAttempt({ key: key("test"), result: "dropped" }), sampleAttempt({ key: key("test"), result: "limit" }),
    ...failed(2, { created_at: "2026-12-15T10:20:00Z", text: "New" }),
  ];
  const s = setup({ checks: [checks], base: raw(run("test")), history: { attempts } });
  const [test, lint] = (await s.plan())!.plan.problems;
  assert.ok(test?.kind === "check" && lint?.kind === "check");
  // Both logs together stay below 100 KB.
  const half = 50 * 1024 - 2;
  assert.equal(test.log, `log ${a.id} ${half}\n\nlog ${b.id} ${half}`);
  assert.deepEqual([test.jobIds, test.workflow, test.failsOnBase, lint.failsOnBase], [[a.id, b.id], "CI", true, false]);
  assert.equal(test.earlier.length, 10);
  assert.deepEqual(test.earlier.at(-1), { result: "pushed", commit: "1".repeat(40), text: "New" });
  assert.deepEqual(s.reads, [HEAD, BASE]);
});

test("without a failing check the base is not read", async () => {
  const s = setup({ checks: [raw(reviewed)], threads: [thread("a")] });
  await s.plan();
  assert.deepEqual(s.reads, [HEAD]);
});

test("an error for the base or for 1 log is logged, and each other GitHub error ends the job", async (t) => {
  const warn = quiet(t);
  const bad = run("test");
  const good = run("lint");
  const gh = {
    rawChecks: async (sha: string) => { if (sha === BASE) throw new Error("500"); return raw(bad, good); },
    jobLog: async (job: number) => { if (job === bad.id) throw new Error("timeout"); return "ok"; },
  };
  const out = await setup({ gh }).plan();
  assert.deepEqual(out!.plan.problems.map((p) => p.kind === "check" && [p.failsOnBase, p.log]), [[false, ""], [false, "ok"]]);
  assert.equal(warn.callCount(), 2);
  await assert.rejects(setup({ gh: { rawChecks: async () => { throw new Error("403"); } } }).plan(), /403/);
});

test("a run has 10 problems at most, and the largest plan fits into context.json", async () => {
  // \u0001 needs 6 bytes in JSON, and a quote needs 2.
  const nasty = (max: number) => '"\u0001'.repeat(max / 2);
  const checks = raw(...Array.from({ length: 12 }, (_, i) => run(`t${i}`, { title: nasty(70_000), summary: nasty(70_000) })));
  const attempts = Array.from({ length: 12 }, (_, i) => failed(2, { key: key(`t${i}`), text: nasty(2000) })).flat();
  const history = { attempts: attempts.concat(...Array(5).fill(attempts).map((a: AttemptRow[]) => a.map((r) => ({ ...r, result: "flaky" as const })))) };
  // All rows have few runs, so no pause.
  const s = setup({
    checks: [checks], history, pr: { body: nasty(65_536) },
    gh: { jobLog: async (_: number, max: number) => nasty(max), defaultBranchFile: async (path: string) => (path.endsWith(".yml") ? "" : '"'.repeat(100 * 1024)) },
  });
  const out = await s.plan();
  assert.equal(out!.plan.problems.length, 10);
  assert.equal(out!.plan.problems[0]!.earlier.length, 10);
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  writeArtifact(dir, "context", { ...s.context, pr: out!.pr, input: out!.plan });
  assert.equal(readArtifact(dir, "context").pr.headSha, HEAD);
});

const human = (first: number, over: Partial<HumanThread> = {}, ...more: number[]): HumanThread => ({
  threadId: `T${first}`, isResolved: false, outdated: false, path: "src/a.js", line: 3, hunk: "@@", ...over,
  comments: [first, ...more].map((id) => ({ id, login: "ann", isBot: false, body: `c${id}` })),
});
const done = (cid: number, result: AttemptRow["result"] = "pushed", over: Partial<AttemptRow> = {}) =>
  sampleAttempt({ key: `comment:${cid}`, kind: "comment", result, comment_id: cid, commit_sha: "d".repeat(40), text: "t", created_at: "2026-12-15T10:01:00Z", ...over });

test("the plan lists comment problems after checks and findings", async () => {
  const s = setup({ checks: [raw(run("test"), reviewed)], threads: [thread("a")], humanThreads: [human(5)],
    history: { attempts: [done(5, "failed")] } });
  const out = await s.plan();
  assert.deepEqual(keys(out), [key("test"), "finding:aaaaaaaaaaaa", "comment:5"]);
  assert.deepEqual(out!.plan.problems[2]!.earlier.map((e) => e.result), ["failed"]);
  assert.equal(now(s), "working on the check `test`, review finding in src/a.js:5, review comment in src/a.js:3");
});

test("a handled thread is not planned again and is not waited for", async () => {
  const s = setup({ humanThreads: [human(5, {}, 6)], history: { attempts: [done(5, "pushed", { comment_id: 6 })] } });
  assert.equal(await s.plan(), null);
  assert.match(now(s), /^waiting: I found no/);
  // A newer person comment brings it back.
  assert.deepEqual(keys(await setup({ humanThreads: [human(5, {}, 7)], history: { attempts: [done(5, "pushed", { comment_id: 6 })] } }).plan()), ["comment:5"]);
});

test("a blocked thread waits as the other problems do, counted from its newest comment", async () => {
  const rows = [1, 2, 3].map((i) => done(5, "failed", { run_id: `r${i}`, comment_id: 5 }));
  const s = setup({ humanThreads: [human(5)], history: { attempts: rows } });
  assert.equal(await s.plan(), null);
  assert.match(now(s), /^waiting for a person: review comment in src\/a\.js:3 \(my attempts did not solve it\)/);
  assert.deepEqual(keys(await setup({ humanThreads: [human(5, {}, 8)], history: { attempts: rows } }).plan()), ["comment:5"]);
});

test("steward.comments off: no thread is read", async () => {
  const s = setup({ humanThreads: [human(5)] });
  s.context.config.steward.comments = false;
  assert.equal(await s.plan(), null);
  assert.equal(s.threadReads.length, 0);
});

test("a conflict stays the only problem with an open thread", async () => {
  assert.deepEqual(keys(await setup({ mergeable: false, humanThreads: [human(5)] }).plan()), ["conflict"]);
});

test("a run during running checks ends with waiting, and the next run plans the thread", async () => {
  const s = setup({ checks: [raw(run("build", running))], humanThreads: [human(5)] });
  assert.equal(await s.plan(), null);
  assert.equal(now(s), "waiting for the checks: build");
  assert.deepEqual(keys(await setup({ checks: [raw(reviewed)], humanThreads: [human(5)] }).plan()), ["comment:5"]);
});

test("with more than 10 problems, the oldest threads come first", async () => {
  const humanThreads = [30, 12, 20, 11, 25, 13, 14, 15, 16, 17, 18, 19].map((n) => human(n));
  const out = await setup({ humanThreads }).plan();
  assert.deepEqual(keys(out), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((n) => `comment:${n}`));
});

test("people without write access never reach the plan", async () => {
  const s = setup({ humanThreads: [human(5)], permissions: { ann: "read" } });
  assert.equal(await s.plan(), null);
});

const ikey = (id: number) => `instruction:${id}`;
const irow = (id: number, result: AttemptRow["result"], over: Partial<AttemptRow> = {}) =>
  sampleAttempt({ key: ikey(id), kind: "instruction", result, instruction_id: id, commit_sha: result === "pushed" ? "d".repeat(40) : null, text: "t", created_at: "2026-12-15T10:01:00Z", ...over });
const withInstruction = (id = 31, over: Partial<Watch> = {}): Partial<Watch> => ({ instruction: "use named exports", instruction_id: id, ...over });
const green = () => [raw(reviewed)];

test("an open instruction is the first problem", async () => {
  const s = setup({ watch: withInstruction(), checks: [raw(reviewed, run("test", { conclusion: "failure" }))], history: { attempts: [irow(31, "failed", { run_id: "r0" })] } });
  const out = await s.plan();
  assert.deepEqual(keys(out), [ikey(31), key("test")]);
  const p = out!.plan.problems[0]!;
  assert.equal(p.label, "your instruction");
  assert.deepEqual(p.kind === "instruction" && [p.commentId, p.text], [31, "use named exports"]);
  assert.deepEqual(p.earlier.map((e) => e.result), ["failed"]);
});

test("an answered change instruction is not planned again", async () => {
  for (const result of ["pushed", "explained"] as const) {
    assert.equal(await setup({ watch: withInstruction(), checks: green(), history: { attempts: [irow(31, result)] } }).plan(), null);
  }
});

test("a failed instruction is planned again until the limit of 3", async () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => irow(31, "failed", { run_id: `r${i}`, created_at: `2026-12-15T10:0${i + 1}:00Z` }));
  assert.deepEqual(keys(await setup({ watch: withInstruction(), checks: green(), history: { attempts: rows(2) } }).plan()), [ikey(31)]);
  assert.equal(await setup({ watch: withInstruction(), checks: green(), history: { attempts: rows(3) } }).plan(), null);
});

test("a conflict stays the only problem, and the instruction waits", async () => {
  assert.deepEqual(keys(await setup({ watch: withInstruction(), mergeable: false }).plan()), ["conflict"]);
});

test("a steering instruction is active", async () => {
  const s = setup({ watch: withInstruction(), checks: [raw(reviewed, run("test", { conclusion: "failure" }))], history: { attempts: [irow(31, "steering")] } });
  const out = await s.plan();
  assert.deepEqual(keys(out), [key("test")]);
  assert.deepEqual(out!.plan.steering, { id: 31, text: "use named exports" });
  assert.match(s.args("status")[0]![2], /\*\*Instruction:\*\* use named exports/);
  // A new instruction ends the old steering (Review Focus 1): its row has the old key. `fix` without a text too (Review Focus 2).
  for (const watch of [withInstruction(32), { instruction: null, instruction_id: null }]) {
    const out2 = await setup({ watch, checks: green(), history: { attempts: [irow(31, "steering")] } }).plan();
    assert.equal(out2?.plan.steering ?? null, null);
    assert.deepEqual(out2 && keys(out2), watch.instruction_id === 32 ? [ikey(32)] : null);
  }
});

test("a skipped problem is left out under the same instruction, and comes back after a new one or after fix", async () => {
  const failing = [raw(reviewed, run("test", { conclusion: "failure" }))];
  const rows = [irow(31, "steering"), irow(31, "skipped", { key: key("test"), kind: "check" })];
  const s = setup({ watch: withInstruction(), checks: failing, history: { attempts: rows } });
  assert.equal(await s.plan(), null);
  assert.equal(now(s), "waiting: I found no merge conflict, no failing check and no open Important finding; skipped by the instruction: check `test`");
  assert.deepEqual(keys(await setup({ watch: withInstruction(32), checks: failing, history: { attempts: rows } }).plan()), [ikey(32), key("test")]);
  assert.deepEqual(keys(await setup({ watch: { instruction: null, instruction_id: null }, checks: failing, history: { attempts: rows } }).plan()), [key("test")]);
});

test("the toggles checks and findings leave out their problems, and the instruction still works", async () => {
  const failing = [raw(reviewed, run("test", { conclusion: "failure" }))];
  const off = (s: ReturnType<typeof setup>, ...k: ("checks" | "findings")[]) => (k.forEach((n) => (s.context.config.steward[n] = false)), s);
  assert.equal(await off(setup({ mergeable: false, checks: failing }), "checks").plan(), null);
  assert.deepEqual(keys(await off(setup({ checks: failing, threads: [thread("a")] }), "checks").plan()), ["finding:aaaaaaaaaaaa"]);
  const f = off(setup({ checks: failing, threads: [thread("a")] }), "findings");
  assert.deepEqual(keys(await f.plan()), [key("test")]);
  assert.equal(f.opened.length, 0);
  // All toggles off: no wait for the review, and the instruction is planned.
  const all = off(setup({ watch: withInstruction(), mergeable: false, checks: [raw()], threads: [thread("a")] }), "checks", "findings");
  all.context.config.steward.comments = false;
  assert.deepEqual(keys(await all.plan()), [ikey(31)]);
  assert.deepEqual(all.waits, []);
});

test(".pr-agents/steward.md comes from the default branch, is cut at 20 KB, and is named in the status", async () => {
  const reads: string[] = [];
  const file = (text: string | null) => ({ defaultBranchFile: async (p: string) => (reads.push(p), p === ".pr-agents/steward.md" ? text : p.endsWith(".yml") ? "" : `text of ${p}`) });
  const a = setup({ watch: withInstruction(), checks: green(), gh: file("# rules\n") });
  assert.equal((await a.plan())!.plan.stewardRules, "# rules\n");
  assert.ok(reads.includes(".pr-agents/steward.md"));
  // A PR that adds or changes the file does not change the rules (Review Focus 5): the read is of the default branch only.
  const b = setup({ watch: withInstruction(), checks: green(), gh: { ...file("main rules"), changedPaths: async () => [".pr-agents/steward.md"] } });
  assert.equal((await b.plan())!.plan.stewardRules, "main rules");
  assert.match(b.args("status")[0]![2], /I follow these instruction files: `\.pr-agents\/steward\.md`, `CLAUDE\.md`\./);
  const none = setup({ watch: withInstruction(), checks: green(), gh: file(null) });
  const out = await none.plan();
  assert.equal(out!.plan.stewardRules, null);
  assert.match(none.args("status")[0]![2], /I follow these instruction files: `CLAUDE\.md`\./);
  const big = setup({ watch: withInstruction(), checks: green(), gh: file("é".repeat(20 * 1024)) });
  assert.equal(Buffer.byteLength((await big.plan())!.plan.stewardRules!), 20 * 1024);
});

test("each wait follows its own toggle", async () => {
  const failing = run("test", { conclusion: "failure" });
  const a = setup({ checks: [raw(failing)] });
  a.context.config.steward.findings = false;
  assert.deepEqual(keys(await a.plan()), [key("test")]);
  assert.deepEqual(a.waits, []);
  const b = setup({ checks: [raw(reviewed, run("build", running))] });
  b.context.config.steward.checks = false;
  assert.equal(await b.plan(), null);
  assert.ok(!/waiting for the checks/.test(now(b)));
});

test("with all toggles off, the instruction and the comment problems are planned", async () => {
  const s = setup({ watch: withInstruction(), checks: [raw()], humanThreads: [human(5)], mergeable: false });
  s.context.config.steward.checks = false;
  s.context.config.steward.findings = false;
  assert.deepEqual(keys(await s.plan()), [ikey(31), "comment:5"]);
});

test("a failing read of the rules still posts the status, and the plan fails as before", async () => {
  const s = setup({ gh: { defaultBranchFile: async (p: string) => { if (p.endsWith(".yml")) return ""; throw new Error("502"); } } });
  assert.equal(await s.plan(), null);
  assert.equal(s.args("status").length, 1);
  assert.doesNotMatch(s.args("status")[0]![2], /instruction files/);
});

test("a skipped row for the conflict never leaves the conflict out", async () => {
  const rows = [irow(31, "steering"), irow(31, "skipped", { key: "conflict", kind: "conflict" })];
  assert.deepEqual(keys(await setup({ watch: withInstruction(), mergeable: false, history: { attempts: rows } }).plan()), ["conflict"]);
});

test("a skipped row counts only while its steering is active", async () => {
  const failing = [raw(reviewed, run("test", { conclusion: "failure" }))];
  const rows = [irow(31, "dropped"), irow(31, "skipped", { key: key("test"), kind: "check" })];
  const s = setup({ watch: withInstruction(), checks: failing, history: { attempts: rows } });
  assert.deepEqual(keys(await s.plan()), [ikey(31), key("test")]);
  assert.doesNotMatch(now(s), /skipped by the instruction/);
});
