import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, renameSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { cleanCheckout } from "../../core/src/checkout.ts";
import { mergeSubject, openCheckout } from "../src/git.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// No user git config, so the tests give the same result on every machine. The session uses the same Git.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.quotepath=false", ...args],
    { cwd: dir, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");
const commit = (dir: string, message = "c") => { git(dir, "add", "-A"); git(dir, "commit", "-q", "--allow-empty", "-m", message); return git(dir, "rev-parse", "HEAD"); };
const tree = (dir: string, sha: string) => git(dir, "ls-tree", "-r", "--name-only", "-z", sha).split("\0").filter(Boolean);
const changed = (dir: string, from: string, to: string) => git(dir, "diff", "--name-status", "--no-renames", from, to);
const parents = (dir: string, sha: string) => git(dir, "rev-list", "--parents", "-n1", sha).split(" ").slice(1);
const CI = ".github/workflows/ci.yml";
const STEWARD = "PR Agents Steward <bot@kovalchuk.win>";

/**
 * A PR checkout as the agent job has it: branch feat on top of main, origin/main, then cleaned by the Platform.
 * `base` changes main before the checkout.
 */
function setup(base?: (dir: string) => void, feat = (dir: string) => write(dir, "f.ts", "feat\n")) {
  const dir = mkdtempSync(join(tmpdir(), "steward-git-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, "a.ts", "1\n2\n3\n");
  write(dir, "AGENTS.md", "rules\n");
  write(dir, "pkg/AGENTS.md", "pkg rules\n");
  write(dir, CI, "on: push\n");
  write(dir, "run.sh", "echo\n");
  chmodSync(join(dir, "run.sh"), 0o755);
  symlinkSync("/etc/hosts", join(dir, "hosts"));
  symlinkSync("a.ts", join(dir, "inside"));
  commit(dir, "root");
  git(dir, "checkout", "-q", "-b", "feat");
  feat(dir);
  const head = commit(dir, "feat");
  git(dir, "checkout", "-q", "main");
  base?.(dir);
  git(dir, "update-ref", "refs/remotes/origin/main", git(dir, "rev-parse", "main"));
  git(dir, "checkout", "-q", "--detach", head);
  cleanCheckout(dir);
  return { dir, head, base: git(dir, "rev-parse", "main") };
}
const open = (dir: string, head: string) => openCheckout(dir, { headSha: head, baseRef: "main" });
const sha = (r: ReturnType<ReturnType<typeof open>["commit"]>) => { assert.ok("sha" in r, JSON.stringify(r)); return r.sha; };

const who = (dir: string, sha: string) => git(dir, "log", "-1", "--format=%an <%ae> / %cn <%ce>", sha);
test("openCheckout commits with the given author, and the Steward without one", () => {
  const { dir, head } = setup();
  const mine = openCheckout(dir, { headSha: head, baseRef: "main" }, { author: { name: "Dev", email: "dev@example.com" } });
  write(dir, "a.txt", "x");
  assert.equal(who(dir, sha(mine.commit("fix: a"))), "Dev <dev@example.com> / Dev <dev@example.com>");
  const bot = open(dir, head);
  write(dir, "b.txt", "y");
  assert.equal(who(dir, sha(bot.commit("fix: b"))), `${STEWARD} / ${STEWARD}`);
});

test("a commit has the Steward as author and committer, and no hook runs", () => {
  const { dir, head } = setup();
  const ran = join(dir, "..", `${dir.split("/").pop()}-ran`);
  dirs.push(ran);
  const program = join(dir, ".git", "program");
  writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\ncat\n`, { mode: 0o755 });
  const checkout = open(dir, head);
  // The session configures programs in the checkout: hooks, a monitor, a signing program, a clean filter and a merge driver.
  const hooks = join(dir, ".git/own-hooks");
  mkdirSync(hooks);
  for (const hook of ["pre-commit", "commit-msg", "post-commit", "post-checkout", "reference-transaction", "post-index-change"]) {
    writeFileSync(join(dir, ".git/hooks", hook), `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
    writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
  }
  for (const [key, value] of [["core.hooksPath", hooks], ["core.fsmonitor", program], ["commit.gpgSign", "true"], ["gpg.program", program],
    ["filter.x.clean", program], ["filter.x.smudge", program], ["filter.x.required", "true"], ["merge.x.driver", program]]) git(dir, "config", key, value);
  write(dir, ".git/info/attributes", "* filter=x merge=x\n");
  write(dir, "a.ts", "1\n2\nfixed\n");
  const fix = sha(checkout.commit("fix: return the right value"));
  assert.equal(existsSync(ran), false);
  assert.equal(git(dir, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%s|%G?", fix), `${STEWARD}|${STEWARD}|fix: return the right value|N`);
  assert.deepEqual(parents(dir, fix), [head]);
  assert.equal(changed(dir, head, fix), "M\ta.ts");
  assert.deepEqual(checkout.commits, [fix]);
});

test("AGENTS.md files and outside links that the Platform removed stay in the commit", () => {
  const { dir, head } = setup();
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  const checkout = open(dir, head);
  write(dir, "a.ts", "x\n");
  write(dir, "AGENTS.md", "the session writes rules\n");
  const fix = sha(checkout.commit("fix: x"));
  assert.equal(changed(dir, head, fix), "M\ta.ts");
  assert.equal(git(dir, "show", `${fix}:AGENTS.md`), "rules");
  assert.equal(git(dir, "ls-tree", fix, "hosts").split(/\s/)[0], "120000");
  // The checkout is clean again for the next session.
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  assert.equal(existsSync(join(dir, "pkg/AGENTS.md")), false);
  assert.equal(readlinkSync(join(dir, "inside")), "a.ts");
});

test("a file in the place of a removed AGENTS.md folder is refused", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  rmSync(join(dir, "pkg"), { recursive: true });
  write(dir, "pkg", "file\n");
  const result = checkout.commit("fix: x");
  assert.ok("refused" in result && result.refused === "collision" && result.detail.includes("pkg/AGENTS.md"), JSON.stringify(result));
});

test("node_modules is not committed in a repo without .gitignore", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  for (const path of ["node_modules/x/index.js", ".venv/bin/x", "src/__pycache__/a.pyc", "coverage/lcov.info", "debug.log"]) write(dir, path, "x\n");
  assert.deepEqual(checkout.commit("fix: x"), { refused: "no_change", detail: "The session changed no file." });
  write(dir, "b.ts", "b\n");
  assert.equal(changed(dir, head, sha(checkout.commit("fix: x"))), "A\tb.ts");
  assert.equal(read(dir, "node_modules/x/index.js"), "x\n");
});

test("a file name with spaces and non-English letters is committed", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  write(dir, "dir ä/файл з пробілом.ts", "x\n");
  assert.equal(changed(dir, head, sha(checkout.commit("fix: x"))), "A\tdir ä/файл з пробілом.ts");
});

test("modes, links, a deleted file, a submodule and a file that becomes a folder are committed exactly", () => {
  const { dir, head } = setup((d) => {
    git(d, "update-index", "--add", "--cacheinfo", `160000,${git(d, "rev-parse", "HEAD")},sub`);
    git(d, "commit", "-q", "-m", "sub");
  });
  git(dir, "checkout", "-q", "--detach", "origin/main");
  const start = git(dir, "rev-parse", "HEAD");
  cleanCheckout(dir);
  const checkout = openCheckout(dir, { headSha: start, baseRef: "main" });
  chmodSync(join(dir, "run.sh"), 0o644);
  chmodSync(join(dir, "a.ts"), 0o755);
  rmSync(join(dir, "inside"));
  symlinkSync("run.sh", join(dir, "inside"));
  symlinkSync("a.ts", join(dir, "new-link"));
  rmSync(join(dir, "f.ts"), { force: true });
  rmSync(join(dir, ".github"), { recursive: true });
  write(dir, ".github", "now a file\n");
  const fix = checkout.commit("fix: x");
  assert.ok("refused" in fix && fix.refused === "workflow");
  checkout.reset();
  assert.equal(read(dir, CI), "on: push\n");
  chmodSync(join(dir, "run.sh"), 0o644);
  chmodSync(join(dir, "a.ts"), 0o755);
  rmSync(join(dir, "inside"));
  symlinkSync("run.sh", join(dir, "inside"));
  symlinkSync("a.ts", join(dir, "new-link"));
  rmSync(join(dir, "a.ts"));
  write(dir, "a.ts/b.ts", "now a folder\n");
  const done = sha(checkout.commit("fix: x"));
  assert.equal(git(dir, "diff", "--raw", "--no-renames", "--no-abbrev", start, done).split("\n").map((r) => r.replace(/ [0-9a-f]{40}/g, "")).join("\n"),
    [":100644 000000 D\ta.ts", ":000000 100644 A\ta.ts/b.ts", ":120000 120000 M\tinside", ":000000 120000 A\tnew-link", ":100755 100644 M\trun.sh"].join("\n"));
  assert.equal(git(dir, "ls-tree", done, "sub").split(/\s/)[0], "160000");
  assert.equal(statSync(join(dir, "a.ts")).isDirectory(), true);
});

test("a message with curly quotes, an em dash and ä stays as it is", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  write(dir, "b.ts", "x\n");
  const message = "fix: say \u201cdone\u201d \u2014 for the user Jörg and ä";
  assert.equal(git(dir, "log", "-1", "--format=%B", sha(checkout.commit(message))), message);
});

test("a link to the outside in an ignored folder survives a commit and a reset, and a tracked one is still removed", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  mkdirSync(join(dir, ".venv/bin"), { recursive: true });
  symlinkSync("/usr/bin/env", join(dir, ".venv/bin/python"));
  write(dir, "b.ts", "x\n");
  sha(checkout.commit("fix: x"));
  checkout.reset();
  assert.equal(readlinkSync(join(dir, ".venv/bin/python")), "/usr/bin/env");
  assert.equal(lstatSync(join(dir, "hosts"), { throwIfNoEntry: false }), undefined);
});

test("a file that did not change keeps its time after a commit and a reset", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  const before = statSync(join(dir, "a.ts"));
  write(dir, "b.ts", "x\n");
  sha(checkout.commit("fix: x"));
  checkout.reset();
  const after = statSync(join(dir, "a.ts"));
  assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);
});

test("reset removes a .gitignore that a failed session left and that hides itself, but keeps the one of a cache", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  write(dir, ".gitignore", "*\n");
  write(dir, "pkg/.gitignore", "*\n");
  write(dir, "pkg/hidden.ts", "x\n");
  write(dir, ".pytest_cache/.gitignore", "*\n");
  write(dir, ".pytest_cache/v/x", "x\n");
  checkout.reset();
  assert.equal(existsSync(join(dir, ".gitignore")), false);
  assert.equal(existsSync(join(dir, "pkg/.gitignore")), false);
  assert.equal(existsSync(join(dir, "pkg/hidden.ts")), false);
  assert.equal(read(dir, ".pytest_cache/v/x"), "x\n");
  write(dir, "b.ts", "x\n");
  assert.equal(changed(dir, head, sha(checkout.commit("fix: x"))), "A\tb.ts");
});

test("a commit made by the session becomes part of our 1 commit", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  write(dir, "a.ts", "committed\n");
  git(dir, "checkout", "-q", "-b", "other");
  commit(dir, "session commit");
  write(dir, "b.ts", "not committed\n");
  const fix = sha(checkout.commit("fix: x"));
  assert.deepEqual(parents(dir, fix), [head]);
  assert.equal(changed(dir, head, fix), "M\ta.ts\nA\tb.ts");
  assert.equal(git(dir, "rev-parse", "HEAD"), fix);
});

test("a session that breaks the Git folder does not change the commit", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  write(dir, "a.ts", "x\n");
  git(dir, "config", "core.bare", "true");
  write(dir, ".git/MERGE_HEAD", `${head}\n`);
  write(dir, ".git/index.lock", "");
  const first = sha(checkout.commit("fix: x"));
  assert.equal(git(dir, "rev-parse", "HEAD"), first);
  assert.equal(git(dir, "status", "--porcelain", "--", "a.ts"), "");
  rmSync(join(dir, ".git"), { recursive: true });
  write(dir, "b.ts", "y\n");
  const second = sha(checkout.commit("fix: y"));
  assert.deepEqual(parents(dir, second), [first]);
  assert.equal(git(dir, "rev-parse", "HEAD"), second);
});

test("a change in a workflow file is refused, and reset removes it", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  write(dir, CI, "on: pull_request\n");
  write(dir, ".GitHub/Workflows/x.yml", "x\n");
  write(dir, "a.ts", "x\n");
  const result = checkout.commit("fix: x");
  assert.ok("refused" in result && result.refused === "workflow" && result.detail.split(", ").includes(CI), JSON.stringify(result));
  checkout.reset();
  assert.equal(read(dir, CI), "on: push\n");
  assert.equal(read(dir, "a.ts"), "1\n2\n3\n");
  assert.deepEqual(checkout.commits, []);
  assert.equal(checkout.bundle(join(dir, "..", "none.bundle")), false);
});

test("with workflows, a change in ci.yml is committed and the thin workflow is refused", () => {
  const { dir, head } = setup();
  const checkout = openCheckout(dir, { headSha: head, baseRef: "main" }, { workflows: true });
  write(dir, CI, "on: pull_request\n");
  assert.equal(git(dir, "show", `${sha(checkout.commit("fix: ci"))}:${CI}`), "on: pull_request");
  write(dir, ".github/workflows/pr-agents.yml", "x\n");
  const result = checkout.commit("fix: thin");
  assert.ok("refused" in result && result.refused === "workflow", JSON.stringify(result));
});

test("with workflows, a conflict in ci.yml is not refused for the workflow", () => {
  const { dir, head } = setup((d) => { write(d, CI, "base\n"); commit(d, "base"); }, (d) => write(d, CI, "head\n"));
  const checkout = openCheckout(dir, { headSha: head, baseRef: "main" }, { workflows: true });
  assert.equal(checkout.startMerge().state, "conflict");
  write(dir, CI, "head\n");
  assert.ok("sha" in checkout.commitMerge());
});

test("reset keeps ignored files and removes new ones", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  write(dir, "node_modules/x.js", "x\n");
  write(dir, "new/b.ts", "x\n");
  write(dir, "a.ts", "x\n");
  write(dir, "AGENTS.md", "x\n");
  rmSync(join(dir, "run.sh"));
  checkout.reset();
  assert.equal(read(dir, "node_modules/x.js"), "x\n");
  assert.equal(existsSync(join(dir, "new")), false);
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  assert.equal(read(dir, "a.ts"), "1\n2\n3\n");
  assert.equal(statSync(join(dir, "run.sh")).mode & 0o111, 0o111);
});

test("reset writes again a folder that the session moved behind a link", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  const outside = mkdtempSync(join(tmpdir(), "steward-outside-"));
  dirs.push(outside);
  renameSync(join(dir, ".github"), join(outside, ".github"));
  symlinkSync(join(outside, ".github"), join(dir, ".github"));
  checkout.reset();
  assert.equal(lstatSync(join(dir, ".github")).isDirectory(), true);
  assert.equal(read(dir, CI), "on: push\n");
  assert.equal(read(outside, CI), "on: push\n");
});

test("a clean merge gives 1 commit with 2 parents", () => {
  const { dir, head, base } = setup((d) => { write(d, "b.ts", "base\n"); write(d, "AGENTS.md", "new rules\n"); commit(d, "base"); });
  const checkout = open(dir, head);
  assert.deepEqual(checkout.startMerge(), { state: "clean", files: [] });
  assert.equal(read(dir, "b.ts"), "base\n");
  const merge = sha(checkout.commitMerge());
  assert.deepEqual(parents(dir, merge), [head, base]);
  assert.equal(git(dir, "show", `${merge}:AGENTS.md`), "new rules");
  assert.equal(changed(dir, base, merge), "A\tf.ts");
  assert.deepEqual(checkout.startMerge(), { state: "up_to_date", files: [] });
  write(dir, "c.ts", "c\n");
  assert.deepEqual(parents(dir, sha(checkout.commit("fix: x"))), [merge]);
});

test("a solved conflict gives 1 commit with 2 parents", () => {
  const { dir, head, base } = setup((d) => { write(d, "a.ts", "1\n2\nbase\n"); write(d, "b.ts", "base\n"); commit(d, "base"); });
  const checkout = open(dir, head);
  write(dir, "a.ts", "1\n2\nhead\n");
  const pr = sha(checkout.commit("fix: head"));
  assert.deepEqual(checkout.startMerge(), { state: "conflict", files: ["a.ts"] });
  assert.match(read(dir, "a.ts"), /^<<<<<<< /m);
  assert.equal(git(dir, "rev-parse", "MERGE_HEAD"), base);
  assert.match(git(dir, "status", "--porcelain", "--", "a.ts"), /^UU a.ts/);
  write(dir, "a.ts", "1\n2\nhead and base\n");
  const merge = sha(checkout.commitMerge());
  assert.deepEqual(parents(dir, merge), [pr, base]);
  assert.equal(git(dir, "show", `${merge}:b.ts`), "base");
  assert.equal(existsSync(join(dir, ".git/MERGE_HEAD")), false);
});

test("a merge with a marker left is refused", () => {
  const { dir, head } = setup((d) => { write(d, "a.ts", "1\n2\nbase\n"); commit(d, "base"); });
  const checkout = open(dir, head);
  write(dir, "a.ts", "1\n2\nhead\n");
  sha(checkout.commit("fix: head"));
  checkout.startMerge();
  assert.deepEqual(checkout.commitMerge(), { refused: "markers", detail: "a.ts" });
  checkout.reset();
  assert.equal(read(dir, "a.ts"), "1\n2\nhead\n");
  assert.throws(() => checkout.commitMerge());
});

test("a conflict in AGENTS.md or in a workflow file that both sides changed is refused", () => {
  for (const [path, refused] of [["AGENTS.md", "markers"], ["pkg/AGENTS.md", "markers"], [CI, "workflow"]] as const) {
    const { dir, head } = setup((d) => { write(d, path, "base\n"); commit(d, "base"); }, (d) => write(d, path, "head\n"));
    const checkout = open(dir, head);
    assert.deepEqual(checkout.startMerge(), { state: "conflict", files: [path] });
    if (path === CI) write(dir, path, "head\n");
    assert.deepEqual(checkout.commitMerge(), { refused, detail: path });
  }
});

test("a merge that brings a workflow file of the base is allowed", () => {
  const { dir, head, base } = setup((d) => { write(d, CI, "on: pull_request\n"); write(d, ".github/workflows/new.yml", "x\n"); commit(d, "base"); });
  const checkout = open(dir, head);
  assert.equal(checkout.startMerge().state, "clean");
  const merge = sha(checkout.commitMerge());
  write(dir, "b.ts", "x\n");
  sha(checkout.commit("fix: later"));
  assert.equal(git(dir, "show", `${merge}:${CI}`), "on: pull_request");
  assert.deepEqual(parents(dir, merge), [head, base]);
});

test("a merge that the session aborted does not become a normal commit", () => {
  const { dir, head } = setup((d) => { write(d, "a.ts", "1\n2\nbase\n"); write(d, "b.ts", "base\n"); commit(d, "base"); });
  const checkout = open(dir, head);
  write(dir, "a.ts", "1\n2\nhead\n");
  sha(checkout.commit("fix: head"));
  checkout.startMerge();
  git(dir, "merge", "--abort");
  write(dir, "c.ts", "the session works on\n");
  assert.deepEqual(checkout.commitMerge(), { refused: "lost_base", detail: "The merge result lost changes of the base: b.ts" });
  checkout.reset();
  checkout.startMerge();
  write(dir, "a.ts", "1\n2\nsolved\n");
  git(dir, "commit", "-qam", "the session ends the merge itself");
  assert.equal(parents(dir, sha(checkout.commitMerge())).length, 2);
});

test("a clean merge that the session reset is refused", () => {
  const { dir, head } = setup((d) => { write(d, "b.ts", "base\n"); commit(d, "base"); });
  const checkout = open(dir, head);
  assert.equal(checkout.startMerge().state, "clean");
  git(dir, "reset", "-q", "--hard", "HEAD");
  assert.deepEqual(checkout.commitMerge(), { refused: "lost_base", detail: "The merge result lost changes of the base: b.ts" });
});

test("commit and commitMerge refuse the wrong order", () => {
  const { dir, head } = setup((d) => { write(d, "b.ts", "base\n"); commit(d, "base"); });
  const checkout = open(dir, head);
  assert.throws(() => checkout.commitMerge());
  checkout.startMerge();
  assert.throws(() => checkout.commit("fix: x"));
});

test("the bundle opens in a repo that has only the head and the base", () => {
  const { dir, head, base } = setup((d) => { write(d, "b.ts", "base\n"); commit(d, "base"); });
  const checkout = open(dir, head);
  checkout.startMerge();
  const merge = sha(checkout.commitMerge());
  write(dir, "c.ts", "x\n");
  const fix = sha(checkout.commit("fix: x"));
  const file = join(dir, "..", `${dir.split("/").pop()}.bundle`);
  dirs.push(file);
  assert.equal(checkout.bundle(file), true);
  const other = mkdtempSync(join(tmpdir(), "steward-other-"));
  dirs.push(other);
  git(other, "init", "-q", "--bare");
  git(other, "fetch", "-q", dir, `${head}:refs/heads/head`, `${base}:refs/heads/base`);
  assert.equal(git(other, "bundle", "list-heads", file), `${fix} refs/heads/steward`);
  git(other, "fetch", "-q", file, "refs/heads/steward:refs/heads/steward");
  assert.equal(git(other, "rev-list", "--count", "steward", "^head", "^base"), "2");
  assert.deepEqual(parents(other, merge), [head, base]);
});

test("the merge subject closes no issue and has at most 100 characters", () => {
  assert.equal(mergeSubject("main"), "chore: merge main into the PR branch");
  assert.equal(mergeSubject("fix#12"), "chore: merge fix 12 into the PR branch");
  assert.equal(mergeSubject("x".repeat(200)).length, 100);
});

const LIMIT = { files: 10, lines: 300 };
const many = (dir: string, n: number) => { for (let i = 0; i < n; i++) write(dir, `m${i}.txt`, "x\n"); };
test("a commit over the comment limit is refused and leaves no commit", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  many(dir, 11);
  const files = checkout.commit("fix: a", LIMIT);
  assert.deepEqual(files, { refused: "too_large", detail: "The change has 11 files and 11 lines. The limit for a review comment is 10 files and 300 lines." });
  checkout.reset();
  write(dir, "big.txt", "x\n".repeat(301));
  const lines = checkout.commit("fix: a", LIMIT);
  assert.deepEqual(lines, { refused: "too_large", detail: "The change has 1 files and 301 lines. The limit for a review comment is 10 files and 300 lines." });
  assert.deepEqual(checkout.commits, []);
});
test("a commit at the limit is made", () => {
  const { dir, head } = setup();
  const checkout = open(dir, head);
  many(dir, 9);
  write(dir, "big.txt", "x\n".repeat(291));
  sha(checkout.commit("fix: a", LIMIT));
  assert.equal(checkout.commits.length, 1);
});
