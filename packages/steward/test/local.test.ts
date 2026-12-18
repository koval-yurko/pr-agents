import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { Runner, withOpenCode } from "../../core/src/opencode.ts";
import { type Problem, type StewardPlan, stewardPlanSchema } from "../../core/src/steward.ts";
import { LOCAL_ENV, stewardContext, stewardLocal } from "../src/local.ts";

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
    inspect: async ({ bundle, result }) => ({ bundle, answers: result.problems.map((p) => p.answer) }),
  });
  assert.equal(r.status, "done");
  assert.deepEqual(r.inspected?.answers, ["fixed"]);
  assert.ok(r.inspected?.bundle);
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
  assert.deepEqual(stewardPlanSchema.parse(c.input), plan);
});
