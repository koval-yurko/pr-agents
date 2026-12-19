import assert from "node:assert/strict";
import { test } from "node:test";
import { localizeAccount } from "../src/account.ts";
import { parsePolicy } from "../src/policy.ts";

const account = (rules: string) => {
  const r = parsePolicy(`version: 1\nrules:\n${rules}`, { account: true });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  if (!r.ok) throw new Error("unreachable");
  return r.policy;
};
const accountErrors = (line: string) => {
  const r = parsePolicy(`version: 1\nrules:\n  - purpose: "X"\n    ${line}\n    verdict: { bot: comments, seats: 1 }\n`, { account: true });
  assert.equal(r.ok, false, "must be refused");
  return r.ok ? "" : r.errors.join("\n");
};

test("org: items of this repo stay, others drop out", () => {
  const p = account(`  - purpose: "Migrations"
    paths: ["org:*/migrations/**", "!org:sandbox-*/migrations/old/**"]
    nested: inherit
    verdict: { bot: comments, seats: 1 }
  - purpose: "Only web"
    paths: ["org:web-*/**"]
    verdict: { bot: comments, seats: 2 }
`);
  const local = localizeAccount(p, "sandbox-a");
  assert.deepEqual(local.rules.map((r) => r.paths), [["migrations/**", "!migrations/old/**"]]);
  assert.equal(localizeAccount(p, "web-shop").rules.length, 2);
});

test("an account policy whose org: items all name other repos has no rules here", () => {
  const p = account(`  - purpose: "Other"\n    paths: ["org:other/**"]\n    verdict: { bot: comments, seats: 1 }\n`);
  assert.equal(localizeAccount(p, "mine").rules.length, 0);
});

test("org: without a path part, or another wildcard in the repo part, refuses the file", () => {
  assert.match(accountErrors(`paths: ["org:web"]`), /rule 1 \("X"\): "org:web" needs a path after the repo name/);
  assert.match(accountErrors(`paths: ["org:web?/x"]`), /only wildcard/);
  assert.match(accountErrors(`paths: ["org:/x"]`), /needs a repo name/);
});

test("org: paths in a repo file refuse the file, also with ! and through a local", () => {
  for (const body of [`paths: ["org:web/**"]`, `paths: ["**", "!org:web/**"]`]) {
    const r = parsePolicy(`version: 1\nrules:\n  - purpose: "X"\n    ${body}\n    verdict: { bot: comments, seats: 1 }\n`);
    assert.ok(!r.ok && /"org:" paths work only in the account policy/.test(r.errors.join("\n")));
  }
  const r = parsePolicy(`version: 1\nlocals:\n  o: ["org:web/**"]\nrules:\n  - purpose: "X"\n    paths: ["@o"]\n    verdict: { bot: comments, seats: 1 }\n`);
  assert.ok(!r.ok && /work only in the account policy/.test(r.errors.join("\n")));
});

test("a path without org: refuses the account policy, also with !", () => {
  assert.match(accountErrors(`paths: ["org:*/src/**", "!vendor/**"]`), /rule 1 \("X"\): "!vendor\/\*\*" needs the form org:<repo>\/<path> in the account policy/);
  assert.match(accountErrors(`paths: ["docs/**"]`), /"docs\/\*\*" needs the form org:<repo>\/<path> in the account policy/);
});

test("a rule left with only !org: items drops out", () => {
  const p = account(`  - purpose: "Mixed"\n    paths: ["org:other/**", "!org:mine/old/**"]\n    verdict: { bot: comments, seats: 1 }\n`);
  assert.equal(localizeAccount(p, "mine").rules.length, 0);
});

test("org: items through a list local are localized", () => {
  const r = parsePolicy(`version: 1\nlocals:\n  db: ["org:mine/db/**", "org:other/**"]\nrules:\n  - purpose: "Db"\n    paths: ["@db", "!org:mine/db/old/**"]\n    verdict: { bot: comments, seats: 1 }\n`, { account: true });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  assert.deepEqual(localizeAccount(r.policy, "mine").rules.map((x) => x.paths), [["db/**", "!db/old/**"]]);
});
