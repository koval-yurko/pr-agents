import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { type Case, type Check, compare, reviewProblem, type Run } from "./compare.ts";

const bug = (line: number, path = "src/a.js") => ({ path, line, description: "wrong result" });

test("compare finds a bug within 3 lines", () => {
  for (const line of [7, 10, 13]) {
    assert.deepEqual(compare([bug(10)], [{ path: "src/a.js", line }]), { found: 1, missed: [], extra: 0 });
  }
});

test("4 lines away or another file is a miss and an extra finding", () => {
  for (const finding of [{ path: "src/a.js", line: 6 }, { path: "src/a.js", line: 14 }, { path: "src/b.js", line: 10 }]) {
    assert.deepEqual(compare([bug(10)], [finding]), { found: 0, missed: [bug(10)], extra: 1 });
  }
});

test("1 finding covers only 1 bug", () => {
  assert.deepEqual(compare([bug(10), bug(11)], [{ path: "src/a.js", line: 10 }]), { found: 1, missed: [bug(11)], extra: 0 });
});

test("the order of the findings does not change which bugs are found", () => {
  const findings = [{ path: "src/a.js", line: 12 }, { path: "src/a.js", line: 8 }];
  for (const list of [findings, findings.toReversed()]) {
    assert.deepEqual(compare([bug(10), bug(14)], list), { found: 2, missed: [], extra: 0 });
  }
});

const planted: Case = { id: "c", branch: "eval/c", title: "t", base: "b", head: "h", bugs: [] };
const run: Run = { trigger: "pr_opened", head_sha: "h", status: "done", started_at: "2026-12-14T10:00:00.5+00:00", finished_at: "2026-12-14T10:05:00.5+00:00" };
const check = (text: string, completed_at = "2026-12-14T10:04:59Z"): Check => ({ completed_at, output: { text } });
const line = (important: number, nit = 0, pre_existing = 0) => `table\n\n<!-- pr-agents-severity: ${JSON.stringify({ important, nit, pre_existing })} -->`;

test("a complete review of the expected commit has no problem", () => {
  assert.equal(reviewProblem(planted, [run], [check(line(0))], 0), null);
  assert.equal(reviewProblem(planted, [run], [check(line(1, 2, 3))], 6), null);
});

test("close runs and commands do not count as a review", () => {
  const others = ["pr_closed", "command", "suggest"].map((trigger) => ({ ...run, trigger }));
  assert.equal(reviewProblem(planted, [run, ...others], [check(line(0))], 0), null);
  assert.match(reviewProblem(planted, others, [check(line(0))], 0)!, /no review/);
});

test("no run, 2 runs, another head and an unfinished run are a problem", () => {
  const checks = [check(line(0))];
  assert.match(reviewProblem(planted, [], checks, 0)!, /no review/);
  assert.match(reviewProblem(planted, [run, { ...run, trigger: "pr_pushed" }], checks, 0)!, /2 reviews.*new PR/);
  assert.match(reviewProblem(planted, [{ ...run, head_sha: "other" }], checks, 0)!, /commit other, not h/);
  for (const status of ["running", "cap_reached", "failed", "cancelled", "invalid_result"]) {
    assert.match(reviewProblem(planted, [{ ...run, status }], checks, 0)!, new RegExp(status));
  }
});

test("a review without a severity line, or with another count, is a problem", () => {
  assert.match(reviewProblem(planted, [run], [check("A part of this PR was not reviewed.")], 0)!, /not complete/);
  assert.match(reviewProblem(planted, [run], [check(`${line(0)}\nmore text`)], 0)!, /not complete/);
  assert.match(reviewProblem(planted, [run], [check(line(1, 1))], 1)!, /2 findings.*has 1/);
});

test("only the check from the time of the run counts", () => {
  const before = check(line(5), "2026-12-14T09:59:59Z");
  const after = check(line(5), "2026-12-14T10:05:01Z");
  assert.equal(reviewProblem(planted, [run], [before, check(line(0)), after], 0), null);
  assert.match(reviewProblem(planted, [run], [before, after], 0)!, /0 checks/);
  assert.match(reviewProblem(planted, [run], [check(line(0)), check(line(0))], 0)!, /2 checks/);
});

const cases: Case[] = JSON.parse(readFileSync(new URL("cases.json", import.meta.url), "utf8"));
const finding = (path: string, line: number) => ({ path, line, severity: "important", title: "posted title" });
interface Fake { findings?: object[]; runs?: object[]; status?: number; githubStatus?: number; env?: Record<string, string> }

/** Runs the script against a fake Supabase and GitHub. Without other values, both know 1 complete review. */
async function runCli(t: TestContext, args: string[], { findings = [], runs, status = 200, githubStatus = 200, env }: Fake = {}) {
  const urls: string[] = [];
  const head = cases.find((c) => c.id === args[0])?.head;
  const server = createServer((req, res) => {
    const url = decodeURIComponent(req.url!);
    urls.push(url);
    const [code, body] = url.startsWith("/repos/") ? [githubStatus, { check_runs: [check(line(findings.length))] }]
      : status !== 200 ? [status, { message: "Invalid API key" }]
        : [200, url.startsWith("/rest/v1/runs") ? runs ?? [{ ...run, head_sha: head }] : findings];
    res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return new Promise<{ code: number; out: string; urls: string[] }>((resolve) => {
    execFile(process.execPath, [fileURLToPath(new URL("compare.ts", import.meta.url)), ...args],
      { env: { ...process.env, SUPABASE_URL: url, SUPABASE_SERVICE_KEY: "secret-key", GITHUB_API_URL: url, GITHUB_TOKEN: "", ...env } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr, urls }));
  });
}

test("the script exits with 0 when the bug is found, and shows the expected bug next to the finding", async (t) => {
  const { code, out, urls } = await runCli(t, ["case-1-last-items", "12"], { findings: [finding("src/cart.js", 13)] });
  assert.equal(code, 0, out);
  assert.match(out, /Expected: src\/cart\.js:13 The slice starts.*\n  Posted: src\/cart\.js:13 important: posted title/);
  for (const table of ["findings", "runs"]) {
    assert.ok(urls.some((u) => u.startsWith(`/rest/v1/${table}?`) && u.includes("repo=eq.koval-yurko/pr-agents-sandbox&pr=eq.12")), table);
  }
  assert.ok(urls.some((u) => u.startsWith(`/repos/koval-yurko/pr-agents-sandbox/commits/${cases[0]!.head}/check-runs?`) && u.includes("filter=all")));
});

test("the script exits with 1 for a missed bug and for a finding on a clean case", async (t) => {
  assert.equal((await runCli(t, ["case-1-last-items", "12"])).code, 1);
  assert.equal((await runCli(t, ["case-3-clean-refactor", "12"], { findings: [finding("src/cart.js", 3)] })).code, 1);
  assert.equal((await runCli(t, ["case-3-clean-refactor", "12"])).code, 0);
});

test("the script exits with 2 for a PR without a review", async (t) => {
  const { code, out } = await runCli(t, ["case-3-clean-refactor", "999999"], { runs: [] });
  assert.equal(code, 2);
  assert.match(out, /no review/);
});

test("the script exits with 2 when it cannot read or has wrong arguments", async (t) => {
  const refused = await runCli(t, ["case-3-clean-refactor", "12"], { status: 401 });
  assert.equal(refused.code, 2);
  assert.match(refused.out, /Invalid API key/);
  assert.equal((await runCli(t, ["case-3-clean-refactor", "12"], { githubStatus: 403 })).code, 2);
  assert.equal((await runCli(t, ["no-such-case", "12"])).code, 2);
  assert.equal((await runCli(t, ["case-3-clean-refactor"])).code, 2);
});

test("a line break at the end of the key is removed", async (t) => {
  const { code, out } = await runCli(t, ["case-3-clean-refactor", "12"], { env: { SUPABASE_SERVICE_KEY: "secret-key\n" } });
  assert.equal(code, 0, out);
});

test("a key or token with a line break in the middle is not printed", async (t) => {
  for (const name of ["SUPABASE_SERVICE_KEY", "GITHUB_TOKEN"]) {
    const { code, out } = await runCli(t, ["case-3-clean-refactor", "12"], { env: { [name]: "firsthalf\nsecondhalf" } });
    assert.equal(code, 2, name);
    assert.match(out, new RegExp(name));
    assert.doesNotMatch(out, /firsthalf|secondhalf/);
  }
});
