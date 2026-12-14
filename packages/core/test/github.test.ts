import assert from "node:assert/strict";
import { test } from "node:test";
import { openGitHub } from "../src/github.ts";
import { encodeState } from "../src/state.ts";

type Reply = { status?: number; body: unknown };
/** Answers "METHOD /path?query" from a table, and records each call. */
function fake(routes: Record<string, Reply>) {
  const calls: { key: string; body: unknown }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const key = `${init?.method ?? "GET"} ${decodeURIComponent(u.pathname + u.search)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const reply = routes[key] ?? { status: 404, body: { message: `no route ${key}` } };
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { gh: openGitHub("token", "o/r", 1, fetch as typeof globalThis.fetch), calls };
}

const pull = (over: object = {}) => ({
  number: 7, state: "open", draft: false, merged: false, title: "T", body: null, user: { login: "ann", type: "User" },
  head: { sha: "h", repo: { full_name: "o/r" } }, base: { sha: "b", ref: "main" }, ...over,
});

test("pr reads the facts, with an empty body for null", async () => {
  const { gh } = fake({ "GET /repos/o/r/pulls/7": { body: pull() } });
  assert.deepEqual(await gh.pr(7), {
    number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "",
    author: { login: "ann", isBot: false }, headSha: "h", baseSha: "b", baseRef: "main", merged: false,
  });
});

test("a PR from another repo or from a deleted fork is a fork", async () => {
  for (const repo of [{ full_name: "eve/r" }, null]) {
    const { gh } = fake({ "GET /repos/o/r/pulls/7": { body: pull({ head: { sha: "h", repo } }) } });
    assert.equal((await gh.pr(7)).isFork, true);
  }
});

test("prForSha finds the open PR whose head is the commit", async () => {
  const { gh } = fake({
    "GET /repos/o/r/commits/h/pulls": { body: [
      { number: 1, state: "closed", head: { sha: "h" }, base: { repo: { full_name: "o/r" } } },
      { number: 2, state: "open", head: { sha: "newer" }, base: { repo: { full_name: "o/r" } } },
      { number: 3, state: "open", head: { sha: "h" }, base: { repo: { full_name: "other/r" } } },
      { number: 4, state: "open", head: { sha: "h" }, base: { repo: { full_name: "o/r" } } },
    ] },
    "GET /repos/o/r/commits/x/pulls": { body: [] },
  });
  assert.equal(await gh.prForSha("h"), 4);
  assert.equal(await gh.prForSha("x"), null);
});

test("permission maps the API answer, and an unknown user has none", async () => {
  const { gh } = fake({ "GET /repos/o/r/collaborators/ann/permission": { body: { permission: "write" } } });
  assert.equal(await gh.permission("ann"), "write");
  assert.equal(await gh.permission("ghost"), "none");
});

test("defaultBranchFile never names a ref, and gives null only on 404", async () => {
  const path = "GET /repos/o/r/contents/.pr-agents/config.yml";
  const ok = fake({ [path]: { body: { type: "file", encoding: "base64", content: Buffer.from("a: 1").toString("base64") } } });
  assert.equal(await ok.gh.defaultBranchFile(".pr-agents/config.yml"), "a: 1");
  assert.equal(ok.calls[0]!.key, path);
  assert.equal(await fake({}).gh.defaultBranchFile(".pr-agents/config.yml"), null);
  await assert.rejects(fake({ [path]: { status: 403, body: { message: "no" } } }).gh.defaultBranchFile(".pr-agents/config.yml"));
});

test("writes send the expected requests", async () => {
  const { gh, calls } = fake({
    "POST /repos/o/r/issues/comments/5/reactions": { status: 201, body: {} },
    "POST /repos/o/r/issues/7/comments": { status: 201, body: {} },
    "POST /repos/o/r/check-runs": { status: 201, body: {} },
  });
  await gh.react(5);
  await gh.comment(7, "hi");
  await gh.checkRun("h", { name: "PR Agents Review", title: "t", summary: "s", text: "", conclusion: "neutral" });
  assert.deepEqual(calls.map((c) => c.body), [
    { content: "eyes" },
    { body: "hi" },
    { name: "PR Agents Review", head_sha: "h", status: "completed", conclusion: "neutral", output: { title: "t", summary: "s" } },
  ]);
});

const run = (id: number, appId: number, state: unknown) => ({ id, app: { id: appId }, output: { text: encodeState(state) } });
const checks = (sha: string) => `GET /repos/o/r/commits/${sha}/check-runs?check_name=PR Agents Review&filter=all&per_page=100`;

test("Reviewer state comes from the newest own check run", async () => {
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/commits?per_page=100": { body: [{ sha: "c1" }, { sha: "c2" }, { sha: "h" }] },
    [checks("h")]: { body: { total_count: 1, check_runs: [run(9, 99, "fake app")] } },
    [checks("c2")]: { body: { total_count: 2, check_runs: [run(3, 1, "old"), run(4, 1, "new")] } },
    [checks("c1")]: { body: { total_count: 1, check_runs: [run(1, 1, "oldest")] } },
  });
  assert.equal(await gh.readState("reviewer", 7), "new");
});

test("Steward state comes from its own comment", async () => {
  const { gh } = fake({
    "GET /repos/o/r/issues/7/comments?per_page=100": { body: [
      { body: encodeState("mine"), performed_via_github_app: { id: 1 } },
      { body: "progress", performed_via_github_app: { id: 1 } },
      { body: encodeState("other app"), performed_via_github_app: { id: 2 } },
      { body: encodeState("a user"), performed_via_github_app: null },
    ] },
  });
  assert.equal(await gh.readState("steward", 7), "mine");
});

test("no state gives null", async () => {
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/commits?per_page=100": { body: [{ sha: "h" }] },
    [checks("h")]: { body: { total_count: 0, check_runs: [] } },
  });
  assert.equal(await gh.readState("reviewer", 7), null);
});
