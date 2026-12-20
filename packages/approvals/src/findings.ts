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
