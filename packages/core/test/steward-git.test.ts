import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { GIT_ENV, tempDir } from "./git.ts";
import { InvalidResult } from "../src/publish-validate.ts";
import { AUTHOR, LIMITS, type Problem, type StewardResult } from "../src/steward.ts";
import { checkBundle, foreignWorkflows, isProtectedWorkflow, type PushJob, pushHead, git as safeGit } from "../src/steward-git.ts";

const git = (dir: string, args: string[], input = "", env: Record<string, string> = {}) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, env: { ...GIT_ENV, ...env }, input, encoding: "utf8" }).trim();

function repo(): string {
  const dir = tempDir("steward-git-test-");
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

test("isProtectedWorkflow", () => {
  for (const p of [".github", ".github/workflows", ".github/workflows/pr-agents.yml", ".GitHub/Workflows/PR-Agents.YML", ".github/workflows/pr-agents.yaml"]) assert.ok(isProtectedWorkflow(p), p);
  for (const p of [CI, ".github/dependabot.yml", ".github/workflows/pr-agents.yml.bak"]) assert.ok(!isProtectedWorkflow(p), p);
});

test("checkBundle with workflows allows other workflow files, never the protected paths", () => {
  const THIN = ".github/workflows/pr-agents.yml";
  const run = (files: (s: ReturnType<typeof scenario>) => Files, workflows: boolean) => {
    const s = scenario();
    const c = make(s.work, files(s), [s.head], "fix: x", BOT);
    return checkBundle({ ...s.job(c, [check("a")], [fixed("a", c)]), workflows });
  };
  assert.equal(run((s) => ({ ...s.files, [CI]: "evil" }), true).length, 1);
  assert.throws(() => run((s) => ({ ...s.files, [CI]: "evil" }), false), /workflow/);
  assert.throws(() => run((s) => ({ ...s.files, [THIN]: "evil" }), true), /changes a workflow file/);
  assert.throws(() => run((s) => ({ ...s.files, ".github/workflows": { mode: "120000", text: "src" } }), true), /workflow/);
  assert.throws(() => run((s) => ({ ...s.files, ".github": { mode: "120000", text: "src" } }), true), InvalidResult);
  // The middle commit is refused, although the last one restores the file.
  const s = scenario();
  const c1 = make(s.work, { ...s.files, ".github/workflows/PR-Agents.YAML": "evil" }, [s.head], "fix: x", BOT);
  const c2 = make(s.work, s.files, [c1], "fix: y", BOT);
  assert.throws(() => checkBundle({ ...s.job(c2, [check("a"), check("b")], [fixed("a", c1), fixed("b", c2)]), workflows: true }), InvalidResult);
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

const BOT = { GIT_AUTHOR_NAME: AUTHOR.name, GIT_AUTHOR_EMAIL: AUTHOR.email, GIT_COMMITTER_NAME: AUTHOR.name, GIT_COMMITTER_EMAIL: AUTHOR.email };
/** A commit with exactly these files and parents. */
function make(dir: string, files: Files, parents: string[], message = "fix: x", env: Record<string, string> = BOT): string {
  const tree = git(dir, ["rev-parse", `${commit(dir, files)}^{tree}`]);
  return git(dir, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], message, env);
}
const check = (key: string): Problem => ({
  kind: "check", key, label: key, earlier: [], title: "t", summary: "s", url: "u", workflow: null, failsOnBase: false, passedBefore: false, jobIds: [], log: "",
});
const CONFLICT: Problem = { kind: "conflict", key: "conflict", label: "conflict", earlier: [] };
const fixed = (key: string, commit: string | null): StewardResult["problems"][number] => ({ key, answer: "fixed", commit, subject: "s", text: "" });

/** A remote with the base branch main and the PR branch, and a repo of the agent with the same commits. */
function build(headRef: string) {
  const work = repo();
  const remote = repo();
  git(remote, ["init", "-q", "--bare", "remote.git"]);
  const url = join(remote, "remote.git");
  const files: Files = { [CI]: "a", "a.txt": "1" };
  const root = make(work, files, [], "feat: root", {});
  const old = make(work, { ...files, [CI]: "old", "b.txt": "old" }, [root], "feat: old base", {});
  const base = make(work, { ...files, [CI]: "b", "b.txt": "base" }, [old], "feat: base", {});
  const pr = make(work, { ...files, "a.txt": "2" }, [root], "feat: pr", {});
  const head = make(work, { ...files, "a.txt": "2" }, [pr], "feat: head", {});
  git(work, ["push", "-q", url, `${base}:refs/heads/main`, `${head}:refs/heads/${headRef}`]);
  return { work, url, root, old, base, pr, head, files: { ...files, "a.txt": "2" } as Files };
}
const built = new Map<string, ReturnType<typeof build>>();

/** Its own copy of the repos of `build`: real Git makes them 1 time for each branch name, because that needs about 40 Git calls. */
function scenario(headRef = "feat") {
  const made = built.get(headRef) ?? build(headRef);
  built.set(headRef, made);
  const { head, base } = made;
  const dir = tempDir("steward-git-copy-");
  const [work, url] = [join(dir, "work"), join(dir, "remote.git")];
  cpSync(made.work, work, { recursive: true });
  cpSync(made.url, url, { recursive: true });
  const bundle = join(work, "commits.bundle");
  const job = (tip: string | null, problems: Problem[], answers: StewardResult["problems"], refs = ["refs/heads/steward"]): PushJob => {
    if (tip) {
      for (const ref of refs) git(work, ["update-ref", ref, tip]);
      git(work, ["bundle", "create", "-q", bundle, ...refs, `^${head}`, `^${base}`]);
    }
    const workDir = tempDir("steward-push-");
    return {
      workDir, bundle: tip ? bundle : join(work, "missing.bundle"), remote: { url, token: null }, headRef, headSha: head, baseRef: "main",
      plan: { problems, rules: [], pushesInRow: 0, startedAt: "2026-12-15T11:00:00.000Z" }, result: { problems: answers }, workflows: false,
    };
  };
  return { ...made, work, url, job };
}
const remoteHead = (url: string, ref: string) => git(url, ["rev-parse", `refs/heads/${ref}`]);

test("a good bundle with 2 fixes is accepted and pushed", () => {
  const s = scenario();
  const one = make(s.work, { ...s.files, "a.txt": "3" }, [s.head], "fix: one\n");
  const two = make(s.work, { ...s.files, "a.txt": "4" }, [one], "fix: two");
  const job = s.job(two, [check("a"), check("b"), check("c")], [fixed("b", two), fixed("a", one), { ...fixed("c", null), answer: "cannot_fix" }]);
  assert.deepEqual(checkBundle(job), [
    { sha: one, subject: "fix: one", key: "a", merge: false },
    { sha: two, subject: "fix: two", key: "b", merge: false },
  ]);
  assert.deepEqual(pushHead(job, two), { state: "pushed" });
  assert.equal(remoteHead(s.url, "feat"), two);
});

test("a solved conflict is accepted", () => {
  const s = scenario();
  const merge = make(s.work, { ...s.files, [CI]: "b", "b.txt": "base" }, [s.head, s.base], "chore: merge main into the PR branch");
  const job = s.job(merge, [CONFLICT], [fixed("conflict", merge)]);
  assert.deepEqual(checkBundle(job).map((c) => [c.sha, c.key, c.merge]), [[merge, "conflict", true]]);
  assert.deepEqual(pushHead(job, merge), { state: "pushed" });
});

test("a hostile bundle is refused", async (t) => {
  type Row = [string, RegExp, (s: ReturnType<typeof scenario>) => PushJob];
  const one = (s: ReturnType<typeof scenario>, files: Files, message = "fix: x", env = BOT) => {
    const c = make(s.work, files, [s.head], message, env);
    return s.job(c, [check("a")], [fixed("a", c)]);
  };
  const P = `${AUTHOR.name} <${AUTHOR.email}> 1 +0000`;
  /** A commit written by hand, with these header lines after the parent. */
  const raw = (s: ReturnType<typeof scenario>, headers: string, problem = check("a")) => {
    const tree = git(s.work, ["rev-parse", `${make(s.work, { ...s.files, "a.txt": "3" }, [s.head])}^{tree}`]);
    const c = git(s.work, ["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], `tree ${tree}\nparent ${s.head}\n${headers}\nfix: x\n`);
    return s.job(c, [problem], [fixed(problem.key, c)]);
  };
  const merge = (s: ReturnType<typeof scenario>, second: string, files: Files = s.files) => {
    const m = make(s.work, files, [s.head, second]);
    return s.job(m, [CONFLICT], [fixed("conflict", m)]);
  };
  const rows: Row[] = [
    ["starts at another commit", /head commit/, (s) => {
      const c = make(s.work, s.files, [s.root]);
      return s.job(c, [check("a")], [fixed("a", c)]);
    }],
    ["21 commits", /21 commits/, (s) => {
      let c = s.head;
      for (let i = 0; i < 21; i++) c = make(s.work, { ...s.files, "a.txt": `n${i}` }, [c]);
      return s.job(c, [check("a")], [fixed("a", c)]);
    }],
    ["over 10 MB", /10485761 bytes/, (s) => {
      const job = one(s, { ...s.files, "a.txt": "3" });
      writeFileSync(job.bundle, Buffer.alloc(LIMITS.bundleBytes + 1));
      return job;
    }],
    ["2 refs", /1 ref/, (s) => {
      const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
      git(s.work, ["update-ref", "refs/heads/other", c]);
      return s.job(c, [check("a")], [fixed("a", c)], ["refs/heads/steward", "refs/heads/other"]);
    }],
    ["1 ref with another name", /1 ref/, (s) => {
      const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
      return s.job(c, [check("a")], [fixed("a", c)], ["refs/heads/other"]);
    }],
    ["2 committer lines", /header|cannot read/, (s) => raw(s, `author ${P}\ncommitter Eve <eve@example.com> 1 +0000\ncommitter ${P}\n`)],
    ["2 author lines", /header|cannot read/, (s) => raw(s, `author ${P}\nauthor Eve <eve@example.com> 1 +0000\ncommitter ${P}\n`)],
    ["a gpgsig header", /header|cannot read/, (s) => raw(s, `author ${P}\ncommitter ${P}\ngpgsig -----BEGIN PGP SIGNATURE-----\n abc\n -----END PGP SIGNATURE-----\n`)],
    ["an encoding header", /header|cannot read/, (s) => raw(s, `author ${P}\ncommitter ${P}\nencoding ISO-8859-1\n`)],
    ["a parent line after the committer", /header/, (s) => raw(s, `author ${P}\ncommitter ${P}\nparent ${s.base}\n`, CONFLICT)],
    ["a header line without a space", /header|cannot read/, (s) => raw(s, `author ${P}\ncommitter ${P}\nnospace\n`)],
    ["another author", /author/, (s) => one(s, { ...s.files, "a.txt": "3" }, "fix: x", { ...BOT, GIT_AUTHOR_NAME: "Eve" })],
    ["another committer", /committer/, (s) => one(s, { ...s.files, "a.txt": "3" }, "fix: x", { ...BOT, GIT_COMMITTER_EMAIL: "eve@example.com" })],
    ["a merge in a run without a conflict", /merge/, (s) => {
      const m = make(s.work, { ...s.files, [CI]: "b", "b.txt": "base" }, [s.head, s.base]);
      return s.job(m, [check("a")], [fixed("a", m)]);
    }],
    ["a merge whose second parent is an old base commit with another workflow file", /workflow/,
      (s) => merge(s, s.old, { ...s.files, [CI]: "old", "b.txt": "old" })],
    ["a merge whose second parent is already in the head", /second parent/, (s) => merge(s, s.root)],
    ["a merge whose second parent is a commit of the PR", /second parent/, (s) => merge(s, s.pr)],
    ["a merge that a check problem names", /another problem/, (s) => {
      const m = make(s.work, { ...s.files, [CI]: "b", "b.txt": "base" }, [s.head, s.base]);
      return s.job(m, [CONFLICT, check("a")], [fixed("a", m), { ...fixed("conflict", null), answer: "failed" }]);
    }],
    ["2 answers for 1 problem", /2 answers/, (s) => {
      const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
      return s.job(c, [check("a")], [fixed("a", c), { ...fixed("a", null), answer: "failed" }]);
    }],
    ["a merge whose second parent is not in the base", /merge/, (s) => {
      const other = make(s.work, { ...s.files, "c.txt": "x" }, [s.root]);
      const m = make(s.work, { ...s.files, "c.txt": "x" }, [s.head, other]);
      return s.job(m, [CONFLICT], [fixed("conflict", m)]);
    }],
    ["3 parents", /parents/, (s) => {
      const m = make(s.work, { ...s.files, [CI]: "b", "b.txt": "base" }, [s.head, s.base, s.root]);
      return s.job(m, [CONFLICT], [fixed("conflict", m)]);
    }],
    ["a changed workflow file", /workflow/, (s) => one(s, { ...s.files, [CI]: "evil" })],
    ["a mode change of a workflow file", /workflow/, (s) => one(s, { ...s.files, [CI]: { mode: "100755", text: "a" } })],
    ["a workflow file changed in commit 1 and restored in commit 2", /workflow/, (s) => {
      const c1 = make(s.work, { ...s.files, [CI]: "evil" }, [s.head]);
      const c2 = make(s.work, s.files, [c1]);
      return s.job(c2, [check("a"), check("b")], [fixed("a", c1), fixed("b", c2)]);
    }],
    ["\"[skip ci]\" in a subject", /skip/, (s) => one(s, { ...s.files, "a.txt": "3" }, "fix: x [Skip CI]")],
    ["\"skip-checks: true\" in a body", /skip/, (s) => one(s, { ...s.files, "a.txt": "3" }, "fix: x\n\nbody\n  Skip-Checks :  TRUE\n")],
    ["a message with a body", /1 line/, (s) => one(s, { ...s.files, "a.txt": "3" }, "fix: x\n\nCo-authored-by: A <a@b.c>\n")],
    ["a subject longer than 100 characters", /1 line/, (s) => one(s, { ...s.files, "a.txt": "3" }, `fix: ${"x".repeat(100)}`)],
    ["a keyword that closes an issue", /issue/, (s) => one(s, { ...s.files, "a.txt": "3" }, "fix: total, closes owner/repo#12")],
    ["a keyword with the URL of an issue", /issue/, (s) => one(s, { ...s.files, "a.txt": "3" }, "fix: total, resolves https://github.com/o/r/issues/12")],
    ["a commit that no problem names", /named/, (s) => {
      const c1 = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
      const c2 = make(s.work, { ...s.files, "a.txt": "4" }, [c1]);
      return s.job(c2, [check("a")], [fixed("a", c2)]);
    }],
    ["2 problems with the same commit", /named/, (s) => {
      const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
      return s.job(c, [check("a"), check("b")], [fixed("a", c), fixed("b", c)]);
    }],
    ["a problem that is not in the plan", /plan/, (s) => {
      const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
      return s.job(c, [check("a")], [fixed("a", c), { ...fixed("zzz", null), answer: "flaky" }]);
    }],
    ["a missing bundle with a \"fixed\" answer", /bundle/, (s) => s.job(null, [check("a")], [fixed("a", "f".repeat(40))])],
  ];
  for (const [name, error, build] of rows) {
    await t.test(name, () => {
      const job = build(scenario());
      assert.throws(() => checkBundle(job), (e: Error) => e instanceof InvalidResult && error.test(e.message));
    });
  }
});

test("a comment fix of 11 files is refused, and the same commit for a check passes", () => {
  const s = scenario();
  const many = Object.fromEntries(Array.from({ length: LIMITS.commentFiles + 1 }, (_, i) => [`f${i}.txt`, "x"]));
  const c = make(s.work, { ...s.files, ...many }, [s.head]);
  const thread: Problem = {
    kind: "comment", key: "comment:5", label: "l", earlier: [], threadId: "T", commentId: 5, newestId: 8, path: "a.txt", line: 1, outdated: false, hunk: "", comments: [{ id: 5, author: "a", body: "b" }],
  };
  assert.throws(() => checkBundle(s.job(c, [thread], [fixed("comment:5", c)])), (e: Error) => e instanceof InvalidResult && /11 files/.test(e.message));
  assert.equal(checkBundle(s.job(c, [check("a")], [fixed("a", c)])).length, 1);
  const few = make(s.work, { ...s.files, "f0.txt": "x" }, [s.head]);
  assert.equal(checkBundle(s.job(few, [thread], [fixed("comment:5", few)])).length, 1);
});

test("a run without a bundle and without a fix has no commits", () => {
  const s = scenario();
  assert.deepEqual(checkBundle(s.job(null, [check("a")], [{ ...fixed("a", null), answer: "cannot_fix" }])), []);
});

test("the branch feat/ä#1 is pushed to the right branch", () => {
  const s = scenario("feat/ä#1");
  const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
  const job = s.job(c, [check("a")], [fixed("a", c)]);
  checkBundle(job);
  assert.deepEqual(pushHead(job, c), { state: "pushed" });
  assert.equal(remoteHead(s.url, "feat/ä#1"), c);
});

test("a branch name that Git does not allow or that starts with a dash is refused", () => {
  for (const name of ["-x", "a..b", "a b", "@{-1}"]) {
    const s = scenario();
    const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
    const job = { ...s.job(c, [check("a")], [fixed("a", c)]), headRef: name };
    assert.throws(() => checkBundle(job), InvalidResult, name);
    assert.throws(() => pushHead(job, c), InvalidResult, name);
  }
});

test("a push of something that is not a SHA is refused", () => {
  const s = scenario();
  const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
  const job = s.job(c, [check("a")], [fixed("a", c)]);
  checkBundle(job);
  for (const sha of ["HEAD", "--all", c.toUpperCase(), c.slice(0, 7)]) assert.throws(() => pushHead(job, sha), InvalidResult, sha);
  assert.equal(remoteHead(s.url, "feat"), s.head);
});

test("a push by a person in between gives moved, and their commit stays", () => {
  const s = scenario();
  const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
  const job = s.job(c, [check("a")], [fixed("a", c)]);
  checkBundle(job);
  const person = make(s.work, { ...s.files, "a.txt": "person" }, [s.head], "feat: person", {});
  git(s.work, ["push", "-q", s.url, `${person}:refs/heads/feat`]);
  assert.deepEqual(pushHead(job, c), { state: "moved" });
  // The branch moved after the read: Git refuses the push that does not go forward.
  assert.deepEqual(pushHead({ ...job, headSha: person }, c), { state: "moved" });
  assert.equal(remoteHead(s.url, "feat"), person);
});

test("a branch that was moved back gives moved", () => {
  const s = scenario();
  const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
  const job = s.job(c, [check("a")], [fixed("a", c)]);
  checkBundle(job);
  git(s.work, ["push", "-q", "-f", s.url, `${s.root}:refs/heads/feat`]);
  assert.deepEqual(pushHead(job, c), { state: "moved" });
  assert.equal(remoteHead(s.url, "feat"), s.root);
});

test("a hook of the remote that refuses gives refused, and the reason has no token", () => {
  const s = scenario();
  const c = make(s.work, { ...s.files, "a.txt": "3" }, [s.head]);
  const job = { ...s.job(c, [check("a")], [fixed("a", c)]), remote: { url: s.url, token: "tok-SECRET" } };
  const calls: { args: string[]; env: Record<string, string> }[] = [];
  const spy: typeof safeGit = (dir, args, env = {}, io = {}) => {
    calls.push({ args, env });
    return safeGit(dir, args, env, io);
  };
  checkBundle(job, spy);
  writeFileSync(join(s.url, "hooks/pre-receive"), "#!/bin/sh\necho 'GH006: Protected branch update failed' >&2\nexit 1\n", { mode: 0o755 });
  const pushed = pushHead(job, c, spy);
  assert.equal(pushed.state, "refused");
  const reason = (pushed as { reason: string }).reason;
  assert.match(reason, /GH006/);
  assert.equal(remoteHead(s.url, "feat"), s.head);
  const secret = Buffer.from("x-access-token:tok-SECRET").toString("base64");
  const failed = (() => { try { checkBundle({ ...job, remote: { url: join(s.url, "nowhere"), token: "tok-SECRET" } }); return ""; } catch (e) { return String((e as Error).message) + String((e as { stderr?: string }).stderr); } })();
  assert.notEqual(failed, "");
  for (const { args } of calls) assert.ok(!args.some((a) => a.includes("tok-SECRET") || a.includes(secret)), args.join(" "));
  const remoteCalls = calls.filter(({ args }) => args.includes(s.url));
  assert.deepEqual(remoteCalls.map(({ args }) => args.find((a) => !a.startsWith("-"))), ["fetch", "ls-remote", "push"]);
  for (const { env } of remoteCalls) {
    assert.deepEqual(env, {
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${secret}`,
    });
  }
  for (const text of [reason, failed]) {
    assert.doesNotMatch(text, /tok-SECRET/);
    assert.ok(!text.includes(secret));
  }
});

test("an instruction fix of 10 files passes, and one of 11 files is refused", () => {
  const instruction: Problem = { kind: "instruction", key: "instruction:9", label: "your instruction", earlier: [], commentId: 9, text: "do it" };
  const files = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.txt`, "x"]));
  const s = scenario();
  const ten = make(s.work, { ...s.files, ...files(LIMITS.commentFiles) }, [s.head]);
  assert.equal(checkBundle(s.job(ten, [instruction], [fixed("instruction:9", ten)])).length, 1);
  const t = scenario();
  const eleven = make(t.work, { ...t.files, ...files(LIMITS.commentFiles + 1) }, [t.head]);
  assert.throws(() => checkBundle(t.job(eleven, [instruction], [fixed("instruction:9", eleven)])), (e: Error) => e instanceof InvalidResult && /11 files/.test(e.message));
});
