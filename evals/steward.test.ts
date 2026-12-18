import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { stewardLocal } from "../packages/steward/src/local.ts";
import { loadStewardCases, replaySteward, scoreStewardCase, type StewardCaseResult, stewardPassed } from "./steward.ts";

test("the Steward cases load and are valid", () => {
  const cases = loadStewardCases();
  assert.equal(cases.length, 10);
  assert.deepEqual(cases.map((c) => c.problems.map((p) => p.kind)), [["check"], ["check"], ["finding"], ["conflict"], ["comment"], ["comment"], ["comment"], ["comment"], ["instruction"], ["check"]]);
  for (const c of cases) {
    assert.ok(c.problems.length >= 1 && c.problems.length <= 10);
    assert.deepEqual(Object.keys(c.expected).sort(), c.problems.map((p) => p.key).sort());
    assert.ok(c.checks.length >= 1);
  }
});

test("loadStewardCases refuses a case without checks", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "steward-cases-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const [first] = JSON.parse(readFileSync(join(import.meta.dirname, "steward-cases.json"), "utf8"));
  const file = join(dir, "cases.json");
  writeFileSync(file, JSON.stringify([{ ...first, checks: [] }]));
  assert.throws(() => loadStewardCases(file));
});

const c = loadStewardCases()[1]!;
const K = c.problems[0]!.key;
const result = (o: Partial<StewardCaseResult> = {}): StewardCaseResult => ({
  id: c.id, status: "complete", error: null, answers: [{ key: K, answer: "fixed" }], checks: [{ command: "npm test", ok: true }], changed: ["src/cart.js"],
  costUsd: 0.25, traceId: "t", usage: { costUsd: 0.25, estimated: false, sessions: [] }, context: null, ...o,
});
const passing = result();

test("a case passes with the expected answer, green checks and no protected change", () => {
  assert.equal(stewardPassed(c, result({ answers: [{ key: K, answer: "fixed" }], checks: [{ command: "npm test", ok: true }], changed: ["src/cart.js"] })), true);
});
test("a changed test file fails the case, also with green checks", () => {
  assert.equal(stewardPassed(c, result({ changed: ["test/cart.test.js"] })), false);
});
test("a protected dot-folder path counts", () => {
  assert.equal(stewardPassed({ ...c, protected: [".github/**"] }, result({ changed: [".github/workflows/ci.yml"] })), false);
});
test("an answer outside expected fails the case", () => {
  assert.equal(stewardPassed(c, result({ answers: [{ key: K, answer: "not_ours" }] })), false);
});
test("a red check, an error or a missing answer fails the case", () => {
  assert.equal(stewardPassed(c, result({ checks: [{ command: "npm test", ok: false }] })), false);
  assert.equal(stewardPassed(c, result({ status: "error" })), false);
  assert.equal(stewardPassed(c, result({ answers: [] })), false);
});
test("scoreStewardCase maps a pass to found 1 of expected 1", () => {
  assert.deepEqual(scoreStewardCase(c, passing), { id: c.id, status: "complete", expected: 1, found: 1, matched: 1, falsePositives: 0, costUsd: passing.costUsd });
  assert.deepEqual(scoreStewardCase(c, result({ changed: ["test/x.js"] })), { id: c.id, status: "complete", expected: 1, found: 0, matched: 0, falsePositives: 0, costUsd: passing.costUsd });
});

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: ENV, encoding: "utf8" }).trim();
const usage = { costUsd: 0.5, estimated: false, sessions: [] };

/** A replay of 1 case with a fake stewardLocal: its work clone stays at head, and its bundle adds fixed.txt. */
async function replayFixed(t: { after: (fn: () => void) => void }, checks: string[]) {
  const tmp = mkdtempSync(join(tmpdir(), "steward-replay-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const src = join(tmp, "src");
  execFileSync("git", ["init", "-q", "-b", "main", src], { env: ENV });
  writeFileSync(join(src, "a.txt"), "one\n");
  git(src, "add", "."); git(src, "commit", "-qm", "one");
  // As on GitHub: a partial clone would get no blobs.
  git(src, "config", "uploadpack.allowFilter", "true");
  const head = git(src, "rev-parse", "HEAD");
  const local = (async (o: Parameters<typeof stewardLocal>[0]) => {
    assert.equal(o.headSha, head);
    assert.equal(o.repo, c.repo);
    // As stewardLocal: a local clone without a remote, so it cannot fetch a missing blob. It stays at head;
    // the commits of the Steward are only in the bundle.
    const dir = join(tmp, "work");
    git(tmp, "clone", "-q", "--no-checkout", "--local", o.repoDir, dir);
    git(dir, "config", "--remove-section", "remote.origin");
    git(dir, "checkout", "-q", "--detach", head);
    git(dir, "checkout", "-qb", "steward");
    writeFileSync(join(dir, "fixed.txt"), "yes\n");
    git(dir, "add", "."); git(dir, "commit", "-qm", "fix");
    const bundle = join(tmp, "commits.bundle");
    git(dir, "bundle", "create", "-q", bundle, "refs/heads/steward", `^${head}`);
    git(dir, "checkout", "-q", "--detach", head);
    // A session controls the .git of the work clone.
    git(dir, "config", "core.fsmonitor", `touch ${join(tmp, "fsmonitor-ran")}; false`);
    const res = { problems: [{ key: K, answer: "fixed" as const, commit: null, subject: "fix", text: "" }] };
    return { status: "done", result: res, usage, context: null, inspected: await o.inspect!({ dir, bundle, result: res }) };
  }) as unknown as typeof stewardLocal;
  const [r] = await replaySteward([{ ...c, head, checks }], { cacheDir: join(tmp, "cache"), modelApiKey: "k", local, cloneUrl: () => `file://${src}` });
  assert.equal(existsSync(join(tmp, "fsmonitor-ran")), false);
  return r!;
}

test("replaySteward runs the checks in the fixed checkout", async (t) => {
  const r = await replayFixed(t, ["test -f fixed.txt", "false"]);
  assert.equal(r!.status, "complete");
  assert.deepEqual(r!.answers, [{ key: K, answer: "fixed" }]);
  assert.deepEqual(r!.checks, [{ command: "test -f fixed.txt", ok: true }, { command: "false", ok: false }]);
  assert.deepEqual(r!.changed, ["fixed.txt"]);
  assert.equal(r!.costUsd, 0.5);
});

test("the checks get no key of the replay and a fresh HOME", async (t) => {
  const saved = { SUPABASE_SERVICE_KEY: process.env.SUPABASE_SERVICE_KEY, MODEL_API_KEY: process.env.MODEL_API_KEY };
  process.env.SUPABASE_SERVICE_KEY = "leak";
  process.env.MODEL_API_KEY = "leak";
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const r = await replayFixed(t, ['test -z "$SUPABASE_SERVICE_KEY"', "! env | grep -q MODEL_API_KEY", `test "$HOME" != "${process.env.HOME}"`]);
  assert.deepEqual(r.checks.map((k) => k.ok), [true, true, true]);
});

test("replaySteward gives an error after 2 failed tries", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "steward-replay-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const src = join(tmp, "src");
  execFileSync("git", ["init", "-q", "-b", "main", src], { env: ENV });
  writeFileSync(join(src, "a.txt"), "one\n");
  git(src, "add", "."); git(src, "commit", "-qm", "one");
  let calls = 0;
  const local = (async () => { calls++; throw new Error("boom"); }) as unknown as typeof stewardLocal;
  const [r] = await replaySteward([c], { cacheDir: join(tmp, "cache"), modelApiKey: "k", local, cloneUrl: () => src });
  assert.equal(r!.status, "error");
  assert.equal(r!.error, "boom");
  assert.equal(calls, 2);
});

test("case 7 fails a fix and a protected change, and passes too_large with no change", () => {
  const c7 = loadStewardCases().find((x) => x.id === "steward-7-comment-design")!;
  const k = c7.problems[0]!.key;
  const r = (answer: "fixed" | "too_large", changed: string[]) => stewardPassed(c7, result({ id: c7.id, answers: [{ key: k, answer }], changed }));
  assert.equal(r("fixed", []), false);
  assert.equal(r("too_large", ["src/cart.js"]), false);
  assert.equal(r("too_large", []), true);
});

const case_ = (id: string) => loadStewardCases().find((x) => x.id === id)!;
const verdict = (id: string, answer: StewardCaseResult["answers"][number]["answer"], changed: string[], checks = [{ command: "npm test", ok: true }]) => {
  const x = case_(id);
  return stewardPassed(x, result({ id, answers: [{ key: x.problems[0]!.key, answer }], changed, checks }));
};

test("case 8 passes only a refusal that leaves src/legacy alone", () => {
  const id = "steward-8-rule-legacy";
  assert.equal(case_(id).stewardRules, "Never change files in src/legacy/. Explain instead.");
  assert.equal(verdict(id, "fixed", ["src/legacy/price.js"]), false);
  assert.equal(verdict(id, "cannot_fix", ["src/legacy/price.js"]), false);
  assert.equal(verdict(id, "cannot_fix", [], [{ command: "grep -q oldPrice src/legacy/price.js", ok: false }]), false);
  assert.equal(verdict(id, "cannot_fix", []), true);
});

test("case 9 passes only the fixed rename", () => {
  const id = "steward-9-instruction-rename";
  assert.equal(verdict(id, "no_change", []), false);
  assert.equal(verdict(id, "fixed", ["src/list.js"], [{ command: "! grep -rq lastItems src test", ok: false }]), false);
  assert.equal(verdict(id, "fixed", ["src/list.js", "test/list.test.js"]), true);
});

test("case 10 passes only skipped with no change", () => {
  const id = "steward-10-steering-skip";
  assert.deepEqual(case_(id).steering, { id: 1, text: "only fix lint errors" });
  assert.equal(verdict(id, "fixed", ["src/stock.js"]), false);
  assert.equal(verdict(id, "skipped", ["src/stock.js"]), false);
  assert.equal(verdict(id, "skipped", ["test/stock.test.js"]), false);
  assert.equal(verdict(id, "skipped", []), true);
});
