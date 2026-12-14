import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { ReviewState } from "../../core/src/findings.ts";

export interface DiffFile {
  path: string;
  patch: string;
  binary: boolean;
  /** Lines of the new file inside a hunk: GitHub accepts a comment there. */
  lines: Set<number>;
  /** Lines that changed since the last review. null in a full review. */
  changed: Set<number> | null;
}
export interface PrDiff { files: DiffFile[]; fingerprint: string; mode: "full" | "incremental" }

// The PR picks file names and contents, so every git call has no shell, `--` before paths and no external programs.
const git = (dir: string, args: string[]): string =>
  execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
const ok = (dir: string, args: string[]): boolean => {
  try { git(dir, args); return true; } catch { return false; }
};

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Reads the hunks by their line counts, so a text line like `+++ b/x` is never taken for a header. */
function parseHunks(patch: string) {
  const rows = patch.split("\n");
  const lines = new Set<number>();
  const added = new Set<number>();
  const marks = new Set<number>(); // the lines around a hunk that only deletes
  for (let i = 0; i < rows.length;) {
    const m = HUNK.exec(rows[i++]);
    if (!m) continue;
    let old = m[1] === undefined ? 1 : Number(m[1]);
    let left = m[3] === undefined ? 1 : Number(m[3]);
    let n = Number(m[2]);
    if (left === 0) { marks.add(n); marks.add(n + 1); }
    for (; (old > 0 || left > 0) && i < rows.length; i++) {
      const c = rows[i][0];
      if (c === "+") { added.add(n); lines.add(n++); left--; }
      else if (c === "-") old--;
      else if (c === " ") { lines.add(n++); left--; old--; }
    }
  }
  return { lines, added, marks };
}

export function changesSince(dir: string, fromSha: string, headSha: string, path: string): string {
  if (!ok(dir, ["cat-file", "-e", `${fromSha}^{commit}`])) return "";
  return git(dir, [...diffArgs, "-U0", "--no-renames", fromSha, headSha, "--", path]);
}

export function lineText(dir: string, headSha: string, path: string, line: number): string | null {
  let content: string;
  try { content = git(dir, ["show", `${headSha}:${path}`]); } catch { return null; }
  const rows = content.replace(/\n$/, "").split("\n");
  return line >= 1 && line <= rows.length && content !== "" ? rows[line - 1] : null;
}

export function readDiff(dir: string, pr: { headSha: string; baseSha: string; baseRef: string }, state: ReviewState | null): PrDiff {
  const remote = `refs/remotes/origin/${pr.baseRef}`;
  const base = ok(dir, ["rev-parse", "--verify", "--quiet", `${remote}^{commit}`]) ? remote : pr.baseSha;
  const start = git(dir, ["merge-base", base, pr.headSha]).trim();

  const fingerprint = createHash("sha256").update(
    git(dir, [...diffArgs, "-U0", "--no-renames", start, pr.headSha])
      .split("\n").filter((l) => !l.startsWith("index ") && !l.startsWith("@@")).join("\n"),
  ).digest("hex");

  const reviewed = state?.reviewed;
  const incremental = !!reviewed && reviewed.baseRef === pr.baseRef
    && ok(dir, ["merge-base", "--is-ancestor", reviewed.sha, pr.headSha]);

  // -z gives "status NUL path NUL", and "R100 NUL old NUL new NUL" for a rename.
  const parts = git(dir, [...diffArgs, "-z", "--name-status", "-M", start, pr.headSha]).split("\0");
  const files: DiffFile[] = [];
  for (let i = 0; i + 1 < parts.length;) {
    const paths = /^[RC]/.test(parts[i]) ? [parts[i + 1], parts[i + 2]] : [parts[i + 1]];
    i += 1 + paths.length;
    const path = paths[paths.length - 1];
    const patch = git(dir, [...diffArgs, "-U3", "-M", start, pr.headSha, "--", ...paths]);
    const { lines, added } = parseHunks(patch);
    let changed: Set<number> | null = null;
    if (incremental) {
      const since = parseHunks(changesSince(dir, reviewed!.sha, pr.headSha, path));
      changed = new Set([...added].filter((n) => since.added.has(n) || since.marks.has(n)));
    }
    files.push({ path, patch, binary: lines.size === 0 && /^Binary files /m.test(patch), lines, changed });
  }
  return { files, fingerprint, mode: incremental ? "incremental" : "full" };
}
