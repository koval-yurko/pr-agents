import assert from "node:assert/strict";
import { test } from "node:test";
import { LOOKUP } from "./samples.ts";
import { isPolicyPath, POLICY_PATH, parsePolicy, policyDir, policyPathError } from "../src/policy.ts";

const rule = (extra = "", verdict = "{ bot: comments, seats: 1 }") =>
  `  - purpose: "Docs"\n    paths: ["docs/**"]\n    verdict: ${verdict}\n${extra}`;
const file = (rules: string, head = "version: 1\n") => `${head}rules:\n${rules}`;
const errorsOf = (yaml: string) => {
  const r = parsePolicy(yaml);
  assert.equal(r.ok, false, "must be refused");
  return r.ok ? [] : r.errors;
};

test("valid file", () => {
  assert.equal(POLICY_PATH, ".pr-agents/approvals.yml");
  const r = parsePolicy(
    file(`  - purpose: "Docs"
    paths: ["**", "!docs/**"]
    if: "pr/files_changed <= 20"
    verdict: { bot: comments, seats: 2, max_age: 7d }
    override:
      - { if: "reviewer/code_review = pass", verdict: { bot: approves, seats: 1 } }
    reuse: { seats: "reviewer/diff <= same_intent" }
    advisory: [reviewer/code_review]
    nested: inherit
  - purpose: "Pins"
    paths: ["a"]
    mode: observe
    verdict:
      bot: approves
      seats:
        - { count: 1, from: [ann, bob] }
        - { count: 1, from: ["!pr/authors"] }
      max_age: unset
`, "version: 1\nmode: observe\n"),
  );
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  if (!r.ok) return;
  assert.equal(r.policy.mode, "observe");
  const [a, b] = r.policy.rules;
  assert.deepEqual(a.verdict, { bot: "comments", seats: [{ count: 2, from: ["humans"] }], maxAgeMs: 604_800_000 });
  assert.equal(a.mode, "enforce");
  assert.deepEqual(a.paths, ["**", "!docs/**"]);
  assert.deepEqual(a.if, { fact: "pr/files_changed", quant: null, cmp: "<=", value: 20 });
  assert.deepEqual(a.reuse, { fact: "reviewer/diff", quant: null, cmp: "<=", value: "same_intent" });
  assert.equal(a.override[0].verdict?.bot, "approves");
  assert.equal(b.mode, "observe");
  assert.equal(b.if, true);
  assert.equal(b.verdict.maxAgeMs, null);
  assert.deepEqual(b.verdict.seats?.[1], { count: 1, from: ["!pr/authors"] });
});

test("quoted bang in from is kept", () => {
  const r = parsePolicy(file(rule("", '{ seats: [{ count: 1, from: [humans, "!pr/authors"] }] }')));
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.policy.rules[0].verdict.seats, [{ count: 1, from: ["humans", "!pr/authors"] }]);
});

test("minimal file and age limits", () => {
  assert.ok(parsePolicy(file(rule("", "{ bot: blocks }"))).ok);
  assert.ok(parsePolicy(file(rule("", "{ max_age: 1m }"))).ok);
  assert.ok(parsePolicy(file(rule("", "{ max_age: 83d }"))).ok);
  for (const age of ["0m", "84d", "7w", "7", "1.5h", "2000h"]) assert.equal(parsePolicy(file(rule("", `{ max_age: ${age} }`))).ok, false, age);
});

const refusals: [string, string, RegExp][] = [
  ["unknown key", file(rule("    surprise: 1\n")), /rule 1.*surprise/s],
  ["unknown top key", file(rule(), "version: 1\nfoo: 1\n"), /foo/],
  ["duplicate key", file(rule("    purpose: again\n")), /unique|twice|duplicate/i],
  ["two documents", `${file(rule())}---\n${file(rule())}`, /1 document|multiple|2 documents|one document/i],
  ["version string", file(rule(), 'version: "1"\n'), /version/],
  ["no version", file(rule(), ""), /version/],
  ["unquoted bang", file("  - purpose: x\n    paths: ['**', !docs]\n    verdict: { bot: comments }\n"), /./],
  ["unquoted pattern", file("  - purpose: x\n    paths: [docs/**]\n    verdict: { bot: comments }\n"), /rule 1.*quoted/s],
  ["only bang paths", file("  - purpose: x\n    paths: ['!docs/**']\n    verdict: { bot: comments }\n"), /rule 1.*without/s],
  ["leading slash", file("  - purpose: x\n    paths: ['/docs']\n    verdict: { bot: comments }\n"), /rule 1/],
  ["dotdot", file("  - purpose: x\n    paths: ['../docs']\n    verdict: { bot: comments }\n"), /rule 1/],
  ["seats with blocks", file(rule("", "{ bot: blocks, seats: 1 }")), /rule 1.*seats/s],
  ["17 overrides", file(rule(`    override:\n${"      - { if: true, verdict: { bot: comments } }\n".repeat(17)}`)), /rule 1.*16/s],
  ["too many overrides in file", file(Array.from({ length: 9 }, () => rule(`    override:\n${"      - { if: true, verdict: { bot: comments } }\n".repeat(15)}`)).join("")), /128/],
  ["lock", file(rule("", "{ bot: comments, seats: [{ count: 3, from: [ann, bob] }] }")), /rule 1.*3.*2/s],
  ["nobody in from", file(rule("", "{ seats: [{ count: 1, from: [nobody] }] }")), /rule 1.*nobody/s],
  ["9 sets", file(rule("", `{ seats: [${"{ count: 1, from: humans },".repeat(9)}] }`)), /rule 1.*8/s],
  ["seats 17", file(rule("", "{ seats: 17 }")), /rule 1/],
  ["set count 0", file(rule("", "{ seats: [{ count: 0, from: humans }] }")), /rule 1/],
  ["no verdict", file('  - purpose: x\n    paths: ["a"]\n'), /rule 1.*verdict/s],
  ["purpose too long", file(`  - purpose: "${"x".repeat(1001)}"\n    paths: ["a"]\n    verdict: { bot: comments }\n`), /rule 1.*1,000/s],
  ["bad condition", file(rule('    if: "pr/nope = 1"\n')), /rule 1.*unknown fact/s],
  ["bad reuse", file(rule('    reuse: "pr/files_changed ="\n')), /rule 1/],
  ["diff outside reuse", file(rule('    if: "reviewer/diff = trivial"\n')), /rule 1.*reuse/s],
  ["override without if", file(rule("    override:\n      - { verdict: { bot: comments } }\n")), /rule 1/],
  ["override with both", file(rule('    override:\n      - { if: true, verdict: { bot: comments }, reuse: true }\n')), /rule 1/],
  ["override of blocks needs seats", file(rule("    override:\n      - { if: true, verdict: { bot: approves } }\n", "{ bot: blocks }")), /rule 1.*seats/s],
  ["unquoted bang in from list", file(rule("", "{ seats: [{ count: 1, from: [humans, !pr/authors] }] }")), /./],
  ["unquoted bang in from", file(rule("", "{ seats: [{ count: 1, from: !pr/authors }] }")), /./],
  ["typo in from", file(rule("", '{ seats: [{ count: 1, from: [humans, "!pr/author"] }] }')), /rule 1.*pr\/author/s],
  ["empty from item", file(rule("", '{ seats: [{ count: 1, from: [""] }] }')), /rule 1/],
  ["no rules", "version: 1\nrules: []\n", /rules/],
  ["513 rules", file(rule().repeat(513)), /512/],
  ["empty file", "", /./],
  ["not yaml", "a: [", /./],
];
for (const [name, yaml, want] of refusals) test(`refuses ${name}`, () => assert.match(errorsOf(yaml).join("\n"), want));

test("policy paths", () => {
  assert.ok(isPolicyPath(".pr-agents/approvals.yml"));
  assert.ok(isPolicyPath("web/app/.pr-agents/approvals.yml"));
  assert.ok(!isPolicyPath("web/approvals.yml"));
  assert.ok(!isPolicyPath(".pr-agents/approvals.yaml"));
  assert.equal(policyDir("web/app/.pr-agents/approvals.yml"), "web/app");
  assert.equal(policyDir(".pr-agents/approvals.yml"), "");
  assert.equal(policyPathError(".pr-agents/x/.pr-agents/approvals.yml"), ".pr-agents/x/.pr-agents/approvals.yml: a policy file cannot be inside a .pr-agents folder");
  assert.equal(policyPathError("web/.pr-agents/approvals.yml"), null);
});

test("nested and run default to the top of the file, and take only their words", () => {
  const r = parsePolicy(file(rule() + rule("    nested: bypass\n    run: parallel\n"), "version: 1\nnested: inherit\n"));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.policy.rules.map((x) => [x.nested, x.run]), [["inherit", "sequential"], ["bypass", "parallel"]]);
  assert.deepEqual(r.policy.locals, {});
  assert.match(errorsOf(file(rule("    nested: deep\n"))).join(), /nested/);
  assert.match(errorsOf(file(rule("    run: fast\n"))).join(), /run/);
});

test("locals at the top passes the schema", () => {
  assert.ok(parsePolicy(file(rule(), "version: 1\nlocals: { a_1: x }\n")).ok);
  assert.match(errorsOf(file(rule(), "version: 1\nlocals: { Bad: x }\n")).join(), /locals\.Bad/);
});
test("refuses a custom classifier", () => assert.match(errorsOf(file(rule('    if: "repo/risk = high"\n'))).join("\n"), /not available yet/));

test("refuses a file over 448 KiB", () => assert.match(errorsOf(`${file(rule())}# ${"x".repeat(448 * 1024)}\n`).join("\n"), /448 KiB/));

test("a policy that names a classifier that is not found, or 17 classifiers, is refused", () => {
  const errs = (yaml: string) => {
    const r = parsePolicy(yaml, { classifier: LOOKUP });
    return r.ok ? [] : r.errors;
  };
  assert.match(errs(file(rule('    if: "repo/x = a"\n'))).join("\n"), /unknown classifier "repo\/x"/);
  assert.match(errs(file(rule("    advisory: [repo/x]\n"))).join("\n"), /unknown classifier "repo\/x"/);
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`c${i}`, LOOKUP("repo", "risk")]));
  const lookup17 = (_k: "repo" | "org", n: string) => many[n] ?? null;
  const ifs = (n: number) => Array.from({ length: n }, (_, i) => `repo/c${i} = low`).join(" OR ");
  const r16 = parsePolicy(file(rule(`    if: "${ifs(16)}"\n`)), { classifier: lookup17 });
  assert.ok(r16.ok, r16.ok ? "" : r16.errors.join("\n"));
  const r17 = parsePolicy(file(rule(`    if: "${ifs(17)}"\n`)), { classifier: lookup17 });
  assert.match(r17.ok ? "" : r17.errors.join("\n"), /at most 16/);
});

test("advisory names calls, and Policy.calls lists each different call once", () => {
  const r = parsePolicy(
    file(rule('    if: "repo/risk(rigor=thorough).level >= medium"\n    override:\n      - { if: "repo/risk(rigor=quick) = low", verdict: { bot: approves } }\n    advisory: [repo/risk, "repo/two(n=4)", reviewer/code_review]\n')),
    { classifier: LOOKUP },
  );
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  if (!r.ok) return;
  assert.deepEqual(r.policy.rules[0].advisory, [
    { kind: "repo", name: "risk", inputs: { rigor: "quick" }, output: null },
    { kind: "repo", name: "two", inputs: { n: 4 }, output: null },
  ]);
  assert.deepEqual(r.policy.calls, [
    { kind: "repo", name: "risk", inputs: { rigor: "thorough" }, output: null },
    { kind: "repo", name: "risk", inputs: { rigor: "quick" }, output: null },
    { kind: "repo", name: "two", inputs: { n: 4 }, output: null },
  ]);
  assert.match(errorsOf(file(rule("    advisory: [repo/risk]\n"))).join(), /not available yet/);
  const bad = parsePolicy(file(rule("    advisory: [repo/risk.level, pr/base]\n")), { classifier: LOOKUP });
  assert.match(bad.ok ? "" : bad.errors.join("\n"), /without an output[\s\S]*pr\/base/);
});

test("advisory and conditions read a local that holds a call", () => {
  const r = parsePolicy(file(rule('    if: "@risk.level >= medium"\n    advisory: ["@risk"]\n'), 'version: 1\nlocals: { risk: "repo/risk(rigor=thorough)" }\n'), { classifier: LOOKUP });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  if (!r.ok) return;
  const call = { kind: "repo", name: "risk", inputs: { rigor: "thorough" }, output: null };
  assert.deepEqual(r.policy.rules[0].advisory, [call]);
  assert.deepEqual(r.policy.calls, [call]);
});

const withFindings = (resolution: string, extra = "") => parsePolicy(file(rule(`    findings: { resolution: ${resolution} }\n${extra}`)), { classifier: LOOKUP });
const resolved = (resolution: string, extra = "") => {
  const r = withFindings(resolution, extra);
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  return r.ok ? r.policy.rules[0] : (undefined as never);
};
const refused = (resolution: string, extra = "") => {
  const r = withFindings(resolution, extra);
  assert.equal(r.ok, false, "must be refused");
  return r.ok ? "" : r.errors.join("\n");
};

test("findings.resolution as a people list", () => {
  assert.deepEqual(resolved('[humans, "!pr/authors"]').findings, { all: [{ if: true, from: ["humans", "!pr/authors"] }], byClassifier: {} });
  assert.deepEqual(resolved("nobody").findings?.all, [{ if: true, from: ["nobody"] }]);
  assert.match(refused("[humans, nobody]"), /nobody must stand alone/);
  assert.match(refused('["a b"]'), /is not a login/);
});

test("findings.resolution as sets with finding/severity", () => {
  const all = resolved('[{ if: "finding/severity <= low", from: [humans] }, { from: [ann] }]').findings?.all;
  assert.equal(all?.length, 2);
  assert.deepEqual(all?.[0].if, { fact: "finding/severity", quant: null, cmp: "<=", value: "low" });
  assert.deepEqual(all?.[1], { if: true, from: ["ann"] });
  assert.match(refused('[{ if: "finding/severity <= urgent", from: [humans] }]'), /finding\/severity must be one of none, minimal, low, medium, high, critical/);
});

test("a set without if before another set is refused", () => {
  assert.match(refused('[{ from: [humans] }, { if: "finding/severity = low", from: [ann] }]'), /a set without if must be the last one/);
});

test("17 sets are refused", () => {
  const sets = Array.from({ length: 17 }, () => '{ if: "finding/severity = low", from: [humans] }').join(", ");
  assert.match(refused(`[${sets}]`), /resolution can have at most 16 sets/);
});

test("a map with reviewer/code_review: nobody", () => {
  const f = resolved('{ reviewer/code_review: nobody, repo/scan: [humans] }').findings;
  assert.equal(f?.all, null);
  assert.deepEqual(f?.byClassifier, { "reviewer/code_review": [{ if: true, from: ["nobody"] }], "repo/scan": [{ if: true, from: ["humans"] }] });
});

test("a map key whose classifier has no findings tool is refused", () => {
  assert.match(refused("{ repo/risk: [humans] }"), /repo\/risk has no findings/);
  assert.match(refused("{ repo/nope: [humans] }"), /repo\/nope has no findings/);
  assert.match(refused("{ reviewer/diff: [humans] }"), /reviewer\/diff has no findings/);
});

test("an unknown key under findings, or no resolution, is refused", () => {
  assert.match(errorsOf(file(rule("    findings: { who: humans }\n"))).join(), /who/);
  assert.match(refused("null"), /needs a people list/);
});

test("finding/severity outside findings.resolution is refused", () => {
  const r = parsePolicy(file(rule('    if: "finding/severity = low"\n')), { classifier: LOOKUP });
  assert.ok(!r.ok && /finding\/severity works only in findings.resolution/.test(r.errors.join()));
});

test("an override's findings replaces the rule's value", () => {
  const r = resolved("[humans]", '    override:\n      - { if: true, verdict: { bot: approves }, findings: { resolution: nobody } }\n');
  assert.deepEqual(r.findings?.all, [{ if: true, from: ["humans"] }]);
  assert.deepEqual(r.override[0].findings?.all, [{ if: true, from: ["nobody"] }]);
});

test("use copies findings from a local rule", () => {
  const r = parsePolicy(`version: 1\nlocals: { f: { findings: { resolution: [humans] } } }\nrules:\n  - { purpose: "X", paths: ["**"], use: ["@f"], verdict: { bot: blocks } }\n`, { classifier: LOOKUP });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  if (r.ok) assert.deepEqual(r.policy.rules[0].findings?.all, [{ if: true, from: ["humans"] }]);
});

test("a classifier call in a resolution set's if is refused", () => {
  assert.match(refused('[{ if: "repo/risk.level = high", from: [humans] }]'), /rule 1 \("Docs"\): findings.resolution if: a classifier cannot be read in findings.resolution/);
});

test("!nobody does not stand alone with another item", () => {
  assert.match(refused('[humans, "!nobody"]'), /nobody must stand alone/);
});
