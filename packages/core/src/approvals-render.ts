import type { Outcome } from "../../approvals/src/evaluate.ts";
import { type Cond, type PolicyFile, type Verdict } from "../../approvals/src/policy.ts";
import type { ApprovalsState } from "./approvals.ts";
import { plainText } from "./review-render.ts";
import { encodeState, stripMarkers } from "./state.ts";

/** GitHub rejects a check text or a comment above 65,535 characters. */
const MAX = 65_000;
/** The summary shows the first lines; the text has all that fit. */
const SUMMARY_LINES = 10;

/** Written by prepare, and by publish when the marker appeared during the run. GitHub does not accept action_required as passed. */
export const OPT_OUT_CHECK = {
  title: "Turned off by the PR description",
  summary: "The PR description holds `<!-- pr-agents-disable: approvals -->`. Remove it to turn Approvals on.",
  conclusion: "action_required",
} as const;

/** A check title is not Markdown, so only markers and line breaks go. */
export const titleText = (title: string) => stripMarkers(title).replace(/\s+/g, " ").trim();

/** Bullets of plain text, as many as fit in `space` characters, then 1 line that names the rest. */
function bullets(lines: string[], space: number): string[] {
  const out: string[] = [];
  for (const line of lines.map((l) => `- ${plainText(l)}`)) {
    if ((space -= line.length + 1) < 100) break;
    out.push(line);
  }
  if (out.length < lines.length) out.push(`- and ${lines.length - out.length} more`);
  return out;
}

/** The classifier part of the texts: a line for each classifier read, and the notes (refused tool requests, budget warnings, the cap note). */
export interface ClassifierNotes {
  lines: string[];
  notes: string[];
  /** the open findings and the refused thread resolves; the model text in them is untrusted */
  findings?: string[];
}

function parts(o: Outcome, headPolicyErrors: string[] | null, lines: string[], c?: ClassifierNotes): string[] {
  return [
    ...(lines.length ? ["", ...lines] : []),
    ...(o.rules.length ? ["", "**Rules that decided:**", ...bullets(o.rules, 10_000)] : []),
    ...(c?.lines.length ? ["", "**Classifiers:**", ...bullets(c.lines, 5_000)] : []),
    ...(c?.findings?.length ? ["", "**Findings:**", ...bullets(c.findings, 10_000)] : []),
    ...(o.advisory.length ? ["", "### Advisory classifiers (not counted toward this verdict)", "", ...bullets(o.advisory, 5_000)] : []),
    ...(c?.notes.length ? ["", "**Notes:**", ...bullets(c.notes, 5_000)] : []),
    ...(headPolicyErrors ? ["", "### Policy files in this change", "",
      ...(headPolicyErrors.length ? ["This version cannot be used. The version of the default branch decides.", "", ...bullets(headPolicyErrors, 10_000)]
        : ["This version is valid. It decides after the merge."])] : []),
  ];
}

export function renderCheck(o: Outcome, headPolicyErrors: string[] | null, state: ApprovalsState, c?: ClassifierNotes): { title: string; summary: string; text: string } {
  const marker = encodeState(state);
  const shown = bullets(o.lines.slice(0, SUMMARY_LINES), 20_000);
  if (o.lines.length > SUMMARY_LINES) shown.push(`- and ${o.lines.length - SUMMARY_LINES} more in the details`);
  const lines = bullets(o.lines, MAX - marker.length - 2);
  return {
    title: titleText(o.title),
    summary: parts(o, headPolicyErrors, shown, c).join("\n").trim() || titleText(o.title),
    text: [...lines, "", marker].join("\n").trimStart(),
  };
}

/** The 1 comment of the PR. Created only when the check does not pass, then edited on each run. */
export function renderComment(o: Outcome, headPolicyErrors: string[] | null, c?: ClassifierNotes): string {
  // 40,000: the title, the rules, the policy errors and the classifier parts.
  return ["## PR Agents Approvals", "", `**${plainText(o.title)}**`, ...parts(o, headPolicyErrors, bullets(o.lines, MAX - 40_000), c)].join("\n");
}

const seats = (v: Verdict) => (v.seats ?? []).reduce((n, s) => n + s.count, 0);
const onMissing = (c: Cond): boolean => typeof c === "object" && ("join" in c ? c.items.some(onMissing) : !!c.call && (c.value === "error" || c.value === "incomplete"));

/** A warning for each override on `= error` or `= incomplete` that asks for less than its rule: fewer seats, or no longer blocks. */
export function overrideWarnings(policies: PolicyFile[]): string[] {
  const out = policies.flatMap((pf) => pf.policy.rules.flatMap((r) => r.override
    .filter((o) => {
      const v = { ...r.verdict, ...o.verdict };
      return onMissing(o.if) && (seats(v) < seats(r.verdict) || (r.verdict.bot === "blocks" && v.bot !== "blocks"));
    })
    .map(() => `The rule '${r.purpose}' has an override on = error or = incomplete that asks for less than the rule's own verdict`)));
  return [...new Set(out)];
}
