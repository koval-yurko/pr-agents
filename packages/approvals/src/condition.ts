import type { LocalLookup } from "./locals.ts";

export class PolicyError extends Error {}

export type Cmp = "=" | "!=" | "<" | "<=" | ">" | ">=";
export type Cond =
  | boolean
  | { join: "AND" | "OR"; items: Cond[] }
  | { fact: string; quant: "ANY" | "ALL" | null; cmp: Cmp; value: number | string | string[] };

const MAX_CHARS = 4096;
const MAX_DEPTH = 8;
const ORDERED = ["reviewer/diff", "reviewer/code_review.severity"];
const PEOPLE_WORDS = ["humans", "bots", "everyone", "nobody", "pr/authors", "pr/opened_by"];
const LOCAL = /^@\^?[a-z_][a-z0-9_]*$/;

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
};

const fail = (msg: string): never => {
  throw new PolicyError(msg);
};

const TOKEN = /\s*(<=|>=|!=|[=<>()[\],]|'[^']*'|[^\s=<>!()[\],']+)/y;
function tokenize(text: string): string[] {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let end = 0;
  for (let m: RegExpExecArray | null; (m = TOKEN.exec(text)); end = TOKEN.lastIndex) out.push(m[1]);
  // a failed sticky match resets lastIndex, so the end of the last token is kept in `end`
  if (text.slice(end).trim()) fail(`Cannot read the condition near "${text.slice(end).trim().slice(0, 20)}" (a quote is not closed, or a character is not allowed)`);
  return out;
}

/** `inReuse` allows the fact reviewer/diff, which only a reuse condition may read. `local` finds "@name" (the ref is the name, with its ^). */
export function parseCondition(text: string | boolean, inReuse = false, local?: LocalLookup): Cond {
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

  function comparison(): Cond {
    let quant: "ANY" | "ALL" | null = null;
    if (peek() === "ANY" || peek() === "ALL") quant = next() as "ANY" | "ALL";
    const fact = next();
    if (fact.startsWith("repo/")) fail(`${fact}: custom classifiers are not available yet`);
    const kind = FACTS[fact] ?? fail(`unknown fact "${fact}"`);
    if (fact === "reviewer/diff" && !inReuse) fail("reviewer/diff can only be used in reuse");
    if (kind === "authors" && !quant) fail(`${fact} needs ANY or ALL`);
    if (quant && kind !== "authors" && kind !== "approved_by") fail(`${fact} does not take ANY or ALL`);
    const cmp = next() as Cmp;
    if (!["=", "!=", "<", "<=", ">", ">="].includes(cmp)) fail(`"${cmp}" is not an operator`);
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
    if (isLocal()) {
      // a text local is read as a condition in parentheses, with the locals of its own file
      const { value, local: own } = fromLocal();
      if (typeof value === "boolean") return value;
      return typeof value === "string" ? parseCondition(value, inReuse, own) : fail("A local used as a condition must hold a text, true or false");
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
