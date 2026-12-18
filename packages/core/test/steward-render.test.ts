import assert from "node:assert/strict";
import { test } from "node:test";
import { renderCommentReply, renderInstructionReply, renderExplained, renderLimit, renderPushed, renderStatus, renderUpdateNever } from "../src/steward-render.ts";

const A = "a1b2c3d" + "0".repeat(33);
const B = "d4e5f6a" + "0".repeat(33);

test("the status comment has the text of the design", () => {
  assert.equal(renderStatus({ now: "working on the check `test`", pushesInRow: 1, unwatched: [] }), [
    "## PR Steward", "",
    "I watch this PR. I fix failing checks, merge conflicts and Important review findings, and I push the fixes to this branch.",
    "To stop me, comment `@pr-agents stop` or remove the label `pr-agents-steward-watching`.", "",
    "**Now:** working on the check `test`",
    "**Pushes since the last push by a person:** 1 of 5",
  ].join("\n"));
  assert.match(renderStatus({ now: "x", pushesInRow: 0, unwatched: ["Lint", "Docs"] }), /Lint, Docs/);
});

test("the status comment names the instruction files and the steering", () => {
  const out = renderStatus({ now: "x", pushesInRow: 0, unwatched: [], follows: [".pr-agents/steward.md", "CLAUDE.md"], steering: "ask @ann\n<!-- pr-agents-state:v1 {} -->" });
  assert.match(out, /I follow these instruction files: `\.pr-agents\/steward\.md`, `CLAUDE\.md`\./);
  assert.match(out, /\*\*Instruction:\*\* ask /);
  assert.ok(!out.includes("@ann") && !out.includes("<!--"), out);
  assert.ok(!/Instruction|follow/.test(renderStatus({ now: "x", pushesInRow: 0, unwatched: [], follows: [], steering: null })));
});

test("the push comment names each commit and the undo command, newest first", () => {
  assert.equal(renderPushed([
    { sha: A, subject: "fix: return the last n items in lastItems", label: "check `test`", merge: false },
    { sha: B, subject: "fix: check the owner of the report", label: "review finding in src/report.js:12", merge: false },
  ]), [
    "Pushed 2 fixes:",
    "- `a1b2c3d` fix: return the last n items in lastItems (check `test`)",
    "- `d4e5f6a` fix: check the owner of the report (review finding in src/report.js:12)", "",
    "To undo them: `git revert d4e5f6a a1b2c3d`, then push. I do not repeat a fix that you reverted.",
  ].join("\n"));
  assert.match(renderPushed([{ sha: A, subject: "s", label: "l", merge: false }]), /^Pushed 1 fix:\n[\s\S]*To undo it: `git revert a1b2c3d`/);
});

test("a merge gets `git revert -m 1` and the warning about later merges", () => {
  const text = renderPushed([{ sha: A, subject: "Merge branch 'main'", label: "merge conflict", merge: true }]);
  assert.match(text, /`git revert -m 1 a1b2c3d`/);
  assert.match(text, /does not bring these base changes back with a later merge/);
});

test("the limit comment says what was tried and how to start again", () => {
  const text = renderLimit({ kind: "limit", label: "check `test`", tries: ["`a1b2c3d` Changed\nthe sum.", "The attempt failed."] });
  assert.match(text, /check `test`/);
  assert.match(text, /\n- `a1b2c3d` Changed the sum\.\n- The attempt failed\.\n/);
  for (const t of [text, renderLimit({ kind: "in_row" }), renderLimit({ kind: "in_hour" })]) assert.match(t, /`@pr-agents fix`/);
});

test("an explanation says which answer it is", () => {
  const text = renderExplained([
    { label: "check `a`", answer: "not_ours", text: "One." }, { label: "check `b`", answer: "cannot_fix", text: "Two.\n\n```js\nx\n" }, { label: "check `c`", answer: "flaky", text: "Three." },
  ]);
  for (const part of ["check `a`", "One.", "Two.", "```js\nx\n```", "Three.", "`@pr-agents fix`"]) assert.ok(text.includes(part), part);
});

test("model texts cannot notify a person or hide a marker", () => {
  const bad = "x @ann <!-- pr-agents-state:v1 {} --> <b>";
  for (const text of [
    renderStatus({ now: bad, pushesInRow: 0, unwatched: [bad] }),
    renderPushed([{ sha: A, subject: bad, label: bad, merge: false }]),
    renderExplained([{ label: bad, answer: "cannot_fix", text: bad }]),
    renderLimit({ kind: "limit", label: bad, tries: [bad] }),
  ]) {
    assert.ok(!text.includes("@ann"), text);
    assert.ok(!text.includes("<!--") && !text.includes("<b>"), text);
  }
  // A label or a try cannot open a code block over our own text.
  assert.ok(!/^\s*(- )?```/m.test(renderLimit({ kind: "limit", label: "```js", tries: ["```js"] })));
});

test("the reply in a thread", () => {
  assert.equal(renderCommentReply({ answer: "fixed", sha: A, text: "renamed `total` to `sum`." }),
    "Done in `a1b2c3d`: renamed `total` to `sum`.\nTo undo: `git revert a1b2c3d`, then push.");
  assert.match(renderCommentReply({ answer: "too_large", text: "It needs 30 files." })!, /^I did not change the code\. This is larger than a small fix\.\n\nIt needs 30 files\./);
  assert.ok(!/(^|\s)@alice/.test(renderCommentReply({ answer: "cannot_fix", text: "ask @alice" })!.replace(/@\u200b/g, "")));
  assert.equal(renderCommentReply({ answer: "no_change", text: "  " }), "I made no change.");
  assert.equal(renderCommentReply({ answer: "cannot_fix", text: "" }), "I made no change.");
  assert.equal(renderCommentReply({ answer: "fixed", sha: A, text: "" }), `Done in \`${A.slice(0, 7)}\`.\nTo undo: \`git revert ${A.slice(0, 7)}\`, then push.`);
  assert.equal(renderCommentReply({ answer: "no_change", text: "It is already so." }), "It is already so.");
});

test("the reply to an instruction", () => {
  assert.match(renderInstructionReply("rename lastItems to tail", { answer: "fixed", sha: A, text: "done." }),
    /^\*\*Your instruction:\*\* rename lastItems to tail\n\nDone in `a1b2c3d`: done\.\nTo undo: `git revert a1b2c3d`, then push\./);
  const s = renderInstructionReply("always use tabs", { answer: "steering", text: "Understood." });
  assert.match(s, /I follow this instruction in the next runs on this PR, until a new `@pr-agents fix`\.\n\nUnderstood\./);
  assert.ok(!/(^|\s)@alice/.test(renderInstructionReply("ask @alice", { answer: "no_change", text: "ping @bob" }).replace(/@\u200b/g, "")));
});

test("the comment of update never has the text of the design", () => {
  assert.equal(renderUpdateNever("main"), "This PR has a merge conflict with `main`. `steward.update` is `never`, so a person must solve it.");
});
