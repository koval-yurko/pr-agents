import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createTraceId } from "@langfuse/tracing";
import type { FailedCaseRow } from "../packages/core/src/store.ts";
import { fixCandidates, type FixPr, isFixPr, missedFixes, removedLines, type ReviewedPr } from "./fixes.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const run = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: dir, env: ENV, encoding: "utf8" });

/** A base, a reviewed commit that adds 3 lines, and a fix commit that changes 1 of them. */
function repo(name = "a.js") {
  const dir = mkdtempSync(join(tmpdir(), "fixes-test-"));
  dirs.push(dir);
  const commit = (text: string) => {
    writeFileSync(join(dir, name), text);
    run(dir, "add", "-A");
    run(dir, "commit", "-q", "-m", "c");
    return run(dir, "rev-parse", "HEAD").trim();
  };
  run(dir, "init", "-q", "-b", "main");
  const base = commit("1\n2\n");
  const reviewed = commit("1\nx\ny\nz\n2\n");
  const fix = commit("1\nx\nY\nz\n2\n");
  return { dir, base, reviewed, fix, git: (args: string[]) => run(dir, ...args) };
}

const day = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * day).toISOString();
const fixPr = (mergeSha: string): FixPr => ({ repo: "o/r", number: 9, title: "fix: y is wrong", url: "https://github.com/o/r/pull/9", mergeSha, mergedAt: at(0) });
const reviewedPr = (o: Partial<ReviewedPr> = {}): ReviewedPr => ({
  number: 5, title: "feat: x y z", mergedAt: at(5), mergeSha: "0".repeat(40), baseSha: "b".repeat(40), headSha: "h".repeat(40), commits: [], ...o,
});

test("isFixPr finds fix words in the title, branch and labels", () => {
  const pr = { title: "Add a thing", headRef: "feature/thing", labels: [] as string[] };
  assert.equal(isFixPr(pr), false);
  assert.equal(isFixPr({ ...pr, title: "Fix the login" }), true);
  assert.equal(isFixPr({ ...pr, title: "fix(core): login" }), true);
  assert.equal(isFixPr({ ...pr, title: 'Revert "Add a thing"' }), true);
  assert.equal(isFixPr({ ...pr, headRef: "yk/hotfix-login" }), true);
  assert.equal(isFixPr({ ...pr, headRef: "bug_123" }), true);
  assert.equal(isFixPr({ ...pr, labels: ["Bug"] }), true);
});

test("isFixPr ignores prefix, because it is no fix word", () => {
  assert.equal(isFixPr({ title: "Add a prefix to names", headRef: "prefix-names", labels: ["prefix", "debugger"] }), false);
});

test("removedLines reads the old side of a diff", () => {
  const { base, reviewed, fix, git } = repo();
  assert.deepEqual(removedLines(git, reviewed, fix), [{ path: "a.js", line: 3 }]);
  // A diff that only adds lines removes none.
  assert.deepEqual(removedLines(git, base, reviewed), []);
});

test("fixCandidates blames a changed line on the reviewed PR", async () => {
  const { reviewed, fix, git } = repo();
  const rows = await fixCandidates(git, fixPr(fix), [reviewedPr({ commits: [reviewed] }), reviewedPr({ number: 6, commits: ["c".repeat(40)] })]);
  assert.deepEqual(rows, [{
    repo: "o/r", pr: 5, source: "missed_fix", key: "fix:9", agent: "reviewer", finding_id: null, base_sha: "b".repeat(40), head_sha: "h".repeat(40),
    title: "feat: x y z", expected: { bugs: [{ path: "a.js", line: 3, description: "Changed by fix PR #9: fix: y is wrong" }], notBugs: [] },
    evidence: { fixPr: 9, title: "fix: y is wrong", url: "https://github.com/o/r/pull/9" },
    review_trace_id: null, trace_id: await createTraceId("failed-case:o/r#5:missed_fix:fix:9"), queue_item_id: null,
  }] satisfies FailedCaseRow[]);
  // The merge commit of a squash merge counts too.
  const squash = await fixCandidates(git, fixPr(fix), [reviewedPr({ mergeSha: reviewed })]);
  assert.equal(squash.length, 1);
});

test("fixCandidates reads a path with a space", async () => {
  const { reviewed, fix, git } = repo("a b.js");
  assert.deepEqual(removedLines(git, reviewed, fix), [{ path: "a b.js", line: 3 }]);
  const rows = await fixCandidates(git, fixPr(fix), [reviewedPr({ commits: [reviewed] })]);
  assert.deepEqual((rows[0]!.expected as { bugs: { path: string; line: number }[] }).bugs.map((b) => [b.path, b.line]), [["a b.js", 3]]);
});

test("fixCandidates skips a line whose blame fails and keeps the others", async () => {
  const { reviewed, fix, git } = repo();
  // The diff names a file that the blame cannot find.
  const broken = (args: string[]) => args.includes("diff") ? `diff --git a/gone.js b/gone.js\n--- a/gone.js\n+++ b/gone.js\n@@ -1 +1 @@\n-a\n+b\n${git(args)}` : git(args);
  const rows = await fixCandidates(broken, fixPr(fix), [reviewedPr({ commits: [reviewed] })]);
  assert.deepEqual((rows[0]!.expected as { bugs: { path: string; line: number }[] }).bugs.map((b) => [b.path, b.line]), [["a.js", 3]]);
});

test("fixCandidates ignores a reviewed PR older than 30 days", async () => {
  const { reviewed, fix, git } = repo();
  assert.deepEqual(await fixCandidates(git, fixPr(fix), [reviewedPr({ commits: [reviewed], mergedAt: at(31) })]), []);
});

test("fixCandidates ignores a line from a PR without a review", async () => {
  const { fix, git } = repo();
  assert.deepEqual(await fixCandidates(git, fixPr(fix), [reviewedPr({ commits: ["c".repeat(40)] })]), []);
});

test("missedFixes reads the merged PRs page by page and goes on after a repo that cannot be read", async () => {
  const { dir, reviewed, fix, base } = repo();
  const urls: string[] = [];
  const pr = (number: number, title: string, merged: string | null, sha: string) => ({
    number, title, merged_at: merged, updated_at: merged ?? at(1), merge_commit_sha: sha, base: { sha: base }, head: { sha: reviewed, ref: "x" },
    labels: [], html_url: `https://github.com/o/r/pull/${number}`,
  });
  const fetchFn = (async (url: string, init: RequestInit) => {
    urls.push(url);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer tok");
    if (url.includes("/repos/bad/r/")) return new Response("no", { status: 500 });
    if (url.endsWith("/pulls/5/commits?per_page=100")) return Response.json([{ sha: reviewed }]);
    if (url.includes("page=2")) return Response.json([pr(5, "feat: x y z", at(5), reviewed), pr(4, "old", at(40), "d".repeat(40))]);
    return Response.json([pr(9, "fix: y is wrong", at(0), fix), pr(8, "not merged", null, "e".repeat(40))], {
      headers: { link: '<https://api.github.com/repos/o/r/pulls?state=closed&page=2>; rel="next", <https://x>; rel="last"' },
    });
  }) as typeof fetch;
  const saved: FailedCaseRow[] = [];
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (m: string) => { warnings.push(m); };
  try {
    await missedFixes({
      reviewerPrs: async () => [{ repo: "bad/r", pr: 1 }, { repo: "o/r", pr: 5 }, { repo: "o/r", pr: 4 }],
      saveFailedCases: async (rows) => { saved.push(...rows); },
    }, { token: "tok", fetch: fetchFn, cloneUrl: () => dir });
  } finally { console.warn = warn; }
  assert.deepEqual(saved.map((r) => [r.repo, r.pr, r.key, r.base_sha, r.head_sha]), [["o/r", 5, "fix:9", base, reviewed]]);
  assert.match(warnings.join("\n"), /^::warning::.*bad\/r/);
  // The list stops at a PR older than the window, so PR 4 needs no commit read.
  assert.ok(!urls.some((u) => u.includes("/pulls/4/")));
});

test("missedFixes does nothing without a token", async () => {
  await missedFixes({ reviewerPrs: async () => { throw new Error("must not read"); }, saveFailedCases: async () => { throw new Error("must not save"); } },
    { token: "", fetch: (async () => { throw new Error("must not fetch"); }) as typeof fetch });
});

test("missedFixes stops with a warning when its time is over", async () => {
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (m: string) => { warnings.push(m); };
  try {
    await missedFixes({ reviewerPrs: async () => [{ repo: "o/r", pr: 5 }], saveFailedCases: async () => { throw new Error("must not save"); } },
      { token: "tok", budgetMs: 0, fetch: (async () => { throw new Error("must not fetch"); }) as typeof fetch });
  } finally { console.warn = warn; }
  assert.match(warnings.join("\n"), /^::warning::the fix-PR step/);
});
