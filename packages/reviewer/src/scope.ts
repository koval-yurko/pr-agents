import type { DiffFile } from "./diff.ts";

const LOCK = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum)$|\.lock$/;
const GENERATED = /\.min\.[^/]+$|\.map$|\.snap$/;
const SKIPPED_FOLDERS = new Set(["dist", "build", "vendor", "node_modules", "generated"]);

/** The limit of a path in the result. */
const MAX_PATH = 1000;

const ignored = (f: DiffFile) =>
  f.binary || LOCK.test(f.path) || GENERATED.test(f.path) || f.path.split("/").slice(0, -1).some((d) => SKIPPED_FOLDERS.has(d));

/** Takes the smallest files first, so one large file does not hide many small ones. */
export function selectFiles(files: DiffFile[], maxBytes = 200 * 1024): { files: DiffFile[]; leftOut: string[]; ignored: number } {
  const kept = files.filter((f) => !ignored(f)).map((f) => ({ f, size: Buffer.byteLength(f.patch) })).sort((a, b) => a.size - b.size);
  const selected: DiffFile[] = [];
  const leftOut: string[] = [];
  let total = 0;
  for (const { f, size } of kept) {
    if (total + size <= maxBytes && f.path.length <= MAX_PATH) { total += size; selected.push(f); } else leftOut.push(f.path);
  }
  return { files: selected, leftOut, ignored: files.length - kept.length };
}
