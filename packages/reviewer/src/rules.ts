import { createHash } from "node:crypto";
import type { ReviewInput } from "../../core/src/findings.ts";
import type { GitHub } from "../../core/src/github.ts";

const MAX_BYTES = 100 * 1024;
const RULE_FILES = ["CLAUDE.md", "AGENTS.md", "REVIEW.md"];
const SKIPPED_FOLDERS = new Set(["test", "tests", "__tests__", "example", "examples", "generated", "vendor", "node_modules"]);

/** Root files first, then by depth. Only the root and the parent folders of changed files count. */
export function rulePaths(changed: string[], existing: string[], files = RULE_FILES): string[] {
  const folders = new Set([""]);
  for (const file of changed) {
    const parts = file.split("/").slice(0, -1);
    parts.forEach((_, i) => folders.add(parts.slice(0, i + 1).join("/")));
  }
  const depth = (p: string) => p.split("/").length;
  return existing
    .filter((p) => {
      const parts = p.split("/");
      const name = parts.pop()!;
      return files.includes(name) && folders.has(parts.join("/"))
        && !(name === "REVIEW.md" && parts.some((f) => SKIPPED_FOLDERS.has(f)));
    })
    .sort((a, b) => depth(a) - depth(b));
}

export async function readRules(
  gh: Pick<GitHub, "changedPaths" | "defaultBranchPaths" | "defaultBranchFile">, pr: number, files = RULE_FILES,
): Promise<Pick<ReviewInput, "rules" | "rulesLeftOut" | "reviewMdHash">> {
  const paths = rulePaths(await gh.changedPaths(pr), await gh.defaultBranchPaths(), files);
  const rules: ReviewInput["rules"] = [];
  const rulesLeftOut: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const text = await gh.defaultBranchFile(path);
    if (text === null) continue;
    const size = Buffer.byteLength(text);
    if (bytes + size > MAX_BYTES) rulesLeftOut.push(path);
    else {
      bytes += size;
      rules.push({ path, text });
    }
  }
  const reviewMds = rules.filter((r) => r.path.split("/").pop() === "REVIEW.md");
  const hash = createHash("sha256");
  for (const r of reviewMds) hash.update(`${r.path}\0${r.text}\0`);
  return { rules, rulesLeftOut, reviewMdHash: reviewMds.length ? hash.digest("hex") : null };
}

/** The list items under a heading that contains "Always check", up to the next heading. */
export function alwaysChecks(reviewMd: string): string[] {
  const items: string[] = [];
  let inside = false;
  for (const line of reviewMd.split("\n")) {
    if (/^#{1,6}\s/.test(line)) inside = /always check/i.test(line);
    else if (inside) {
      const item = /^\s*[-*]\s+(.+)/.exec(line);
      if (item) items.push(item[1]!.trim());
    }
  }
  return items;
}
