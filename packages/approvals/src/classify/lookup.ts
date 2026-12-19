import type { ClassifierDef } from "./def.ts";
import { PolicyError } from "../condition.ts";

/** By `"<kind>/<name>@<dir>"`: `dir` is the folder of the policy file that owns it, `""` for the root and the account. */
export type Defs = Record<string, ClassifierDef | { error: string }>;

/** The `defs` key of `repo/x`: the folder of `dir` or of the nearest policy file above it, never below; `org/x` is the account folder. */
export function findKey(defs: Defs, kind: "repo" | "org", name: string, dir: string): string | undefined {
  if (kind === "org") return Object.hasOwn(defs, `org/${name}@`) ? `org/${name}@` : undefined;
  for (let d = dir; ; d = d.slice(0, Math.max(d.lastIndexOf("/"), 0))) {
    if (Object.hasOwn(defs, `repo/${name}@${d}`)) return `repo/${name}@${d}`;
    if (!d) return undefined;
  }
}

export function findDef(defs: Defs, kind: "repo" | "org", name: string, dir: string): ClassifierDef | { error: string } | undefined {
  const key = findKey(defs, kind, name, dir);
  return key === undefined ? undefined : defs[key];
}

/** The `defs` of `evaluate`. A definition that did not parse is not found. */
export const defLookup = (defs: Defs) => (kind: "repo" | "org", name: string, dir: string): ClassifierDef | null => {
  const d = findDef(defs, kind, name, dir);
  return d && !("error" in d) ? d : null;
};

/** The `classifier` of `parsePolicy` for a file at `dir`. A definition that did not parse refuses the file with its first error. */
export const parseLookup = (defs: Defs, dir: string) => (kind: "repo" | "org", name: string): ClassifierDef | null => {
  const d = findDef(defs, kind, name, dir);
  if (d && "error" in d) throw new PolicyError(`classifier ${kind}/${name}: ${d.error}`);
  return d ?? null;
};
