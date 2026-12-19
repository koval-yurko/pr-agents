import type { Rule } from "./policy.ts";

/** `levels` is top-down: the account, the root, then each directory file above the changed file, the deepest last. Only enforcing files are in it. */
export function selectRules(levels: { rule: Rule; applies: boolean }[][]): Rule[] {
  const on = levels.map((l) => l.filter((e) => e.applies).map((e) => e.rule));
  const inheritAbove = (k: number) => on.slice(0, k).flatMap((l) => l.filter((r) => r.nested === "inherit"));
  const bypass = on.findIndex((l) => l.some((r) => r.nested === "bypass"));
  if (bypass >= 0) return [...on[bypass].filter((r) => r.nested !== "overwrite"), ...inheritAbove(bypass)];
  const deepest = on.findLastIndex((l) => l.length > 0);
  return deepest < 0 ? [] : [...on[deepest], ...inheritAbove(deepest)];
}
