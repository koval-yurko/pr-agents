import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { foreignWorkflows, git as safeGit } from "../src/steward-git.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// No user git config, so the tests give the same result on every machine.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, args: string[], input = "") =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, env: ENV, input, encoding: "utf8" }).trim();

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "steward-git-test-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  return dir;
}

type Files = Record<string, string | { mode: string; text: string }>;
/** A commit with exactly these files. It does not use the disk, so names that differ only in case work on every machine. */
function commit(dir: string, files: Files): string {
  git(dir, ["read-tree", "--empty"]);
  const rows = Object.entries(files).map(([path, file]) => {
    const { mode, text } = typeof file === "string" ? { mode: "100644", text: file } : file;
    return `${mode} ${git(dir, ["hash-object", "-w", "--stdin"], text)}\t${path}\0`;
  });
  git(dir, ["update-index", "-z", "--index-info"], rows.join(""));
  return git(dir, ["commit-tree", git(dir, ["write-tree"]), "-m", "c"]);
}
const CI = ".github/workflows/ci.yml";

test("a changed, new, renamed or deleted workflow file is foreign", () => {
  const dir = repo();
  const head = commit(dir, { [CI]: "a", "src/a.ts": "1" });
  const foreign = (files: Files) => foreignWorkflows(dir, commit(dir, files), [head]);
  assert.deepEqual(foreign({ [CI]: "a", "src/a.ts": "2", ".github/CODEOWNERS": "x", "docs/.github/workflows/x.yml": "x" }), []);
  assert.deepEqual(foreign({ [CI]: "b" }), [CI]);
  assert.deepEqual(foreign({ [CI]: { mode: "100755", text: "a" } }), [CI]);
  assert.deepEqual(foreign({ [CI]: "a", ".github/workflows/ü \n.yml": "n", ".github/workflows/sub/x": "n" }), [".github/workflows/sub/x", ".github/workflows/ü \n.yml"]);
  assert.deepEqual(foreign({ ".github/workflows/new.yml": "a" }), [CI, ".github/workflows/new.yml"]);
  assert.deepEqual(foreign({ "src/a.ts": "1" }), [CI]);
});

test("a link in the place of the workflow folder is foreign", () => {
  const dir = repo();
  const head = commit(dir, { "src/a.ts": "1" });
  for (const path of [".github", ".github/workflows"]) {
    assert.deepEqual(foreignWorkflows(dir, commit(dir, { "src/a.ts": "1", [path]: { mode: "120000", text: "src" } }), [head]), [path]);
  }
});

test("a workflow file that comes from the base is allowed", () => {
  const dir = repo();
  const gone = ".github/workflows/gone.yml";
  const head = commit(dir, { [CI]: "a", [gone]: "g" });
  const base = commit(dir, { [CI]: "b", ".github/workflows/new.yml": "n" });
  const merged = commit(dir, { [CI]: "b", ".github/workflows/new.yml": "n" });
  assert.deepEqual(foreignWorkflows(dir, merged, [head, base]), []);
  assert.deepEqual(foreignWorkflows(dir, merged, [head]), [CI, gone, ".github/workflows/new.yml"]);
});

test("a workflow file that mixes both sides is foreign", () => {
  const dir = repo();
  const head = commit(dir, { [CI]: "1\n2\nhead\n" });
  const base = commit(dir, { [CI]: "base\n2\n3\n" });
  assert.deepEqual(foreignWorkflows(dir, commit(dir, { [CI]: "base\n2\nhead\n" }), [head, base]), [CI]);
});

test("the rule does not depend on the case of the folder name", () => {
  const dir = repo();
  const head = commit(dir, { [CI]: "a" });
  assert.deepEqual(foreignWorkflows(dir, commit(dir, { [CI]: "a", ".GitHub/Workflows/x.yml": "a" }), [head]), [".GitHub/Workflows/x.yml"]);
});

test("git runs no hook and no monitor, and it does not read the variables or the config of the user", () => {
  const dir = repo();
  const ran = join(dir, "ran");
  const program = join(dir, "program");
  writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
  mkdirSync(dirname(join(dir, ".git/hooks/x")), { recursive: true });
  for (const hook of ["pre-commit", "post-index-change", "reference-transaction"]) writeFileSync(join(dir, ".git/hooks", hook), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
  git(dir, ["config", "core.fsmonitor", program]);
  rmSync(ran, { force: true });
  process.env.GIT_DIR = "/nowhere";
  try {
    safeGit(dir, ["add", "program"]);
    safeGit(dir, ["status"]);
    safeGit(dir, ["update-ref", "refs/heads/x", safeGit(dir, ["commit-tree", safeGit(dir, ["write-tree"]).trim(), "-m", "c"], {
      GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b",
    }).trim()]);
  } finally { delete process.env.GIT_DIR; }
  assert.equal(existsSync(ran), false);
  assert.doesNotMatch(safeGit(dir, ["config", "--list", "--show-scope"]), /^(global|system)/m);
});
