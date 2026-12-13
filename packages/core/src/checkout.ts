import { existsSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * Removes from the PR checkout what OpenCode would trust: AGENTS.md files, which it loads as instructions
 * (no setting turns that off), and links to the outside, which its read tools follow.
 * shortcut: git sees these files as deleted; an agent that commits from this checkout must leave them out.
 */
export function cleanCheckout(directory: string): void {
  const root = realpathSync(directory);
  const inside = (path: string) => existsSync(path) && (realpathSync(path) + sep).startsWith(root + sep);
  const clean = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (path === join(root, ".git")) continue;
      if (entry.isDirectory()) clean(path);
      else if (entry.name === "AGENTS.md" || (entry.isSymbolicLink() && !inside(path))) unlinkSync(path);
    }
  };
  clean(root);
}
