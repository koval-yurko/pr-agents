import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { withOpenCode as WithOpenCode } from "../packages/core/src/opencode.ts";
import { reviewLocal } from "../packages/reviewer/src/local.ts";
import { caseReadable, type EvalCase, loadCases, replay, selectCases } from "./replay.ts";

const tmp = mkdtempSync(join(tmpdir(), "replay-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: ENV, encoding: "utf8" }).trim();

let src: string, base: string, head: string, prHead: string, gone: string;
before(() => {
  src = join(tmp, "src");
  execFileSync("git", ["init", "-q", "-b", "main", src], { env: ENV });
  git(src, "config", "uploadpack.allowFilter", "true");
  writeFileSync(join(src, "a.txt"), "one\n");
  git(src, "add", "."); git(src, "commit", "-qm", "one");
  base = git(src, "rev-parse", "HEAD");
  writeFileSync(join(src, "a.txt"), "two\n");
  git(src, "commit", "-qam", "two");
  head = git(src, "rev-parse", "HEAD");
  // A commit only on refs/pull/7/head, as on GitHub after the branch of a merged PR is deleted.
  git(src, "checkout", "-qb", "side");
  writeFileSync(join(src, "a.txt"), "three\n");
  git(src, "commit", "-qam", "three");
  prHead = git(src, "rev-parse", "HEAD");
  git(src, "update-ref", "refs/pull/7/head", prHead);
  git(src, "checkout", "-q", "main");
  git(src, "branch", "-qD", "side");
  // A commit that a force push removed: the object stays in the repo, but no ref reaches it.
  git(src, "checkout", "-qb", "gone");
  writeFileSync(join(src, "a.txt"), "four\n");
  git(src, "commit", "-qam", "four");
  gone = git(src, "rev-parse", "HEAD");
  git(src, "checkout", "-q", "main");
  git(src, "branch", "-qD", "gone");
});

const mk = (id: string, repo = "good", pr: number | null = null): EvalCase => ({ id, repo, pr, branch: "b", title: "t", base, head, bugs: [], notBugs: null });
const cloneUrl = (repo: string) => repo === "bad" ? `file://${join(tmp, "missing")}` : `file://${src}`;
const usage = { costUsd: 0.5, estimated: false, sessions: [] };
const result = (incomplete: "error" | null) => ({
  status: "done" as const, usage, context: null as never,
  review: { kind: "review", incomplete, findings: [{ path: "a.txt", line: 1, severity: "nit", title: "x", explanation: "e" }] } as never,
});
const opts = (review: typeof reviewLocal, extra = {}) => ({ cacheDir: mkdtempSync(join(tmp, "cache-")), modelApiKey: "k", cloneUrl, review, ...extra });

test("a failed case runs 1 more time", async () => {
  const ids: string[] = [];
  const review = (async (o: { traceId?: string }) => { ids.push(o.traceId!); if (ids.length === 1) throw new Error("boom"); return result(null); }) as unknown as typeof reviewLocal;
  const out = await replay([mk("a")], opts(review));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.status, "complete");
  assert.equal(ids.length, 2);
  assert.equal(out[0]!.traceId, ids[1]);
  assert.equal(out[0]!.costUsd, 0.5);
  assert.deepEqual(out[0]!.findings, [{ path: "a.txt", line: 1, severity: "nit", title: "x" }]);
});

test("an incomplete review twice is an error", async () => {
  let calls = 0;
  const review = (async () => { calls++; return result("error"); }) as unknown as typeof reviewLocal;
  const [r] = await replay([mk("a")], opts(review));
  assert.equal(r!.status, "error");
  assert.match(r!.error!, /incomplete/);
  assert.equal(calls, 2);
});

test("a repo that cannot be cloned gives error, and the other cases still run", async () => {
  const seen: string[] = [];
  const review = (async (o: { repoDir: string }) => { seen.push(o.repoDir); return result(null); }) as unknown as typeof reviewLocal;
  const out = await replay([mk("a"), mk("b", "bad")], opts(review));
  assert.deepEqual(out.map((r) => r.status), ["complete", "error"]);
  assert.match(out[1]!.error!, /cannot clone bad/);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /good$/);
});

test("a case with a PR number fetches its pull ref once for its repo", async () => {
  const dirs: string[] = [];
  const review = (async (o: { repoDir: string; head: string }) => {
    dirs.push(o.repoDir);
    assert.equal(git(o.repoDir, "rev-parse", "refs/pull/7/head"), prHead);
    git(o.repoDir, "cat-file", "-e", `${o.head}^{commit}`);
    return result(null);
  }) as unknown as typeof reviewLocal;
  const out = await replay([{ ...mk("a", "good", 7), head: prHead }, { ...mk("b", "good", 7), head: prHead }, mk("c")], opts(review));
  assert.deepEqual(out.map((r) => r.status), ["complete", "complete", "complete"]);
  assert.equal(new Set(dirs).size, 1);
});

test("a case whose pull ref cannot be fetched gets an error that names the PR", async () => {
  let calls = 0;
  const review = (async () => { calls++; return result(null); }) as unknown as typeof reviewLocal;
  const out = await replay([mk("a", "good", 99), mk("b", "good", 7), mk("c")], opts(review));
  assert.deepEqual(out.map((r) => r.status), ["error", "error", "complete"]);
  assert.match(out[0]!.error!, /^cannot fetch pull\/99\/head of good: .*refs\/pull\/99\/head/);
  assert.match(out[1]!.error!, /^cannot fetch pull\/7\/head of good/);
  assert.equal(calls, 1);
});

test("at most 3 reviews run at the same time", async () => {
  let open = 0, max = 0;
  const review = (async () => { max = Math.max(max, ++open); await new Promise((r) => setTimeout(r, 20)); open--; return result(null); }) as unknown as typeof reviewLocal;
  const out = await replay(["1", "2", "3", "4", "5", "6"].map((i) => mk(i)), opts(review));
  assert.equal(out.length, 6);
  assert.equal(max, 3);
});

test("loadCases marks the planted cases", () => {
  const cases = loadCases();
  assert.ok(cases.length > 0);
  assert.ok(cases.every((c) => c.repo === "koval-yurko/pr-agents-sandbox" && c.notBugs === null && c.pr === null));
});

test("loadCases reads the list of a cases file", () => {
  const file = join(tmp, "cases-all.json");
  writeFileSync(file, JSON.stringify([mk("a"), mk("b", "o/r", 7)]));
  assert.deepEqual(loadCases(file).map((c) => [c.id, c.pr]), [["a", null], ["b", 7]]);
});

test("the real reviewLocal checks out the worktree of a blobless clone", async () => {
  let text = "";
  const fakeOpenCode = (async (o: { directory: string }) => {
    text = readFileSync(join(o.directory, "a.txt"), "utf8");
    return { value: null, status: "done", usage };
  }) as unknown as typeof WithOpenCode;
  const review = ((o: Parameters<typeof reviewLocal>[0]) => reviewLocal({ ...o, withOpenCode: fakeOpenCode })) as typeof reviewLocal;
  const [r] = await replay([mk("a")], opts(review));
  assert.equal(text, "two\n");
  assert.equal(r!.status, "error"); // the fake gives no review, so the case fails after its retry
  assert.match(r!.error!, /no result/);
});

test("--only runs only these cases", () => {
  const all = ["a", "b", "c"].map((id) => mk(id));
  assert.deepEqual(selectCases(all, "a,b".split(",")).map((c) => c.id), ["a", "b"]);
  assert.equal(selectCases(all).length, 3);
});

test("caseReadable accepts only commits that the branches or the pull ref reach", async () => {
  const url = `file://${src}`;
  assert.equal(await caseReadable("good", 7, [base, head], url), true);
  assert.equal(await caseReadable("good", 7, [base, prHead], url), true);
  assert.equal(await caseReadable("good", 7, [base, gone], url), false);
  assert.equal(await caseReadable("good", 99, [base, head], url), false);
  assert.equal(await caseReadable("bad", 7, [base, head], `file://${join(tmp, "missing")}`), false);
});
