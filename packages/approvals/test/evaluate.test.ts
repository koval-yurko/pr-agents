import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChangedFile, type EvalInput, evaluate, type Outcome } from "../src/evaluate.ts";
import { localizeAccount } from "../src/account.ts";
import { parsePolicy, type PolicyFile, POLICY_PATH } from "../src/policy.ts";

const FP = "fp-now";
const NOW = new Date("2026-12-16T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 3_600_000;

const file = (path: string, more: Partial<ChangedFile> = {}): ChangedFile => ({
  path, previous: null, status: "modified", additions: 1, deletions: 0, binary: false, protected: false, ...more,
});
const lockfile = file("package-lock.json");
const policyFile = file(".pr-agents/approvals.yml", { protected: true });

const one = (verdict: string, extra = "", head = "version: 1\n", paths = '["**"]') =>
  `${head}rules:\n  - purpose: "Any change"\n    paths: ${paths}\n${extra}    verdict: ${verdict}\n`;
const seats = (n: number | string) => one(`{ bot: comments, seats: ${n} }`);

const DEPENDABOT_POLICY = `version: 1
rules:
  - purpose: "A person checks each change."
    paths: ["**"]
    if: "ANY pr/authors != bot:dependabot"
    verdict: { bot: comments, seats: 1 }
  - purpose: "Dependabot updates of the lockfile merge alone."
    paths: ["package.json", "package-lock.json"]
    if: "ALL pr/authors = bot:dependabot"
    verdict: { bot: comments, seats: 0 }
`;
const STEWARD_POLICY = `version: 1
rules:
  - purpose: "A person checks the code that the Steward wrote."
    paths: ["**"]
    if: "ANY pr/authors = bot:steward"
    verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/opened_by"] }] }
`;
const REUSE_POLICY = `${seats(2)}    reuse: "reviewer/diff <= same_intent"\n`;
const review = (verdict = "{ bot: comments, seats: 2 }") =>
  `${one(verdict)}    override:\n      - { if: "reviewer/code_review = pass", verdict: { bot: approves, seats: 1 } }\n`;
const REVIEW_POLICY = review();
const pass = (at: string) => ({ state: "pass" as const, severity: "none" as const, at });
const sameIntent = { [`old:${FP}`]: { value: "same_intent" as const, at: ago(60_000) } };

function run(yaml: string, o: Partial<EvalInput> = {}): Outcome {
  const p = parsePolicy(yaml);
  assert.ok(p.ok, JSON.stringify(p));
  return evaluate({
    policies: [{ path: POLICY_PATH, dir: "", kind: "repo", policy: p.policy }], files: [file("src/a.ts")], authors: ["ann"], openedBy: "ann", openerCanWrite: true, canWrite: () => true,
    base: "main", visibility: "private", fingerprint: FP, approvals: [], changesRequested: [],
    reviewer: { state: "none", severity: null, at: null }, diffs: {}, now: NOW, ...o,
  });
}

type Row = [name: string, yaml: string, o: Partial<EvalInput>, conclusion: Outcome["conclusion"], title?: string, check?: (r: Outcome) => void];
const rows: Row[] = [
  // the spec result table
  ["a rule waits for the Reviewer", REVIEW_POLICY, { reviewer: { state: "wait", severity: null, at: null } }, "in_progress", "Waiting for the Reviewer"],
  ["a verdict blocks", one("{ bot: blocks }"), {}, "failure", "Held by the rule 'Any change'"],
  ["changes requested", seats(1), { changesRequested: ["bob"] }, "failure", "Changes requested by bob"],
  ["review in own if with no result", one("{ bot: comments, seats: 1 }", '    if: "reviewer/code_review = pass"\n'), {}, "failure", "reviewer/code_review had no result"],
  ["rules match, no if is true", one("{ bot: comments, seats: 1 }", '    if: "settings/repo_visibility = public"\n'), { files: [file("src/a.ts"), file("src/b.ts"), file("src/c.ts")] }, "failure", "No rule applies to src/a.ts and 2 more"],
  ["unknown author with !pr/authors", seats('[{ count: 1, from: [humans, "!pr/authors"] }]'), { authors: ["ann", "unknown"], approvals: [{ by: "bob", fingerprint: FP }] }, "failure", "Cannot tell who pushed this change"],
  ["seats are missing", seats(1), { openerCanWrite: false }, "failure", "Waiting on human review from any person (0/1)"],
  ["max_age ran out", review("{ bot: comments, seats: 2, max_age: 1h }"), { reviewer: pass(ago(2 * HOUR)) }, "failure", "Results are older than the policy allows"],
  ["author fills seats: 1", seats(1), {}, "success", "Approved: 1 of 1 seats filled"],
  ["only uncovered files", one("{ bot: comments, seats: 1 }", "", undefined, '["docs/**"]'), {}, "neutral", "Nothing to check: no rule covers these files"],
  // the brief rows
  ["seats: 2 waits for 1 more", seats(2), {}, "failure", "Waiting on human review from any person (1/2)"],
  ["no author seat on a bot PR", seats(1), { openedBy: "bot:dependabot", authors: ["bot:dependabot"] }, "failure"],
  ["seats: 0 rule for Dependabot alone", DEPENDABOT_POLICY, { files: [lockfile], authors: ["bot:dependabot"], openedBy: "bot:dependabot" }, "success"],
  ["a person pushed to the Dependabot branch", DEPENDABOT_POLICY, { files: [lockfile], authors: ["bot:dependabot", "ann"], openedBy: "bot:dependabot" }, "failure", "Waiting on human review from any person (0/1)"],
  ["... and a person approves", DEPENDABOT_POLICY, { files: [lockfile], authors: ["bot:dependabot", "ann"], openedBy: "bot:dependabot", approvals: [{ by: "bob", fingerprint: FP }] }, "success"],
  ["ALL pr/authors != X: no author is in X", one("{ bot: comments, seats: 1 }", '    if: "ALL pr/authors != bot:steward"\n'), { authors: ["ann", "bot:steward"] }, "failure", "No rule applies to src/a.ts"],
  ["ALL pr/authors != X: true when none is in X", one("{ bot: comments, seats: 1 }", '    if: "ALL pr/authors != bot:steward"\n'), { authors: ["ann", "bob"] }, "success"],
  ["ANY pr/authors != X on no authors is true", one("{ bot: comments, seats: 1 }", '    if: "ANY pr/authors != bot:steward"\n'), { authors: [] }, "success"],
  ["ALL pr/authors != X on no authors is true", one("{ bot: comments, seats: 1 }", '    if: "ALL pr/authors != bot:steward"\n'), { authors: [] }, "success"],
  ["ANY pr/authors = X on no authors is false", one("{ bot: comments, seats: 1 }", '    if: "ANY pr/authors = humans"\n'), { authors: [] }, "failure", "No rule applies to src/a.ts"],
  ["a person's PR on the lockfile", DEPENDABOT_POLICY, { files: [lockfile] }, "success"],
  ["Steward commit asks for a person", STEWARD_POLICY, { authors: ["ann", "bot:steward"] }, "failure"],
  ["... and a second person approves", STEWARD_POLICY, { authors: ["ann", "bot:steward"], approvals: [{ by: "bob", fingerprint: FP }] }, "success"],
  ["approval on an older diff, no reuse", seats(2), { approvals: [{ by: "bob", fingerprint: "old" }] }, "failure"],
  ["reuse with no answer asks a question", REUSE_POLICY, { approvals: [{ by: "bob", fingerprint: "old" }] }, "failure", undefined,
    (r) => assert.deepEqual(r.questions, [{ key: `old:${FP}`, from: "old", to: FP }])],
  ["reuse with same_intent keeps it", REUSE_POLICY, { approvals: [{ by: "bob", fingerprint: "old" }], diffs: sameIntent }, "success"],
  ["protected file drops a reused approval", REUSE_POLICY, { files: [policyFile], approvals: [{ by: "bob", fingerprint: "old" }], diffs: sameIntent }, "failure"],
  ["renamed from uncovered to covered", one("{ bot: comments, seats: 1 }", "", undefined, '["src/**"]'), { files: [file("src/x.ts", { previous: "tmp/x.ts", status: "renamed" })] }, "success"],
  ["renamed: the old path counts too", one("{ bot: comments, seats: 1 }", "", undefined, '["tmp/**"]'), { files: [file("src/x.ts", { previous: "tmp/x.ts", status: "renamed" })] }, "success"],
  ["login case", seats("[{ count: 1, from: ['Bob'] }]"), { approvals: [{ by: "bob", fingerprint: FP }] }, "success"],
  ["review override waits", REVIEW_POLICY, { reviewer: { state: "wait", severity: null, at: null } }, "in_progress", "Waiting for the Reviewer"],
  ["observe mode", one("{ bot: comments, seats: 2 }", "", "version: 1\nmode: observe\n"), {}, "neutral", "(observe mode) Would wait on human review from any person (1/2)"],
  ["2,001 files", seats(0), { files: Array.from({ length: 2001 }, (_, k) => file(`f${k}`)) }, "failure", "Change too large to evaluate"],
  // more cases
  ["override with no result keeps the rule verdict", REVIEW_POLICY, {}, "failure", "Waiting on human review from any person (1/2)"],
  ["review override passes", REVIEW_POLICY, { reviewer: pass(ago(HOUR)) }, "success", "Approved: 1 of 1 seats filled"],
  ["max_age not reached", review("{ bot: comments, seats: 2, max_age: 1h }"), { reviewer: pass(ago(HOUR / 2)) }, "success"],
  ["uncovered protected file asks for a person", one("{ bot: comments, seats: 1 }", "", undefined, '["docs/**"]'), { files: [policyFile], openedBy: "bot:x", authors: ["bot:x"] }, "failure", "Waiting on human review from any person (0/1)"],
  ["a bot approval does not count", seats(2), { approvals: [{ by: "bot:x", fingerprint: FP }] }, "failure"],
  ["an observe rule covers nothing", one("{ bot: blocks }", "    mode: observe\n"), {}, "neutral"],
];

for (const [name, yaml, o, conclusion, title, check] of rows) {
  test(name, () => {
    const r = run(yaml, o);
    assert.equal(r.conclusion, conclusion, r.title);
    if (title) assert.equal(r.title, title);
    check?.(r);
  });
}

// policy files in subdirectories and the account policy
function parsed(yaml: string, account = false) {
  const p = parsePolicy(yaml, { account });
  assert.ok(p.ok, JSON.stringify(p));
  return p.policy;
}
const root = (yaml: string): PolicyFile => ({ path: POLICY_PATH, dir: "", kind: "repo", policy: parsed(yaml) });
const sub = (dir: string, yaml: string): PolicyFile => ({ path: `${dir}/${POLICY_PATH}`, dir, kind: "repo", policy: parsed(yaml) });
const acct = (yaml: string): PolicyFile => ({ path: "account/approvals.yml", dir: "", kind: "account", policy: localizeAccount(parsed(yaml.replaceAll('"**"', '"org:r/**"'), true), "r") });
function runFiles(policies: PolicyFile[], files: ChangedFile[], over: Partial<EvalInput> = {}): Outcome {
  return run(seats(0), { policies, files, ...over });
}
const notAuthors = '{ bot: comments, seats: [{ count: 1, from: [humans, "!pr/authors"] }] }';
const OBSERVE = "version: 1\nmode: observe\n";

test("a directory file decides for its files: 0 of 0 seats in place of the root 1 of 1", () => {
  // "*.txt" matches only when the path is read without the "web/" prefix
  const o = runFiles([root(seats(1)), sub("web", one("{ bot: comments, seats: 0 }", "", undefined, '["*.txt"]'))], [file("web/a.txt")]);
  assert.equal(o.conclusion, "success");
  assert.equal(o.title, "Approved: 0 of 0 seats filled");
  assert.deepEqual(o.rules, ["Any change (web/.pr-agents/approvals.yml)"]);
});
test("a root inherit rule still asks its seats under a directory file", () => {
  const o = runFiles([root(one(notAuthors, "    nested: inherit\n")), sub("web", seats(0))], [file("web/a.txt")]);
  assert.equal(o.title, "Waiting on human review from any person, not pr/authors (0/1)");
  assert.deepEqual(o.rules, ["Any change", "Any change (web/.pr-agents/approvals.yml)"]);
});
test("the root rule still decides for a file outside the directory", () => {
  const o = runFiles([root(seats(1)), sub("web", seats(0))], [file("src/a.ts")]);
  assert.equal(o.title, "Approved: 1 of 1 seats filled");
  assert.deepEqual(o.rules, ["Any change"]);
});
test("a renamed file from web/ to api/ gets the rules of both directories", () => {
  const o = runFiles([root(seats(1)), sub("api", seats(0)), sub("web", seats(2))], [file("api/a.txt", { previous: "web/a.txt", status: "renamed" })]);
  assert.deepEqual(o.rules, ["Any change (api/.pr-agents/approvals.yml)", "Any change (web/.pr-agents/approvals.yml)"]);
  assert.equal(o.title, "Waiting on human review from any person (1/2)");
});
test("rule/files_changed of an overwrite rule leaves out the files under a deeper enforcing file", () => {
  const small = one("{ bot: comments, seats: 1 }", '    if: "rule/files_changed <= 1"\n');
  const o = runFiles([root(small), sub("a", seats(0))], [file("x.ts"), file("a/y.ts")]);
  assert.equal(o.title, "Approved: 1 of 1 seats filled");
  assert.deepEqual(o.rules, ["Any change", "Any change (a/.pr-agents/approvals.yml)"]);
  // an inherit rule counts every file it matches
  const inherit = runFiles([root(one("{ bot: comments, seats: 1 }", '    if: "rule/files_changed <= 1"\n    nested: inherit\n')), sub("a", seats(0))], [file("x.ts"), file("a/y.ts")]);
  assert.equal(inherit.title, "No rule applies to x.ts");
});
test("a directory file that observes drops out while the root enforces", () => {
  const o = runFiles([root(seats(1)), sub("web", one("{ bot: blocks }", "", OBSERVE))], [file("web/a.txt")]);
  assert.equal(o.conclusion, "success");
  assert.equal(o.title, "Approved: 1 of 1 seats filled");
  assert.deepEqual(o.rules, ["Any change"]);
});
test("the account rule with nested: inherit counts under the repo root", () => {
  const o = runFiles([acct(one(notAuthors, "    nested: inherit\n")), root(seats(0))], [file("src/a.ts")]);
  assert.equal(o.title, "Waiting on human review from any person, not pr/authors (0/1)");
  assert.deepEqual(o.rules, ["Any change (account policy)", "Any change"]);
});
test("an account rule without nested is a default that the repo root replaces", () => {
  const o = runFiles([acct(seats(2)), root(seats(0))], [file("src/a.ts")]);
  assert.equal(o.title, "Approved: 0 of 0 seats filled");
  assert.deepEqual(o.rules, ["Any change"]);
});
test("all files observe: the observe title and neutral", () => {
  const o = runFiles([root(one("{ bot: comments, seats: 2 }", "", OBSERVE)), sub("web", one("{ bot: comments, seats: 0 }", "", OBSERVE))], [file("web/a.txt"), file("src/a.ts")]);
  assert.equal(o.conclusion, "neutral");
  assert.equal(o.title, "(observe mode) Would wait on human review from any person (1/2)");
});
