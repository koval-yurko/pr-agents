import { type ClassifierDef, parseDef } from "../src/classify/def.ts";

export const def = (name: string, yml: string): ClassifierDef => {
  const r = parseDef({ name, defYml: `version: 1\ndescription: d\nmodel: haiku\nprompt: p\n${yml}`, promptMd: null, refs: {}, capUsd: 1 });
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.def;
};
export const DEFS: Record<string, ClassifierDef> = {
  risk: def("risk", "inputs: { rigor: { values: [quick, thorough], default: quick } }\noutputs: { level: { type: ordinal, values: [low, medium, high] } }"),
  two: def("two", "inputs: { n: { min: 1, max: 5, default: 2 } }\noutputs: { a: { type: criteria, values: [x, y] }, b: { type: numeric, min: 0, max: 10 } }"),
  none: def("none", ""),
  scan: def("scan", "tools: [findings]"),
};
export const LOOKUP = (kind: "repo" | "org", name: string) => (kind === "repo" ? (DEFS[name] ?? null) : null);
