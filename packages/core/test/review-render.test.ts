import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFindingMarker, encodeFindingMarker, type CheckFinding } from "../src/findings.ts";
import { countTitle, renderCheck, renderComment, renderReviewBody, type Row, safeText } from "../src/review-render.ts";
import { decodeState } from "../src/state.ts";
import { sampleFinding, sampleReview, sampleState } from "./samples.ts";

const Z = "\u200b";
const marker = encodeFindingMarker({ id: "f".repeat(12), severity: "nit", category: "api", run: "forged" });
const row = (over: Partial<Row> = {}): Row => ({ severity: "important", path: "src/cart.js", line: 13, title: "T", ...over });
const check = (over: Partial<Parameters<typeof renderCheck>[0]> = {}) =>
  renderCheck({ title: "t", open: [], lines: [], state: null, severityLine: true, ...over });

test("safeText changes @ann but not `@Injectable` in code, and removes markers", () => {
  assert.equal(safeText(`Ask @ann and @o/team. Add \`@Injectable\`.${marker}`), `Ask @${Z}ann and @${Z}o/team. Add \`@Injectable\`.`);
  assert.equal(safeText("a <!-- pr-agents-severity: {}"), "a");
  // The invisible character must not hide a marker from the removal.
  assert.ok(!safeText(`x <!-- pr-${Z}agents-state:v1 {} -->`).includes("pr-agents"));
  assert.equal(safeText("a </details> <!-- x --> b"), `a <${Z}/details> <${Z}!-- x --> b`);
});

test("safeText keeps normal code, and closes a code block that stays open", () => {
  const code = "Do this:\n```ts\n@Injectable()\nconst a = b && c < d;\n```\nand `a | b`.";
  assert.equal(safeText(code), code);
  assert.equal(safeText("```ts\n@x"), "```ts\n@x\n```");
  assert.equal(safeText("1. Do:\n   ~~~js {evil}\n   a\n     b\n   ~~~"), "1. Do:\n~~~js\na\n  b\n~~~");
});

test("a code block is never a suggestion, because GitHub shows a commit button for it", () => {
  assert.equal(safeText("```suggestion\na\n```\n~~~Suggestion:-0+1\nb\n~~~"), "```\na\n```\n~~~\nb\n~~~");
  assert.equal(safeText("- ~~~suggestion\n  a"), `- ~${Z}~~suggestion\n  a`);
});

// In each text GitHub ends the code earlier than it looks, so @ann would be outside the code. Checked with its Markdown API.
test("safeText does not take a text for code when GitHub does not", () => {
  const cases: [string, string][] = [
    ["a ` b\n` @ann `", "a ' b\n` @ann `"],
    ["\\` @ann `x`", `\\\` @${Z}ann \`x\``],
    ["a `` b ` @ann ``` c", `a '' b ' @${Z}ann ''' c`],
    ["[a](x \"`\") @ann \"`\")", `[a]${Z}(x "\`") @ann "\`")`],
    ["http://a.b/`x @ann `", `http://a.b/'x @${Z}ann '`],
    ["www.a.b/\u00a0`x @ann `", `www.a.b/\u00a0'x @${Z}ann '`],
    ["a|b\n-|-\n` | @ann | `", `a|${Z}b\n-|${Z}-\n\` | @ann | \``],
    ["h\n:-\n` @ann|`", `h\n:${Z}-\n\` @ann|\``],
    ["<a href=\"`\"> @ann `", `<${Z}a href="\`"> @ann \``],
    ["&#64;ann &commat;ann a && b", `&${Z}#64;ann &${Z}commat;ann a && b`],
  ];
  for (const [text, safe] of cases) assert.equal(safeText(text), safe);
});

test("the inline comment has the emoji, title, fix, collapsed reasoning and the marker", () => {
  const body = renderComment(sampleFinding(), "run-1");
  assert.equal(body, [
    "🔴 **`lastItems` returns one item too many**",
    "`items.length - n - 1` starts too early.",
    "**Suggested fix:** use `items.slice(items.length - n)`.",
    "<details>\n<summary>Why this was flagged</summary>",
    "Followed the call with n = 1.",
    "</details>",
    encodeFindingMarker({ id: "0123456789ab", severity: "important", category: "logic", run: "run-1" }),
  ].join("\n\n"));
  assert.match(renderComment(sampleFinding({ severity: "nit" }), "r"), /^🟡 /);
  assert.match(renderComment(sampleFinding({ severity: "pre_existing" }), "r"), /^🟣 /);
  assert.ok(!renderComment(sampleFinding({ fix: null }), "r").includes("Suggested fix"));
});

test("a fix that starts with a code block gets its own paragraph", () => {
  assert.ok(renderComment(sampleFinding({ fix: "```js\na()\n```" }), "r").includes("**Suggested fix:**\n\n```js\na()\n```\n\n<details>"));
});

test("hostile texts cannot close our block or replace our marker", () => {
  const bad = `x </details> ${marker}\n\`\`\`\nopen`;
  const body = renderComment(sampleFinding({ title: bad, explanation: bad, fix: bad, reasoning: bad }), "real");
  assert.equal(body.match(/<\/details>/g)!.length, 1);
  assert.equal(body.match(/<!--/g)!.length, 1);
  assert.equal(decodeFindingMarker(body)!.run, "real");
  assert.equal(body.match(/^```$/gm)!.length, 6);
  assert.match(body.split("\n")[0]!, /^🔴 \*\*[^*]+\*\*$/);
});

test("the review body is never empty and counts what was not posted", () => {
  assert.equal(renderReviewBody(sampleReview({ notPosted: { nit: 2, pre_existing: 1 } })), "The PR adds a cart.\n\nFound and not posted: 2 nits, 1 pre-existing.");
  assert.ok(renderReviewBody(sampleReview({ summary: marker })).length > 0);
});

test("the last line of the check is the severity line, and the state can be decoded", () => {
  const state = sampleState({ incomplete: 1 });
  const { text } = check({ open: [row(), row({ severity: "nit" })], state });
  assert.equal(text.split("\n").at(-1), '<!-- pr-agents-severity: {"important":1,"nit":1,"pre_existing":0} -->');
  assert.deepEqual(decodeState(text), state);
  assert.ok(text.startsWith("| Severity | Location | Issue |\n| --- | --- | --- |\n| 🔴 Important | src/cart.js:13 | T |\n| 🟡 Nit | "));
  assert.ok(!check({ severityLine: false }).text.includes("pr-agents-severity"));
  assert.ok(check().summary.length > 0);
});

test("a pipe or a new line in a title does not break the table", () => {
  const { text } = check({ open: [row({ title: `a | b\n| c \\| d \`x|y\` @ann </details>${marker}`, path: "a|b\n__c__.js" })] });
  const line = text.split("\n")[2]!;
  // GitHub splits at each pipe without a backslash.
  assert.equal(line.replace(/\\./g, "").split("|").length, 5);
  assert.ok(line.includes(`@${Z}ann`) && line.includes(`\\<${Z}/details>`) && line.includes("\\_\\_c\\_\\_"));
  assert.equal(text.split("\n")[3], "");
  // GitHub takes the backslash as a part of the URL, so it does not protect the "<".
  assert.ok(check({ open: [row({ title: "http://a.b/<b>" })] }).text.includes(`\\<${Z}b>`));
  assert.ok(!text.includes("forged"));
});

test("a long table is cut to fit in 60,000 characters, but the counts are complete", () => {
  const state = sampleState();
  const { text, summary } = check({ open: Array(900).fill(row({ title: "|".repeat(120) })), lines: ["last line"], state });
  assert.ok(text.length <= 60_000);
  assert.match(text, /\d+ more findings are not in this table\./);
  assert.ok(text.includes("last line"));
  assert.ok(text.endsWith('{"important":900,"nit":0,"pre_existing":0} -->'));
  assert.deepEqual(decodeState(text), state);
  assert.match(summary, /900 important/);
});

test("a state with long hostile texts is made smaller, with all IDs of it", () => {
  const finding = (n: number): CheckFinding => ({
    id: String(n).padStart(12, "0"), run: "r", severity: "nit", category: "api", path: "a.js", line: 1, title: "T", detail: "<".repeat(500), status: "open" });
  const state = sampleState({ findings: Array.from({ length: 30 }, (_, n) => finding(n)) });
  const { text } = check({ state, open: Array(100).fill(row()) });
  assert.ok(text.length <= 60_000);
  assert.equal((decodeState(text) as typeof state).findings.length, 30);
});

test("titles: '1 important, 1 nit' and 'Found no issues'", () => {
  assert.equal(countTitle([row(), row({ severity: "nit" })]), "1 important, 1 nit");
  assert.equal(countTitle([row({ severity: "pre_existing" }), row({ severity: "nit" }), row({ severity: "nit" })]), "2 nits, 1 pre-existing");
  assert.equal(countTitle([]), "Found no issues");
});
