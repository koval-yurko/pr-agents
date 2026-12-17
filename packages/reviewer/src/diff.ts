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

// The PR picks file names, contents and .gitattributes, so every git call has no shell, no external program,
// literal paths and no attributes (the empty tree is the source of attributes).
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const git = (dir: string, args: string[]): string =>
  execFileSync("git", [`--attr-source=${EMPTY_TREE}`, "--literal-pathspecs", "-c", "core.quotepath=false", ...args], {
    cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none"];
const ok = (dir: string, args: string[]): boolean => {
  try { git(dir, args); return true; } catch { return false; }
};

export const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Walks the rows of a hunk by the counts of its header, so a text line like `+++ b/x` is never taken for a header. */
function hunkRows(rows: string[], i: number, m: RegExpExecArray, each: (row: string) => void): number {
  let old = m[1] === undefined ? 1 : Number(m[1]);
  let left = m[3] === undefined ? 1 : Number(m[3]);
  for (; (old > 0 || left > 0) && i < rows.length; i++) {
    each(rows[i]);
    const c = rows[i][0];
    if (c === "+") left--;
    else if (c === "-") old--;
    else if (c !== "\\") { left--; old--; }
  }
  return i;
}

function parseHunks(patch: string) {
  const rows = patch.split("\n");
  const lines = new Set<number>();
  const added = new Set<number>();
  const deleted = new Set<number>(); // the lines before and after each deleted line
  const marks = new Set<number>(); // the lines around a hunk that only deletes
  for (let i = 0; i < rows.length;) {
    const m = HUNK.exec(rows[i++]);
    if (!m) continue;
    let n = Number(m[2]);
    if (m[3] === "0") { marks.add(n); marks.add(n + 1); }
    i = hunkRows(rows, i, m, (row) => {
      if (row[0] === "+") { added.add(n); lines.add(n++); }
      else if (row[0] === "-") { deleted.add(n - 1); deleted.add(n); }
      else if (row[0] !== "\\") lines.add(n++);
    });
  }
  return { lines, added, deleted, marks };
}

/** Splits a diff of many files into 1 text per file section, in order. */
function sections(patch: string): string[] {
  const rows = patch.split("\n");
  const out: string[][] = [];
  for (let i = 0; i < rows.length;) {
    const row = rows[i++];
    if (row === "") continue; // headers are never empty
    if (row.startsWith("diff --git ") || !out.length) out.push([]);
    const cur = out[out.length - 1];
    cur.push(row);
    const m = HUNK.exec(row);
    if (m) i = hunkRows(rows, i, m, (r) => cur.push(r));
  }
  return out.map((r) => r.join("\n") + "\n");
}

/** The sections of 1 diff for each changed path. A type change has 2 sections for 1 path. */
function byFile(dir: string, flags: string[], from: string, to: string, paths: string[] = []): { path: string; patch: string }[] {
  const tail = paths.length ? ["--", ...paths] : [];
  // -z gives "status NUL path NUL", and "R100 NUL old NUL new NUL" for a rename.
  const parts = git(dir, [...diffArgs, ...flags, "-z", "--name-status", from, to, ...tail]).split("\0");
  const secs = sections(git(dir, [...diffArgs, ...flags, from, to, ...tail]));
  const out: { path: string; patch: string }[] = [];
  let used = 0;
  for (let i = 0; i + 1 < parts.length;) {
    const status = parts[i];
    const count = /^[RC]/.test(status) ? 2 : 1;
    const path = parts[i + count];
    i += 1 + count;
    const take = status === "T" ? 2 : 1;
    out.push({ path, patch: secs.slice(used, used + take).join("") });
    used += take;
  }
  if (used !== secs.length) throw new Error("the list of changed files does not match the diff");
  return out;
}

export function changesSince(dir: string, fromSha: string, headSha: string, path: string): string {
  if (!ok(dir, ["cat-file", "-e", `${fromSha}^{commit}`])) return "";
  // A path also matches a folder of the same name, so keep only the exact path.
  return byFile(dir, ["-U0", "--no-renames"], fromSha, headSha, [path]).filter((f) => f.path === path).map((f) => f.patch).join("");
}

export function lineText(dir: string, headSha: string, path: string, line: number): string | null {
  let content: string;
  try { content = git(dir, ["cat-file", "blob", `${headSha}:${path}`]); } catch { return null; }
  const rows = content.replace(/\n$/, "").split("\n");
  return line >= 1 && line <= rows.length && content !== "" ? rows[line - 1] : null;
}

export function readDiff(dir: string, pr: { headSha: string; baseSha: string; baseRef: string }, state: ReviewState | null, contextLines = 3): PrDiff {
  const remote = `refs/remotes/origin/${pr.baseRef}`;
  const base = ok(dir, ["rev-parse", "--verify", "--quiet", `${remote}^{commit}`]) ? remote : pr.baseSha;
  let start = git(dir, ["merge-base", base, pr.headSha]).trim();
  // The PR merged while the review ran: the base branch has the head, so use the base commit from before the review.
  if (start === pr.headSha && ok(dir, ["cat-file", "-e", `${pr.baseSha}^{commit}`])) start = git(dir, ["merge-base", pr.baseSha, pr.headSha]).trim();

  // The index line only changes with the blob IDs: drop it for text, where the hunks say what changed.
  // A binary file has no hunk, so its full blob IDs stay.
  const fingerprint = createHash("sha256").update(
    sections(git(dir, [...diffArgs, "-U0", "--no-renames", "--full-index", start, pr.headSha])).map((sec) => {
      const rows = sec.split("\n");
      const text = rows.some((r) => HUNK.test(r));
      return rows.filter((r) => !r.startsWith("@@") && !(text && r.startsWith("index "))).join("\n");
    }).join(""),
  ).digest("hex");

  const reviewed = state?.reviewed;
  const incremental = !!reviewed && reviewed.baseRef === pr.baseRef
    && ok(dir, ["merge-base", "--is-ancestor", reviewed.sha, pr.headSha]);

  // 1 diff of the whole range for all files, not 1 git call for each file.
  const since = new Map<string, string>();
  if (incremental) for (const f of byFile(dir, ["-U0", "--no-renames"], reviewed!.sha, pr.headSha)) since.set(f.path, f.patch);
  const files = byFile(dir, [`-U${contextLines}`, "-M"], start, pr.headSha).map(({ path, patch }): DiffFile => {
    const { lines, added, deleted } = parseHunks(patch);
    let changed: Set<number> | null = null;
    if (incremental) {
      const now = parseHunks(since.get(path) ?? "");
      changed = new Set([...added].filter((n) => now.added.has(n) || now.marks.has(n)));
      // A deletion of base code counts only when the PR diff has it too: a merge of the base branch does not.
      for (const n of now.marks) if (deleted.has(n) && lines.has(n)) changed.add(n);
    }
    return { path, patch, binary: lines.size === 0 && /^Binary files /m.test(patch), lines, changed };
  });
  return { files, fingerprint, mode: incremental ? "incremental" : "full" };
}
