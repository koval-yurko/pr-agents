import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { ACTIONS_APP_ID, type RawChecks } from "../../core/src/checks.ts";
import { encodeFindingMarker } from "../../core/src/findings.ts";
import type { GitHub, PrData } from "../../core/src/github.ts";
import type { Runner, withOpenCode } from "../../core/src/opencode.ts";
import { LIMITS, type Problem, type StewardPlan, stewardPlanSchema } from "../../core/src/steward.ts";
import { sampleState } from "../../core/test/samples.ts";
import { LOCAL_ENV, localProblems, main, ownAppIds, stewardContext, stewardLocal } from "../src/local.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: ENV, encoding: "utf8" }).trim();
const write = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const commit = (dir: string) => { git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "c"); return git(dir, "rev-parse", "HEAD"); };

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "steward-local-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, "a.ts", "1\n");
  write(dir, "CLAUDE.md", "base rule\n");
  const baseSha = commit(dir);
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, "a.ts", "2\n");
  const headSha = commit(dir);
  git(dir, "checkout", "-q", "main");
  return { dir, baseSha, headSha };
}

const checkProblem: Problem = {
  kind: "check", key: "check:1:test", label: "check `test`", earlier: [], title: "Tests failed", summary: "1 failed",
  url: "https://ci.example/1", workflow: "CI", failsOnBase: false, passedBefore: false, jobIds: [1], log: "LOG",
};

const fake = (async (o: { directory: string }, fn: (oc: Runner) => Promise<unknown>) => {
  const oc: Runner = {
    async ask() {
      write(o.directory, "a.ts", "fixed\n");
      return JSON.stringify({ answer: "fixed", subject: "fix: a", text: "t" });
    },
    costUsd: () => 0,
  };
  return { value: await fn(oc), status: "done", usage: { costUsd: 0, estimated: false, sessions: [] } };
}) as unknown as typeof withOpenCode;

test("stewardLocal works in a bare repo whose base exists only as a local branch", async () => {
  const { dir, baseSha, headSha } = repo();
  const bare = join(mkdtempSync(join(tmpdir(), "steward-bare-")), "bare.git");
  dirs.push(dirname(bare));
  git(dir, "clone", "-q", "--bare", dir, bare);
  const r = await stewardLocal({
    repoDir: bare, baseSha, baseRef: "main", headSha, problems: [checkProblem], modelApiKey: "k", withOpenCode: fake,
    inspect: async ({ dir, bundle, result }) => ({
      bundle, answers: result!.problems.map((p) => p.answer), remotes: git(dir, "remote"), base: git(dir, "rev-parse", "refs/remotes/origin/main"),
    }),
  });
  assert.equal(r.status, "done");
  assert.deepEqual(r.inspected?.answers, ["fixed"]);
  assert.ok(r.inspected?.bundle);
  // A session cannot push into the repo of the user, and the base ref stays for openCheckout.
  assert.equal(r.inspected?.remotes, "");
  assert.equal(r.inspected?.base, baseSha);
});

test("stewardLocal passes LOCAL_ENV and the Steward cap to withOpenCode", async () => {
  const { dir, baseSha, headSha } = repo();
  let seen: { extraEnv?: Record<string, string>; capUsd: number } | undefined;
  await stewardLocal({
    repoDir: dir, baseSha, baseRef: "main", headSha, problems: [checkProblem], modelApiKey: "k",
    withOpenCode: (async (o, fn) => { seen = o; return fake(o, fn); }) as typeof withOpenCode,
  });
  assert.deepEqual(seen?.extraEnv, LOCAL_ENV);
  assert.equal(seen?.capUsd, 6);
});

test("stewardLocal leaves the repo of the user as it was", async () => {
  const { dir, baseSha, headSha } = repo();
  const before = git(dir, "for-each-ref");
  await stewardLocal({ repoDir: dir, baseSha, baseRef: "main", headSha, problems: [checkProblem], modelApiKey: "k", withOpenCode: fake });
  assert.equal(git(dir, "for-each-ref"), before);
  assert.equal(git(dir, "status", "--porcelain"), "");
});

test("stewardContext makes a valid Steward command context", () => {
  const { baseSha, headSha } = repo();
  const plan: StewardPlan = { problems: [checkProblem], rules: [], pushesInRow: 0, startedAt: "2026-12-15T11:00:00.000Z" };
  const c = stewardContext({ repo: "o/r", baseSha, baseRef: "main", headSha, title: "t", body: "", plan });
  assert.equal(c.agent, "steward");
  assert.equal(c.pr.baseRef, "main");
  assert.deepEqual(stewardPlanSchema.parse(c.input), { ...plan, stewardRules: null, steering: null, skipped: [] });
});

const NOW = new Date("2026-12-15T10:30:00Z");
let runId = 0;
type Run = RawChecks["checkRuns"][number];
const run = (name: string, over: Partial<Run> = {}): Run => ({
  id: ++runId, name, status: "completed", conclusion: "failure", startedAt: "2026-12-15T10:20:00Z", appId: ACTIONS_APP_ID, appSlug: "github-actions",
  suiteId: 1, title: `${name} failed`, summary: "", url: "https://x", ...over,
});
const raw = (...checkRuns: Run[]): RawChecks => ({ checkRuns, statuses: [], workflowRuns: [{ id: 1, name: "CI", suiteId: 1, event: "push" }] });
const reviewed = () => run("PR Agents Review", { appId: 11, appSlug: "rev", suiteId: 2, conclusion: "success" });
const finding = `**Bug**\n\nWrong.\n\n${encodeFindingMarker({ id: "a".repeat(12), severity: "important", category: "logic", run: "r" })}`;

/** A PR with a failing check `test` (job 1) and 1 open Important finding of a review of its head commit. */
function fakeGh(o: { headSha?: string; baseSha?: string; mergeable?: boolean; checks?: RawChecks } = {}) {
  const headSha = o.headSha ?? "1".repeat(40);
  const pr: PrData = {
    number: 7, state: "open", isDraft: false, isFork: false, title: "Fix", body: "", author: { login: "ann", isBot: false },
    headSha, headRef: "feat", baseSha: o.baseSha ?? "2".repeat(40), baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: [], reviewers: [],
  };
  const opened: [number, string][] = [];
  const gh = {
    pr: async () => pr, waitMergeable: async () => o.mergeable ?? true,
    rawChecks: async () => o.checks ?? raw(run("test", { id: 1 }), reviewed()),
    jobLog: async (job: number) => `the log of job ${job}`,
    readState: async () => sampleState({ reviewed: { sha: headSha, baseRef: "main", fingerprint: "f" } }),
    reviewThreads: async () => [{ threadId: "t", commentId: 1, path: "src/a.js", line: 5, isResolved: false, reactions: [], replies: [], body: finding }],
    permission: async (login: string) => (login === "bob" ? "read" : "write"),
    humanThreads: async () => [
      { threadId: "T1", isResolved: false, outdated: false, path: "src/a.js", line: 5, hunk: "@@", comments: [{ id: 50, login: "ann", isBot: false, body: "rename x" }] },
      { threadId: "T2", isResolved: false, outdated: false, path: "src/b.js", line: 1, hunk: "@@", comments: [{ id: 60, login: "bob", isBot: false, body: "drive-by" }] },
    ], reviewComments: async () => [], defaultBranchProtected: async () => true,
    changedPaths: async () => [], defaultBranchPaths: async () => [], defaultBranchFile: async () => null,
  } as unknown as GitHub;
  return { gh, opened, as: (appId: number, slug: string) => { opened.push([appId, slug]); return gh; } };
}

test("localProblems gives only the conflict when there is one", async () => {
  const { gh, as } = fakeGh({ mergeable: false });
  assert.deepEqual((await localProblems(gh, 7, null, NOW, as)).problems.map((p) => p.key), ["conflict"]);
});

test("localProblems lists failing checks with logs, then open Important findings", async () => {
  const { gh, as, opened } = fakeGh();
  const { problems } = await localProblems(gh, 7, null, NOW, as);
  assert.deepEqual(problems.map((p) => p.kind), ["check", "finding", "comment"]);
  assert.equal(problems[0]!.kind === "check" && problems[0]!.log, "the log of job 1");
  // The state and the threads of the Reviewer App.
  assert.deepEqual(opened, [[11, "rev"]]);
});

test("localProblems plans conflicts, checks, findings and the open threads of writers by default", async () => {
  const { gh, as } = fakeGh();
  const { problems } = await localProblems(gh, 7, null, NOW, as);
  assert.deepEqual(problems.map((p) => p.kind), ["check", "finding", "comment"]);
});

test("localProblems --only comments plans only the threads of writers", async () => {
  const { gh, as } = fakeGh();
  assert.deepEqual((await localProblems(gh, 7, ["comments"], NOW, as)).problems.map((p) => p.key), ["comment:50"]);
});

test("localProblems default plan reads no threads when steward.comments is off", async () => {
  const { gh, as } = fakeGh();
  let read = 0;
  (gh as unknown as { humanThreads: () => Promise<unknown[]> }).humanThreads = async () => { read++; return []; };
  const { problems } = await localProblems(gh, 7, null, NOW, as, false);
  assert.deepEqual(problems.map((p) => p.kind), ["check", "finding"]);
  assert.equal(read, 0);
});

test("localProblems --only comments plans the threads even when steward.comments is off", async () => {
  const { gh, as } = fakeGh();
  assert.deepEqual((await localProblems(gh, 7, ["comments"], NOW, as, false)).problems.map((p) => p.key), ["comment:50"]);
});

test("localProblems keeps only the kinds of --only", async () => {
  const { gh, as } = fakeGh({ mergeable: false });
  assert.deepEqual((await localProblems(gh, 7, ["findings"], NOW, as)).problems.map((p) => p.kind), ["finding"]);
});

test("localProblems names the running checks in notes and does not wait", async () => {
  const { gh, as } = fakeGh({ checks: raw(run("test", { status: "in_progress", conclusion: null })) });
  const out = await localProblems(gh, 7, null, NOW, as);
  assert.deepEqual(out.notes, ["These checks still run: test"]);
  assert.deepEqual(out.problems.map((p) => p.kind), ["comment"]);
});

test("ownAppIds finds our apps by their check names", () => {
  const ids = ownAppIds(raw(run("test"), reviewed(), run("PR Agents Approvals", { appId: 22 }), run("PR Agents Review", { appId: 11 })));
  assert.deepEqual(ids, { own: [11, 22], reviewer: 11 });
  assert.deepEqual(ownAppIds(raw(run("test"))), { own: [], reviewer: 0 });
});

/** A clone of the user on the branch of the PR, with a name and an email for the commits. */
function userRepo() {
  const r = repo();
  git(r.dir, "checkout", "-q", "feat");
  git(r.dir, "config", "user.name", "Ann");
  git(r.dir, "config", "user.email", "ann@example.com");
  return r;
}
const neverCalled = (async () => { throw new Error("the model must not run"); }) as unknown as typeof withOpenCode;
const output = (t: TestContext) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (s: string) => void lines.push(s));
  t.mock.method(console, "error", (s: string) => void lines.push(s));
  return lines;
};

test("main stops on a changed working tree and changes nothing", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  writeFileSync(join(dir, "x.txt"), "x");
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh: fakeGh({ headSha, baseSha }).gh, withOpenCode: neverCalled }), 2);
  assert.match(lines.join("\n"), /changed files/);
  assert.equal(git(dir, "rev-parse", "HEAD"), headSha);
});

test("main stops when HEAD is not the head commit of the PR", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  git(dir, "checkout", "-q", "main");
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh: fakeGh({ headSha, baseSha }).gh, withOpenCode: neverCalled }), 2);
  assert.match(lines.join("\n"), /pull or push first/);
});

test("main says to fetch the base ref when the base commit is not in the repo", async (t) => {
  const { dir, headSha } = userRepo();
  const lines = output(t);
  const baseSha = "d".repeat(40);
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh: fakeGh({ headSha, baseSha }).gh, withOpenCode: neverCalled }), 2);
  assert.match(lines.join("\n"), /The base commit ddddddd is not in this repo\. Run `git fetch origin main` first\./);
});

const withKey = (t: TestContext) => {
  const key = process.env.MODEL_API_KEY;
  process.env.MODEL_API_KEY = "k";
  t.after(() => (key === undefined ? delete process.env.MODEL_API_KEY : (process.env.MODEL_API_KEY = key)));
};

test("main fast-forwards the branch of the user with the local commits and pushes nothing", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  withKey(t);
  const { gh } = fakeGh({ headSha, baseSha, checks: raw(run("test", { id: 1 })) });
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh, withOpenCode: fake }), 0);
  assert.equal(git(dir, "rev-parse", "HEAD~1"), headSha);
  assert.equal(git(dir, "log", "-1", "--format=%s %an <%ae>"), "fix: a Ann <ann@example.com>");
  assert.equal(git(dir, "status", "--porcelain"), "");
  assert.equal(git(dir, "branch", "--list", "steward/pr-7"), "");
  const text = lines.join("\n");
  assert.match(text, /check `test`: fixed/);
  assert.match(text, /Commits:/);
  assert.match(text, /Review the commits, then push them yourself\./);
  assert.match(text, /Cost: \$0/);
});

test("main keeps the commits on steward/pr-<n> and changes no branch when the branch moved during the run", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  withKey(t);
  const moving = (async (o, fn) => {
    // The developer goes to a stale main, an ancestor of the head commit.
    git(dir, "checkout", "-q", "main");
    return fake(o, fn);
  }) as typeof withOpenCode;
  const { gh } = fakeGh({ headSha, baseSha, checks: raw(run("test", { id: 1 })) });
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh, withOpenCode: moving }), 2);
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(git(dir, "rev-parse", "main"), baseSha);
  assert.equal(git(dir, "rev-parse", "feat"), headSha);
  assert.equal(git(dir, "rev-parse", "steward/pr-7~1"), headSha);
  assert.equal(git(dir, "log", "-1", "--format=%s", "steward/pr-7"), "fix: a");
  assert.match(lines.join("\n"), /Your branch moved during the run.*`steward\/pr-7`/);
});

test("main prints the reply that publish would post for a comment, and that nothing was posted", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  withKey(t);
  const commenting = (async (o: { directory: string }, fn: (oc: Runner) => Promise<unknown>) => {
    const oc: Runner = { async ask() { write(o.directory, "a.ts", "fixed\n"); return JSON.stringify({ answer: "fixed", subject: "fix: rename x", text: "Renamed x." }); }, costUsd: () => 0 };
    return { value: await fn(oc), status: "done", usage: { costUsd: 0, estimated: false, sessions: [] } };
  }) as unknown as typeof withOpenCode;
  const { gh } = fakeGh({ headSha, baseSha });
  assert.equal(await main(["--pr", "7", "--only", "comments"], { cwd: dir, gh, withOpenCode: commenting }), 0);
  const sha = git(dir, "rev-parse", "--short=7", "HEAD");
  const text = lines.join("\n");
  assert.match(text, new RegExp(`Reply in the thread:\\nDone in \`${sha}\`: Renamed x\\.\\nTo undo: \`git revert ${sha}\`, then push\\.`));
  assert.match(text, /Nothing was posted\./);
});

test("stewardLocal plans .pr-agents/steward.md of the base commit, null without the file, cut at the limit", async () => {
  const run = async (setup: (dir: string) => void) => {
    const { dir } = repo();
    git(dir, "checkout", "-q", "main");
    write(dir, "b.ts", "base\n");
    setup(dir);
    const baseSha = commit(dir);
    git(dir, "checkout", "-q", "-b", "feat2");
    write(dir, "a.ts", "3\n");
    write(dir, ".pr-agents/steward.md", "from the PR\n");
    const headSha = commit(dir);
    git(dir, "checkout", "-q", "main");
    const r = await stewardLocal({ repoDir: dir, baseSha, baseRef: "main", headSha, problems: [checkProblem], modelApiKey: "k", withOpenCode: fake });
    return (r.context.input as StewardPlan).stewardRules;
  };
  assert.equal(await run((d) => write(d, ".pr-agents/steward.md", "Never touch src/legacy.\n")), "Never touch src/legacy.\n");
  assert.equal(await run(() => {}), null);
  assert.equal((await run((d) => write(d, ".pr-agents/steward.md", "a".repeat(LIMITS.stewardRulesBytes + 50))))?.length, LIMITS.stewardRulesBytes);
});

const failing = (headSha: string, baseSha: string) => fakeGh({ headSha, baseSha, checks: raw(run("test", { id: 1 })) }).gh;

test("main refuses a flag without a value", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  const gh = failing(headSha, baseSha);
  assert.equal(await main(["--pr", "7", "--only"], { cwd: dir, gh, withOpenCode: neverCalled }), 2);
  assert.equal(await main(["--only", "--json"], { cwd: dir, gh, withOpenCode: neverCalled }), 2);
  assert.equal(await main(["--pr"], { cwd: dir, gh, withOpenCode: neverCalled }), 2);
  assert.deepEqual(lines, ["--only needs a value", "--only needs a value", "--pr needs a value"]);
});

test("main stops without a Git name and email, and does not commit as the bot", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  withKey(t);
  // No global config of the developer who runs the tests.
  const global = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  t.after(() => (global === undefined ? delete process.env.GIT_CONFIG_GLOBAL : (process.env.GIT_CONFIG_GLOBAL = global)));
  git(dir, "config", "--unset", "user.email");
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh: failing(headSha, baseSha), withOpenCode: neverCalled }), 2);
  assert.match(lines.join("\n"), /the commits need your name and email\. Run `git config user\.name "Your Name"` and `git config user\.email you@example\.com` first\./);
  assert.equal(git(dir, "rev-parse", "HEAD"), headSha);
});

test("main stops when a branch steward exists", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  withKey(t);
  git(dir, "branch", "steward", baseSha);
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh: failing(headSha, baseSha), withOpenCode: neverCalled }), 2);
  assert.match(lines.join("\n"), /a branch `steward` exists, so Git cannot make the branch `steward\/pr-7` for the commits\. Rename it first\./);
});

test("main keeps a leftover steward/pr-<n> and says how to delete it", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  withKey(t);
  git(dir, "branch", "steward/pr-7", baseSha);
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh: failing(headSha, baseSha), withOpenCode: neverCalled }), 2);
  assert.match(lines.join("\n"), /the branch `steward\/pr-7` of an earlier run exists\. Look at its commits, then delete it with `git branch -D steward\/pr-7`\./);
  assert.equal(git(dir, "rev-parse", "steward/pr-7"), baseSha);
});

test("main stops when steward/pr-<n> is checked out", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  withKey(t);
  git(dir, "checkout", "-q", "-b", "steward/pr-7");
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh: failing(headSha, baseSha), withOpenCode: neverCalled }), 2);
  assert.match(lines.join("\n"), /you are on the branch `steward\/pr-7`, and local mode keeps its commits there\. Switch to the branch of the PR first\./);
  assert.equal(git(dir, "rev-parse", "HEAD"), headSha);
});

test("main says that a run stopped at the cost cap before its result, and keeps its commits", async (t) => {
  const { dir, baseSha, headSha } = userRepo();
  const lines = output(t);
  withKey(t);
  // The fix is committed, then the cap ends the run without a result.
  const capped = (async (o, fn) => ({ ...(await fake(o, fn)), value: null, status: "cap_reached" })) as typeof withOpenCode;
  assert.equal(await main(["--pr", "7"], { cwd: dir, gh: failing(headSha, baseSha), withOpenCode: capped }), 0);
  const text = lines.join("\n");
  assert.match(text, /The Steward stopped at its cost cap before its result\. It has no answer for the problems, but it made the commits below\./);
  assert.match(text, /Commits:\n\w+ fix: a/);
  assert.equal(git(dir, "rev-parse", "HEAD~1"), headSha);
});
