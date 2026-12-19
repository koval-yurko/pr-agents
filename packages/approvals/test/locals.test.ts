import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCondition, parsePolicy } from "../src/policy.ts";

const OK_RULE = `\nrules: [{ purpose: "Ok", paths: ["**"], verdict: { bot: blocks } }]`;
const errors = (body: string) => {
  const r = parsePolicy(`version: 1\n${body}${body.includes("rules:") ? "" : OK_RULE}`);
  assert.equal(r.ok, false, "must be refused");
  return r.ok ? "" : r.errors.join("\n");
};
const rulesOf = (yaml: string) => {
  const r = parsePolicy(yaml);
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  return r.ok ? r.policy.rules : [];
};
const chainOf = (n: number) =>
  `locals:\n${Array.from({ length: n }, (_, i) => `  l${i + 1}: ${i + 1 < n ? `"@l${i + 2}"` : `["**"]`}`).join("\n")}\nrules: [{ purpose: "X", paths: ["@l1"], verdict: { bot: blocks } }]`;

const LOCALS_FILE = `version: 1
locals:
  web: ["web/**", "app/**"]
  skip: ["web/old/**"]
  owners: [ann, bob]
  light: { verdict: { bot: comments, seats: 0 } }
rules:
  - purpose: "Web"
    paths: ["@web", "!@skip"]
    use: ["@light"]
  - purpose: "All"
    paths: ["**"]
    verdict: { seats: [{ count: 1, from: "@owners" }] }
`;
const WRITTEN_FILE = `version: 1
rules:
  - purpose: "Web"
    paths: ["web/**", "app/**", "!web/old/**"]
    verdict: { bot: comments, seats: 0 }
  - purpose: "All"
    paths: ["**"]
    verdict: { seats: [{ count: 1, from: [ann, bob] }] }
`;
const ROOT_WITH_LOCAL_OWNERS_ANN = `version: 1
locals: { owners: [ann] }
rules: [{ purpose: "Root", paths: ["**"], verdict: { bot: comments, seats: 1 } }]
`;
const SUB_WITH_OWNERS_BOB_AND_CARETS = `version: 1
locals: { owners: [bob] }
rules:
  - { purpose: "Own", paths: ["**"], verdict: { seats: [{ count: 1, from: "@owners" }] } }
  - { purpose: "Above", paths: ["**"], verdict: { seats: [{ count: 1, from: "@^owners" }] } }
`;
const USE_FILE = `version: 1
locals:
  a:
    verdict: { bot: comments, seats: 1 }
    override: [{ if: "pr/files_changed > 100", verdict: { bot: comments, seats: 2 } }]
  b: { verdict: { bot: comments, seats: 2 } }
rules:
  - { purpose: "R1", paths: ["**"], use: ["@a", "@b"] }
  - { purpose: "R2", paths: ["**"], use: ["@a"], verdict: { bot: comments, seats: 3 } }
  - { purpose: "R3", paths: ["**"], use: ["@a"], override: [] }
`;
const COND_FILE = `version: 1
locals:
  big: 20
  team: [ann, "bot:steward"]
  risky: "pr/files_changed > @big"
rules:
  - { purpose: "C", paths: ["**"], if: "@risky AND ANY pr/authors = @team", verdict: { bot: comments, seats: 1 } }
`;

test("valid locals give the same rules as the written form", () => {
  const withLocals = parsePolicy(LOCALS_FILE);
  const written = parsePolicy(WRITTEN_FILE);
  assert.ok(withLocals.ok && written.ok, [withLocals, written].flatMap((r) => (r.ok ? [] : r.errors)).join("\n"));
  assert.deepEqual(withLocals.policy.rules, written.policy.rules);
});

test("errors: a circle, 9 steps, an unknown name, a local in mode, a use of a list", () => {
  assert.match(errors(`locals: { a: "@b", b: "@a" }`), /circle/);
  assert.match(errors(`locals: { a: "@a" }`), /circle/);
  assert.match(errors(`locals: { a: "pr/files_changed > @a" }`), /circle/);
  assert.match(errors(chainOf(9)), /at most 8 steps/);
  assert.equal(rulesOf(`version: 1\n${chainOf(8)}`)[0].paths[0], "**");
  assert.match(errors(`rules: [{ purpose: "X", paths: ["@nope"], verdict: { bot: blocks } }]`), /unknown local "nope"/);
  assert.match(errors(`locals: { a: ["@nope"] }`), /unknown local "nope"/);
  assert.match(errors(`rules: [{ purpose: "X", paths: ["@constructor"], verdict: { bot: blocks } }]`), /unknown local "constructor"/);
  assert.deepEqual(rulesOf(`version: 1\nlocals: { __proto__: ["a/**"], constructor: "@__proto__" }\nrules: [{ purpose: "X", paths: ["@constructor"], verdict: { bot: blocks } }]`)[0].paths, ["a/**"]);
  assert.match(errors(`rules: [{ purpose: "X", paths: ["**"], if: "pr/files_changed > @nope", verdict: { bot: blocks } }]`), /unknown local "nope"/);
  assert.match(errors(`rules: [{ purpose: "X", paths: ["**"], mode: "@m", verdict: { bot: blocks } }]`), /a local cannot be used in mode/);
  assert.match(errors(`locals: { l: [1] }\nrules: [{ purpose: "X", paths: ["**"], use: ["@l"] }]`), /use needs a map local/);
  assert.match(errors(`locals: { l: { purpose: "Y" } }\nrules: [{ purpose: "X", paths: ["**"], use: ["@l"], verdict: { bot: blocks } }]`), /purpose/);
  assert.match(errors(`locals: { f: { findings: {} } }\nrules: [{ purpose: "X", paths: ["**"], use: ["@f"], verdict: { bot: blocks } }]`), /findings is not available yet/);
});

test("@^name reads the file above, and the own local wins over the one above", () => {
  const root = parsePolicy(ROOT_WITH_LOCAL_OWNERS_ANN);
  assert.ok(root.ok);
  if (!root.ok) return;
  const sub = parsePolicy(SUB_WITH_OWNERS_BOB_AND_CARETS, { above: root.policy.locals });
  assert.ok(sub.ok, sub.ok ? "" : sub.errors.join("\n"));
  if (!sub.ok) return;
  assert.deepEqual(sub.policy.rules[0].verdict.seats, [{ count: 1, from: ["bob"] }]);
  assert.deepEqual(sub.policy.rules[1].verdict.seats, [{ count: 1, from: ["ann"] }]);
  assert.match(errors(`rules: [{ purpose: "X", paths: ["@^web"], verdict: { bot: blocks } }]`), /unknown local "\^web"/);
});

test("use: a written key wins, a later name wins, override: [] drops the used overrides", () => {
  const [r1, r2, r3] = rulesOf(USE_FILE);
  assert.deepEqual(r1.verdict.seats, [{ count: 2, from: ["humans"] }]);
  assert.deepEqual(r2.verdict.seats, [{ count: 3, from: ["humans"] }]);
  assert.equal(r1.override.length, 1);
  assert.equal(r3.override.length, 0);
});

test("a condition local: a number, a people list, a whole condition with its own scope", () => {
  const [r] = rulesOf(COND_FILE);
  assert.deepEqual(r.if, parseCondition("pr/files_changed > 20 AND ANY pr/authors = ['ann', bot:steward]"));
});

test("a condition in a used local reads the locals of its own file", () => {
  const root = parsePolicy(`version: 1
locals: { big: 5, gate: { if: "pr/files_changed > @big", verdict: { bot: comments, seats: 1 } } }
rules: [{ purpose: "Root", paths: ["**"], verdict: { bot: comments, seats: 1 } }]
`);
  assert.ok(root.ok);
  if (!root.ok) return;
  const sub = parsePolicy(`version: 1\nlocals: { big: 50 }\nrules: [{ purpose: "Sub", paths: ["**"], use: ["@gate"] }]\n`, { above: root.policy.locals });
  assert.ok(sub.ok, sub.ok ? "" : sub.errors.join("\n"));
  if (sub.ok) assert.deepEqual(sub.policy.rules[0].if, parseCondition("pr/files_changed > 5"));
});

test("'\\@x' is the plain text @x", () => {
  const [r] = rulesOf(`version: 1\nrules: [{ purpose: "X", paths: ['\\@x/**'], verdict: { bot: blocks } }]\n`);
  assert.deepEqual(r.paths, ["@x/**"]);
});

test("a list that grows past the limit through locals is refused, not built", () => {
  const wide = (name: string, next: string) => `  ${name}: [${Array(40).fill(`"@${next}"`).join(", ")}]`;
  const body = `locals:\n${wide("a", "b")}\n${wide("b", "c")}\n${wide("c", "d")}\n  d: ["x/**"]\nrules: [{ purpose: "X", paths: ["@a"], verdict: { bot: blocks } }]`;
  assert.match(errors(body), /at most/);
});

test("a fan-out of locals that ends in an empty list is refused fast", () => {
  const start = Date.now();
  const names = Array.from({ length: 8 }, (_, i) => `f${i + 1}`);
  const body = `locals:\n${names.map((n, i) => `  ${n}: ${i < 7 ? `[${Array(30).fill(`"@${names[i + 1]}"`).join(", ")}]` : "[]"}`).join("\n")}\nrules: [{ purpose: "X", paths: ["@f1", "**"], verdict: { bot: blocks } }]`;
  assert.match(errors(body), /too many times/);
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
});

test("a fan-out of use is refused fast", () => {
  const start = Date.now();
  const names = Array.from({ length: 8 }, (_, i) => `m${i + 1}`);
  const body = `locals:\n${names.map((n, i) => `  ${n}: ${i < 7 ? `{ use: [${Array(8).fill(`"@${names[i + 1]}"`).join(", ")}] }` : "{ verdict: { bot: blocks } }"}`).join("\n")}\nrules: [{ purpose: "X", paths: ["**"], use: ["@m1"] }]`;
  assert.match(errors(body), /too many times/);
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
});

test("the override limits count the overrides after use", () => {
  const ov = `[${Array(16).fill('{ if: true, verdict: { bot: comments } }').join(", ")}]`;
  const ov17 = ov.replace("[", "[{ if: true, verdict: { bot: comments } }, ");
  assert.match(errors(`locals: { list: ${ov17} }\nrules: [{ purpose: "X", paths: ["**"], override: "@list", verdict: { bot: comments } }]`), /rule 1 \("X"\): .*at most 16 overrides/);
  assert.match(errors(`locals: { more: { override: ${ov17} } }\nrules: [{ purpose: "X", paths: ["**"], use: ["@more"], verdict: { bot: comments } }]`), /at most 16 overrides/);
  const rules = Array.from({ length: 9 }, (_, i) => `  - { purpose: "R${i}", paths: ["**"], use: ["@ov"], verdict: { bot: comments } }`).join("\n");
  assert.match(errors(`locals: { ov: { override: ${ov} } }\nrules:\n${rules}`), /at most 128 overrides/);
});
