import type { Call, ClassifierDef } from "./classify/def.ts";
import { SEVERITIES } from "./findings.ts";
import type { LocalLookup } from "./locals.ts";

export type { Call } from "./classify/def.ts";
/** Finds the definition of `repo/<name>` or `org/<name>`; null means not found. */
export type ClassifierLookup = (kind: "repo" | "org", name: string) => ClassifierDef | null;

export class PolicyError extends Error {}

export type Cmp = "=" | "!=" | "<" | "<=" | ">" | ">=";
export type Cond =
  | boolean
  | { join: "AND" | "OR"; items: Cond[] }
  | { fact: string; quant: "ANY" | "ALL" | null; cmp: Cmp; value: number | string | string[]; call?: Call };

const MAX_CHARS = 4096;
const MAX_DEPTH = 8;
const ORDERED = ["reviewer/diff", "reviewer/code_review.severity", "finding/severity"];
const PEOPLE_WORDS = ["humans", "bots", "everyone", "nobody", "pr/authors", "pr/opened_by"];
const LOCAL = /^@\^?[a-z_][a-z0-9_]*$/;
// a local that holds a call can be followed by .output
const LOCAL_CALL = /^@(\^?[a-z_][a-z0-9_]*)(\.[a-z_][a-z0-9_]*)?$/;

type Kind = "number" | "authors" | "opened_by" | "approved_by" | "base" | string[];
const FACTS: Record<string, Kind> = {
  "pr/files_changed": "number",
  "pr/files_added": "number",
  "pr/files_removed": "number",
  "pr/diff_lines": "number",
  "rule/files_changed": "number",
  "rule/files_added": "number",
  "rule/files_removed": "number",
  "pr/authors": "authors",
  "pr/opened_by": "opened_by",
  "pr/approved_by": "approved_by",
  "pr/base": "base",
  "settings/repo_visibility": ["public", "private"],
  "reviewer/code_review": ["pass", "fail", "error", "incomplete"],
  "reviewer/code_review.severity": ["none", "minimal", "high"],
  "reviewer/diff": ["trivial", "same_intent", "different"],
  "finding/severity": [...SEVERITIES],
};

const fail = (msg: string): never => {
  throw new PolicyError(msg);
};

const CALL = /^(repo|org)\/([a-z0-9_]+)(?:\(([^()]*)\))?(?:\.([a-z_][a-z0-9_]*))?$/;
const MISSING = ["error", "incomplete"];

/** Reads `repo/<name>(input=value).output`; inputs not written take their default. */
function readCall(t: string, classifier?: ClassifierLookup, local?: LocalLookup): { call: Call; def: ClassifierDef; output?: string } {
  const m = CALL.exec(t) ?? fail(`"${t}" is not a classifier call: write repo/<name> or org/<name>`);
  const [, kind, name, args, output] = m as unknown as [string, "repo" | "org", string, string | undefined, string | undefined];
  if (name.length > 64) fail(`${kind}/${name.slice(0, 20)}...: a classifier name has at most 64 characters`);
  if (!classifier) fail(`${t}: custom classifiers are not available yet`);
  const def = classifier!(kind, name) ?? fail(`unknown classifier "${kind}/${name}"`);
  const inputs: Record<string, string | number> = Object.fromEntries(Object.entries(def.inputs).map(([k, i]) => [k, i.default]));
  const seen = new Set<string>();
  for (const arg of args?.trim() ? args.split(",") : []) {
    const [, k, raw] = /^\s*([a-z0-9_]+)\s*=\s*(\S+)\s*$/.exec(arg) ?? fail(`${t}: write each input as name=value`);
    if (seen.has(k)) fail(`${t}: the input "${k}" is written twice`);
    seen.add(k);
    const spec = Object.hasOwn(def.inputs, k) ? def.inputs[k] : fail(`${t}: unknown input "${k}"`);
    const v = LOCAL.test(raw) ? (local?.(raw.slice(1)) ?? fail(`unknown local "${raw.slice(1)}"`)).value : raw;
    if ("values" in spec) inputs[k] = typeof v === "string" && spec.values.includes(v) ? v : fail(`${t}: "${String(v)}" is not a value of the input ${k}: use one of ${spec.values.join(", ")}`);
    else {
      const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : NaN;
      inputs[k] = Number.isInteger(n) && n >= spec.min && n <= spec.max ? n : fail(`${t}: the input ${k} needs a whole number from ${spec.min} to ${spec.max}`);
    }
  }
  if (output === "severity" && !def.tools.includes("findings")) fail(`\`${kind}/${name}.severity\` needs the tool findings`);
  return { call: { kind, name, inputs, output: output ?? null }, def, output };
}

/** An advisory item: a classifier call without an output. */
export function parseCall(text: string, classifier?: ClassifierLookup, local?: LocalLookup): Call {
  let t = text.trim();
  if (LOCAL.test(t)) {
    const r = local?.(t.slice(1)) ?? fail(`unknown local "${t.slice(1)}"`);
    t = typeof r.value === "string" ? r.value.trim() : fail(`the local "${t.slice(1)}" is not a classifier call`);
    local = r.local;
  }
  const { call, output } = readCall(t, classifier, local);
  return output === undefined ? call : fail(`${t}: advisory names a call without an output`);
}

// a classifier call is 1 token, so "(" after its name does not open a group
const TOKEN = /\s*((?:repo|org)\/[a-z0-9_]+(?:\([^()]*\))?(?:\.[a-z_][a-z0-9_]*)?|<=|>=|!=|[=<>()[\],]|'[^']*'|[^\s=<>!()[\],']+)/y;
function tokenize(text: string): string[] {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let end = 0;
  for (let m: RegExpExecArray | null; (m = TOKEN.exec(text)); end = TOKEN.lastIndex) out.push(m[1]);
  // a failed sticky match resets lastIndex, so the end of the last token is kept in `end`
  if (text.slice(end).trim()) fail(`Cannot read the condition near "${text.slice(end).trim().slice(0, 20)}" (a quote is not closed, or a character is not allowed)`);
  return out;
}

/** `opts.resolution` allows the fact finding/severity, which only the `if` of a findings.resolution set may read. `inReuse` allows the fact reviewer/diff, which only a reuse condition may read. `local` finds "@name" (the ref is the name, with its ^). */
export function parseCondition(text: string | boolean, inReuse = false, local?: LocalLookup, classifier?: ClassifierLookup, opts: { resolution?: boolean } = {}): Cond {
  if (typeof text === "boolean") return text;
  if (text.length > MAX_CHARS) fail("A condition may have at most 4,096 characters");
  const toks = tokenize(text);
  let pos = 0;
  const peek = () => toks[pos];
  const next = (): string => toks[pos++] ?? fail("The condition ends too early");
  const expect = (t: string) => {
    if (next() !== t) fail(`Expected "${t}" in the condition`);
  };
  const quoted = (t: string) => t.length >= 2 && t.startsWith("'") && t.endsWith("'");

  const person = (t: string): string => {
    if (quoted(t)) {
      const login = t.slice(1, -1);
      return /^!?[A-Za-z0-9][A-Za-z0-9-]*$/.test(login) ? login : fail(`"${login}" is not a login`);
    }
    if (PEOPLE_WORDS.includes(t) || /^bot:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(t)) return t;
    return fail(`"${t}" is not a person: put a login in single quotes, or use humans, bots, everyone, nobody, pr/authors, pr/opened_by or bot:<name>`);
  };
  const isLocal = () => LOCAL.test(peek() ?? "");
  const fromLocal = () => {
    const ref = next().slice(1);
    return local?.(ref) ?? fail(`unknown local "${ref}"`);
  };
  // the items of a list local are plain YAML texts, so a login has no quotes
  const localItems = (one: (s: string) => string): string[] => {
    const items = [fromLocal().value].flat();
    return items.length ? items.map((x) => (typeof x === "string" ? one(x) : fail("A list local in a condition must hold texts"))) : fail("A list in a condition cannot be empty");
  };
  const plainPerson = (s: string) => (/^!?[A-Za-z0-9][A-Za-z0-9-]*$/.test(s) && !PEOPLE_WORDS.includes(s) ? s : person(s));
  const list = (one: (t: string) => string): string[] => {
    if (peek() !== "[") return [one(next())];
    next();
    const items: string[] = [];
    while (peek() !== "]") {
      items.push(one(next()));
      if (peek() === ",") next();
      else if (peek() !== "]") fail("Expected a comma or ] in the list");
    }
    next();
    return items.length ? items : fail("A list in a condition cannot be empty");
  };
  const people = (): string[] => {
    const items = isLocal() ? localItems(plainPerson) : list(person);
    if (items.includes("nobody") && items.length > 1) fail("nobody must stand alone");
    return items;
  };

  const operator = (): Cmp => {
    const cmp = next() as Cmp;
    return ["=", "!=", "<", "<=", ">", ">="].includes(cmp) ? cmp : fail(`"${cmp}" is not an operator`);
  };

  /** `own` is the lookup of the file that wrote the call, for a call that came from a local. */
  function classifierComparison(t: string, quant: "ANY" | "ALL" | null, own = local): Cond {
    const { call, def, output } = readCall(t, classifier, own);
    const fact = `${call.kind}/${call.name}`;
    if (quant) fail(`${fact} does not take ANY or ALL`);
    if (output !== undefined && output !== "severity" && !Object.hasOwn(def.outputs, output)) fail(`${t}: unknown output "${output}"`);
    const cmp = operator();
    if (MISSING.includes(peek() ?? "")) {
      const value = next();
      if (cmp !== "=") fail(`${t}: ${value} takes only =`);
      if (inReuse) fail(`${t} = ${value} is not allowed in reuse`);
      return { fact, quant, cmp, value, call };
    }
    const names = Object.keys(def.outputs);
    const none = def.tools.includes("findings") ? `\`${fact}\` has no output: read .severity, = error or = incomplete` : `${t} has no outputs: read it with = error or = incomplete`;
    const out = output ?? (names.length === 1 ? names[0] : names.length ? fail(`${t} needs an output: write .${names.join(" or .")}`) : fail(none));
    // .severity is no declared output: it reads the worst open finding
    const spec = out === "severity" ? { type: "ordinal" as const, values: [...SEVERITIES] } : Object.hasOwn(def.outputs, out) ? def.outputs[out] : fail(`${t}: unknown output "${out}"`);
    if (spec.type === "criteria" && cmp !== "=" && cmp !== "!=") fail(`${t} takes only = and !=`);
    let value: number | string, at: number, first: number, last: number;
    if (spec.type === "numeric") {
      const v = isLocal() ? fromLocal().value : next();
      const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : NaN;
      value = Number.isInteger(n) && n >= spec.min && n <= spec.max ? n : fail(`${t} needs a whole number from ${spec.min} to ${spec.max}`);
      [at, first, last] = [n, spec.min, spec.max];
    } else {
      const v = next();
      value = spec.values.includes(v) ? v : fail(`"${v}" is not a value of ${t}: use one of ${spec.values.join(", ")}`);
      [at, first, last] = [spec.values.indexOf(v), 0, spec.values.length - 1];
    }
    if ((cmp === "<" && at === first) || (cmp === ">" && at === last)) fail(`${t} ${cmp} ${value} cannot be true`);
    return { fact, quant, cmp, value, call: { ...call, output: out } };
  }

  function comparison(): Cond {
    let quant: "ANY" | "ALL" | null = null;
    if (peek() === "ANY" || peek() === "ALL") quant = next() as "ANY" | "ALL";
    const fact = next();
    if (/^(repo|org)\//.test(fact)) return classifierComparison(fact, quant);
    const kind = FACTS[fact] ?? fail(`unknown fact "${fact}"`);
    if (fact === "finding/severity" && !opts.resolution) fail("finding/severity works only in findings.resolution");
    if (fact === "reviewer/diff" && !inReuse) fail("reviewer/diff can only be used in reuse");
    if (kind === "authors" && !quant) fail(`${fact} needs ANY or ALL`);
    if (quant && kind !== "authors" && kind !== "approved_by") fail(`${fact} does not take ANY or ALL`);
    const cmp = operator();
    if (cmp !== "=" && cmp !== "!=" && kind !== "number" && !ORDERED.includes(fact)) fail(`${fact} takes only = and !=`);
    let value: number | string | string[];
    if (kind === "number" && isLocal()) {
      const v = fromLocal().value;
      value = typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : fail(`${fact} needs a number`);
    } else if (kind === "number") {
      const t = next();
      value = /^\d+$/.test(t) ? Number(t) : fail(`${fact} needs a number`);
    } else if (Array.isArray(kind)) {
      const t = next();
      value = kind.includes(t) ? t : fail(`${fact} must be one of ${kind.join(", ")}`);
    } else if (kind === "base") {
      value = isLocal() ? localItems((s) => s) : list((t) => (quoted(t) ? t.slice(1, -1).replace(/^\\@/, "@") : fail("A branch pattern goes in single quotes")));
    } else if (kind === "approved_by" && !quant) {
      value = next() === "empty" ? "empty" : fail(`${fact} without ANY or ALL needs "empty"`);
    } else if (kind === "opened_by") {
      value = [person(next())];
    } else value = people();
    return { fact, quant, cmp, value };
  }

  function term(depth: number): Cond {
    const lc = LOCAL_CALL.exec(peek() ?? "");
    if (lc) {
      next();
      const [, ref, suffix = ""] = lc;
      const { value, local: own } = local?.(ref) ?? fail(`unknown local "${ref}"`);
      if (typeof value === "string" && CALL.test(value.trim())) return classifierComparison(value.trim() + suffix, null, own);
      if (suffix) fail(`the local "${ref}" is not a classifier call, so ${suffix} cannot follow it`);
      // a text local is read as a condition in parentheses, with the locals of its own file
      if (typeof value === "boolean") return value;
      return typeof value === "string" ? parseCondition(value, inReuse, own, classifier, opts) : fail("A local used as a condition must hold a text, true or false");
    }
    if (peek() !== "(") return comparison();
    if (depth >= MAX_DEPTH) fail("A condition may have at most 8 levels of parentheses");
    next();
    const inner = expr(depth + 1);
    expect(")");
    return inner;
  }
  function expr(depth: number): Cond {
    const items = [term(depth)];
    let join: "AND" | "OR" | undefined;
    while (peek() === "AND" || peek() === "OR") {
      const op = next() as "AND" | "OR";
      if (join && join !== op) fail("Use parentheses to mix AND and OR");
      join = op;
      items.push(term(depth));
    }
    return join ? { join, items } : items[0];
  }

  if (text.trim() === "true") return true;
  if (text.trim() === "false") return false;
  const cond = expr(0);
  if (pos < toks.length) fail(`Unexpected "${toks[pos]}" in the condition`);
  return cond;
}
