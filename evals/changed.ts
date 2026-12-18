// The path check of eval.yml: does a change touch a prompt, model or orchestrator path of an agent?
// git diff --name-only ... | EVAL_PATHS="<1 pattern for each line>" node evals/changed.ts prints true or false.
import { readFileSync } from "node:fs";
import { matchPaths } from "../packages/approvals/src/glob.ts";

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

export function gatePathsChanged(changed: string[], patterns: string[]): boolean {
  return changed.some((path) => matchPaths(path, patterns));
}

if (import.meta.main) {
  const patterns = lines(process.env.EVAL_PATHS ?? "");
  // Without patterns every PR would pass the gate unseen.
  if (!patterns.length) throw new Error("EVAL_PATHS is empty");
  console.log(String(gatePathsChanged(lines(readFileSync(0, "utf8")), patterns)));
}
