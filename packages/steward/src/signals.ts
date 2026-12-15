import type { FailingCheck } from "../../core/src/checks.ts";
import { type AttemptRow, AUTHOR, type SignalRow } from "../../core/src/steward.ts";

export interface PrCommit { sha: string; message: string; authorEmail: string; date: string }
/** `patch` is the text of GitHub: hunks without a file header. */
export interface FilePatch { path: string; patch: string }

type OurCommit = AttemptRow & { commit_sha: string };
/** The attempts whose commit is on the branch. */
export const ourCommits = (rows: AttemptRow[]): OurCommit[] =>
  rows.filter((r): r is OurCommit => r.result === "pushed" && r.commit_sha !== null);

const signal = (r: OurCommit, kind: SignalRow["kind"], at: string): SignalRow => ({ repo: r.repo, pr: r.pr, commit_sha: r.commit_sha, kind, at });

export function findReverts(commits: PrCommit[], ours: AttemptRow[]): SignalRow[] {
  const bySha = new Map(ourCommits(ours).map((r) => [r.commit_sha, r]));
  const found = new Map<string, SignalRow>();
  for (const c of commits) {
    if (c.authorEmail === AUTHOR.email) continue;
    for (const [, sha] of c.message.matchAll(/This reverts commit ([0-9a-f]{40})/g)) {
      const row = bySha.get(sha!);
      if (row && !found.has(sha!)) found.set(sha!, signal(row, "reverted", c.date));
    }
  }
  return [...found.values()];
}

export function findStillFailing(failing: FailingCheck[], ours: AttemptRow[], headSha: string, now: Date): SignalRow[] {
  const pushed = ourCommits(ours);
  // 1 push can have several fixes, and the checks run on the last commit only.
  const run = pushed.find((r) => r.commit_sha === headSha)?.run_id;
  return pushed
    .filter((r) => r.run_id === run && failing.some((f) => f.key === r.key))
    .map((r) => signal(r, "still_failing", now.toISOString()));
}

/** The changed lines with this sign. A line without a letter or a digit, for example "}", proves nothing. */
const changedLines = (patch: string, sign: "+" | "-"): string[] =>
  patch.split("\n").filter((l) => l.startsWith(sign) && /[\p{L}\p{N}]/u.test(l)).map((l) => l.slice(1));

export function findRewritten(removed: FilePatch[], ours: { row: AttemptRow; added: FilePatch[] }[], now: Date): SignalRow[] {
  const gone = new Map(removed.map((f) => [f.path, new Set(changedLines(f.patch, "-"))]));
  return ours
    .filter(({ added }) => added.some((f) => changedLines(f.patch, "+").some((l) => gone.get(f.path)?.has(l))))
    .flatMap(({ row }) => ourCommits([row]).map((r) => signal(r, "rewritten", now.toISOString())));
}

/**
 * True if a hunk of the patches covers this line of the path. A hunk has up to 3 lines of context, so a line next to the change counts too.
 * shortcut: the line numbers are those of the commit, so a later change above them moves the lines; read the blame of the head for an exact match.
 */
export const onLines = (patches: FilePatch[], path: string, line: number): boolean =>
  patches.some((f) => f.path === path && [...f.patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
    .some(([, start, count = "1"]) => line >= Number(start) && line < Number(start) + Number(count)));
