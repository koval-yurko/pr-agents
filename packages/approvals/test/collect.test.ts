import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalsInputSchema, approvalsNoticeSchema, approvalsStateSchema } from "../../core/src/approvals.ts";
import { encodeFindingMarker } from "../../core/src/findings.ts";
import type { GitHub, PrData, Thread } from "../../core/src/github.ts";
import { encodeState } from "../../core/src/state.ts";
import { handlers } from "../../core/src/handlers.ts";
import type { CollectTools } from "../../core/src/handlers.ts";
import { sampleContext } from "../../core/test/samples.ts";
import { collectApprovals, isProtected } from "../src/collect.ts";
import { evaluate } from "../src/evaluate.ts";
import { fingerprint } from "../src/fingerprint.ts";
import { ZERO_SHA } from "../src/people.ts";
import { parsePolicy, POLICY_PATH, type PolicyFile } from "../src/policy.ts";
import { callKey, type ClassifierDef, parseDef } from "../src/classify/def.ts";

const HEAD = "1".repeat(40);
const BASE = "2".repeat(40);
const REVIEWER_APP = 10;
type File = Awaited<ReturnType<GitHub["prFiles"]>>[number];
const file = (path: string, over: Partial<File> = {}): File => ({
  path, previous: null, status: "modified", additions: 1, deletions: 0, patch: `@@ -1 +1 @@\n+${path}`, sha: `blob-${path}`, ...over,
});
const POLICY = `version: 1
rules:
  - purpose: "All"
    paths: ["**"]
    verdict: { bot: comments, seats: 1 }
`;
const REUSE = `${POLICY}    reuse: { seats: "reviewer/diff <= same_intent" }\n`;
type Check = NonNullable<Awaited<ReturnType<GitHub["reviewerCheck"]>>>;
const review = (login: string, state: string, commitId = HEAD, submittedAt = "") => ({ id: 1, login, isBot: false, state, commitId, submittedAt });
const APPROVE = "@pr-agents approve";
const comment = (login: string, createdAt: string, body = APPROVE, over: { isBot?: boolean; updatedAt?: string } = {}) =>
  ({ id: 1, nodeId: `C-${login}-${createdAt}`, login, isBot: false, body, createdAt, updatedAt: createdAt, ...over });

interface Over {
  pr?: Partial<PrData>; policy?: string | null; headPolicy?: string | null; files?: File[]; compare?: Record<string, File[]>;
  modes?: Record<string, string>; baseModes?: Record<string, string>; reviews?: ReturnType<typeof review>[]; permissions?: Record<string, string>;
  check?: Check | null; running?: boolean; state?: unknown; push?: { before: string; after: string }; actor?: string; commits?: object[];
  notice?: { title: string; summary: string }; tree?: string[]; truncated?: boolean; texts?: Record<string, string>;
  /** The text of the account policy file; set (also null) turns on the config key. */
  account?: string | null;
  /** Other files and folders of the account repo, by path. */
  accountTexts?: Record<string, string>; accountDirs?: Record<string, string[]>;
  /** Head versions by path; other paths read headPolicy. */
  headTexts?: Record<string, string | null>;
  rerun?: boolean;
  /** the threads of the Approvals App */
  threads?: Thread[];
  /** the threads of the Reviewer App; "fail" throws */
  reviewerThreads?: Thread[] | "fail";
  /** the arg of `@pr-agents resolve` */
  resolve?: string;
  /** the PR comments */
  comments?: ReturnType<typeof comment>[];
  /** state.seen; set turns it on in the default state */
  seen?: { sha: string; at: string }[];
  /** an approve run started by the comment with this node_id */
  approve?: string;
}
function setup(over: Over = {}) {
  const calls: unknown[][] = [];
  const files = over.files ?? [file("src/a.ts")];
  const gh = {
    pr: async (): Promise<PrData> => ({
      number: 7, state: "open", isDraft: false, isFork: false, title: "T", body: "", author: { login: "ann", isBot: false },
      headSha: HEAD, headRef: "feat", baseSha: BASE, baseRef: "main", merged: false, createdAt: "2026-12-01T10:00:00Z", labels: [], reviewers: [], ...over.pr,
    }),
    readState: async () => ("state" in over ? over.state : { v: 1, record: { head: HEAD, pushers: ["ann"], gap: false }, diffs: {}, commentId: null, ...(over.seen ? { seen: over.seen } : {}) }),
    defaultBranchTree: async () => ({ paths: over.tree ?? (over.policy === null ? [] : [POLICY_PATH]), truncated: over.truncated ?? false }),
    defaultBranchFile: async (path: string) => (path === POLICY_PATH ? (over.policy === undefined ? POLICY : over.policy) : over.texts?.[path] ?? null),
    otherRepoFile: async (fullName: string, path: string) => {
      calls.push(["otherRepoFile", fullName, path]);
      return path.endsWith("approvals.yml") ? over.account ?? null : over.accountTexts?.[path] ?? null;
    },
    otherRepoDir: async (fullName: string, path: string) => { calls.push(["otherRepoDir", fullName, path]); return over.accountDirs?.[path] ?? null; },
    fileAt: async (path: string, ref: string) => {
      calls.push(["fileAt", path, ref]);
      return over.headTexts && Object.hasOwn(over.headTexts, path) ? over.headTexts[path] : over.headPolicy ?? null;
    },
    prFiles: async () => files,
    compareFiles: async (base: string, head: string) => { calls.push(["compareFiles", base, head]); return over.compare?.[head] ?? []; },
    fileModes: async (sha: string, paths: string[]) => {
      const modes = sha === BASE ? over.baseModes ?? {} : over.modes ?? Object.fromEntries(paths.map((p) => [p, "100644"]));
      return new Map(paths.flatMap((p) => (modes[p] ? [[p, modes[p]] as const] : [])));
    },
    prCommitInfo: async () => over.commits ?? [{ authorLogin: "ann", committerLogin: "web-flow", authorEmail: "ann@x" }],
    visibility: async () => "private" as const,
    reviews: async () => over.reviews ?? [],
    issueComments: async () => over.comments ?? [],
    permission: async (login: string) => { calls.push(["permission", login]); return over.permissions?.[login] ?? "write"; },
    reviewerCheck: async (sha: string, appId: number) => { calls.push(["reviewerCheck", sha, appId]); return over.check ?? null; },
    reviewerRunning: async () => over.running ?? false,
    appSlug: "pr-agents-approvals",
    reviewThreads: async (_: number, slug: string) => { calls.push(["reviewThreads", slug]); return over.threads ?? []; },
  } as unknown as GitHub;
  const reviewerGh = {
    reviewThreads: async (_: number, slug: string) => {
      calls.push(["reviewerThreads", slug]);
      if (over.reviewerThreads === "fail") throw new Error("403");
      return over.reviewerThreads ?? [];
    },
  } as unknown as GitHub;
  const tools = { ownAppIds: [REVIEWER_APP, 11, 12], as: (id: number, slug: string) => (calls.push(["as", id, slug]), reviewerGh) } as CollectTools;
  const context = sampleContext({
    agent: "approvals",
    ...(over.rerun ? { trigger: "command", command: { name: "rerun approvals", agent: "approvals", arg: "" } }
      : over.approve !== undefined ? { trigger: "command", command: { name: "approve", agent: "approvals", arg: "" } }
      : over.resolve !== undefined ? { trigger: "command", command: { name: "resolve", agent: "approvals", arg: over.resolve } } : { trigger: "pr_pushed", command: null }),
    commentText: "", commentId: over.approve ?? null, actor: { login: over.actor ?? "ann", permission: "write" }, ...(over.push ? { push: over.push } : {}),
    ...(over.notice ? { notice: over.notice } : {}),
  });
  if (over.account !== undefined) context.config = { ...context.config, approvals: { account: "o/policies/account" } };
  const run = async () => {
    const out = await collectApprovals(context, gh, tools);
    assert.equal(out!.pr!.headSha, HEAD);
    // jobs/collect.ts writes the input as JSON, and publish reads it back
    return approvalsInputSchema.parse(JSON.parse(JSON.stringify(out!.input)));
  };
  return { run, calls, gh, tools, context };
}

test("no policy file and no account gives policies null", async () => {
  const input = await setup({ policy: null }).run();
  assert.equal(input.policies, null);
  assert.deepEqual(input.questions, []);
});

test("a broken policy on the default branch gives its errors", async () => {
  const input = await setup({ policy: "rules: 3" }).run();
  assert.deepEqual(input.policies, { errors: (parsePolicy("rules: 3") as { errors: string[] }).errors.map((e) => `${POLICY_PATH}: ${e}`) });
});

test("a PR that breaks its own policy file gives headPolicyErrors, and the default-branch policy still decides", async () => {
  const s = setup({ files: [file(POLICY_PATH)], headPolicy: "rules: [" });
  const input = await s.run();
  const parsed = parsePolicy("rules: [");
  assert.ok(!parsed.ok);
  assert.deepEqual(input.headPolicyErrors, parsed.errors.map((e) => `${POLICY_PATH}: ${e}`));
  assert.deepEqual(s.calls.find((c) => c[0] === "fileAt"), ["fileAt", POLICY_PATH, HEAD]);
  assert.equal((input.policies as PolicyFile[])[0]!.path, POLICY_PATH);
  assert.equal(input.eval.files[0]!.protected, true);
});

test("a PR that does not change the policy file reads no head version", async () => {
  const s = setup();
  assert.equal((await s.run()).headPolicyErrors, null);
  assert.ok(!s.calls.some((c) => c[0] === "fileAt"));
});

test("APPROVED then CHANGES_REQUESTED by Bob gives no approval and a request for changes by bob", async () => {
  const input = await setup({ reviews: [review("Bob", "APPROVED"), review("Bob", "CHANGES_REQUESTED")] }).run();
  assert.deepEqual(input.eval.approvals, []);
  assert.deepEqual(input.eval.changesRequested, ["bob"]);
});

test("a comment keeps an approval, a dismissal ends it, a bot and a reader do not count", async () => {
  const input = await setup({
    reviews: [
      review("Bob", "APPROVED"), review("Bob", "COMMENTED"), review("cat", "APPROVED"), review("cat", "DISMISSED"),
      { ...review("dependabot[bot]", "APPROVED"), isBot: true }, review("Reader", "CHANGES_REQUESTED"),
    ],
    permissions: { reader: "read" },
  }).run();
  assert.deepEqual(input.eval.approvals.map((a) => a.by), ["bob"]);
  assert.deepEqual(input.eval.changesRequested, []);
  assert.deepEqual(input.eval.canWrite.sort(), ["ann", "bob", "cat"]);
});

test("the approval of bob on c1 gets the fingerprint of the compare of the base branch and c1", async () => {
  const old = [file("src/a.ts", { patch: "@@ -1 +1 @@\n+old" })];
  const s = setup({ reviews: [review("Bob", "APPROVED", "c1"), review("cat", "APPROVED")], compare: { c1: old } });
  const input = await s.run();
  assert.deepEqual(s.calls.filter((c) => c[0] === "compareFiles"), [["compareFiles", "main", "c1"]]);
  assert.deepEqual(input.eval.approvals, [{ by: "bob", fingerprint: fingerprint(old) }, { by: "cat", fingerprint: input.eval.fingerprint }]);
  assert.equal(input.eval.fingerprint, fingerprint([file("src/a.ts")]));
});

test("a reuse rule with an old approval gives 1 question with both diff texts", async () => {
  const old = [file("src/a.ts", { patch: "@@ -1 +1 @@\n+old" })];
  const input = await setup({ policy: REUSE, reviews: [review("bob", "APPROVED", "c1")], compare: { c1: old } }).run();
  assert.equal(input.questions.length, 1);
  const q = input.questions[0]!;
  assert.deepEqual([q.key, q.from, q.to], [`${fingerprint(old)}:${input.eval.fingerprint}`, fingerprint(old), input.eval.fingerprint]);
  assert.match(q.fromDiff, /\+old/);
  assert.match(q.toDiff, /\+src\/a\.ts/);
});

test("a question whose diff is over 40,000 characters gets different at once, with no question", async () => {
  const big = [file("src/a.ts", { patch: `@@ -1 +1 @@\n+${"x".repeat(40_001)}` })];
  const input = await setup({ policy: REUSE, reviews: [review("bob", "APPROVED", "c1")], compare: { c1: big } }).run();
  assert.deepEqual(input.questions, []);
  const key = `${fingerprint(big)}:${input.eval.fingerprint}`;
  assert.equal(input.state.diffs[key]!.value, "different");
  assert.equal(input.eval.diffs[key]!.value, "different");
});

test("the input has the head diff, cut at 40,000 characters, and the requested reviewers", async () => {
  const small = await setup({ files: [file("src/a.ts", { patch: "@@ -1 +1 @@\n+x" })], pr: { reviewers: ["cy"] } }).run();
  assert.deepEqual(small.pr, { diff: "--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n+x", cut: false, reviewers: ["cy"] });
  const big = await setup({ files: [file("src/a.ts", { patch: `@@ -1 +1 @@\n+${"x".repeat(40_001)}` })] }).run();
  assert.equal(big.pr.diff.length, 40_000);
  assert.equal(big.pr.cut, true);
  // GitHub left out the patch of a large text file; a binary file or a pure rename has no patch and is not cut
  const noPatch = await setup({ files: [file("src/a.ts", { patch: null, additions: 900, deletions: 0 })] }).run();
  assert.equal(noPatch.pr.cut, true);
  const binary = await setup({ files: [file("logo.png", { patch: null, additions: 0, deletions: 0 })] }).run();
  assert.equal(binary.pr.cut, false);
});

test("the Reviewer result", async () => {
  const check = (over: Partial<Check> = {}): Check => ({ status: "completed", conclusion: "success", title: "Found no issues", text: "", completedAt: "2026-12-15T10:00:00Z", slug: "", ...over });
  const line = (c: object) => `table\n<!-- pr-agents-severity: ${JSON.stringify(c)} -->`;
  const cases: [Over, object][] = [
    [{ running: true }, { state: "wait", severity: null, at: null }],
    [{ running: false }, { state: "none", severity: null, at: null }],
    [{ check: check({ status: "in_progress", completedAt: null }) }, { state: "wait", severity: null, at: null }],
    [{ check: check({ text: line({ important: 0, nit: 0, pre_existing: 0 }) }) }, { state: "pass", severity: "none", at: "2026-12-15T10:00:00Z" }],
    [{ check: check({ text: line({ important: 0, nit: 2, pre_existing: 0 }) }) }, { state: "pass", severity: "minimal", at: "2026-12-15T10:00:00Z" }],
    [{ check: check({ text: line({ important: 1, nit: 0, pre_existing: 0 }) }) }, { state: "fail", severity: "high", at: "2026-12-15T10:00:00Z" }],
    [{ check: check({ title: "Review did not finish: the cost cap", text: line({ important: 0, nit: 0, pre_existing: 0 }) }) }, { state: "incomplete", severity: null, at: "2026-12-15T10:00:00Z" }],
    [{ check: check({ text: "no line" }) }, { state: "error", severity: null, at: "2026-12-15T10:00:00Z" }],
  ];
  for (const [over, want] of cases) assert.deepEqual((await setup(over).run()).eval.reviewer, { ...want, findings: false }, JSON.stringify(over));
  const s = setup();
  await s.run();
  assert.deepEqual(s.calls.find((c) => c[0] === "reviewerCheck"), ["reviewerCheck", HEAD, REVIEWER_APP]);
});

test("the push of this run goes into the record before pr/authors", async () => {
  const opened = await setup({ state: null, push: { before: ZERO_SHA, after: HEAD } }).run();
  assert.deepEqual(opened.state.record, { head: HEAD, pushers: ["ann"], gap: false });
  assert.deepEqual(opened.eval.authors, ["ann"]);

  const pushed = await setup({ push: { before: HEAD.replace("1", "3"), after: HEAD }, actor: "Mallory" }).run();
  assert.deepEqual(pushed.eval.authors.sort(), ["ann", "mallory", "unknown"]);

  // a broken old state counts as none
  const broken = await setup({ state: { v: 9 } }).run();
  assert.equal(broken.state.record, null);
  assert.ok(broken.eval.authors.includes("unknown"));
});

test("a notice of prepare carries the push record inside the group, and reads nothing else", async () => {
  const notice = { title: "Draft: not evaluated yet", summary: "S" };
  const s = setup({ notice, push: { before: HEAD, after: HEAD.replace("1", "4") }, actor: "Bob" });
  const out = await collectApprovals(s.context, s.gh, s.tools);
  const input = approvalsNoticeSchema.parse(out!.input);
  assert.deepEqual(input, { notice, state: { v: 1, record: { head: HEAD.replace("1", "4"), pushers: ["ann", "bob"], gap: false }, diffs: {}, commentId: null, classifiers: {}, tools: {}, findings: {}, closes: {}, seen: [{ sha: s.context.pr.headSha, at: input.state.seen[0]!.at }], review: null } });
  assert.equal(out!.pr, undefined);
  assert.deepEqual(s.calls, []);
});

test("a bot opener has no write access, and every account is lowercase", async () => {
  const input = await setup({
    pr: { author: { login: "Dependabot[bot]", isBot: true } },
    state: { v: 1, record: { head: HEAD, pushers: ["bot:dependabot"], gap: false }, diffs: {}, commentId: null },
    commits: [{ authorLogin: "Dependabot[bot]", committerLogin: "Ann", authorEmail: "x@y" }],
  }).run();
  assert.equal(input.eval.openedBy, "bot:dependabot");
  assert.equal(input.eval.openerCanWrite, false);
  assert.deepEqual(input.eval.authors.sort(), ["ann", "bot:dependabot"]);
  assert.deepEqual(input.eval.canWrite, ["ann"]);
});

test("file modes: a symlink, a submodule and an unknown mode are protected, a removed file uses the base mode", async () => {
  const input = await setup({
    files: [file("link"), file("sub"), file("lost"), file("gone", { status: "removed" }), file("gone-link", { status: "removed" }), file("img.png", { patch: null, additions: 0, deletions: 0 })],
    modes: { link: "120000", sub: "160000", "img.png": "100644" },
    baseModes: { gone: "100644", "gone-link": "120000" },
  }).run();
  assert.deepEqual(input.eval.files.map((f) => [f.path, f.protected]), [["link", true], ["sub", true], ["lost", true], ["gone", false], ["gone-link", true], ["img.png", false]]);
  assert.equal(input.eval.files.at(-1)!.binary, true);
  assert.equal(input.eval.files[0]!.binary, false);
});

test("isProtected", () => {
  const rows: [string, string | undefined, boolean][] = [
    [".pr-agents/approvals.yml", "100644", true],
    [".pr-agents/config.yml", "100644", true],
    ["REVIEW.md", "100644", true],
    ["docs/REVIEW.md", "100644", false],
    [".gitmodules", "100644", true],
    [".gitattributes", "100644", true],
    ["src/.gitattributes", "100644", true],
    ["CODEOWNERS", "100644", true],
    [".github/CODEOWNERS", "100644", true],
    ["docs/CODEOWNERS", "100644", true],
    ["src/CODEOWNERS", "100644", false],
    ["src/a.ts", "120000", true],
    ["src/a.ts", "160000", true],
    ["src/a.ts", undefined, true],
    ["src/a.ts", "100755", false],
    ["src/a.ts", "100644", false],
  ];
  for (const [path, mode, want] of rows) assert.equal(isProtected(path, mode), want, `${path} ${mode}`);
});

test("a rename from a protected path is protected", async () => {
  const input = await setup({ files: [file("docs/OWNERS", { status: "renamed", previous: "CODEOWNERS" })] }).run();
  assert.equal(input.eval.files[0]!.protected, true);
});

test("the 6 handlers", async () => {
  const keys = ["pr_opened", "pr_pushed", "pr_edited", "review", "reviewer_result", "pr_closed"].map((t) => `approvals:${t}`);
  for (const key of keys) assert.ok(handlers[key]?.collect, key);
  assert.equal(handlers["approvals:pr_opened"]!.collect, collectApprovals);
  assert.equal(handlers["approvals:pr_opened"]!.stage, "approvals.classify");
  assert.equal(handlers["approvals:pr_closed"]!.plans, true);
});

test("an approval whose compare was cut never matches the head, and its reuse question gets different with no model", async () => {
  const cut = Array.from({ length: 300 }, (_, i) => file(`f${i}.ts`));
  const input = await setup({ policy: REUSE, files: cut, reviews: [review("bob", "APPROVED", "c1")], compare: { c1: cut } }).run();
  assert.equal(input.eval.fingerprint, fingerprint(cut));
  assert.deepEqual(input.eval.approvals, [{ by: "bob", fingerprint: "cut:c1" }]);
  assert.deepEqual(input.questions, []);
  assert.equal(input.state.diffs[`cut:c1:${input.eval.fingerprint}`]!.value, "different");
});

test("a commit list at the cap of 250 adds unknown to the authors", async () => {
  const commits = Array.from({ length: 250 }, () => ({ authorLogin: "ann", committerLogin: "web-flow", authorEmail: "ann@x" }));
  assert.deepEqual((await setup({ commits }).run()).eval.authors.sort(), ["ann", "unknown"]);
  assert.deepEqual((await setup({ commits: commits.slice(1) }).run()).eval.authors, ["ann"]);
});

const WEB = "web/.pr-agents/approvals.yml";
const OWNERS = `version: 1\nlocals: { owners: [ann] }\nrules:\n  - purpose: "All"\n    paths: ["**"]\n    verdict: { bot: comments, seats: 1 }\n`;
const USES_OWNERS = `version: 1\nrules:\n  - purpose: "Web"\n    paths: ["**"]\n    verdict: { seats: [{ count: 1, from: "@^owners" }] }\n`;

test("a directory policy file is read, ordered after the root, and protected", async () => {
  const input = await setup({ tree: [WEB, POLICY_PATH, "web/a.txt"], texts: { [WEB]: POLICY } }).run();
  assert.deepEqual((input.policies as PolicyFile[]).map((p) => [p.path, p.dir, p.kind]), [[POLICY_PATH, "", "repo"], [WEB, "web", "repo"]]);
  assert.ok(isProtected(WEB, "100644"));
  assert.ok(isProtected("web/.pr-agents/notes.txt", "100644"));
});

test("65 policy files, or a cut tree, give Too many policy files to read", async () => {
  const tree = [POLICY_PATH, ...Array.from({ length: 64 }, (_, i) => `d${i}/.pr-agents/approvals.yml`)];
  assert.deepEqual((await setup({ tree }).run()).policies, { title: "Too many policy files to read", errors: ["65 policy files; the limit is 64."] });
  const texts = Object.fromEntries(tree.map((p) => [p, POLICY]));
  assert.equal(((await setup({ tree: tree.slice(1), texts }).run()).policies as PolicyFile[]).length, 64);
  const cut = (await setup({ truncated: true }).run()).policies as { title: string };
  assert.equal(cut.title, "Too many policy files to read");
});

test("a policy file inside a .pr-agents folder is an error", async () => {
  const bad = ".pr-agents/x/.pr-agents/approvals.yml";
  const input = await setup({ tree: [POLICY_PATH, bad], texts: { [bad]: POLICY } }).run();
  const { errors } = input.policies as { errors: string[] };
  assert.equal(errors.length, 1);
  assert.ok(errors[0]!.startsWith(`${bad}: `));
});

test("the account policy is read first, localized, and gives its locals to the root", async () => {
  const account = `version: 1\nlocals: { x: ["**"] }\nrules:\n  - purpose: "Migrations"\n    paths: ["org:r/db/**", "org:other/**"]\n    verdict: { bot: comments, seats: 1 }\n  - purpose: "Other"\n    paths: ["org:other/**"]\n    verdict: { bot: comments, seats: 1 }\n`;
  const root = `version: 1\nrules:\n  - purpose: "All"\n    paths: "@^x"\n    verdict: { bot: comments, seats: 1 }\n`;
  const s = setup({ account, policy: root });
  const policies = (await s.run()).policies as PolicyFile[];
  assert.deepEqual(s.calls.find((c) => c[0] === "otherRepoFile"), ["otherRepoFile", "o/policies", "account/approvals.yml"]);
  assert.deepEqual(policies.map((p) => [p.kind, p.dir]), [["account", ""], ["repo", ""]]);
  assert.deepEqual(policies[0]!.policy.rules.map((r) => [r.purpose, r.paths]), [["Migrations", ["db/**"]]]);
  assert.deepEqual(policies[1]!.policy.rules[0]!.paths, ["**"]);
});

test("an account policy that is missing gives The account policy did not load", async () => {
  const missing = (await setup({ account: null }).run()).policies as { title: string; errors: string[] };
  assert.equal(missing.title, "The account policy did not load");
  assert.equal(missing.errors.length, 1);
  const broken = (await setup({ account: "rules: 3" }).run()).policies as { title: string; errors: string[] };
  assert.equal(broken.title, "The account policy did not load");
  assert.ok(broken.errors[0]!.startsWith("o/policies/account/approvals.yml: "));
});

test("an account policy and no repo file gives the account alone", async () => {
  const policies = (await setup({ account: POLICY.replace('"**"', '"org:*/**"'), policy: null }).run()).policies as PolicyFile[];
  assert.deepEqual(policies.map((p) => p.kind), ["account"]);
});

test("a PR that changes a directory policy file validates it with the locals above, and prefixes its errors", async () => {
  const valid = await setup({ policy: OWNERS, files: [file(WEB)], headPolicy: USES_OWNERS }).run();
  assert.deepEqual(valid.headPolicyErrors, []);
  const broken = await setup({ policy: OWNERS, files: [file(WEB)], headPolicy: `${USES_OWNERS}    bogus: 1\n` }).run();
  assert.ok(broken.headPolicyErrors!.length > 0);
  assert.ok(broken.headPolicyErrors!.every((e) => e.startsWith(`${WEB}: `)));
  assert.ok(!broken.headPolicyErrors!.some((e) => /unknown local/.test(e)));
  assert.equal(broken.eval.files[0]!.protected, true);
});

test("a PR that only removes a policy file has nothing to validate", async () => {
  assert.equal((await setup({ files: [file(WEB, { status: "removed" })], headPolicy: null }).run()).headPolicyErrors, null);
});

test("locals in the account and a repo file survive the JSON artifact, and the policy still decides", async () => {
  const account = `version: 1\nlocals: { owners: [bob] }\nrules:\n  - purpose: "Acct"\n    paths: ["org:r/db/**"]\n    verdict: { bot: comments, seats: 1 }\n`;
  const root = `version: 1\nlocals: { two: 2, all: ["**"] }\nrules:\n  - purpose: "All"\n    paths: "@all"\n    verdict: { bot: comments, seats: [{ count: 1, from: "@^owners" }] }\n`;
  const input = await setup({ account, policy: root, reviews: [review("bob", "APPROVED")] }).run();
  const policies = input.policies as PolicyFile[];
  assert.deepEqual(policies.map((p) => p.kind), ["account", "repo"]);
  const o = evaluate({ ...input.eval, policies, canWrite: (a) => input.eval.canWrite.includes(a), classifiers: {}, defs: () => null, now: new Date(), findings: {}, closes: {}, resolve: null });
  assert.equal(o.title, "Approved: 1 of 1 seats filled");
});

test("an account policy with only rules of other repos and no repo file gives policies null", async () => {
  const account = `version: 1\nlocals: { x: 1 }\nrules:\n  - purpose: "Other"\n    paths: ["org:other/**"]\n    verdict: { bot: comments, seats: 1 }\n`;
  assert.equal((await setup({ account, policy: null }).run()).policies, null);
});

test("over 64 changed policy files give 1 error and read no head version", async () => {
  const files = Array.from({ length: 65 }, (_, i) => file(`d${i}/.pr-agents/approvals.yml`));
  const s = setup({ files, headPolicy: POLICY });
  assert.deepEqual((await s.run()).headPolicyErrors, ["65 changed policy files; the limit is 64."]);
  assert.equal(s.calls.filter((c) => c[0] === "fileAt").length, 0);
  const t = setup({ files: files.slice(1), headPolicy: POLICY });
  assert.deepEqual((await t.run()).headPolicyErrors, []);
  assert.equal(t.calls.filter((c) => c[0] === "fileAt").length, 64);
});

test("a PR version of a directory policy file is only validated: the default-branch rules decide", async () => {
  const head = POLICY.replace('"All"', '"Changed"').replace("seats: 1", "seats: 0");
  const input = await setup({ tree: [POLICY_PATH, WEB], texts: { [WEB]: POLICY }, files: [file(WEB)], headPolicy: head }).run();
  assert.deepEqual(input.headPolicyErrors, []);
  const policies = input.policies as PolicyFile[];
  assert.deepEqual(policies.map((p) => [p.path, p.policy.rules.map((r) => [r.purpose, r.verdict.seats])]), [
    [POLICY_PATH, [["All", [{ count: 1, from: ["humans"] }]]]],
    [WEB, [["All", [{ count: 1, from: ["humans"] }]]]],
  ]);
});

const DEF = (out: string) => `version: 1\ndescription: D\nmodel: haiku\nprompt: P\noutputs:\n  ${out}: { type: criteria, values: [yes, no] }\n`;
const CLS = ".pr-agents/classifiers";
const ruleIf = (cond: string) => `${POLICY}    if: "${cond}"\n`;

test("a classifier next to the root policy is read and offered to the parser", async () => {
  const tree = [POLICY_PATH, `${CLS}/docs_only/def.yml`, `${CLS}/docs_only/prompt.md`, `${CLS}/docs_only/notes.txt`, `${CLS}/docs_only/logo.png`];
  const yml = DEF("docs_only").replace("prompt: P\n", "");
  const input = await setup({
    tree, policy: ruleIf("repo/docs_only = yes"),
    texts: { [tree[1]!]: yml, [tree[2]!]: "Is it docs only?", [tree[3]!]: "the notes", [tree[4]!]: "PNG\u0000\u0001" },
  }).run();
  const def = input.defs["repo/docs_only@"] as ClassifierDef;
  // run() reads the input back from JSON: the whole definition survives it
  const want = parseDef({ name: "docs_only", defYml: yml, promptMd: "Is it docs only?", refs: { "notes.txt": "the notes" }, capUsd: sampleContext().config.capsUsd.approvals });
  assert.ok(want.ok);
  assert.deepEqual(def, want.def);
  assert.deepEqual(Object.keys(def.outputs), ["docs_only"]);
  assert.equal(def.prompt, "Is it docs only?");
  assert.deepEqual(def.refs, { "notes.txt": "the notes" });
  assert.ok(Array.isArray(input.policies), JSON.stringify(input.policies));
  assert.deepEqual((input.policies as PolicyFile[])[0]!.policy.calls.map((c) => c.name), ["docs_only"]);
});

test("a rule in web/ finds repo/x of the root, the root does not find a web/ classifier", async () => {
  const tree = [POLICY_PATH, WEB, `${CLS}/x/def.yml`, `web/${CLS}/webonly/def.yml`];
  const texts = { [WEB]: ruleIf("repo/x = yes"), [tree[2]!]: DEF("x"), [tree[3]!]: DEF("w") };
  const ok = await setup({ tree, texts }).run();
  assert.deepEqual((ok.policies as PolicyFile[]).map((p) => p.path), [POLICY_PATH, WEB]);
  assert.ok(ok.defs["repo/webonly@web"]);
  const bad = await setup({ tree, texts, policy: ruleIf("repo/webonly = yes") }).run();
  assert.match((bad.policies as { errors: string[] }).errors.join("\n"), /unknown classifier "repo\/webonly"/);
});

test("a def.yml that does not parse stays as its error and refuses the policy file that names it", async () => {
  const tree = [POLICY_PATH, `${CLS}/x/def.yml`];
  const input = await setup({ tree, policy: ruleIf("repo/x = yes"), texts: { [tree[1]!]: "version: 2\n" } }).run();
  assert.match((input.defs["repo/x@"] as { error: string }).error, /version/);
  const { errors } = input.policies as { errors: string[] };
  assert.match(errors[0]!, /classifier repo\/x: .*version/);
});

test("reads run at most 8 at a time, and reference files only for a classifier that a policy names", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `c${i}`);
  const tree = [POLICY_PATH, ...names.flatMap((n) => [`${CLS}/${n}/def.yml`, `${CLS}/${n}/prompt.md`, `${CLS}/${n}/notes.txt`])];
  const texts = Object.fromEntries(names.flatMap((n) => [[`${CLS}/${n}/def.yml`, DEF(n).replace("prompt: P\n", "")], [`${CLS}/${n}/prompt.md`, "P"], [`${CLS}/${n}/notes.txt`, "N"]]));
  const s = setup({ tree, texts, policy: ruleIf("repo/c3 = yes") });
  const read = s.gh.defaultBranchFile.bind(s.gh);
  const paths: string[] = [];
  let active = 0;
  let peak = 0;
  s.gh.defaultBranchFile = async (path: string) => {
    paths.push(path);
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 1));
    active--;
    return read(path);
  };
  const input = await s.run();
  assert.ok(peak <= 8, `peak ${peak}`);
  assert.deepEqual(paths.filter((p) => p.endsWith("notes.txt")), [`${CLS}/c3/notes.txt`]);
  assert.deepEqual((input.defs["repo/c3@"] as ClassifierDef).refs, { "notes.txt": "N" });
  assert.deepEqual((input.defs["repo/c4@"] as ClassifierDef).refs, {});
  // every def.yml and prompt.md is still read
  assert.equal(paths.filter((p) => p.endsWith("def.yml") || p.endsWith("prompt.md")).length, 40);
});

test("an account classifier is read with otherRepoDir", async () => {
  const dir = "account/classifiers";
  const input = await setup({
    account: POLICY.replace('"**"', '"org:*/**"'), policy: ruleIf("org/risk = yes"),
    accountDirs: { [dir]: ["risk"], [`${dir}/risk`]: ["def.yml", "guide.md"] },
    accountTexts: { [`${dir}/risk/def.yml`]: DEF("risk"), [`${dir}/risk/guide.md`]: "G" },
  }).run();
  const def = input.defs["org/risk@"] as ClassifierDef;
  assert.deepEqual(def.refs, { "guide.md": "G" });
  assert.deepEqual((input.policies as PolicyFile[]).map((p) => p.kind), ["account", "repo"]);
});

const named = async () => {
  const tree = [POLICY_PATH, `${CLS}/x/def.yml`];
  const texts = { [tree[1]!]: DEF("x") };
  const first = await setup({ tree, texts, policy: ruleIf("repo/x = yes") }).run();
  const def = first.defs["repo/x@"] as ClassifierDef;
  const key = callKey({ kind: "repo", name: "x", inputs: {}, output: null }, def);
  return { tree, texts, key, fp: first.eval.fingerprint };
};
const result = (fingerprint: string) => ({ status: "ok" as const, outputs: { x: "yes" }, at: "2026-12-19T10:00:00Z", fingerprint });
const stateWith = (classifiers: object, diffs: object = {}) => ({ v: 1, record: { head: HEAD, pushers: ["ann"], gap: false }, diffs, commentId: null, classifiers });

test("a carried result with the same fingerprint stays, a new fingerprint drops it", async () => {
  const { tree, texts, key, fp } = await named();
  const state = stateWith({ [key]: result(fp), "repo/gone()#abc": result(fp) });
  const same = await setup({ tree, texts, policy: ruleIf("repo/x = yes"), state }).run();
  assert.deepEqual(same.classifiers, { [key]: { status: "ok", outputs: { x: "yes" }, at: "2026-12-19T10:00:00Z" } });
  const moved = await setup({ tree, texts, policy: ruleIf("repo/x = yes"), state: stateWith({ [key]: result("old") }) }).run();
  assert.deepEqual(moved.classifiers, {});
});

test("rerun approvals drops classifier results and diffs, keeps the record", async () => {
  const { tree, texts, key, fp } = await named();
  const state = stateWith({ [key]: result(fp) }, { "a:b": { value: "trivial", at: "2026-12-19T10:00:00Z" } });
  const input = await setup({ tree, texts, policy: ruleIf("repo/x = yes"), state, rerun: true }).run();
  assert.deepEqual(input.classifiers, {});
  assert.deepEqual(input.state.classifiers, {});
  assert.deepEqual(input.eval.diffs, {});
  assert.deepEqual(input.state.diffs, {});
  assert.deepEqual(input.state.record, { head: HEAD, pushers: ["ann"], gap: false });
  assert.equal(handlers["command:rerun approvals"], handlers["approvals:pr_pushed"]);
  assert.equal(handlers["command:approve"], handlers["approvals:pr_pushed"]);
});

test("a PR that breaks a def.yml gets the error with its path", async () => {
  const path = `web/${CLS}/x/def.yml`;
  const input = await setup({ files: [file(path)], headTexts: { [path]: "version: 2\n", [`web/${CLS}/x/prompt.md`]: null } }).run();
  assert.ok(input.headPolicyErrors!.length > 0);
  assert.ok(input.headPolicyErrors!.every((e) => e.startsWith(`${path}: `)), JSON.stringify(input.headPolicyErrors));
  assert.equal(input.eval.files[0]!.protected, true);
});

test("a PR that adds a classifier and a rule that reads it validates both together", async () => {
  const def = `${CLS}/x/def.yml`;
  const input = await setup({ files: [file(def), file(POLICY_PATH)], headTexts: { [def]: DEF("x"), [`${CLS}/x/prompt.md`]: null, [POLICY_PATH]: ruleIf("repo/x = yes") } }).run();
  assert.deepEqual(input.headPolicyErrors, []);
});

test("over 64 classifier folders, in the repo or the account, give 1 policy error", async () => {
  const tree = [POLICY_PATH, ...Array.from({ length: 65 }, (_, i) => `${CLS}/c${i}/def.yml`)];
  assert.deepEqual((await setup({ tree }).run()).policies, { title: "Too many classifier folders to read", errors: ["65 classifier folders; the limit is 64."] });
  const s = setup({ account: POLICY.replace('"**"', '"org:*/**"'), accountDirs: { "account/classifiers": Array.from({ length: 65 }, (_, i) => `c${i}`) } });
  assert.deepEqual((await s.run()).policies, { title: "Too many classifier folders to read", errors: ["65 account classifier folders; the limit is 64."] });
  assert.equal(s.calls.filter((c) => c[0] === "otherRepoDir").length, 1);
});

test("a PR that removes or breaks a classifier that an unchanged rule reads gets a head policy error", async () => {
  const def = `${CLS}/x/def.yml`;
  const base = { tree: [POLICY_PATH, def], texts: { [def]: DEF("x") }, policy: ruleIf("repo/x = yes") };
  const removed = await setup({ ...base, files: [file(def, { status: "removed" })], headTexts: { [def]: null, [`${CLS}/x/prompt.md`]: null } }).run();
  assert.ok(Array.isArray(removed.policies));
  assert.match(removed.headPolicyErrors!.join("\n"), new RegExp(`^${POLICY_PATH.replaceAll(".", "\\.")}: .*unknown classifier "repo/x"`, "m"));
  const broken = await setup({ ...base, files: [file(def)], headTexts: { [def]: "version: 2\n", [`${CLS}/x/prompt.md`]: null } }).run();
  assert.match(broken.headPolicyErrors!.join("\n"), /: .*classifier repo\/x: .*version/);
});

const thread = (id: string, body: string, over: Partial<Thread> = {}): Thread => ({
  threadId: id, commentId: 1, path: "src/a.ts", line: 4, isResolved: false, resolvedBy: null, body, reactions: [], replies: [], ...over,
});
const reviewerMarker = (id: string, severity: "important" | "nit" | "pre_existing", closed?: "fixed") =>
  encodeFindingMarker({ id, severity, category: "logic", run: "r1", ...(closed ? { closed } : {}) });
const reviewerCheck = (findings: object[]): Check => ({
  status: "completed", conclusion: "failure", title: "Found 1 issue", completedAt: "2026-12-15T10:00:00Z", slug: "rev-app",
  text: `<!-- pr-agents-severity: {"important":1,"nit":1,"pre_existing":0} -->\n${encodeState({ v: 1, reviewed: null, incomplete: 0, openImportant: [], findings })}`,
});
const checkFinding = (id: string, status: string) => ({
  id, run: "r1", severity: "important", category: "logic", path: "src/b.ts", line: 9, title: `Bug ${id}`, detail: `Detail ${id}`, status,
});

test("collect builds reviewer/code_review findings from threads and the Reviewer state marker", async () => {
  const s = setup({
    check: reviewerCheck([checkFinding("bbbbbbbbbbbb", "open"), checkFinding("cccccccccccc", "fixed")]),
    reviewerThreads: [
      thread("T1", `**Null check** missing\n\n${reviewerMarker("aaaaaaaaaaaa", "nit")}`, { isResolved: true, resolvedBy: { login: "Dan", isBot: false } }),
      thread("T2", `**Gone** text\n\n${reviewerMarker("dddddddddddd", "important", "fixed")}`, { isResolved: true, resolvedBy: null }),
      thread("T3", "a thread without a marker"),
      thread("T4", `**Off by one**\n\n${reviewerMarker("eeeeeeeeeeee", "important")}`, { isResolved: true, resolvedBy: null }),
    ],
  });
  const input = await s.run();
  assert.equal(input.eval.reviewer.findings, true);
  assert.deepEqual(s.calls.filter((c) => c[0] === "as" || c[0] === "reviewerThreads"), [["as", REVIEWER_APP, "rev-app"], ["reviewerThreads", "rev-app"]]);
  const base = { file: "src/a.ts", line: 4, text: null, closedBy: null };
  assert.deepEqual(input.findings["reviewer/code_review"], [
    { ...base, id: "aaaaaaaaaaaa", severity: "minimal", title: "Null check", open: true, threadId: "T1", resolvedBy: "dan" },
    { ...base, id: "dddddddddddd", severity: "high", title: "Gone", open: false, closedBy: "reviewer", threadId: "T2", resolvedBy: "bot:unknown" },
    { ...base, id: "eeeeeeeeeeee", severity: "high", title: "Off by one", open: true, threadId: "T4", resolvedBy: "bot:unknown" },
    { id: "bbbbbbbbbbbb", severity: "high", file: "src/b.ts", line: 9, title: "Bug bbbbbbbbbbbb", text: "Detail bbbbbbbbbbbb", open: true, closedBy: null, threadId: null, resolvedBy: null },
  ]);
  assert.ok(input.eval.canWrite.includes("dan"));
});

test("collect gives reviewer.findings false when the Reviewer threads cannot be read", async () => {
  const input = await setup({ check: reviewerCheck([]), reviewerThreads: "fail" }).run();
  assert.equal(input.eval.reviewer.findings, false);
  assert.equal(input.findings["reviewer/code_review"], undefined);
  assert.equal(input.eval.reviewer.state, "fail");
  // no slug: nothing to read
  const s = setup({ check: { ...reviewerCheck([]), slug: "" } });
  assert.equal((await s.run()).eval.reviewer.findings, false);
  assert.ok(!s.calls.some((c) => c[0] === "as"));
});

test("collect reads the permission of a person who resolved a thread", async () => {
  const stored = (id: string, threadId: string | null) => ({ id, severity: "high", file: "src/a.ts", line: 2, title: `T ${id}`, text: threadId ? null : "x", open: true, closedBy: null, threadId, resolvedBy: null });
  const marker = (id: string) => `<!-- pr-agents-approvals-finding:v1 {"id":"${id}","classifier":"repo/risk"} -->`;
  const s = setup({
    state: { v: 1, record: { head: HEAD, pushers: ["ann"], gap: false }, diffs: {}, commentId: null, findings: { "repo/risk": [stored("f-11111111", "A1"), stored("f-22222222", "A2"), stored("f-33333333", "A3"), stored("f-44444444", null), stored("f-66666666", "A6"), stored("f-77777777", "none")] }, closes: { "f-55555555": "ann" } },
    threads: [
      thread("A1", `Risk\n${marker("f-11111111")}`, { isResolved: true, resolvedBy: { login: "Dan", isBot: false } }),
      thread("A2", `Risk\n${marker("f-22222222")}`, { isResolved: true, resolvedBy: { login: "pr-agents-approvals", isBot: true } }),
      thread("A3", `Risk\n${marker("f-33333333")}`),
    ],
    permissions: { dan: "read" },
  });
  const input = await s.run();
  assert.ok(s.calls.some((c) => c[0] === "reviewThreads" && c[1] === "pr-agents-approvals"));
  assert.deepEqual(input.findings["repo/risk"]!.map((f) => [f.id, f.threadId, f.resolvedBy]), [
    ["f-11111111", "A1", "dan"], ["f-22222222", "A2", "bot:approvals"], ["f-33333333", "A3", null], ["f-44444444", null, null],
    // a lost thread is marked, so publish never opens a second one
    ["f-66666666", "none", null], ["f-77777777", "none", null],
  ]);
  assert.ok(s.calls.some((c) => c[0] === "permission" && c[1] === "dan"));
  assert.ok(!s.calls.some((c) => c[0] === "permission" && String(c[1]).startsWith("bot:")));
  assert.ok(!input.eval.canWrite.includes("dan"));
  assert.equal(input.resolve, null);
});

const USAGE = "Write `@pr-agents resolve` and 1 to 8 finding IDs, for example `@pr-agents resolve f-1a2b3c4d`.";
test("collect gives the usage error for 9 IDs or a bad ID", async () => {
  const ids = (n: number) => Array.from({ length: n }, (_, k) => `f-0000000${k}`).join(" ");
  for (const arg of [ids(9), "f-1a2b3c4", "f-1A2B3C4D", "nope", ""]) {
    assert.deepEqual((await setup({ resolve: arg, actor: "Eve" }).run()).resolve, { by: "eve", error: USAGE }, arg);
  }
  const s = setup({ resolve: `${ids(7)}, abcdef012345-2`, actor: "Eve" });
  const input = await s.run();
  assert.deepEqual(input.resolve, { by: "eve", ids: [...ids(7).split(" "), "abcdef012345-2"] });
  assert.ok(input.eval.canWrite.includes("eve"));
  assert.ok(s.calls.some((c) => c[0] === "permission" && c[1] === "eve"));
});

test("an old state marker without findings and closes still parses", () => {
  const state = approvalsStateSchema.parse({ v: 1, record: null, diffs: {}, commentId: null });
  assert.deepEqual([state.findings, state.closes], [{}, {}]);
});

const T = (h: number) => `2026-12-01T${String(h).padStart(2, "0")}:00:00Z`;
const AUTHOR_TEXT = "The author of a PR cannot approve it.";
const STALE = "This approval came before the newest push. Post `@pr-agents approve` again.";
const WRITE_ONLY = "Write only `@pr-agents approve` in the comment, with no other text.";

test("collect appends the head it sees for the first time to seen, with the time now", async () => {
  const before = Date.now();
  const { seen } = (await setup({ seen: [{ sha: "c0", at: T(8) }] }).run()).state;
  assert.deepEqual(seen.map((e) => e.sha), ["c0", HEAD]);
  assert.ok(Date.parse(seen[1]!.at) >= before && Date.parse(seen[1]!.at) <= Date.now());
  assert.deepEqual((await setup({ seen: [{ sha: "c0", at: T(8) }, { sha: HEAD, at: T(9) }] }).run()).state.seen, [{ sha: "c0", at: T(8) }, { sha: HEAD, at: T(9) }]);
  const fifty = Array.from({ length: 50 }, (_, k) => ({ sha: `s${k}`, at: T(1) }));
  const kept = (await setup({ seen: fifty }).run()).state.seen;
  assert.deepEqual(kept.map((e) => e.sha), [...fifty.slice(1).map((e) => e.sha), HEAD]);
});

test("an approve comment of a writer after the head was seen counts as an approval of the head", async () => {
  const input = await setup({ seen: [{ sha: HEAD, at: T(9) }], comments: [comment("Bob", T(10))] }).run();
  assert.deepEqual(input.eval.approvals, [{ by: "bob", fingerprint: input.eval.fingerprint }]);
  assert.equal(input.approve, null);
});

test("an approve comment from before the head was seen binds to the older head", async () => {
  const seen = [{ sha: "c0", at: T(8) }, { sha: HEAD, at: T(12) }];
  const same = await setup({ seen, comments: [comment("bob", T(10))], compare: { c0: [file("src/a.ts")] } }).run();
  assert.deepEqual(same.eval.approvals, [{ by: "bob", fingerprint: same.eval.fingerprint }]);
  const old = [file("src/a.ts", { patch: "@@ -1 +1 @@\n+old" })];
  const other = await setup({ seen, comments: [comment("bob", T(10))], compare: { c0: old } }).run();
  assert.deepEqual(other.eval.approvals, [{ by: "bob", fingerprint: fingerprint(old) }]);
  assert.notEqual(fingerprint(old), other.eval.fingerprint);
  // older than every entry: binds to nothing
  assert.deepEqual((await setup({ seen, comments: [comment("bob", T(7))] }).run()).eval.approvals, []);
});

test("an edited approve comment does not count", async () => {
  const input = await setup({ seen: [{ sha: HEAD, at: T(9) }], comments: [comment("bob", T(10), APPROVE, { updatedAt: T(11) })] }).run();
  assert.deepEqual(input.eval.approvals, []);
});

test("an approve comment with more text does not count", async () => {
  const input = await setup({ seen: [{ sha: HEAD, at: T(9) }], comments: [comment("bob", T(10), `${APPROVE} please`), comment("cat", T(10), "@PR-Agents Approve \n"), comment("dan", T(10), "  @pr-agents approve"), comment("eve", T(10), "@pr-agents\napprove")] }).run();
  assert.deepEqual(input.eval.approvals.map((a) => a.by), ["cat"]);
});

test("a bot approve comment does not count", async () => {
  const input = await setup({ seen: [{ sha: HEAD, at: T(9) }], comments: [comment("helper[bot]", T(10), APPROVE, { isBot: true })] }).run();
  assert.deepEqual(input.eval.approvals, []);
});

test("an approve comment of a person without write access does not count", async () => {
  const s = setup({ seen: [{ sha: HEAD, at: T(9) }], comments: [comment("Reader", T(10))], permissions: { reader: "read" } });
  const input = await s.run();
  assert.deepEqual(input.eval.approvals, []);
  assert.ok(s.calls.some((c) => c[0] === "permission" && c[1] === "reader"));
});

test("the latest of a review and an approve comment counts", async () => {
  const seen = [{ sha: HEAD, at: T(8) }];
  const after = await setup({ seen, reviews: [review("bob", "CHANGES_REQUESTED", HEAD, T(9))], comments: [comment("bob", T(10))] }).run();
  assert.deepEqual(after.eval.approvals.map((a) => a.by), ["bob"]);
  assert.deepEqual(after.eval.changesRequested, []);
  const before = await setup({ seen, reviews: [review("bob", "CHANGES_REQUESTED", HEAD, T(11))], comments: [comment("bob", T(10))] }).run();
  assert.deepEqual(before.eval.approvals, []);
  assert.deepEqual(before.eval.changesRequested, ["bob"]);
  const dismissed = await setup({ seen, reviews: [review("bob", "DISMISSED", HEAD, T(11))], comments: [comment("bob", T(10))] }).run();
  assert.deepEqual(dismissed.eval.approvals, []);
});

test("the approve comment of the opener does not count", async () => {
  const c = comment("Ann", T(10));
  const input = await setup({ seen: [{ sha: HEAD, at: T(9) }], comments: [c], approve: c.nodeId }).run();
  assert.deepEqual(input.eval.approvals, []);
  assert.deepEqual(input.approve, { by: "ann", error: AUTHOR_TEXT, older: false });
});

test("an approve run gives the error of its comment, found by its node_id", async () => {
  const seen = [{ sha: "c0", at: T(8) }, { sha: HEAD, at: T(12) }];
  const old = [file("src/a.ts", { patch: "@@ -1 +1 @@\n+old" })];
  const stale = comment("bob", T(10));
  assert.deepEqual((await setup({ seen, comments: [stale], compare: { c0: old }, approve: stale.nodeId, actor: "Bob" }).run()).approve, { by: "bob", error: STALE, older: true });
  const nothing = comment("bob", T(7));
  assert.deepEqual((await setup({ seen, comments: [nothing], approve: nothing.nodeId, actor: "bob" }).run()).approve, { by: "bob", error: STALE, older: false });
  const more = comment("bob", T(13), `${APPROVE} now`);
  assert.deepEqual((await setup({ seen, comments: [comment("bob", T(12)), more], approve: more.nodeId, actor: "bob" }).run()).approve, { by: "bob", error: WRITE_ONLY, older: false });
  const good = comment("bob", T(13));
  assert.deepEqual((await setup({ seen, comments: [stale, good], compare: { c0: old }, approve: good.nodeId, actor: "bob" }).run()).approve, { by: "bob", error: null, older: false });
});

test("reviewDismissed is true when the kept review is DISMISSED", async () => {
  const kept = (id: number | null) => ({ v: 1, record: { head: HEAD, pushers: ["ann"], gap: false }, diffs: {}, commentId: null, review: { id, runId: "r1", heldKey: null } });
  const ours = (state: string) => ({ ...review("pr-agents-approvals[bot]", state), id: 5, isBot: true });
  assert.equal((await setup({ state: kept(5), reviews: [ours("DISMISSED")] }).run()).reviewDismissed, true);
  assert.equal((await setup({ state: kept(5), reviews: [ours("APPROVED")] }).run()).reviewDismissed, false);
  assert.equal((await setup({ state: kept(5), reviews: [] }).run()).reviewDismissed, false);
  assert.equal((await setup({ state: kept(null), reviews: [{ ...ours("DISMISSED"), id: 0 }] }).run()).reviewDismissed, false);
});

test("a dismissal on an older commit is automatic: no signal, the review is dropped", async () => {
  const kept = { v: 1, record: { head: HEAD, pushers: ["ann"], gap: false }, diffs: {}, commentId: null, review: { id: 5, runId: "r1", heldKey: "k" } };
  const ours = (commitId: string) => ({ ...review("pr-agents-approvals[bot]", "DISMISSED", commitId), id: 5, isBot: true });
  const same = await setup({ state: kept, reviews: [ours(HEAD)] }).run();
  assert.equal(same.reviewDismissed, true);
  assert.equal(same.state.review?.id, 5);
  const old = await setup({ state: kept, reviews: [ours("2".repeat(40))] }).run();
  assert.equal(old.reviewDismissed, false);
  assert.equal(old.state.review, null);
  // the review stayed live through a push that this PR already saw: a person dismissed it
  const kept2 = { ...kept, seen: [{ sha: HEAD, at: T(1) }] };
  const later = await setup({ state: kept2, reviews: [ours("2".repeat(40))] }).run();
  assert.equal(later.reviewDismissed, true);
  assert.equal(later.state.review?.id, 5);
});

test("a notice run appends the head of the run to seen, trimmed to 50", async () => {
  const fifty = Array.from({ length: 50 }, (_, k) => ({ sha: `s${k}`, at: T(1) }));
  const s = setup({ notice: { title: "Draft: not evaluated yet", summary: "S" }, seen: fifty });
  const { seen } = approvalsNoticeSchema.parse((await collectApprovals(s.context, s.gh, s.tools))!.input).state;
  assert.deepEqual(seen.map((e) => e.sha), [...fifty.slice(1).map((e) => e.sha), s.context.pr.headSha]);
  assert.ok(Date.parse(seen.at(-1)!.at) <= Date.now());
});
