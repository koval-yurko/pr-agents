import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidReviewComment, openGitHub } from "../src/github.ts";
import { encodeState } from "../src/state.ts";

type Reply = { status?: number; body: unknown; headers?: Record<string, string> };
type Route = Reply | ((body: any) => Reply);
/** Answers "METHOD /path?query" from a table, and records each call. A route may be a function of the request body. */
function fake(routes: Record<string, Route>, resolveToken?: string) {
  const calls: { key: string; body: any; auth: string | null }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const key = `${init?.method ?? "GET"} ${decodeURIComponent(u.pathname + u.search)}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ key, body, auth: new Headers(init?.headers).get("authorization") });
    const route = routes[key];
    const reply = (typeof route === "function" ? route(body) : route) ?? { status: 404, body: { message: `no route ${key}` } };
    const res = new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json", ...reply.headers } });
    // A real response knows its URL, and the pager of Octokit reads it.
    return Object.defineProperty(res, "url", { value: String(url) });
  };
  return { gh: openGitHub("token", "o/r", 1, fetch as typeof globalThis.fetch, resolveToken), calls };
}

const pull = (over: object = {}) => ({
  number: 7, state: "open", draft: false, merged: false, title: "T", body: null, created_at: "2026-12-01T10:00:00Z", user: { login: "ann", type: "User" },
  labels: [{ name: "bug" }], head: { sha: "h", ref: "feat", repo: { full_name: "o/r" } }, base: { sha: "b", ref: "main" }, ...over,
});

test("mergedPrForSha finds the merged PR of this repo that has the commit", async () => {
  const { gh } = fake({
    "GET /repos/o/r/commits/h/pulls": { body: [
      { number: 1, state: "closed", merged_at: null, base: { repo: { full_name: "o/r" } } },
      { number: 2, state: "closed", merged_at: "2026-12-01T10:00:00Z", base: { repo: { full_name: "other/r" } } },
      { number: 3, state: "closed", merged_at: "2026-12-01T10:00:00Z", base: { repo: { full_name: "o/r" } } },
    ] },
    "GET /repos/o/r/commits/x/pulls": { body: [] },
  });
  assert.equal(await gh.mergedPrForSha("h"), 3);
  assert.equal(await gh.mergedPrForSha("x"), null);
});

test("prCommitMessages reads the commits of the PR only", async () => {
  const { gh, calls } = fake({ "GET /repos/o/r/pulls/7/commits?per_page=100": { body: [{ sha: "a", commit: { message: "m1" } }, { sha: "b", commit: { message: "m2" } }] } });
  assert.deepEqual(await gh.prCommitMessages(7), ["m1", "m2"]);
  assert.equal(calls.length, 1);
});

test("pr reads the facts, with an empty body for null", async () => {
  const { gh } = fake({ "GET /repos/o/r/pulls/7": { body: pull({ requested_reviewers: [{ login: "cy" }] }) } });
  assert.deepEqual(await gh.pr(7), {
    number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "",
    author: { login: "ann", isBot: false }, headSha: "h", headRef: "feat", baseSha: "b", baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: ["bug"], reviewers: ["cy"],
  });
});

test("a PR from another repo or from a deleted fork is a fork", async () => {
  for (const repo of [{ full_name: "eve/r" }, null]) {
    const { gh } = fake({ "GET /repos/o/r/pulls/7": { body: pull({ head: { sha: "h", ref: "feat", repo } }) } });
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

const events = (...oids: (string | null)[]) => ({ body: { data: { repository: { pullRequest: { timelineItems: {
  nodes: oids.map((oid) => ({ beforeCommit: oid && { oid } })) } } } } } });

test("no state gives null", async () => {
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/commits?per_page=100": { body: [{ sha: "h" }] },
    [checks("h")]: { body: { total_count: 0, check_runs: [] } },
    "POST /graphql": events(),
  });
  assert.equal(await gh.readState("reviewer", 7), null);
});

test("readState finds the state on a commit that a force push removed", async () => {
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/commits?per_page=100": { body: [{ sha: "h" }] },
    [checks("h")]: { body: { total_count: 0, check_runs: [] } },
    "POST /graphql": events("gone2", null, "gone1"),
    [checks("gone2")]: { body: { total_count: 0, check_runs: [] } },
    [checks("gone1")]: { body: { total_count: 1, check_runs: [run(1, 1, "before the push")] } },
  });
  assert.equal(await gh.readState("reviewer", 7), "before the push");
});

const bot = { __typename: "Bot", login: "pr-agents-reviewer" };
const node = (over: object = {}, author: object | null = bot) => ({
  id: "T1", isResolved: false, path: "a.ts", line: 3, originalLine: 9,
  comments: { nodes: [
    { id: "C1", databaseId: 11, body: "first", author, reactions: { nodes: [
      { id: "R1", content: "THUMBS_UP", user: { login: "ann", __typename: "User" } },
      { id: "R2", content: "HEART", user: { login: "ann", __typename: "User" } },
      { id: "R3", content: "THUMBS_DOWN", user: { login: "bob", __typename: "Bot" } },
    ] } },
    { id: "C2", databaseId: 12, body: "reply", author: bot, reactions: { nodes: [] } },
  ] },
  ...over,
});
const threadPage = (nodes: object[], next: string | null = null) => ({ body: { data: { repository: { pullRequest: { reviewThreads: {
  pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } } } } } });

test("reviewThreads keeps only threads that our App started", async () => {
  const { gh } = fake({ "POST /graphql": threadPage([
    node({ id: "ours" }),
    node({ id: "forged" }, { __typename: "User", login: "mallory" }),
    node({ id: "other app" }, { __typename: "Bot", login: "other-app" }),
    node({ id: "user with our login" }, { __typename: "User", login: "pr-agents-reviewer" }),
    node({ id: "ghost" }, null),
  ]) });
  const threads = await gh.reviewThreads(7, "pr-agents-reviewer");
  assert.deepEqual(threads, [{
    threadId: "ours", commentId: 11, path: "a.ts", line: 3, isResolved: false, resolvedBy: null, body: "first",
    reactions: [
      { githubId: "R1", login: "ann", isBot: false, value: "up" },
      { githubId: "R3", login: "bob", isBot: true, value: "down" },
    ],
    replies: [{ githubId: "C2", login: "pr-agents-reviewer", isBot: true, body: "reply" }],
  }]);
});

test("reviewThreads returns resolvedBy", async () => {
  const { gh } = fake({ "POST /graphql": threadPage([
    node({ id: "T1", isResolved: true, resolvedBy: { __typename: "User", login: "Ann" } }),
    node({ id: "T2", isResolved: true, resolvedBy: { __typename: "Bot", login: "pr-agents-approvals" } }),
    node({ id: "T3", isResolved: true, resolvedBy: null }),
  ]) });
  assert.deepEqual((await gh.reviewThreads(7, "pr-agents-reviewer")).map((t) => t.resolvedBy), [
    { login: "Ann", isBot: false }, { login: "pr-agents-approvals", isBot: true }, null,
  ]);
});

test("reviewThreads reads all pages", async () => {
  const { gh } = fake({ "POST /graphql": (b) => b.variables.cursor ? threadPage([node({ id: "T2" })]) : threadPage([node({ id: "T1" })], "next") });
  assert.deepEqual((await gh.reviewThreads(7, "pr-agents-reviewer")).map((t) => t.threadId), ["T1", "T2"]);
});

test("a thread without a line uses its original line", async () => {
  const { gh } = fake({ "POST /graphql": threadPage([node({ line: null, originalLine: 12 })]) });
  assert.equal((await gh.reviewThreads(7, "pr-agents-reviewer"))[0]!.line, 12);
});

test("humanThreads reads all authors, the line of an outdated thread and the hunk of the first comment", async () => {
  const withHunk = (n: object) => ({ ...n, isOutdated: true, comments: { nodes: (n as any).comments.nodes.map((c: object, i: number) => ({ ...c, diffHunk: `hunk${i}` })) } });
  const { gh } = fake({ "POST /graphql": (b) => b.variables.cursor
    ? threadPage([withHunk(node({ id: "T2" }, { __typename: "User", login: "ann" }))])
    : threadPage([withHunk(node({ id: "T1", line: null, originalLine: 12 }, null))], "next") });
  const threads = await gh.humanThreads(7);
  assert.deepEqual(threads.map((t) => [t.threadId, t.line, t.outdated, t.hunk, t.isResolved, t.path]), [["T1", 12, true, "hunk0", false, "a.ts"], ["T2", 3, true, "hunk0", false, "a.ts"]]);
  assert.deepEqual(threads[1]!.comments, [{ id: 11, login: "ann", isBot: false, body: "first" }, { id: 12, login: "pr-agents-reviewer", isBot: true, body: "reply" }]);
  assert.deepEqual(threads[0]!.comments[0], { id: 11, login: "", isBot: false, body: "first" });
});

test("reviewComments reads all pages, uses node_id and the line in the commit of the comment", async () => {
  const c = (over: object) => ({ id: 1, node_id: "N1", user: { login: "ann", type: "User" }, path: "a.ts", line: 3, original_line: 9, original_commit_id: "c0", body: "b", ...over });
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/comments?per_page=100": {
      body: [c({}), c({ node_id: "N2", line: 4, original_line: null, user: { login: "bot", type: "Bot" } }), c({ node_id: "N3", line: null, original_line: null })],
      headers: { link: '<https://api.github.com/repos/o/r/pulls/7/comments?per_page=100&page=2>; rel="next"' },
    },
    "GET /repos/o/r/pulls/7/comments?per_page=100&page=2": { body: [c({ node_id: "N4", user: null })] },
  });
  assert.deepEqual(await gh.reviewComments(7), [
    { githubId: "N1", login: "ann", isBot: false, path: "a.ts", line: 9, commitId: "c0", body: "b" },
    { githubId: "N2", login: "bot", isBot: true, path: "a.ts", line: 4, commitId: "c0", body: "b" },
    { githubId: "N4", login: "", isBot: false, path: "a.ts", line: 9, commitId: "c0", body: "b" },
  ]);
});

test("createReview sends COMMENT with RIGHT side lines, and 422 becomes InvalidReviewComment", async () => {
  const ok = fake({ "POST /repos/o/r/pulls/7/reviews": { status: 200, body: {} } });
  await ok.gh.createReview(7, "h", "body", [{ path: "a.ts", line: 3, body: "c" }]);
  assert.deepEqual(ok.calls[0]!.body, { commit_id: "h", event: "COMMENT", body: "body", comments: [{ path: "a.ts", line: 3, side: "RIGHT", body: "c" }] });
  const bad = fake({
    "POST /repos/o/r/pulls/7/reviews": { status: 422, body: { message: "Unprocessable" } },
    "POST /repos/o/r/pulls/7/comments": { status: 422, body: { message: "Unprocessable" } },
  });
  await assert.rejects(bad.gh.createReview(7, "h", "b", []), InvalidReviewComment);
  await assert.rejects(bad.gh.createReviewComment(7, "h", { path: "a.ts", line: 3, body: "c" }), InvalidReviewComment);
  const down = fake({ "POST /repos/o/r/pulls/7/reviews": { status: 500, body: { message: "x" } } });
  await assert.rejects(down.gh.createReview(7, "h", "b", []), (e) => !(e instanceof InvalidReviewComment));
});

test("resolveThread uses the second token, and fails without it", async () => {
  const withToken = fake({ "POST /graphql": { body: { data: { resolveReviewThread: { thread: { id: "T1" } } } } } }, "second");
  await withToken.gh.resolveThread("T1");
  assert.equal(withToken.calls[0]!.auth, "token second");
  await assert.rejects(fake({}).gh.resolveThread("T1"), /resolve/);
});

test("checkRun in_progress sends the status and no conclusion", async () => {
  const { gh, calls } = fake({ "POST /repos/o/r/check-runs": { status: 201, body: {} } });
  await gh.checkRun("h", { name: "n", title: "t", summary: "s", text: "", conclusion: "in_progress" });
  assert.equal(calls[0]!.body.status, "in_progress");
  assert.equal("conclusion" in calls[0]!.body, false);
});

test("checkRun sends annotations only when there are some, at most 50", async () => {
  const { gh, calls } = fake({ "POST /repos/o/r/check-runs": { status: 201, body: {} } });
  const base = { name: "n", title: "t", summary: "s", text: "", conclusion: "neutral" } as const;
  const one = { path: "a.ts", line: 4, level: "notice", title: "T", message: "M" } as const;
  await gh.checkRun("h", { ...base, annotations: [] });
  await gh.checkRun("h", { ...base, annotations: [one] });
  await gh.checkRun("h", { ...base, annotations: Array(60).fill(one) });
  assert.equal("annotations" in calls[0]!.body.output, false);
  assert.deepEqual(calls[1]!.body.output.annotations, [{ path: "a.ts", start_line: 4, end_line: 4, annotation_level: "notice", title: "T", message: "M" }]);
  assert.equal(calls[2]!.body.output.annotations.length, 50);
});

test("changedPaths and defaultBranchPaths list files", async () => {
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/files?per_page=100": { body: [{ filename: "a.ts" }, { filename: "b/c.ts" }] },
    "GET /repos/o/r": { body: { default_branch: "main" } },
    "GET /repos/o/r/git/trees/main?recursive=1": { body: { tree: [{ type: "blob", path: "a.ts" }, { type: "tree", path: "b" }, { type: "blob", path: "b/c.ts" }] } },
  });
  assert.deepEqual(await gh.changedPaths(7), ["a.ts", "b/c.ts"]);
  assert.deepEqual(await gh.defaultBranchPaths(), ["a.ts", "b/c.ts"]);
});

test("defaultBranchTree says when the tree is cut, and otherRepoFile reads another repo or gives null", async () => {
  const { gh } = fake({
    "GET /repos/o/r": { body: { default_branch: "main" } },
    "GET /repos/o/r/git/trees/main?recursive=1": { body: { truncated: true, tree: [{ type: "blob", path: "a.ts" }, { type: "tree", path: "b" }] } },
    "GET /repos/acme/policies/contents/account/approvals.yml": { body: { type: "file", content: Buffer.from("version: 1").toString("base64") } },
  });
  assert.deepEqual(await gh.defaultBranchTree(), { paths: ["a.ts"], truncated: true });
  assert.equal(await gh.otherRepoFile("acme/policies", "account/approvals.yml"), "version: 1");
  assert.equal(await gh.otherRepoFile("acme/policies", "nope.yml"), null);
});

test("otherRepoDir lists the names in a folder of another repo, null for a missing folder or a file", async () => {
  const { gh } = fake({
    "GET /repos/acme/policies/contents/account/classifiers": { body: [{ type: "dir", name: "risk" }, { type: "file", name: "README.md" }] },
    "GET /repos/acme/policies/contents/account/approvals.yml": { body: { type: "file", content: "" } },
  });
  assert.deepEqual(await gh.otherRepoDir("acme/policies", "account/classifiers"), ["risk", "README.md"]);
  assert.equal(await gh.otherRepoDir("acme/policies", "account/approvals.yml"), null);
  assert.equal(await gh.otherRepoDir("acme/policies", "nope"), null);
});

test("openPrs lists the PRs of the branch, as base or as head of the same repo", async () => {
  const p = (number: number, base: string, head: string, repo = "o/r") => pull({ number, base: { sha: "b", ref: base }, head: { sha: "h", ref: head, repo: { full_name: repo } } });
  const { gh, calls } = fake({
    "GET /repos/o/r/pulls?state=open&sort=updated&direction=desc&per_page=100": { body: [p(1, "main", "a"), p(2, "dev", "main"), p(3, "dev", "main", "eve/r"), p(4, "dev", "x")] },
  });
  assert.deepEqual((await gh.openPrs("main")).map((x) => x.number), [1, 2]);
  assert.equal(calls.length, 1);
});

test("mergeable gives the field, and waitMergeable asks again until it is known", async () => {
  const answers = [null, null, false];
  const { gh } = fake({ "GET /repos/o/r/pulls/7": () => ({ body: { mergeable: answers.shift() } }) });
  const waits: number[] = [];
  assert.equal(await gh.waitMergeable(7, async (ms) => void waits.push(ms)), false);
  assert.deepEqual(waits, [5000, 5000]);
});

test("labels: add, and remove with 404 as no error", async () => {
  const { gh, calls } = fake({
    "POST /repos/o/r/issues/7/labels": { body: [] },
    "DELETE /repos/o/r/issues/7/labels/gone": { status: 404, body: { message: "Label does not exist" } },
  });
  await gh.addLabel(7, "x");
  await gh.removeLabel(7, "gone");
  assert.deepEqual(calls[0]!.body, { labels: ["x"] });
});

test("dispatch uses the second token and sends the event type", async () => {
  const { gh, calls } = fake({ "POST /repos/o/r/dispatches": { body: {} } }, "second");
  await gh.dispatch("pr-agents-judge", { pr: 7 });
  assert.deepEqual([calls[0]!.auth, calls[0]!.body], ["token second", { event_type: "pr-agents-judge", client_payload: { pr: 7 } }]);
  await assert.rejects(fake({}).gh.dispatch("pr-agents-judge", { pr: 7 }), /second token/);
});

const prFlow = (existing: boolean) => ({
  "GET /repos/o/r": { body: { default_branch: "main" } },
  "GET /repos/o/r/branches/main": { body: { commit: { sha: "base" } } },
  "POST /repos/o/r/git/refs": existing ? { status: 422, body: { message: "Reference already exists" } } : { status: 201, body: {} },
  "PATCH /repos/o/r/git/refs/heads/b": { body: {} },
  "GET /repos/o/r/contents/REVIEW.md?ref=b": { body: { type: "file", sha: "filesha" } },
  "PUT /repos/o/r/contents/REVIEW.md": { status: 201, body: {} },
  "POST /repos/o/r/pulls": { status: 201, body: { number: 9 } },
});
const pr = { branch: "b", path: "REVIEW.md", text: "hi", title: "T", body: "B" };

test("openFilePr writes the file on the new branch and opens the PR", async () => {
  const { gh, calls } = fake(prFlow(false), "second");
  assert.equal(await gh.openFilePr(pr), 9);
  assert.deepEqual(calls.map((c) => c.key.split(" ")[0] + " " + c.key.split(" ")[1]!.split("?")[0]),
    ["GET /repos/o/r", "GET /repos/o/r/branches/main", "POST /repos/o/r/git/refs", "GET /repos/o/r/contents/REVIEW.md", "PUT /repos/o/r/contents/REVIEW.md", "POST /repos/o/r/pulls"]);
  assert.deepEqual(calls[2]!.body, { ref: "refs/heads/b", sha: "base" });
  assert.deepEqual(calls[4]!.body, { message: "T", content: Buffer.from("hi").toString("base64"), branch: "b", sha: "filesha" });
  assert.deepEqual(calls[5]!.body, { head: "b", base: "main", title: "T", body: "B" });
  assert.ok(calls.every((c) => c.auth === "token second"));
  await assert.rejects(fake({}).gh.openFilePr(pr), /second token/);
});

test("openFilePr moves an existing branch", async () => {
  const { gh, calls } = fake(prFlow(true), "second");
  assert.equal(await gh.openFilePr(pr), 9);
  assert.deepEqual(calls.find((c) => c.key.startsWith("PATCH"))!.body, { sha: "base", force: true });
});

test("openFilePr returns the open PR that already has the branch", async () => {
  const { gh } = fake({
    ...prFlow(false),
    "POST /repos/o/r/pulls": { status: 422, body: { message: "Validation Failed", errors: [{ message: "A pull request already exists for o:b." }] } },
    "GET /repos/o/r/pulls?head=o:b&base=main&state=open": { body: [pull({ number: 11 })] },
  }, "second");
  assert.equal(await gh.openFilePr(pr), 11);
});

test("prOutcome reads merged, closed and open", async () => {
  const out = async (p: object) => fake({ "GET /repos/o/r/pulls/7": { body: pull(p) } }).gh.prOutcome(7);
  assert.equal(await out({ state: "closed", merged: true }), "merged");
  assert.equal(await out({ state: "closed" }), "closed");
  assert.equal(await out({}), "open");
});

const own = { head: { repo: { full_name: "o/r" } }, user: { type: "User" } };
test("closedPrs gives the PRs closed since the date and stops at an older update", async () => {
  const { gh, calls } = fake({
    "GET /repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100": { body: [
      { ...own, number: 9, closed_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-16T00:00:00Z" },
      { ...own, number: 8, closed_at: "2026-10-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" },
      { ...own, number: 7, closed_at: "2026-11-30T00:00:00Z", updated_at: "2026-11-30T00:00:00Z" },
      { ...own, number: 6, closed_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-02T00:00:00Z" },
    ], headers: { link: '<https://api.github.com/repos/o/r/pulls?page=2>; rel="next"' } },
  });
  assert.deepEqual(await gh.closedPrs(new Date("2026-11-17T00:00:00Z")), [9, 7]);
  assert.equal(calls.length, 1);
});

test("closedPrs leaves out fork and bot PRs", async () => {
  const mk = (number: number, repo: string, type: string) =>
    ({ number, closed_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-16T00:00:00Z", head: { repo: { full_name: repo } }, user: { type } });
  const { gh } = fake({
    "GET /repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100": { body: [
      mk(1, "o/r", "User"), mk(2, "x/r", "User"), mk(3, "o/r", "Bot"),
      { number: 4, closed_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-16T00:00:00Z", head: { repo: null }, user: { type: "User" } },
    ] },
  });
  assert.deepEqual(await gh.closedPrs(new Date("2026-11-17T00:00:00Z")), [1]);
});

const stateRun = (id: number, app: number, head_sha: string, conclusion: string, text = `x${id}${encodeState({ n: id })}`) =>
  ({ id, app: { id: app }, head_sha, conclusion, output: { title: `t${id}`, summary: `s${id}`, text } });

test("newestCheck gives the newest own check of the agent with a marker, on the newest commit that has one", async () => {
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/commits?per_page=100": { body: [{ sha: "a" }, { sha: "b" }] },
    "GET /repos/o/r/commits/b/check-runs?check_name=PR Agents Review&filter=all&per_page=100": { body: { check_runs: [stateRun(5, 99, "b", "failure")] } },
    "GET /repos/o/r/commits/a/check-runs?check_name=PR Agents Review&filter=all&per_page=100": { body: { check_runs: [stateRun(1, 1, "a", "neutral"), stateRun(3, 1, "a", "success")] } },
  });
  assert.deepEqual(await gh.newestCheck("reviewer", 7), { sha: "a", title: "t3", summary: "s3", text: `x3${encodeState({ n: 3 })}`, conclusion: "success" });
});

test("newestCheck skips a newer check without a marker, such as a failed run", async () => {
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/commits?per_page=100": { body: [{ sha: "a" }, { sha: "b" }] },
    "GET /repos/o/r/commits/b/check-runs?check_name=PR Agents Review&filter=all&per_page=100": { body: { check_runs: [stateRun(5, 1, "b", "failure", "")] } },
    "GET /repos/o/r/commits/a/check-runs?check_name=PR Agents Review&filter=all&per_page=100": { body: { check_runs: [stateRun(3, 1, "a", "success"), stateRun(4, 1, "a", "neutral", "")] } },
  });
  assert.equal((await gh.newestCheck("reviewer", 7))?.title, "t3");
});

const apiCheck = (id: number, over: object = {}) => ({
  id, name: "test", status: "completed", conclusion: "success", started_at: "2026-12-14T10:00:00Z", app: { id: 15368, slug: "github-actions" },
  check_suite: { id: 1 }, output: { title: null, summary: null }, html_url: `u${id}`, ...over,
});

test("rawChecks reads every page of check runs, statuses and workflow runs", async () => {
  const q = "?filter=all&per_page=100";
  const next = (path: string) => ({ link: `<https://api.github.com${path}&page=2>; rel="next"` });
  const { gh } = fake({
    [`GET /repos/o/r/commits/h/check-runs${q}`]: { body: { total_count: 2, check_runs: [apiCheck(1)] }, headers: next(`/repositories/1/commits/h/check-runs${q}`) },
    [`GET /repositories/1/commits/h/check-runs${q}&page=2`]: { body: { total_count: 2, check_runs: [apiCheck(2, { output: { title: "T", summary: "S" } })] } },
    "GET /repos/o/r/commits/h/status?per_page=100": { body: { statuses: [{ context: "ci", state: "failure", description: "d", target_url: "t", updated_at: "x" }] } },
    "GET /repos/o/r/actions/runs?head_sha=h&per_page=100": { body: { total_count: 1, workflow_runs: [{ id: 9, name: "CI", check_suite_id: 1, event: "push" }] } },
  });
  const raw = await gh.rawChecks("h");
  assert.deepEqual(raw.checkRuns.map((c) => [c.id, c.suiteId, c.title, c.summary, c.url, c.appSlug]), [[1, 1, "", "", "u1", "github-actions"], [2, 1, "T", "S", "u2", "github-actions"]]);
  assert.deepEqual(raw.statuses, [{ context: "ci", state: "failure", description: "d", url: "t", updatedAt: "x" }]);
  assert.deepEqual(raw.workflowRuns, [{ id: 9, name: "CI", suiteId: 1, event: "push" }]);
});

test("rawChecks throws when GitHub refuses, it is not 'no checks'", async () => {
  await assert.rejects(fake({ "GET /repos/o/r/commits/h/check-runs?filter=all&per_page=100": { status: 403, body: { message: "no" } } }).gh.rawChecks("h"));
});

const logPath = "GET /repos/o/r/actions/jobs/5/logs";
test("jobLog keeps the end of a long log and cuts no character in half", async () => {
  const lines = Array.from({ length: 50 }, (_, i) => `2026-12-14T10:00:00.1234567Z \u001b[31mline ${i} é€\u001b[0m`);
  const fetch = async (url: string | URL | Request) =>
    String(url).includes("logs.example") ? new Response(lines.join("\n"), { status: 200 })
      : new Response(null, { status: 302, headers: { location: "https://logs.example/5" } });
  const gh = openGitHub("token", "o/r", 1, fetch as typeof globalThis.fetch);
  const all = await gh.jobLog(5, 1_000_000);
  assert.equal(all.split("\n")[0], "line 0 é€");
  const log = await gh.jobLog(5, 100);
  assert.ok(Buffer.byteLength(log) <= 100);
  assert.ok(log.endsWith("line 49 é€"));
  assert.match(log, /^line \d+ é€/);
  assert.ok(!log.includes("\u001b") && !log.includes("2026-12"));
  const one = await openGitHub("token", "o/r", 1, (async (url: string) =>
    String(url).includes("logs.example") ? new Response("€".repeat(100)) : new Response(null, { status: 302, headers: { location: "https://logs.example/5" } })) as never).jobLog(5, 10);
  assert.equal(one, "€€€");
});

test("jobLog gives an empty text when the log is gone, and throws for other errors", async () => {
  for (const status of [404, 410]) {
    assert.equal(await fake({ [logPath]: { status, body: { message: "gone" } } }).gh.jobLog(5, 100), "");
  }
  await assert.rejects(fake({ [logPath]: { status: 403, body: { message: "no" } } }).gh.jobLog(5, 100));
});

test("rerunJob uses the second token", async () => {
  const { gh, calls } = fake({ "POST /repos/o/r/actions/jobs/5/rerun": { status: 201, body: {} } }, "second");
  await gh.rerunJob(5);
  assert.equal(calls[0]!.auth, "token second");
  await assert.rejects(fake({}).gh.rerunJob(5));
});

/** A fetch whose log link answers with the given chunks, and which records the headers of each call. */
function logFetch(chunks: Uint8Array[]) {
  const auth: (string | null)[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    auth.push(new Headers(init?.headers).get("authorization"));
    if (!String(url).includes("logs.example")) return new Response(null, { status: 302, headers: { location: "https://logs.example/5" } });
    return new Response(new ReadableStream({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); } }), { status: 200 });
  };
  return { gh: openGitHub("token", "o/r", 1, fetch as typeof globalThis.fetch), auth };
}

test("jobLog sends no token to the log link", async () => {
  const { gh, auth } = logFetch([Buffer.from("a\nb")]);
  assert.equal(await gh.jobLog(5, 100), "a\nb");
  assert.equal(auth[0], "token token");
  assert.equal(auth[1], null);
});

test("jobLog keeps a character that arrives in 2 chunks", async () => {
  const euro = Buffer.from("€");
  const { gh } = logFetch([Buffer.from("x\n"), euro.subarray(0, 1), euro.subarray(1), Buffer.from("\ny")]);
  assert.equal(await gh.jobLog(5, 100), "x\n€\ny");
});

test("jobLog keeps 1 very long line below the limit, over many chunks", async () => {
  const { gh } = logFetch(Array.from({ length: 2000 }, () => Buffer.from("€".repeat(50))));
  const log = await gh.jobLog(5, 1000);
  assert.ok(Buffer.byteLength(log) <= 1000);
  assert.ok(log.length > 300);
  assert.match(log, /^€+$/);
});

test("jobLog drops the part of a line that the cut leaves, and gives a clear error without a location", async () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
  const { gh } = logFetch([Buffer.from(lines)]);
  const log = await gh.jobLog(5, 50);
  assert.match(log, /^line \d+\nline /);
  assert.ok(log.endsWith("line 4999"));
  const none = fake({ [logPath]: { status: 302, body: null } }).gh;
  await assert.rejects(none.jobLog(5, 100), /no location/);
});

test("prCommits gives the newest 300 commits, oldest first", async () => {
  const commit = { message: "m", author: { email: "ann@x", date: "d1" }, committer: { email: "gh@x", date: "d2" } };
  const one = fake({ "GET /repos/o/r/commits?sha=h&per_page=100": { body: [{ sha: "new", commit }, { sha: "old", commit }] } });
  assert.deepEqual(await one.gh.prCommits("h"), ["old", "new"].map((sha) => ({ sha, message: "m", authorEmail: "ann@x", date: "d2" })));
  const page = (n: number) => ({
    body: Array.from({ length: 100 }, (_, i) => ({ sha: `${n}-${i}`, commit })),
    headers: { link: `<https://api.github.com/repositories/1/commits?page=${n + 1}>; rel="next"` },
  });
  const many = fake({
    "GET /repos/o/r/commits?sha=h&per_page=100": page(1), "GET /repositories/1/commits?page=2": page(2), "GET /repositories/1/commits?page=3": page(3),
  });
  const commits = await many.gh.prCommits("h");
  assert.deepEqual([commits.length, commits.at(-1)!.sha, many.calls.length], [300, "1-0", 3]);
});

test("patches and commitPatches give the files, and nothing for a commit that GitHub does not know", async () => {
  const files = [{ filename: "a.js", patch: "+a" }, { filename: "a.png" }];
  const { gh } = fake({
    "GET /repos/o/r/compare/x...y": { body: { files } }, "GET /repos/o/r/commits/y": { body: { files } },
    "GET /repos/o/r/commits/gone": { status: 422, body: { message: "No commit found for SHA: gone" } },
    "GET /repos/o/r/commits/broken": { status: 403, body: { message: "no" } },
  });
  assert.deepEqual(await gh.patches("x", "y"), [{ path: "a.js", patch: "+a" }]);
  assert.deepEqual(await gh.commitPatches("y"), [{ path: "a.js", patch: "+a" }]);
  assert.deepEqual([await gh.patches("gone", "y"), await gh.commitPatches("gone")], [[], []]);
  await assert.rejects(gh.commitPatches("broken"));
});

test("upsertComment edits the comment, and posts a new one when it is gone", async () => {
  const post = { "POST /repos/o/r/issues/7/comments": { status: 201, body: { id: 6 } } };
  const edit = fake({ ...post, "PATCH /repos/o/r/issues/comments/5": { body: { id: 5 } } });
  assert.equal(await edit.gh.upsertComment(7, 5, "b"), 5);
  assert.equal(edit.calls.length, 1);
  assert.equal(await fake(post).gh.upsertComment(7, 5, "b"), 6);
  const first = fake(post);
  assert.equal(await first.gh.upsertComment(7, null, "b"), 6);
  assert.deepEqual(first.calls.map((c) => c.body), [{ body: "b" }]);
  await assert.rejects(fake({ ...post, "PATCH /repos/o/r/issues/comments/5": { status: 403, body: {} } }).gh.upsertComment(7, 5, "b"));
});

test("fileModes leaves out a path that the tree does not show", async () => {
  const { gh } = fake({
    "GET /repos/o/r/git/trees/h?recursive=1": { body: { tree: [{ type: "blob", path: "a.ts", mode: "100644" }, { type: "blob", path: "link", mode: "120000" }, { type: "blob", path: "other", mode: "100644" }] } },
  });
  assert.deepEqual([...await gh.fileModes("h", ["a.ts", "link", "gone"])], [["a.ts", "100644"], ["link", "120000"]]);
});

test("reviewerRunning: a running Reviewer job of the thin workflow counts, a running reviewer / prepare alone does not", async () => {
  const running = (name: string, suite = 3) => apiCheck(1, { name, status: "in_progress", conclusion: null, check_suite: { id: suite } });
  const at = (...runs: object[]) => fake({
    "GET /repos/o/r/commits/h/check-runs?filter=all&per_page=100": { body: { total_count: runs.length, check_runs: runs } },
    "GET /repos/o/r/commits/h/status?per_page=100": { body: { statuses: [] } },
    "GET /repos/o/r/actions/runs?head_sha=h&per_page=100": { body: { total_count: 2, workflow_runs: [{ id: 9, name: "PR Agents", check_suite_id: 3, event: "pull_request" }, { id: 8, name: "CI", check_suite_id: 4, event: "push" }] } },
  }).gh.reviewerRunning("h");
  assert.equal(await at(running("reviewer / execute / agent")), true);
  assert.equal(await at(running("reviewer / prepare")), false);
  assert.equal(await at(running("reviewer / execute / agent", 4)), false);
  assert.equal(await at(apiCheck(1, { name: "reviewer / execute / agent", check_suite: { id: 3 } })), false);
});

test("reviewerCheck reads the newest check of the Reviewer App", async () => {
  const run = (id: number, appId: number) => ({ id, status: "completed", conclusion: "success", completed_at: `t${id}`, app: { id: appId, ...(id === 2 ? { slug: "rev-app" } : {}) }, output: { title: `T${id}`, text: `x${id}` } });
  const { gh } = fake({ [checks("h")]: { body: { total_count: 3, check_runs: [run(1, 10), run(3, 99), run(2, 10)] } }, [checks("n")]: { body: { total_count: 0, check_runs: [] } } });
  assert.deepEqual(await gh.reviewerCheck("h", 10), { status: "completed", conclusion: "success", title: "T2", text: "x2", completedAt: "t2", slug: "rev-app" });
  assert.equal(await gh.reviewerCheck("n", 10), null);
});

test("prFiles, compareFiles and reviews map the API, and compareFiles gives [] for an unknown commit", async () => {
  const apiFile = { filename: "b.ts", previous_filename: "a.ts", status: "renamed", additions: 1, deletions: 2, sha: "s" };
  const { gh } = fake({
    "GET /repos/o/r/pulls/7/files?per_page=100": { body: [apiFile] },
    "GET /repos/o/r/compare/main...c1": { body: { files: [{ ...apiFile, patch: "@@" }] } },
    "GET /repos/o/r/compare/main...gone": { status: 404, body: {} },
    "GET /repos/o/r/pulls/7/reviews?per_page=100": { body: [{ id: 5, user: { login: "Bob", type: "User" }, state: "APPROVED", commit_id: "c1", submitted_at: "t1" }, { user: null, state: "APPROVED", commit_id: "c1" }] },
  });
  const want = { path: "b.ts", previous: "a.ts", status: "renamed", additions: 1, deletions: 2, patch: null, sha: "s" };
  assert.deepEqual(await gh.prFiles(7), [want]);
  assert.deepEqual(await gh.compareFiles("main", "c1"), [{ ...want, patch: "@@" }]);
  assert.deepEqual(await gh.compareFiles("main", "gone"), []);
  assert.deepEqual(await gh.reviews(7), [{ id: 5, login: "Bob", isBot: false, state: "APPROVED", commitId: "c1", submittedAt: "t1" }]);
});

test("behind is true when the head misses commits of the base", async () => {
  const { gh } = fake({
    "GET /repos/o/r/compare/main...c1": { body: { behind_by: 2 } },
    "GET /repos/o/r/compare/main...c2": { body: { behind_by: 0 } },
    "GET /repos/o/r/compare/main...gone": { status: 404, body: {} },
    "GET /repos/o/r/compare/main...pushed": { status: 422, body: {} },
  });
  assert.equal(await gh.behind("main", "c1"), true);
  assert.equal(await gh.behind("main", "c2"), false);
  assert.equal(await gh.behind("main", "gone"), false);
  assert.equal(await gh.behind("main", "pushed"), false);
});

const protection = (rules: Reply, branch: Reply) => fake({
  "GET /repos/o/r": { body: { default_branch: "main" } },
  "GET /repos/o/r/rules/branches/main": rules,
  "GET /repos/o/r/branches/main": branch,
}).gh.defaultBranchProtected();

test("a pull_request rule means protected", async () => {
  assert.equal(await protection({ body: [{ type: "deletion" }, { type: "pull_request" }] }, { body: { protected: false } }), true);
});

test("protected: true without rules means protected", async () => {
  assert.equal(await protection({ status: 404, body: { message: "Not Found" } }, { body: { protected: true } }), true);
  assert.equal(await protection({ body: [{ type: "deletion" }] }, { body: { protected: true } }), true);
});

test("no rule and protected: false means not protected", async () => {
  assert.equal(await protection({ body: [] }, { body: { protected: false } }), false);
  assert.equal(await protection({ status: 404, body: { message: "Not Found" } }, { body: { protected: false } }), false);
});

test("a failed protection call means not protected", async () => {
  assert.equal(await protection({ status: 403, body: { message: "Forbidden" } }, { status: 403, body: { message: "Forbidden" } }), false);
  const gh = openGitHub("token", "o/r", 1, (async () => { throw new Error("network"); }) as typeof globalThis.fetch);
  assert.equal(await gh.defaultBranchProtected(), false);
});

test("issueComments maps the API, and approveReview sends APPROVE with the commit and gives the review ID", async () => {
  const { gh, calls } = fake({
    "GET /repos/o/r/issues/7/comments?per_page=100": { body: [
      { id: 1, node_id: "N1", user: { login: "bot[bot]", type: "Bot" }, body: "x", created_at: "c", updated_at: "u" },
      { id: 2, node_id: "N2", user: { login: "bob", type: "User" }, body: null, created_at: "c2", updated_at: "u2" }] },
    "POST /repos/o/r/pulls/7/reviews": { body: { id: 99 } },
    "PUT /repos/o/r/pulls/7/reviews/99/dismissals": { body: {} },
  });
  assert.deepEqual(await gh.issueComments(7), [
    { id: 1, nodeId: "N1", login: "bot[bot]", isBot: true, body: "x", createdAt: "c", updatedAt: "u" },
    { id: 2, nodeId: "N2", login: "bob", isBot: false, body: "", createdAt: "c2", updatedAt: "u2" }]);
  assert.equal(await gh.approveReview(7, "h", "b"), 99);
  assert.deepEqual(calls.find((c) => c.key === "POST /repos/o/r/pulls/7/reviews")!.body, { commit_id: "h", event: "APPROVE", body: "b" });
  await gh.dismissReview(7, 99, "m");
  assert.deepEqual(calls.find((c) => c.key.startsWith("PUT "))!.body, { message: "m" });
});
