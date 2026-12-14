import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { compare } from "./compare.ts";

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

/** Runs the script against a Supabase that answers with `status` and `rows`. */
async function runCli(t: TestContext, args: string[], status: number, rows: unknown) {
  const urls: string[] = [];
  const server = createServer((req, res) => {
    urls.push(decodeURIComponent(req.url!));
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(rows));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const env = { ...process.env, SUPABASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, SUPABASE_SERVICE_KEY: "secret-key" };
  return new Promise<{ code: number; out: string; urls: string[] }>((resolve) => {
    execFile(process.execPath, [fileURLToPath(new URL("compare.ts", import.meta.url)), ...args], { env }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr, urls }));
  });
}
const finding = (path: string, line: number) => ({ path, line, severity: "important", title: "t" });

test("the script exits with 0 when the bug is found, and reads only this PR", async (t) => {
  const { code, out, urls } = await runCli(t, ["case-1-last-items", "12"], 200, [finding("src/cart.js", 13)]);
  assert.equal(code, 0, out);
  assert.match(urls[0]!, /^\/rest\/v1\/findings\?.*repo=eq\.koval-yurko\/pr-agents-sandbox&pr=eq\.12$/);
});

test("the script exits with 1 for a missed bug and for a finding on a clean case", async (t) => {
  assert.equal((await runCli(t, ["case-1-last-items", "12"], 200, [])).code, 1);
  assert.equal((await runCli(t, ["case-3-clean-refactor", "12"], 200, [finding("src/cart.js", 3)])).code, 1);
  assert.equal((await runCli(t, ["case-3-clean-refactor", "12"], 200, [])).code, 0);
});

test("the script exits with 2 when it cannot compare, and does not print the key", async (t) => {
  const refused = await runCli(t, ["case-3-clean-refactor", "12"], 401, { message: "Invalid API key" });
  assert.equal(refused.code, 2);
  assert.match(refused.out, /Invalid API key/);
  assert.doesNotMatch(refused.out, /secret-key/);
  assert.equal((await runCli(t, ["no-such-case", "12"], 200, [])).code, 2);
  assert.equal((await runCli(t, ["case-3-clean-refactor"], 200, [])).code, 2);
});
