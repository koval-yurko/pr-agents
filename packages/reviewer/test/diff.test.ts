import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { ReviewState } from "../../core/src/findings.ts";
import { changesSince, lineText, readDiff } from "../src/diff.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// No user git config, so the tests give the same result on every machine.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.quotepath=false", ...args],
    { cwd: dir, env: ENV, encoding: "utf8" }).trim();
const write = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const commit = (dir: string, message = "c") => { git(dir, "add", "-A"); git(dir, "commit", "-q", "--allow-empty", "-m", message); return git(dir, "rev-parse", "HEAD"); };
const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}`);
const text = (rows: string[]) => rows.join("\n") + "\n";

/** A repo on main with a.ts of 20 lines. origin/main follows main when `setBase` runs. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "diff-test-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, "a.ts", text(lines(20)));
  const root = commit(dir, "root");
  const setBase = () => { const sha = git(dir, "rev-parse", "main"); git(dir, "update-ref", "refs/remotes/origin/main", sha); return sha; };
  setBase();
  return { dir, root, setBase };
}
const pr = (dir: string, baseSha: string, baseRef = "main") => ({ headSha: git(dir, "rev-parse", "HEAD"), baseSha, baseRef });
const state = (sha: string, fingerprint = "f", baseRef = "main"): ReviewState =>
  ({ v: 1, reviewed: { sha, baseRef, fingerprint }, incomplete: 0, openImportant: [], findings: [] });

test("the diff starts at the merge base", () => {
  const { dir, setBase } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, "f.ts", "x\n");
  commit(dir);
  git(dir, "checkout", "-q", "main");
  write(dir, "m.ts", "y\n");
  commit(dir);
  const baseSha = setBase();
  git(dir, "checkout", "-q", "feat");
  const diff = readDiff(dir, pr(dir, baseSha), null);
  assert.deepEqual(diff.files.map((f) => f.path), ["f.ts"]);
  assert.equal(diff.mode, "full");
});

for (const [kind, flag] of [["merge commit", "--no-ff"], ["fast-forward", "--ff-only"]]) {
  test(`a PR merged during the review (${kind}) still gives its real diff`, () => {
    const { dir, root, setBase } = repo();
    git(dir, "checkout", "-q", "-b", "feat");
    write(dir, "f.ts", "x\n");
    commit(dir);
    const before = readDiff(dir, pr(dir, root), null);
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", flag, "-m", "merge", "feat");
    setBase();
    git(dir, "checkout", "-q", "feat");
    const diff = readDiff(dir, pr(dir, root), null);
    assert.deepEqual(diff.files.map((f) => f.path), ["f.ts"]);
    assert.equal(diff.fingerprint, before.fingerprint);
  });
}

test("the base sha is used when the remote ref is missing", () => {
  const { dir, root } = repo();
  git(dir, "update-ref", "-d", "refs/remotes/origin/main");
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, "f.ts", "x\n");
  commit(dir);
  assert.deepEqual(readDiff(dir, pr(dir, root), null).files.map((f) => f.path), ["f.ts"]);
});

test("lines has the new lines of each hunk, with context", () => {
  const { dir, root } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  const rows = lines(20);
  rows[4] = "changed";
  rows.splice(15, 0, "inserted");
  write(dir, "a.ts", text(rows));
  commit(dir);
  const [file] = readDiff(dir, pr(dir, root), null).files;
  assert.equal(file.binary, false);
  assert.deepEqual([...file.lines].sort((a, b) => a - b), [2, 3, 4, 5, 6, 7, 8, 13, 14, 15, 16, 17, 18, 19]);
  assert.equal(file.changed, null);
});

test("names with spaces, non-English letters and renames are correct", () => {
  const { dir, root } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  const body = text(lines(10));
  const names = ["a b.ts", "ключ.ts", "-dash.ts", 'q"uote.ts', "tab\there.ts", "日本語/ファイル.ts"];
  for (const n of names) write(dir, n, body);
  write(dir, "old.ts", body);
  commit(dir);
  const mid = git(dir, "rev-parse", "HEAD");
  git(dir, "mv", "old.ts", "new.ts");
  commit(dir);
  const all = readDiff(dir, pr(dir, root), null).files.map((f) => f.path).sort();
  git(dir, "update-ref", "refs/remotes/origin/main", mid);
  const diff = readDiff(dir, pr(dir, mid), null);
  assert.deepEqual(diff.files.map((f) => f.path), ["new.ts"]);
  assert.equal(diff.files[0].lines.size, 0); // a pure rename has no hunk
  assert.deepEqual(all, [...names, "new.ts"].sort());
});

test("text lines that look like diff headers are not read as headers", () => {
  const { dir } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, "t.txt", "keep\n-- a/x\nlast\n");
  commit(dir);
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, "t.txt", "keep\n+++ b/x\ndiff --git a/y b/y\n@@ -1,1 +1,1 @@\nlast\n");
  write(dir, "n.txt", "+++ b/x\n--- a/x\n@@ -9 +9 @@\ndiff --git a/z b/z\n");
  commit(dir);
  const files = readDiff(dir, pr(dir, base), null).files;
  assert.deepEqual(files.map((f) => f.path), ["n.txt", "t.txt"]);
  assert.deepEqual([...files[0].lines], [1, 2, 3, 4]);
  assert.deepEqual([...files[1].lines].sort(), [1, 2, 3, 4, 5]);
});

test("a deleted file stays in the diff with no lines", () => {
  const { dir, root } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  git(dir, "rm", "-q", "a.ts");
  commit(dir);
  const [file] = readDiff(dir, pr(dir, root), null).files;
  assert.equal(file.path, "a.ts");
  assert.equal(file.lines.size, 0);
  assert.match(file.patch, /deleted file/);
});

test("a binary file is marked", () => {
  const { dir, root } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  writeFileSync(join(dir, "b.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
  commit(dir);
  const [file] = readDiff(dir, pr(dir, root), null).files;
  assert.equal(file.binary, true);
  assert.equal(file.lines.size, 0);
});

test("an empty commit and a clean rebase keep the fingerprint", () => {
  const { dir, root } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, "f.ts", "x\ny\n");
  commit(dir);
  const first = readDiff(dir, pr(dir, root), null).fingerprint;
  commit(dir, "empty");
  assert.equal(readDiff(dir, pr(dir, root), null).fingerprint, first);
  git(dir, "checkout", "-q", "main");
  write(dir, "m.ts", "z\n");
  commit(dir);
  const baseSha = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", "refs/remotes/origin/main", baseSha);
  git(dir, "checkout", "-q", "feat");
  git(dir, "rebase", "-q", "main");
  assert.equal(readDiff(dir, pr(dir, baseSha), null).fingerprint, first);
});

test("a change of only whitespace changes the fingerprint", () => {
  const { dir, root } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, "f.ts", "x\n");
  commit(dir);
  const first = readDiff(dir, pr(dir, root), null).fingerprint;
  write(dir, "f.ts", "x \n");
  commit(dir);
  assert.notEqual(readDiff(dir, pr(dir, root), null).fingerprint, first);
});

test("changed has only lines of the PR that are new since the review", () => {
  const { dir, setBase } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  const rows = lines(20);
  rows[1] = "feat1";
  write(dir, "a.ts", text(rows));
  const reviewed = commit(dir);
  rows[9] = "feat2";
  write(dir, "a.ts", text(rows));
  commit(dir);
  git(dir, "checkout", "-q", "main");
  const mainRows = lines(20);
  mainRows[19] = "main change";
  write(dir, "a.ts", text(mainRows));
  commit(dir);
  const baseSha = setBase();
  git(dir, "checkout", "-q", "feat");
  git(dir, "merge", "-q", "--no-edit", "main");
  const diff = readDiff(dir, pr(dir, baseSha), state(reviewed));
  assert.equal(diff.mode, "incremental");
  const file = diff.files.find((f) => f.path === "a.ts")!;
  assert.deepEqual([...file.changed!], [10]);
  assert.ok(file.lines.has(2) && file.lines.has(10));
});

test("a hunk that only deletes marks the line before and after it", () => {
  const { dir, setBase } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  const rows = lines(20);
  rows[9] = "new10";
  rows[10] = "new11";
  rows[11] = "new12";
  write(dir, "a.ts", text(rows));
  const reviewed = commit(dir);
  rows.splice(10, 1); // delete new11: new10 and new12 are its neighbours
  write(dir, "a.ts", text(rows));
  commit(dir);
  const file = readDiff(dir, pr(dir, setBase()), state(reviewed)).files[0];
  assert.deepEqual([...file.changed!].sort((a, b) => a - b), [10, 11]);
});

test("a force push, another base branch or no state gives a full review", () => {
  const { dir, root, setBase } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, "f.ts", "x\n");
  const first = commit(dir);
  const baseSha = setBase();
  assert.equal(readDiff(dir, pr(dir, baseSha), null).mode, "full");
  assert.equal(readDiff(dir, pr(dir, baseSha), state(first, "f", "develop")).mode, "full");
  assert.equal(readDiff(dir, pr(dir, baseSha), state("0".repeat(40))).mode, "full");
  write(dir, "f.ts", "y\n");
  git(dir, "commit", "-q", "-a", "--amend", "-m", "amended");
  assert.equal(readDiff(dir, pr(dir, baseSha), state(first)).mode, "full");
  assert.equal(readDiff(dir, pr(dir, baseSha), state(root)).mode, "incremental");
});

test("lineText gives null for a missing file or line", () => {
  const { dir } = repo();
  const head = git(dir, "rev-parse", "HEAD");
  assert.equal(lineText(dir, head, "a.ts", 3), "l3");
  assert.equal(lineText(dir, head, "a.ts", 20), "l20");
  assert.equal(lineText(dir, head, "a.ts", 21), null);
  assert.equal(lineText(dir, head, "a.ts", 0), null);
  assert.equal(lineText(dir, head, "nope.ts", 1), null);
  assert.equal(lineText(dir, head, "-x", 1), null);
});

test("changesSince gives an empty text when the commit is not in the repo", () => {
  const { dir, root } = repo();
  const head = git(dir, "rev-parse", "HEAD");
  assert.equal(changesSince(dir, "0".repeat(40), head, "a.ts"), "");
  write(dir, "a.ts", "new\n");
  const next = commit(dir);
  assert.match(changesSince(dir, root, next, "a.ts"), /\+new/);
});

// Fix round 1.
test("a .gitattributes of the PR cannot hide a text file or freeze the fingerprint", () => {
  const { dir, root } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, ".gitattributes", "*.ts -diff\n");
  write(dir, "a.ts", text([...lines(19), "changed"]));
  commit(dir);
  const first = readDiff(dir, pr(dir, root), null);
  const a = first.files.find((f) => f.path === "a.ts")!;
  assert.equal(a.binary, false);
  assert.ok(a.lines.has(20));
  write(dir, "a.ts", text([...lines(19), "changed again"]));
  commit(dir);
  assert.notEqual(readDiff(dir, pr(dir, root), null).fingerprint, first.fingerprint);
});

test("a change of a real binary file changes the fingerprint", () => {
  const { dir, root } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  writeFileSync(join(dir, "b.bin"), Buffer.from([0, 1, 2, 3]));
  commit(dir);
  const first = readDiff(dir, pr(dir, root), null).fingerprint;
  writeFileSync(join(dir, "b.bin"), Buffer.from([0, 1, 2, 4]));
  commit(dir);
  assert.notEqual(readDiff(dir, pr(dir, root), null).fingerprint, first);
});

test("file names are literal: brackets, a star and a pathspec magic name", () => {
  const { dir, root, setBase } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  const names = ["app/[id].ts", "app/i.ts", "*", ":(bad)x"];
  for (const n of names) write(dir, n, text(lines(5)));
  const reviewed = commit(dir);
  setBase();
  const rows = lines(5);
  rows[2] = "edit";
  write(dir, "app/i.ts", text(rows));
  commit(dir);
  const files = readDiff(dir, pr(dir, root), state(reviewed)).files;
  assert.deepEqual(files.map((f) => f.path).sort(), [...names].sort());
  const changed = Object.fromEntries(files.map((f) => [f.path, [...f.changed!]]));
  assert.deepEqual(changed, { "app/[id].ts": [], "app/i.ts": [3], "*": [], ":(bad)x": [] });
  const head = git(dir, "rev-parse", "HEAD");
  assert.equal(changesSince(dir, reviewed, head, "app/[id].ts"), "");
  assert.equal(changesSince(dir, reviewed, head, "*"), "");
  assert.equal(changesSince(dir, reviewed, head, ":(bad)x"), "");
});

test("a file and a folder with the same name stay apart", () => {
  const { dir, setBase } = repo();
  write(dir, "foo", "old\n");
  commit(dir);
  const baseSha = setBase();
  git(dir, "checkout", "-q", "-b", "feat");
  git(dir, "rm", "-q", "foo");
  write(dir, "foo/b.ts", "x\n");
  const reviewed = commit(dir);
  write(dir, "foo/b.ts", "x\ny\n");
  commit(dir);
  const files = readDiff(dir, pr(dir, baseSha), state(reviewed)).files;
  assert.deepEqual(files.map((f) => f.path), ["foo", "foo/b.ts"]);
  assert.equal(files[0].lines.size, 0);
  assert.deepEqual([...files[1].lines], [1, 2]);
  assert.deepEqual([...files[1].changed!], [2]);
  assert.doesNotMatch(files[0].patch, /b\.ts/);
  assert.equal(changesSince(dir, reviewed, git(dir, "rev-parse", "HEAD"), "foo"), "");
});

test("a type change gives 1 file and keeps the next file correct", () => {
  const { dir, setBase } = repo();
  write(dir, "t", "target\n");
  commit(dir);
  const baseSha = setBase();
  git(dir, "checkout", "-q", "-b", "feat");
  rmSync(join(dir, "t"));
  symlinkSync("a.ts", join(dir, "t"));
  write(dir, "z.ts", "z\n");
  commit(dir);
  const files = readDiff(dir, pr(dir, baseSha), null).files;
  assert.deepEqual(files.map((f) => f.path), ["t", "z.ts"]);
  assert.deepEqual([...files[1].lines], [1]);
  assert.match(files[1].patch, /z\.ts/);
});

test("a push that only deletes base code marks the lines around the deletion", () => {
  const { dir, setBase } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  const rows = lines(20);
  rows[1] = "feat1";
  write(dir, "a.ts", text(rows));
  const reviewed = commit(dir);
  rows.splice(9, 1); // deletes l10
  write(dir, "a.ts", text(rows));
  commit(dir);
  const file = readDiff(dir, pr(dir, setBase()), state(reviewed)).files[0];
  assert.deepEqual([...file.changed!].sort((a, b) => a - b), [9, 10]);
});

test("a merge of main that deletes near a PR line does not count", () => {
  const { dir, setBase } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  const rows = lines(20);
  rows[7] = "feat1"; // line 8: lines 5 to 11 are in the hunk
  write(dir, "a.ts", text(rows));
  const reviewed = commit(dir);
  rows[17] = "feat2";
  write(dir, "a.ts", text(rows));
  commit(dir);
  git(dir, "checkout", "-q", "main");
  write(dir, "a.ts", text(lines(20).filter((r) => r !== "l10")));
  commit(dir);
  const baseSha = setBase();
  git(dir, "checkout", "-q", "feat");
  git(dir, "merge", "-q", "--no-edit", "main");
  const file = readDiff(dir, pr(dir, baseSha), state(reviewed)).files[0];
  assert.deepEqual([...file.changed!], [17]);
});

test("lineText gives null for a folder", () => {
  const { dir } = repo();
  write(dir, "app/x.ts", "x\n");
  const head = commit(dir);
  assert.equal(lineText(dir, head, "app", 1), null);
});

test("a .gitmodules with ignore = all cannot hide a submodule change", () => {
  const { dir, root, setBase } = repo();
  git(dir, "checkout", "-q", "-b", "feat");
  write(dir, ".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ../sub\n\tignore = all\n');
  git(dir, "update-index", "--add", "--cacheinfo", `160000,${root},sub`);
  git(dir, "add", ".gitmodules"); // not add -A: sub has no folder
  git(dir, "commit", "-q", "-m", "sub");
  const first = readDiff(dir, pr(dir, root), null);
  assert.ok(first.files.some((f) => f.path === "sub"));
  const other = git(dir, "commit-tree", "-m", "o", `${root}^{tree}`);
  git(dir, "update-index", "--cacheinfo", `160000,${other},sub`);
  git(dir, "commit", "-q", "-m", "move");
  const second = readDiff(dir, pr(dir, root), null);
  assert.ok(second.files.some((f) => f.path === "sub"));
  assert.notEqual(second.fingerprint, first.fingerprint);
});

test("readDiff with 6 context lines shows more context", () => {
  const { dir, root } = repo();
  write(dir, "a.ts", text(lines(20).map((l) => (l === "l10" ? "changed" : l))));
  commit(dir);
  const patch = (n?: number) => readDiff(dir, pr(dir, root), null, n).files[0]!.patch;
  assert.ok(!patch().includes("\n l6\n") && patch(6).includes("\n l6\n") && patch(6).includes(" l4\n"));
});
