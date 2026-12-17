import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { contextSchema } from "../../core/src/artifacts.ts";
import { cleanCheckout } from "../../core/src/checkout.ts";
import type { withOpenCode } from "../../core/src/opencode.ts";
import { localContext, localRules, reviewLocal } from "../src/local.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: dir, env: ENV, encoding: "utf8" }).trim();
const write = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const commit = (dir: string) => { git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "c"); return git(dir, "rev-parse", "HEAD"); };

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "local-test-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, "a.ts", "1\n");
  write(dir, "AGENTS.md", "agents\n");
  write(dir, "REVIEW.md", "base rule\n");
  const base = commit(dir);
  write(dir, "REVIEW.md", "head rule\n");
  write(dir, "a.ts", "2\n");
  const head = commit(dir);
  return { dir, base, head, run: (...a: string[]) => git(dir, ...a) };
}

test("localRules reads REVIEW.md from the base, not from the head", async () => {
  const { dir, base, head } = repo();
  const { rules } = await localRules((a) => git(dir, ...a), base, head);
  const review = rules.filter((r) => r.path === "REVIEW.md");
  assert.deepEqual(review.map((r) => r.text), ["base rule"]);
});

test("local mode treats the rules as protected", async () => {
  const { dir, base, head } = repo();
  const fakeRun = (async () => ({ value: null, status: "done", usage: { costUsd: 0, estimated: false, sessions: [] } })) as unknown as typeof withOpenCode;
  const { context } = await reviewLocal({ repoDir: dir, base, head, modelApiKey: "k", withOpenCode: fakeRun });
  assert.equal((context.input as { rulesProtected: boolean }).rulesProtected, true);
});

test("localContext is a full review by command", async () => {
  const { dir, base, head } = repo();
  const input = { reviewed: false, merged: false, state: null, known: [], comments: [], rulesProtected: true, ...(await localRules((a) => git(dir, ...a), base, head)) };
  const context = localContext({ repo: "o/r", base, head, title: "t", input });
  assert.equal(context.trigger, "command");
  assert.equal(context.command?.name, "review");
  assert.equal(context.pr.baseSha, base);
  contextSchema.parse(context);
});

const fake = (seen: string[], fail: boolean): typeof withOpenCode => (async (options: { directory: string }) => {
  seen.push(options.directory);
  cleanCheckout(options.directory);
  if (fail) throw new Error("boom");
  return { value: null, status: "done", usage: { costUsd: 0, estimated: false, sessions: [] } };
}) as unknown as typeof withOpenCode;

for (const fail of [false, true]) {
  test(`reviewLocal works in a temporary worktree and leaves the checkout alone (fake ${fail ? "throws" : "returns"})`, async () => {
    const { dir, base, head, run } = repo();
    const seen: string[] = [];
    const call = reviewLocal({ repoDir: dir, base: "HEAD~1", head: "main", modelApiKey: "k", withOpenCode: fake(seen, fail) });
    if (fail) await assert.rejects(call, /boom/);
    else assert.equal((await call).context.pr.baseSha, base);
    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], dir);
    assert.ok(existsSync(join(dir, "AGENTS.md")));
    assert.equal(run("worktree", "list").split("\n").length, 1);
    assert.ok(!existsSync(seen[0]!));
    void head;
  });
}

test("reviewLocal works on a bare clone with branch names", async () => {
  const { dir, base } = repo();
  const bare = mkdtempSync(join(tmpdir(), "local-bare-"));
  dirs.push(bare);
  execFileSync("git", ["clone", "-q", "--bare", dir, bare], { env: ENV });
  const seen: string[] = [];
  const { context } = await reviewLocal({ repoDir: bare, base: "HEAD~1", head: "main", modelApiKey: "k", withOpenCode: fake(seen, false) });
  assert.equal(context.pr.baseSha, base);
  assert.equal(git(bare, "worktree", "list").split("\n").length, 1);
});

test("--level deep sets the deep models in the context", async () => {
  const { dir, base, head } = repo();
  const input = { reviewed: false, merged: false, state: null, known: [], comments: [], rulesProtected: true, ...(await localRules((a) => git(dir, ...a), base, head)) };
  const context = localContext({ repo: "o/r", base, head, title: "t", input, level: "deep" });
  assert.equal(context.config.reviewer.level, "deep");
  assert.equal(context.config.models["reviewer.find"].model, "claude-opus-5-5");
});
