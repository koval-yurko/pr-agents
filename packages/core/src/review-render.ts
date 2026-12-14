import { encodeFindingMarker, type NewFinding, type ReviewResult, type ReviewState, type Severity } from "./findings.ts";
import { encodeState, stripMarkers } from "./state.ts";

const MAX_TEXT = 60_000;
/** Leaves space for the notes and for a part of the table. */
const MAX_STATE = 30_000;
/** Invisible. After a special character, it stops GitHub from giving this character a meaning. */
const BREAK = "\u200b";

const LABELS: Record<Severity, { emoji: string; name: string }> = {
  important: { emoji: "🔴", name: "Important" },
  nit: { emoji: "🟡", name: "Nit" },
  pre_existing: { emoji: "🟣", name: "Pre-existing" },
};
/** Important first. */
export const SEVERITIES = Object.keys(LABELS) as Severity[];

export interface Row { severity: Severity; path: string; line: number; title: string }

// The invisible character goes first: it could hide a marker from stripMarkers.
const clean = (text: string): string => stripMarkers(
  text.toWellFormed().replaceAll(BREAK, "").replace(/\r\n?/g, "\n").replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""),
).trim();
const oneLine = (text: string): string => clean(text).replace(/\s+/g, " ");

/** Text outside code: no mention, HTML, entity, link with a title, table, formula or code block inside a list. */
const quiet = (text: string): string =>
  text.replace(/[@<|\]$]|&(?=#|[a-z][a-z0-9]*;)|:(?=-)|-(?=:)|~(?=~~)/gi, (c) => c + BREAK);

/** The end of the code span that opens before `from`, or -1. */
function spanEnd(line: string, from: number, ticks: number): number {
  for (const m of line.slice(from).matchAll(/`+/g)) if (m[0].length === ticks) return from + m.index + ticks;
  return -1;
}

/** Code spans stay as they are. A backtick without a partner in the line could open code further down, so it becomes a quote mark. */
function safeLine(line: string): string {
  const token = /\\[!-/:-@[-`{-~]|`+/g;
  let out = "";
  let at = 0;
  for (let m = token.exec(line); m; m = token.exec(line)) {
    out += quiet(line.slice(at, m.index));
    at = token.lastIndex;
    if (m[0][0] === "\\") {
      out += quiet(m[0]);
      continue;
    }
    // GitHub takes a backtick in a bare URL as a part of the URL.
    const inUrl = /(:\/|www\.|mailto:|xmpp:)[^ \t]*$/i.test(line.slice(0, m.index));
    const end = inUrl ? -1 : spanEnd(line, at, m[0].length);
    if (end < 0) out += "'".repeat(m[0].length);
    else {
      out += line.slice(m.index, end);
      at = token.lastIndex = end;
    }
  }
  return out + quiet(line.slice(at));
}

/**
 * Markdown of a model that cannot notify a person, write HTML or a marker, or change our own text around it.
 * Code stays as it is, but only code that GitHub also reads as code: each fence is written again at the start of its line.
 */
export function safeText(text: string): string {
  const out: string[] = [];
  let fence: { mark: string; indent: RegExp } | null = null;
  for (const line of clean(text).split("\n")) {
    if (fence) {
      const t = line.trim();
      const closes = t.length >= fence.mark.length && t === fence.mark[0]!.repeat(t.length);
      out.push(closes ? fence.mark : line.replace(fence.indent, ""));
      if (closes) fence = null;
      continue;
    }
    const open = /^(\s*)(`{3,}(?=[^`]*$)|~{3,})\s*([\w+#-]*)/.exec(line);
    if (open) {
      fence = { mark: open[2]!, indent: new RegExp(`^\\s{0,${open[1]!.length}}`) };
      // GitHub shows a commit button for a suggestion.
      out.push(fence.mark + open[3]!.replace(/^suggestion.*/i, ""));
    } else out.push(safeLine(line));
  }
  if (fence) out.push(fence.mark);
  return out.join("\n");
}

/** 1 line without any formatting, for a table cell or a list item. A bare URL can take the backslash, so some characters need both. */
export const plainText = (text: string): string =>
  oneLine(text).replace(/[\\`*_~[\]<|&]/g, "\\$&").replace(/[@$<&\]]/g, `$&${BREAK}`);

export const titleOf = (title: string): string => oneLine(title) || "Finding without a title";

// collect reads the title back from the bold text, so it has no other asterisk.
// After a backslash at the end, the closing asterisks would be normal text.
const boldTitle = (title: string): string => `**${safeLine(titleOf(title)).replaceAll("*", "∗").replace(/\\$/, `\\${BREAK}`)}**`;

export function renderComment(f: NewFinding, runId: string): string {
  const fix = safeText(f.fix ?? "");
  const reasoning = safeText(f.reasoning);
  return [
    `${LABELS[f.severity].emoji} ${boldTitle(f.title)}`,
    safeText(f.explanation),
    fix && `**Suggested fix:**${fix.includes("\n") ? "\n\n" : " "}${fix}`,
    reasoning && `<details>\n<summary>Why this was flagged</summary>\n\n${reasoning}\n\n</details>`,
    encodeFindingMarker({ id: f.id, severity: f.severity, category: f.category, run: runId }),
  ].filter(Boolean).join("\n\n");
}

/** For example "1 important, 2 nits". Empty when all counts are 0. */
export function countText(counts: Partial<Record<Severity, number>>): string {
  const name = (s: Severity, n: number) => (s === "nit" && n > 1 ? "nits" : s.replace("_", "-"));
  return SEVERITIES.flatMap((s) => (counts[s] ? [`${counts[s]} ${name(s, counts[s])}`] : [])).join(", ");
}

function count(rows: Row[]): Record<Severity, number> {
  const counts = { important: 0, nit: 0, pre_existing: 0 };
  for (const r of rows) counts[r.severity]++;
  return counts;
}

export const countTitle = (open: Row[]): string => countText(count(open)) || "Found no issues";

/** GitHub refuses a review without a body. */
export function renderReviewBody(r: Extract<ReviewResult, { kind: "review" }>): string {
  const notPosted = countText(r.notPosted);
  return [safeText(r.summary) || "The review found new issues.", notPosted && `Found and not posted: ${notPosted}.`].filter(Boolean).join("\n\n");
}

function fits(state: ReviewState): boolean {
  try {
    return encodeState(state).length <= MAX_STATE;
  } catch {
    return false;
  }
}

/** A state that is too large loses the long texts first, and then the last findings. */
function stateMarker(state: ReviewState): string {
  let small = state;
  for (const max of [200, 0]) {
    if (!fits(small)) small = { ...small, findings: small.findings.map((f) => ({ ...f, detail: f.detail.slice(0, max) })) };
  }
  while (small.findings.length && !fits(small)) small = { ...small, findings: small.findings.slice(0, -1) };
  return encodeState(small);
}

/** `lines` are Markdown: the caller makes the texts of a model safe. */
export function renderCheck(c: { title: string; open: Row[]; lines: string[]; state: ReviewState | null; severityLine: boolean }): { title: string; summary: string; text: string } {
  const counts = count(c.open);
  const end = [
    ...c.lines,
    [c.state && stateMarker(c.state), c.severityLine && `<!-- pr-agents-severity: ${JSON.stringify(counts)} -->`].filter(Boolean).join("\n"),
  ].filter(Boolean).join("\n\n");

  const rows = [...c.open].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)).map((r) =>
    `| ${LABELS[r.severity].emoji} ${LABELS[r.severity].name} | ${plainText(`${r.path}:${r.line}`)} | ${plainText(titleOf(r.title.replaceAll("`", "")))} |`);
  const table = ["| Severity | Location | Issue |", "| --- | --- | --- |"];
  // 200: the head of the table and the line about the rows that were cut.
  let space = MAX_TEXT - end.length - 200;
  let shown = 0;
  while (shown < rows.length && (space -= rows[shown]!.length + 1) >= 0) table.push(rows[shown++]!);
  const cut = rows.length - shown;

  return {
    title: c.title,
    summary: rows.length ? `Open findings: ${countText(counts)}.` : "There are no open findings.",
    text: [rows.length ? table.join("\n") : "", cut ? `${cut} more findings are not in this table.` : "", end].filter(Boolean).join("\n\n"),
  };
}
