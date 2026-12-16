import { createHash } from "node:crypto";

const HUNK = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm;

/** The diff without line numbers, so a rebase with no other change keeps it. A file without a patch uses its blob. */
export function fingerprint(files: { path: string; previous: string | null; status: string; patch: string | null; sha: string }[]): string {
  const hash = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${f.path}\0${f.previous ?? ""}\0${f.status}\0${f.patch === null ? `blob ${f.sha}` : f.patch.replace(HUNK, "@@")}\0`);
  }
  return hash.digest("hex");
}
