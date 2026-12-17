import assert from "node:assert/strict";
import { test } from "node:test";
import { addLearnedRule, learnedRules, removeLearnedRule } from "../src/learned-rules.ts";
import type { CandidateRule } from "../src/store.ts";

const now = new Date("2026-12-17T02:00:00Z");
const ID = "abcdef12-0000-4000-8000-000000000000";
const rule = { id: ID, kind: "skip" as const, text: "Do not flag X", };
const marker = "<!-- pr-agents-rule:abcdef12 -->";

test("a skip rule goes under ## Learned rules", () => {
  assert.equal(addLearnedRule("# R\n\n## Learned rules\n\n- a <!-- pr-agents-rule:11111111 -->\n\n## Other\n- b\n", rule),
    `# R\n\n## Learned rules\n\n- a <!-- pr-agents-rule:11111111 -->\n- Do not flag X ${marker}\n\n## Other\n- b\n`);
  assert.equal(addLearnedRule("# R\n", rule), `# R\n\n## Learned rules\n\n- Do not flag X ${marker}\n`);
});

test("an always_check rule goes under the existing Always check heading", () => {
  const out = addLearnedRule("# R\n### always check these\n- a\n\n## Z\n", { ...rule, kind: "always_check", text: "Check Y" });
  assert.equal(out, `# R\n### always check these\n- a\n- Check Y ${marker}\n\n## Z\n`);
});

test("a new Always check heading when there is none", () => {
  assert.equal(addLearnedRule("# R\n- a", { ...rule, kind: "always_check", text: "Check Y" }), `# R\n- a\n\n## Always check\n\n- Check Y ${marker}\n`);
});

test("no REVIEW.md gives a new file", () => {
  assert.equal(addLearnedRule(null, rule), `## Learned rules\n\n- Do not flag X ${marker}\n`);
});

test("removeLearnedRule removes only the line with the marker", () => {
  const md = `a\n- keep <!-- pr-agents-rule:11111111 -->\n- gone ${marker}\nb\n`;
  assert.equal(removeLearnedRule(md, "abcdef12"), "a\n- keep <!-- pr-agents-rule:11111111 -->\nb\n");
});

test("removeLearnedRule returns null without the marker", () => {
  assert.equal(removeLearnedRule("a\n- x\n", "abcdef12"), null);
});

test("addLearnedRule keeps CRLF, and a file without a final newline", () => {
  assert.equal(addLearnedRule("# R\r\n\r\n## Learned rules\r\n\r\n\r\n## Z\r\n", rule), `# R\r\n\r\n## Learned rules\r\n- Do not flag X ${marker}\r\n\r\n\r\n## Z\r\n`);
  assert.equal(addLearnedRule("# R\r\n", rule), `# R\r\n\r\n## Learned rules\r\n\r\n- Do not flag X ${marker}\r\n`);
  assert.equal(addLearnedRule("## Learned rules\n- a", rule), `## Learned rules\n- a\n- Do not flag X ${marker}`);
  assert.equal(addLearnedRule("# R\n\n\n", rule), `# R\n\n\n\n## Learned rules\n\n- Do not flag X ${marker}\n`);
});

const row = (over: Partial<CandidateRule> = {}): CandidateRule => ({
  id: ID, repo: "o/r", kind: "skip", text: "Do not flag X", status: "collecting", pr: null, active_at: null, last_matched_at: null,
  created_at: "2026-12-01T00:00:00Z",
  support: [1, 2, 3].map((pr) => ({ failedCaseId: `f${pr}`, pr, url: `https://github.com/o/r/pull/${pr}` })), ...over,
});

function setup(rows: CandidateRule[] | null, outcome: "open" | "merged" | "closed" = "open", md: string | null = "# R\n", o: { saved?: boolean; openFails?: boolean; level?: "quick" | "standard" | "deep"; rulesProtected?: boolean } = {}) {
  const opened: any[] = [];
  const updates: [string, any][] = [];
  const gh = {
    defaultBranchFile: async () => md,
    openFilePr: async (i: any) => { if (o.openFails) throw new Error("boom"); opened.push(i); return 42; },
    prOutcome: async () => outcome,
  };
  const store = { candidateRules: async () => rows, updateCandidateRule: async (id: string, p: any) => (updates.push([id, p]), o.saved !== false) };
  return { opened, updates, run: () => learnedRules({ repo: "o/r", gh, store, now, level: o.level ?? "standard", rulesProtected: o.rulesProtected ?? true }) };
}

test("support from 3 PRs opens 1 PR and sets proposed", async () => {
  const s = setup([row()]);
  await s.run();
  assert.equal(s.opened.length, 1);
  assert.equal(s.opened[0].branch, "pr-agents/learned-rule-abcdef12");
  assert.equal(s.opened[0].title, "Learned rule: Do not flag X");
  assert.match(s.opened[0].body, /- \[#1\]\(https:\/\/github.com\/o\/r\/pull\/1\)/);
  assert.match(s.opened[0].body, /> `Do not flag X`/);
  assert.match(s.opened[0].body, /The rule is active only after a person merges this PR\./);
  assert.deepEqual(s.updates, [[ID, { status: "proposed", pr: 42 }]]);
});

test("support from 2 PRs opens nothing", async () => {
  const s = setup([row({ support: row().support.slice(0, 2) })]);
  await s.run();
  assert.deepEqual([s.opened, s.updates], [[], []]);
});

test("an open PR blocks a second PR", async () => {
  const s = setup([row({ status: "proposed", pr: 5 }), row({ id: "ffffffff-0000-4000-8000-000000000000" })], "open");
  await s.run();
  assert.deepEqual([s.opened, s.updates], [[], []]);
});

test("a merged add PR sets active, active_at and last_matched_at", async () => {
  const s = setup([row({ status: "proposed", pr: 5 })], "merged");
  await s.run();
  assert.deepEqual(s.updates, [[ID, { status: "active", active_at: now.toISOString(), last_matched_at: now.toISOString() }]]);
});

test("a closed add PR rejects the candidate", async () => {
  const s = setup([row({ status: "proposed", pr: 5 })], "closed");
  await s.run();
  assert.deepEqual(s.updates, [[ID, { status: "rejected" }]]);
});

test("a merged removal PR sets removed", async () => {
  const s = setup([row({ status: "removing", pr: 5 })], "merged");
  await s.run();
  assert.deepEqual(s.updates, [[ID, { status: "removed" }]]);
});

test("a closed removal PR sets active and a match today", async () => {
  const s = setup([row({ status: "removing", pr: 5 })], "closed");
  await s.run();
  assert.deepEqual(s.updates, [[ID, { status: "active", last_matched_at: now.toISOString() }]]);
});

const old = { status: "active" as const, active_at: "2026-09-01T00:00:00Z", last_matched_at: "2026-09-10T00:00:00Z" };

test("an active rule without a match in 90 days gets a removal PR", async () => {
  const s = setup([row(old)], "open", `# R\n- x ${marker}\n- y\n`);
  await s.run();
  assert.equal(s.opened[0].text, "# R\n- y\n");
  assert.equal(s.opened[0].title, "Remove the learned rule: Do not flag X");
  assert.match(s.opened[0].body, /The rule is removed only after a person merges this PR\./);
  assert.deepEqual(s.updates, [[ID, { status: "removing", pr: 42 }]]);
});

test("a recent match keeps an active rule", async () => {
  const s = setup([row({ ...old, last_matched_at: "2026-12-01T00:00:00Z" })], "open", `- x ${marker}\n`);
  await s.run();
  assert.deepEqual([s.opened, s.updates], [[], []]);
});

test("a removal without the marker sets removed", async () => {
  const s = setup([row(old)], "open", "# R\n");
  await s.run();
  assert.deepEqual([s.opened, s.updates], [[], [[ID, { status: "removed" }]]]);
});

test("no Supabase answer does nothing", async () => {
  const s = setup(null);
  await s.run();
  assert.deepEqual([s.opened, s.updates], [[], []]);
});

test("a pending row that is not saved stops the pass", async () => {
  const s = setup([row({ status: "proposed", pr: 5 }), row({ id: "ffffffff-0000-4000-8000-000000000000" })], "merged", "# R\n", { saved: false });
  await s.run();
  assert.equal(s.opened.length, 0);
  assert.equal(s.updates.length, 1);
});

test("a PR that opened but is not saved gives a warning and no throw", async () => {
  const s = setup([row()], "open", "# R\n", { saved: false });
  await s.run();
  assert.equal(s.opened.length, 1);
});

test("openFilePr that throws leaves the row and does not throw", async () => {
  const s = setup([row()], "open", "# R\n", { openFails: true });
  await s.run();
  assert.deepEqual(s.updates, []);
});

test("the removal starts after more than 90 days, not at exactly 90", async () => {
  const at = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const md = `- x ${marker}\n`;
  const a = setup([row({ status: "active", active_at: at(90), last_matched_at: null })], "open", md);
  await a.run();
  assert.equal(a.opened.length, 0);
  const b = setup([row({ status: "active", active_at: at(91), last_matched_at: null })], "open", md);
  await b.run();
  assert.equal(b.opened.length, 1);
});

test("a rule that could not match gets no removal PR, and its 90 days start again", async () => {
  const md = `- x ${marker}\n`;
  const quick = setup([row({ ...old, kind: "always_check" })], "open", md, { level: "quick" });
  await quick.run();
  assert.deepEqual([quick.opened, quick.updates], [[], [[ID, { last_matched_at: now.toISOString() }]]]);
  const open = setup([row(old)], "open", md, { rulesProtected: false });
  await open.run();
  assert.deepEqual([open.opened, open.updates], [[], [[ID, { last_matched_at: now.toISOString() }]]]);
});

test("a rule that could match still gets its removal PR", async () => {
  const md = `- x ${marker}\n`;
  const skipQuick = setup([row(old)], "open", md, { level: "quick" });
  await skipQuick.run();
  assert.equal(skipQuick.opened.length, 1);
  const checkOpen = setup([row({ ...old, kind: "always_check" })], "open", md, { rulesProtected: false });
  await checkOpen.run();
  assert.equal(checkOpen.opened.length, 1);
});
