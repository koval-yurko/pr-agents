import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChangedFile, type ClassifierResult, type EvalInput, evaluate, type Outcome } from "../src/evaluate.ts";
import { localizeAccount } from "../src/account.ts";
import { parsePolicy, type PolicyFile, POLICY_PATH } from "../src/policy.ts";
import { def } from "./samples.ts";
import type { Finding } from "../src/findings.ts";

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

const DOCS = { ...def("docs_only", "outputs: { docs_only: { type: criteria, values: [yes, no] } }"), hash: "h" };
const RISK = { ...def("risk", "outputs: { level: { type: ordinal, values: [low, medium, high] } }"), hash: "r" };
const SCAN_DEF = { ...def("scan", "tools: [findings]"), hash: "s" };
const lookup = (kind: "repo" | "org", name: string) => (kind !== "repo" ? null : name === "docs_only" ? DOCS : name === "risk" ? RISK : name === "scan" ? SCAN_DEF : null);

function run(yaml: string, o: Partial<EvalInput> = {}): Outcome {
  const p = parsePolicy(yaml, { classifier: lookup });
  assert.ok(p.ok, JSON.stringify(p));
  return evaluate({
    policies: [{ path: POLICY_PATH, dir: "", kind: "repo", policy: p.policy }], files: [file("src/a.ts")], authors: ["ann"], openedBy: "ann", openerCanWrite: true, canWrite: () => true,
    base: "main", visibility: "private", fingerprint: FP, approvals: [], changesRequested: [],
    reviewer: { state: "none", severity: null, at: null }, diffs: {}, now: NOW, classifiers: {}, defs: lookup, findings: {}, closes: {}, resolve: null, ...o,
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
  ["approvalState: no reuse is stale, the same diff counts", seats(3), { approvals: [{ by: "bob", fingerprint: "old" }, { by: "cat", fingerprint: FP }] }, "failure", undefined,
    (r) => assert.deepEqual(r.approvalState, { bob: "stale", cat: "counts" })],
  ["approvalState: reuse keeps it", REUSE_POLICY, { approvals: [{ by: "bob", fingerprint: "old" }], diffs: sameIntent }, "success", undefined, (r) => assert.deepEqual(r.approvalState, { bob: "counts" })],
  ["approvalState: reuse with no answer is open", REUSE_POLICY, { approvals: [{ by: "bob", fingerprint: "old" }] }, "failure", undefined, (r) => assert.deepEqual(r.approvalState, { bob: "open" })],
  ["approvalState: an early stop with reuse is open", REUSE_POLICY, { approvals: [{ by: "bob", fingerprint: "old" }], changesRequested: ["cat"] }, "failure", undefined, (r) => assert.deepEqual(r.approvalState, { bob: "open" })],
  ["approvalState: a protected file is stale, whatever reuse says", REUSE_POLICY, { files: [policyFile], approvals: [{ by: "bob", fingerprint: "old" }], diffs: sameIntent }, "failure", undefined,
    (r) => assert.deepEqual(r.approvalState, { bob: "stale" })],
  ["approvalState: 1 of 2 rules with seats has no reuse", `${REUSE_POLICY}${seats(2).slice(seats(2).indexOf("  - "))}`, { approvals: [{ by: "bob", fingerprint: "old" }], diffs: sameIntent }, "failure", undefined,
    (r) => assert.deepEqual(r.approvalState, { bob: "stale" })],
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
  ["approves when every deciding rule says approves", one("{ bot: approves, seats: 0 }"), {}, "success", undefined, (r) => assert.equal(r.approves, true)],
  ["approves is false when 1 deciding rule says comments", one("{ bot: comments, seats: 0 }"), {}, "success", undefined, (r) => assert.equal(r.approves, false)],
  ["approves is false on failure", one("{ bot: approves, seats: 1 }"), { openedBy: "bot:x", authors: ["bot:x"] }, "failure", undefined, (r) => assert.equal(r.approves, false)],
  ["approves is false on neutral", one("{ bot: approves, seats: 0 }", "", undefined, '["docs/**"]'), {}, "neutral", undefined, (r) => assert.equal(r.approves, false)],
  ["approves is false when an override changes the verdict to comments", `${one("{ bot: approves, seats: 0 }")}    override:\n      - { if: "reviewer/code_review = pass", verdict: { bot: comments, seats: 0 } }\n`, { reviewer: pass(ago(HOUR)) }, "success", undefined, (r) => assert.equal(r.approves, false)],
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
  const p = parsePolicy(yaml, { account, classifier: lookup });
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

// classifier results
const ok = (outputs: ClassifierResult["outputs"], at = ago(60_000)): ClassifierResult => ({ status: "ok", outputs, at });
const status = (s: "error" | "incomplete"): ClassifierResult => ({ status: s, outputs: {}, at: ago(60_000) });
const docsOverride = (cond: string, extra = "") => `${one("{ bot: comments, seats: 2 }", extra)}    override:\n      - { if: "${cond}", verdict: { bot: comments, seats: 0 } }\n`;
const runWith = (classifiers: Record<string, ClassifierResult>, yaml = docsOverride("repo/docs_only = yes"), o: Partial<EvalInput> = {}) => run(yaml, { classifiers, ...o });
const KEY = "repo/docs_only()#h";

test("an override on a classifier: yes gives 0 seats, no keeps the rule, no result stops the reading", () => {
  assert.equal(runWith({ [KEY]: ok({ docs_only: "yes" }) }).title, "Approved: 0 of 0 seats filled");
  assert.match(runWith({ [KEY]: ok({ docs_only: "no" }) }).title, /Waiting/);
  const none = runWith({});
  assert.match(none.title, /Waiting/);
  assert.deepEqual(none.calls.map((c) => c.key), ["repo/docs_only()#h"]);
  assert.deepEqual(none.calls[0].dir, "");
  // a result read is not asked again
  assert.deepEqual(runWith({ [KEY]: ok({ docs_only: "no" }) }).calls, []);
});
test("!= with an error result is not true", () => {
  assert.match(runWith({ [KEY]: status("error") }, docsOverride("repo/docs_only != no")).title, /Waiting/);
});
test("= error reads the status", () => {
  const yaml = docsOverride("repo/docs_only = error");
  assert.equal(runWith({ [KEY]: status("error") }, yaml).title, "Approved: 0 of 0 seats filled");
  assert.match(runWith({ [KEY]: status("incomplete") }, yaml).title, /Waiting/);
  // no result: false, and the call is asked
  const none = runWith({}, yaml);
  assert.match(none.title, /Waiting/);
  assert.deepEqual(none.calls.map((c) => c.key), [KEY]);
});
test("a missing result in the own if fails with had no result", () => {
  const own = one("{ bot: comments, seats: 1 }", '    if: "repo/docs_only = yes"\n');
  assert.equal(runWith({}, own).title, "repo/docs_only had no result");
  assert.equal(runWith({ [KEY]: status("incomplete") }, own).title, "repo/docs_only had no result");
  // another part settles the if
  const settled = one("{ bot: comments, seats: 1 }", '    if: "repo/docs_only = yes OR pr/files_changed >= 1"\n');
  assert.equal(runWith({}, settled).title, "Approved: 1 of 1 seats filled");
});
test("an ordinal output compares by its order", () => {
  const yaml = docsOverride("repo/risk >= medium");
  assert.equal(runWith({ "repo/risk()#r": ok({ level: "high" }) }, yaml).title, "Approved: 0 of 0 seats filled");
  assert.match(runWith({ "repo/risk()#r": ok({ level: "low" }) }, yaml).title, /Waiting/);
});
test("a definition the lookup does not find is a missing result with no call", () => {
  const o = runWith({}, docsOverride("repo/docs_only = yes"), { defs: () => null });
  assert.match(o.title, /Waiting/);
  assert.deepEqual(o.calls, []);
});
test("the lookup gets the dir of the policy file", () => {
  const dirs: string[] = [];
  runFiles([sub("web", docsOverride("repo/docs_only = yes"))], [file("web/a.txt")], { defs: (k, n, d) => (dirs.push(d), lookup(k, n)) });
  assert.ok(dirs.length && dirs.every((d) => d === "web"));
});
test("a classifier result counts for max_age", () => {
  const yaml = docsOverride("repo/docs_only = yes").replace("seats: 2 }", "seats: 2, max_age: 1h }");
  assert.equal(runWith({ [KEY]: ok({ docs_only: "yes" }, ago(2 * HOUR)) }, yaml).title, "Results are older than the policy allows");
});
test("advisory lines decide nothing", () => {
  const yaml = `${seats(1)}    advisory: [repo/risk]\n`;
  const without = runWith({}, yaml);
  const withIt = runWith({ "repo/risk()#r": ok({ level: "high" }) }, yaml);
  assert.equal(withIt.title, without.title);
  assert.deepEqual(without.advisory, ["repo/risk(): has not run"]);
  assert.deepEqual(withIt.advisory, ["repo/risk(): level=high"]);
  assert.deepEqual(runWith({ "repo/risk()#r": status("error") }, yaml).advisory, ["repo/risk(): error"]);
  assert.deepEqual(without.calls, []);
});
test("a rule that a deeper file replaces asks no call", () => {
  const o = runFiles([root(one("{ bot: comments, seats: 1 }", '    if: "repo/docs_only = yes"\n')), sub("web", seats(0))], [file("web/a.txt")], { classifiers: {} });
  assert.equal(o.title, "Approved: 0 of 0 seats filled");
  assert.deepEqual(o.calls, []);
});
test("an own if that reads only = error asks the call, unless the paths miss or a deeper file replaces the rule", () => {
  const errOnly = `${seats(2)}  - purpose: "Fallback"\n    paths: ["**"]\n    if: "repo/docs_only = error"\n    verdict: { bot: comments, seats: 0 }\n`;
  const o = runWith({}, errOnly);
  assert.deepEqual(o.calls.map((c) => c.key), [KEY]);
  assert.deepEqual(o.rules, ["Any change"]);
  // with the error result the rule is selected
  assert.deepEqual(runWith({ [KEY]: status("error") }, errOnly).rules, ["Any change", "Fallback"]);
  // paths that do not match ask nothing
  assert.deepEqual(runWith({}, errOnly.replace('paths: ["**"]\n    if', 'paths: ["docs/**"]\n    if')).calls, []);
  // a deeper file replaces the root rule
  const deeper = runFiles([root(one("{ bot: comments, seats: 1 }", '    if: "repo/docs_only = incomplete"\n')), sub("web", seats(0))], [file("web/a.txt")], { classifiers: {} });
  assert.deepEqual(deeper.calls, []);
});
test("calls have no duplicates, output null, and keep the reading order across rules", () => {
  const first = docsOverride("repo/risk >= medium").replace('    override:', '    override:\n      - { if: "repo/risk = high", verdict: { bot: comments, seats: 1 } }');
  const two = `${first}  - purpose: "Second"\n    paths: ["**"]\n    if: "repo/docs_only = yes OR pr/files_changed >= 1"\n    verdict: { bot: comments, seats: 0 }\n`;
  const o = runWith({}, two);
  assert.deepEqual(o.calls.map((c) => c.key), ["repo/risk()#r", "repo/docs_only()#h"]);
  assert.ok(o.calls.every((c) => c.call.output === null));
  // 2 comparisons on the same call give 1 call
  const same = one("{ bot: comments, seats: 1 }", '    if: "repo/risk >= medium OR repo/risk = low"\n');
  assert.deepEqual(runWith({}, same).calls.map((c) => c.key), ["repo/risk()#r"]);
});
test("a result word that is not a value of the output reads as missing", () => {
  const own = one("{ bot: comments, seats: 1 }", '    if: "repo/risk < high"\n');
  assert.equal(runWith({ "repo/risk()#r": ok({ level: "huge" }) }, own).title, "repo/risk had no result");
});

// findings and findings.resolution
const SCAN = "repo/scan()#s";
const finding = (id: string, more: Partial<Finding> = {}): Finding => ({
  id, severity: "high", file: "src/a.ts", line: 1, title: `t ${id}`, text: null, open: true, closedBy: null, threadId: `T${id}`, resolvedBy: null, ...more,
});
/** 1 of 1 seats, and 1 of 2 while repo/scan has a finding of high or more */
const scanPolicy = (resolution: string | null, over = "", head = "version: 1\n") =>
  `${head}rules:\n  - purpose: "Any change"\n    paths: ["**"]\n    verdict: { bot: comments, seats: 1 }\n` +
  (resolution ? `    findings: { resolution: ${resolution} }\n` : "") +
  `    override:\n      - { if: "repo/scan.severity >= high", verdict: { bot: comments, seats: 2 }${over} }\n`;
const scanRun = (resolution: string | null, findings: Finding[], o: Partial<EvalInput> = {}, over = "", head?: string) =>
  run(scanPolicy(resolution, over, head), { classifiers: { [SCAN]: ok({}) }, findings: { "repo/scan": findings }, ...o });
const WAIT2 = "Waiting on human review from any person (1/2)";
const DONE = "Approved: 1 of 1 seats filled";
const notListed = (id: string, by: string) => ({ id, by, text: `Resolved by ${by}, who is not on the list of this rule` });

test("a person on the list closes a repo/ finding, and .severity goes down", () => {
  assert.equal(scanRun("[humans]", [finding("f-1")]).title, WAIT2);
  const o = scanRun("[humans]", [finding("f-1", { resolvedBy: "bob" })]);
  assert.equal(o.title, DONE);
  assert.deepEqual(o.closes, [{ id: "f-1", classifier: "repo/scan", by: "bob" }]);
  assert.deepEqual(o.refused, []);
});
test("a person not on the list leaves the finding open and is in refused", () => {
  const o = scanRun("[carol]", [finding("f-1", { resolvedBy: "bob" })]);
  assert.equal(o.title, WAIT2);
  assert.deepEqual(o.closes, []);
  assert.deepEqual(o.refused, [notListed("f-1", "bob")]);
  // no list at all: nobody's resolve counts
  assert.deepEqual(scanRun(null, [finding("f-1", { resolvedBy: "bob" })]).refused, [notListed("f-1", "bob")]);
  // a person without write access does not count
  assert.equal(scanRun("[humans]", [finding("f-1", { resolvedBy: "bob" })], { canWrite: (a) => a !== "bob" }).title, WAIT2);
});
test("a thread resolved by bot:pr-agents-approvals closes nothing without a stored close", () => {
  const o = scanRun("[everyone]", [finding("f-1", { resolvedBy: "bot:pr-agents-approvals" })]);
  assert.equal(o.title, WAIT2);
  assert.deepEqual([o.closes, o.refused], [[], []]);
  assert.equal(scanRun("[everyone]", [finding("f-1", { resolvedBy: "bot:pr-agents-approvals" })], { closes: { "f-1": "bob" } }).title, DONE);
});
test("a stored close stays when the list changes", () => {
  const o = scanRun("nobody", [finding("f-1", { resolvedBy: "bob" })], { closes: { "f-1": "bob" } });
  assert.equal(o.title, DONE);
  assert.deepEqual([o.closes, o.refused], [[], []]);
});

const reviewRun = (resolution: string | null, reviewer: EvalInput["reviewer"], findings: Finding[]) =>
  run(`${REVIEW_POLICY}${resolution ? `    findings: { resolution: ${resolution} }\n` : ""}`, { reviewer, findings: { "reviewer/code_review": findings } });
const failed = { state: "fail" as const, severity: "high" as const, at: ago(60_000), findings: true };
test("reviewer/code_review: nobody keeps the check failure after a person resolves an important thread", () => {
  const o = reviewRun("nobody", failed, [finding("r-1", { resolvedBy: "bob" })]);
  assert.equal(o.title, WAIT2);
  assert.deepEqual(o.refused, [notListed("r-1", "bob")]);
  // on the list, the close makes it a pass
  const p = reviewRun("[humans]", failed, [finding("r-1", { resolvedBy: "bob" })]);
  assert.equal(p.title, DONE);
  assert.deepEqual(p.closes, [{ id: "r-1", classifier: "reviewer/code_review", by: "bob" }]);
  // the Reviewer's own close counts without a list
  assert.equal(reviewRun(null, failed, [finding("r-1", { open: false, closedBy: "reviewer" })]).title, DONE);
});
test("with no person resolves, the Reviewer findings give the same state as the severity line", () => {
  const severity = (yaml: string, r: EvalInput["reviewer"], f: Finding[]) => run(yaml, { reviewer: r, findings: { "reviewer/code_review": f } }).title;
  const sev = `${one("{ bot: comments, seats: 2 }")}    override:\n      - { if: "reviewer/code_review.severity <= minimal", verdict: { bot: comments, seats: 1 } }\n`;
  const cases: [EvalInput["reviewer"], Finding[]][] = [
    [{ state: "fail", severity: "high", at: ago(60_000) }, [finding("r-1"), finding("r-2", { severity: "minimal" })]],
    [{ state: "pass", severity: "minimal", at: ago(60_000) }, [finding("r-2", { severity: "minimal" })]],
    [{ state: "pass", severity: "none", at: ago(60_000) }, []],
  ];
  for (const [r, f] of cases) {
    for (const yaml of [REVIEW_POLICY, sev]) assert.equal(severity(yaml, { ...r, findings: true }, f), severity(yaml, r, f), JSON.stringify(r));
  }
});
test("an override's findings replaces the rule's list; pass 1 picks the override", () => {
  // in pass 1 the override wins, so its list decides; in pass 2 the closed finding no longer selects it
  const o = scanRun("nobody", [finding("f-1", { resolvedBy: "bob" })], {}, ", findings: { resolution: [humans] }");
  assert.equal(o.title, DONE);
  assert.deepEqual(o.closes, [{ id: "f-1", classifier: "repo/scan", by: "bob" }]);
  // and the other way: the override's nobody replaces the rule's humans
  assert.equal(scanRun("[humans]", [finding("f-1", { resolvedBy: "bob" })], {}, ", findings: { resolution: nobody }").title, WAIT2);
});

const twoRules = (a: string, b: string, pathsB = '["src/**"]') => `version: 1
rules:
  - purpose: "A"
    paths: ["src/**"]
    verdict: { bot: comments, seats: 0 }
    findings: { resolution: ${a} }
  - purpose: "B"
    paths: ${pathsB}
    verdict: { bot: comments, seats: 0 }
    findings: { resolution: ${b} }
`;
const closers = (yaml: string, f: Finding, files = [file("src/a.ts")]) =>
  run(yaml, { files, classifiers: { [SCAN]: ok({}) }, findings: { "repo/scan": [f] } }).closes.map((c) => c.by);
test("a finding on a file of 2 rules needs the person on both lists", () => {
  assert.deepEqual(closers(twoRules("[humans]", "[carol]"), finding("f-1", { resolvedBy: "bob" })), []);
  assert.deepEqual(closers(twoRules("[humans]", "[carol]"), finding("f-1", { resolvedBy: "carol" })), ["carol"]);
  // a rule whose map leaves the classifier out has no say
  assert.deepEqual(closers(twoRules("[humans]", "{ reviewer/code_review: [carol] }"), finding("f-1", { resolvedBy: "bob" })), ["bob"]);
});
test("a finding with no file asks every selected rule", () => {
  const yaml = twoRules("[humans]", "[carol]", '["docs/**"]');
  const files = [file("src/a.ts"), file("docs/b.md")];
  assert.deepEqual(closers(yaml, finding("f-1", { file: null, resolvedBy: "bob" }), files), []);
  assert.deepEqual(closers(yaml, finding("f-1", { file: null, resolvedBy: "carol" }), files), ["carol"]);
  // on a file only A covers, only A is asked; on a file no rule covers, both are
  assert.deepEqual(closers(yaml, finding("f-1", { resolvedBy: "bob" }), files), ["bob"]);
  assert.deepEqual(closers(yaml, finding("f-1", { file: "other/c.ts", resolvedBy: "bob" }), files), []);
});
test("finding/severity <= low lets humans close a low finding and not a high one", () => {
  const sets = '[{ if: "finding/severity <= low", from: [humans] }]';
  assert.deepEqual(scanRun(sets, [finding("f-1", { severity: "low", resolvedBy: "bob" })]).closes.map((c) => c.id), ["f-1"]);
  const high = scanRun(sets, [finding("f-1", { resolvedBy: "bob" })]);
  assert.deepEqual([high.closes, high.refused], [[], [notListed("f-1", "bob")]]);
});
test("the resolve request: an unknown ID gets 'is not an open finding of this PR'", () => {
  const o = scanRun("[humans]", [finding("f-1")], { resolve: { by: "bob", ids: ["f-nope", "f-1"] } });
  assert.equal(o.title, DONE);
  assert.deepEqual(o.closes, [{ id: "f-1", classifier: "repo/scan", by: "bob" }]);
  assert.deepEqual(o.refused, [{ id: "f-nope", by: "bob", text: "f-nope is not an open finding of this PR" }]);
  // a closed finding is not open either
  assert.deepEqual(scanRun("[humans]", [finding("f-1")], { closes: { "f-1": "ann" }, resolve: { by: "bob", ids: ["f-1"] } }).refused.map((r) => r.text), ["f-1 is not an open finding of this PR"]);
  const refused = scanRun("[carol]", [finding("f-1")], { resolve: { by: "bob", ids: ["f-1"] } });
  assert.deepEqual(refused.refused, [{ id: "f-1", by: "bob", text: "@bob is not on the list for repo/scan" }]);
  assert.equal(refused.title, WAIT2);
});
test("observe mode: the resolve request closes nothing", () => {
  const o = scanRun("[humans]", [finding("f-1")], { resolve: { by: "bob", ids: ["f-1"] } }, "", "version: 1\nmode: observe\n");
  assert.deepEqual(o.closes, []);
  assert.deepEqual(o.refused.map((r) => [r.by, r.text]), [["bob", "Approvals is in observe mode, so `@pr-agents resolve` closes nothing."]]);
  assert.match(o.title, /^\(observe mode\) Would wait/);
});
test(".severity is missing when the call has no ok result", () => {
  const own = one("{ bot: comments, seats: 1 }", '    if: "repo/scan.severity <= low"\n');
  assert.match(runWith({}, own).title, /had no result/);
  assert.match(runWith({ [SCAN]: status("error") }, own).title, /had no result/);
  assert.equal(runWith({ [SCAN]: ok({}) }, own).title, DONE);
  assert.match(runWith({ [SCAN]: ok({}) }, own, { findings: { "repo/scan": [finding("f-1")] } }).title, /No rule applies/);
});
const STOPPED = "Approvals stopped early in this run, so `@pr-agents resolve` closes nothing. Write it again later.";
test("changes requested: the resolve request is refused for each ID, and nothing closes", () => {
  const o = scanRun("[humans]", [finding("f-1", { resolvedBy: "bob" })], { changesRequested: ["carol"], resolve: { by: "bob", ids: ["f-1", "f-2"] } });
  assert.equal(o.title, "Changes requested by carol");
  assert.deepEqual(o.closes, []);
  assert.deepEqual(o.refused, [{ id: "f-1", by: "bob", text: STOPPED }, { id: "f-2", by: "bob", text: STOPPED }]);
});
test("a change too large: the resolve request is refused, and nothing closes", () => {
  const files = Array.from({ length: 2001 }, (_, k) => file(`src/${k}.ts`));
  const o = scanRun("[humans]", [finding("f-1")], { files, resolve: { by: "bob", ids: ["f-1"] } });
  assert.equal(o.title, "Change too large to evaluate");
  assert.deepEqual([o.closes, o.refused], [[], [{ id: "f-1", by: "bob", text: STOPPED }]]);
});
test("a thread resolved by unknown (a deleted account) is skipped like a bot's", () => {
  const o = scanRun("[everyone]", [finding("f-1", { resolvedBy: "unknown" })]);
  assert.equal(o.title, WAIT2);
  assert.deepEqual([o.closes, o.refused], [[], []]);
});
