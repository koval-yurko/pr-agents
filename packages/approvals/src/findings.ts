import { createHash } from "node:crypto";

export const SEVERITIES = ["none", "minimal", "low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Finding {
  id: string;
  severity: Exclude<Severity, "none">;
  file: string | null;
  line: number | null;
  title: string;
  /** kept only for a finding without a thread */
  text: string | null;
  open: boolean;
  /** "classifier", "reviewer" or a login */
  closedBy: string | null;
  threadId: string | null;
  /** login of whoever resolved the thread, read in this run (bots as `bot:<name>`) */
  resolvedBy: string | null;
}

/** `f-` and the first 8 hex of the sha256 of `<classifier>\0<file or empty>\0<title>`. */
export const findingId = (classifier: string, file: string | null, title: string): string =>
  `f-${createHash("sha256").update(`${classifier}\0${file ?? ""}\0${title}`).digest("hex").slice(0, 8)}`;

/** The highest severity of the open findings; `none` when there is none. */
export const worst = (findings: Finding[]): Severity =>
  findings.filter((f) => f.open).reduce<Severity>((w, f) => (SEVERITIES.indexOf(f.severity) > SEVERITIES.indexOf(w) ? f.severity : w), "none");

/** threadId of a finding whose thread got a 422 or was lost: no thread is opened for it again */
export const NO_THREAD = "none";
/** true when a thread exists, also a new one that collect has not read yet */
export const hasThread = (f: Finding): boolean => f.threadId !== null && f.threadId !== NO_THREAD;

/** What publish keeps of 1 answer: its findings and the IDs it closes. */
export interface Asked {
  findings?: { title: string; text: string; severity: Finding["severity"]; file?: string; line?: number }[];
  close?: string[];
}

/**
 * Applies 1 answer of classifier `c`, in publish and in the agent job alike, so both read the same findings.
 * A new finding gets its ID; one that is there takes the new severity, line and text, and opens again when its classifier had closed it.
 * A person close (in `closes`) stays. `close` closes only open IDs of this classifier.
 */
export function mergeAnswer(findings: Record<string, Finding[]>, c: string, asked: Asked, closes: Record<string, string>): void {
  const list = findings[c] ?? [];
  for (const a of asked.findings ?? []) {
    const id = findingId(c, a.file ?? null, a.title);
    const report = { severity: a.severity, line: a.line ?? null, text: a.text };
    const f = list.find((x) => x.id === id);
    const personal = Object.hasOwn(closes, id);
    if (!f) (findings[c] = list).push({ id, file: a.file ?? null, title: a.title, ...report, open: !personal, closedBy: closes[id] ?? null, threadId: null, resolvedBy: null });
    else if (f.open) Object.assign(f, report);
    // a resolved thread stays hidden on GitHub, so the finding gets a new one
    else if (f.closedBy === "classifier" && !personal) Object.assign(f, report, { open: true, closedBy: null, threadId: hasThread(f) && !f.resolvedBy ? f.threadId : null });
  }
  for (const id of asked.close ?? []) {
    const f = list.find((x) => x.id === id && x.open);
    if (f) Object.assign(f, { open: false, closedBy: "classifier" });
  }
}
