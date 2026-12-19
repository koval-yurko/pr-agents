import { PolicyError } from "./condition.ts";

/** `scope` is the set of locals visible in the file that wrote the local. */
export type Locals = Record<string, { value: unknown; scope: Locals }>;
type Entry = Locals[string];
type Stack = [string, Entry][];
/** `local` looks up names in the file of the found local, with the chain so far. */
export type LocalLookup = (ref: string) => { value: unknown; scope: Locals; local: LocalLookup } | undefined;
/** For each expanded rule or override, the scope each key was written in, so its conditions read the right locals. */
export type Scopes = WeakMap<object, Record<string, Locals>>;

const MAX_STEPS = 8;
const MAX_USE = 8;
const MAX_ITEMS = 1024;
const MAX_COND_USES = 256;
const MAX_FINDS = 100_000;
// Every lookup of a file counts here, so a fan-out of locals (even one that ends in an empty list) stops early. expandLocals resets it; parsePolicy runs its conditions right after, in the same budget.
let finds = 0;
const NAME = "[a-z_][a-z0-9_]*";
const REF = new RegExp(`^@(\\^?${NAME})$`);
const ITEM_REF = new RegExp(`^(!?)@(\\^?${NAME})$`);
const TEXT_REF = new RegExp(`(?:^|[\\s=<>(\\[,])@(\\^?${NAME})(?=$|[\\s)\\],.])`, "g");
const USE_KEYS = { rule: ["verdict", "override", "if", "paths", "reuse", "advisory", "findings"], override: ["verdict", "findings"] };
const NO_LOCAL = ["mode", "nested", "run", "version", "purpose"];
const aboveOf = new WeakMap<Locals, Locals>();
const heights = new WeakMap<Entry, number>();

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const unescape = (s: string) => s.replace(/^(!?)\\@/, "$1@");
export const ruleName = (i: number, purpose?: unknown) => `rule ${i + 1}${typeof purpose === "string" ? ` ("${purpose.slice(0, 40)}")` : ""}`;

function entryOf(ref: string, scope: Locals, stack: Stack): [string, Entry] {
  const name = ref.replace(/^\^/, "");
  const where = ref.startsWith("^") ? aboveOf.get(scope) : scope;
  if (!where || !Object.hasOwn(where, name)) throw new PolicyError(`unknown local "${ref}"`);
  const entry = where[name];
  const names = [...stack.map(([n]) => n), name].join(" -> ");
  if (stack.some(([, e]) => e === entry)) throw new PolicyError(`the locals ${names} make a circle`);
  return [name, entry];
}

/** Finds a local and follows a local that is only "@other". */
function find(ref: string, scope: Locals, stack: Stack): { entry: Entry; stack: Stack } {
  if (++finds > MAX_FINDS) throw new PolicyError(`the locals are used too many times (more than ${MAX_FINDS.toLocaleString("en")} lookups)`);
  const [name, entry] = entryOf(ref, scope, stack);
  if (stack.length >= MAX_STEPS) throw new PolicyError(`a chain of locals has at most 8 steps: ${[...stack.map(([n]) => n), name].join(" -> ")}`);
  const next: Stack = [...stack, [name, entry]];
  const m = typeof entry.value === "string" ? REF.exec(entry.value) : null;
  return m ? find(m[1], entry.scope, next) : { entry, stack: next };
}

function refsIn(v: unknown): string[] {
  if (typeof v === "string") {
    const m = ITEM_REF.exec(v);
    return m ? [m[2]] : [...v.matchAll(TEXT_REF)].map((x) => x[1]);
  }
  if (Array.isArray(v)) return v.flatMap(refsIn);
  return isMap(v) ? Object.values(v).flatMap(refsIn) : [];
}

// The longest chain from the entry down; kept per entry, so a shared local is checked once.
function height(name: string, entry: Entry, stack: Stack): number {
  let h = heights.get(entry);
  if (h === undefined) {
    const next: Stack = [...stack, [name, entry]];
    h = 1 + Math.max(0, ...refsIn(entry.value).map((ref) => height(...entryOf(ref, entry.scope, next), next)));
    heights.set(entry, h);
  }
  if (stack.length + h > MAX_STEPS) throw new PolicyError(`a chain of locals has at most 8 steps: ${[...stack.map(([n]) => n), name].join(" -> ")} -> ...`);
  return h;
}

/** A list of texts: an item "@name" is spliced in, "!@name" puts ! before each item. */
function items(v: unknown, scope: Locals, stack: Stack): unknown {
  if (typeof v === "string") return ITEM_REF.test(v) ? items([v], scope, stack) : unescape(v);
  if (!Array.isArray(v)) return v;
  const out = v.flatMap((x) => {
    const m = typeof x === "string" ? ITEM_REF.exec(x) : null;
    if (!m) return [typeof x === "string" ? unescape(x) : x];
    const r = find(m[2], scope, stack);
    return [items(r.entry.value, r.entry.scope, r.stack)].flat().map((y) => (m[1] && typeof y === "string" ? `!${y}` : y));
  });
  if (out.length > MAX_ITEMS) throw new PolicyError(`a list can have at most ${MAX_ITEMS} items after its locals are put in`);
  return out;
}

type Expand = (v: unknown, scope: Locals, stack: Stack) => unknown;
/** Lets the whole value be "@name". */
const whole =
  (f: Expand): Expand =>
  (v, scope, stack) => {
    const m = typeof v === "string" ? REF.exec(v) : null;
    if (!m) return f(v, scope, stack);
    const r = find(m[1], scope, stack);
    return f(r.entry.value, r.entry.scope, r.stack);
  };
const seats = whole((v, scope, stack) => (Array.isArray(v) ? v.map((s) => (isMap(s) && "from" in s ? { ...s, from: items(s.from, scope, stack) } : s)) : v));
const verdict = whole((v, scope, stack) => (isMap(v) && "seats" in v ? { ...v, seats: seats(v.seats, scope, stack) } : v));

/** Expands a rule or an override: its `use`, then the keys that can hold a local. */
function node(o: unknown, kind: "rule" | "override", scope: Locals, stack: Stack, scopes: Scopes, err: (msg: string) => void): unknown {
  if (!isMap(o)) return o;
  const out: Record<string, unknown> = {};
  const from: Record<string, Locals> = {};
  const attempt = (key: string, f: () => void) => {
    try {
      f();
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      err(`${key}: ${e.message}`);
    }
  };
  if ("use" in o)
    attempt("use", () => {
      const names = o.use;
      if (!Array.isArray(names) || names.length > MAX_USE) throw new PolicyError(`use is a list of at most ${MAX_USE} locals`);
      for (const n of names) {
        const m = typeof n === "string" ? REF.exec(n) : null;
        if (!m) throw new PolicyError(`"${n}" is not a local`);
        const r = find(m[1], scope, stack);
        if (!isMap(r.entry.value)) throw new PolicyError(`use needs a map local, and "${n}" is not one`);
        const used = node(r.entry.value, kind, r.entry.scope, r.stack, scopes, (msg) => err(`use: ${n}: ${msg}`)) as Record<string, unknown>;
        const bad = Object.keys(used).filter((k) => !USE_KEYS[kind].includes(k));
        if (bad.length) throw new PolicyError(`"${n}" holds ${bad.join(", ")}, which use does not copy`);
        Object.assign(out, used);
        Object.assign(from, scopes.get(used));
      }
    });
  for (const [k, v] of Object.entries(o)) {
    if (k === "use") continue;
    out[k] = v;
    from[k] = scope;
    if (NO_LOCAL.includes(k) && typeof v === "string" && v.startsWith("@")) err(`a local cannot be used in ${k}`);
    else if (k === "paths") attempt(k, () => (out[k] = items(v, scope, stack)));
    else if (k === "verdict") attempt(k, () => (out[k] = verdict(v, scope, stack)));
    else if (k === "override" && kind === "rule")
      attempt(k, () => {
        out[k] = whole((list, s, st) => (Array.isArray(list) ? list.map((x, j) => node(x, "override", s, st, scopes, (msg) => err(`override ${j + 1}: ${msg}`))) : list))(v, scope, stack);
      });
  }
  scopes.set(out, from);
  return out;
}

/** Puts the locals of a file in place. `locals` is `above` plus the own locals of the file; the own ones win. */
export function expandLocals(raw: Record<string, unknown>, above: Locals): { raw: Record<string, unknown>; locals: Locals; errors: string[]; scopes: Scopes } {
  const errors: string[] = [];
  finds = 0;
  const locals: Locals = { ...above };
  aboveOf.set(locals, above);
  const own = isMap(raw.locals) ? raw.locals : {};
  // defineProperty, so a local named __proto__ is a plain key
  for (const [name, value] of Object.entries(own)) Object.defineProperty(locals, name, { value: { value, scope: locals }, enumerable: true, writable: true, configurable: true });
  for (const name of Object.keys(own)) {
    try {
      height(name, locals[name], []);
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      errors.push(`locals: ${name}: ${e.message}`);
    }
  }
  for (const k of NO_LOCAL) if (typeof raw[k] === "string" && raw[k].startsWith("@")) errors.push(`a local cannot be used in ${k}`);
  const scopes: Scopes = new WeakMap();
  const out = { ...raw };
  if (Array.isArray(raw.rules)) out.rules = raw.rules.map((r, i) => node(r, "rule", locals, [], scopes, (msg) => errors.push(`${ruleName(i, isMap(r) ? r.purpose : undefined)}: ${msg}`)));
  return { raw: out, locals, errors, scopes };
}

/** The lookup `parseCondition` uses for "@name" in a condition written with `scope`. */
export function lookup(scope: Locals, stack: Stack = [], uses = { n: 0 }): LocalLookup {
  return (ref) => {
    if (++uses.n > MAX_COND_USES) throw new PolicyError(`a condition can use locals at most ${MAX_COND_USES} times`);
    const r = find(ref, scope, stack);
    const value = Array.isArray(r.entry.value) ? items(r.entry.value, r.entry.scope, r.stack) : r.entry.value;
    return { value, scope: r.entry.scope, local: lookup(r.entry.scope, r.stack, uses) };
  };
}
