import { existsSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * Removes from the PR checkout what OpenCode would trust: AGENTS.md files, which it loads as instructions
 * (no setting turns that off), and links to the outside, which its read tools follow.
 * `classifier` also removes every `.pr-agents/` folder and CLAUDE.md: a classifier with the tool `code` must not read them,
 * and OpenCode checks grep and glob only against the folder searched.
 * shortcut: git sees these files as deleted; an agent that commits from this checkout must leave them out.
 */
export function cleanCheckout(directory: string, o: { classifier?: boolean } = {}): void {
  const root = realpathSync(directory);
  const inside = (path: string) => existsSync(path) && (realpathSync(path) + sep).startsWith(root + sep);
  const clean = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (path === join(root, ".git")) continue;
      if (o.classifier && entry.name === ".pr-agents") rmSync(path, { recursive: true, force: true });
      else if (entry.isDirectory()) clean(path);
      else if (entry.name === "AGENTS.md" || (o.classifier && entry.name === "CLAUDE.md") || (entry.isSymbolicLink() && !inside(path))) unlinkSync(path);
    }
  };
  clean(root);
}
