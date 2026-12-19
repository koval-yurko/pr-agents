import { type Document, isMap, isScalar, isSeq, parseAllDocuments } from "yaml";
import { z } from "zod";
import { expandLocals, type Locals, lookup, ruleName } from "./locals.ts";
import { type Call, type ClassifierLookup, type Cond, parseCall, parseCondition, PolicyError } from "./condition.ts";

export { PolicyError, type Call, type Cmp, type Cond, parseCondition } from "./condition.ts";
export { matchGlob, matchPaths } from "./glob.ts";

export const POLICY_PATH = ".pr-agents/approvals.yml";
const POLICY_SUFFIX = `/${POLICY_PATH}`;
export const isPolicyPath = (path: string) => path === POLICY_PATH || path.endsWith(POLICY_SUFFIX);
export const policyDir = (path: string) => (path === POLICY_PATH ? "" : path.slice(0, -POLICY_SUFFIX.length));
export const policyPathError = (path: string) => (policyDir(path).split("/").includes(".pr-agents") ? `${path}: a policy file cannot be inside a .pr-agents folder` : null);

export type Nested = "overwrite" | "inherit" | "bypass";
export type RunOrder = "sequential" | "parallel";

export type Bot = "approves" | "comments" | "blocks";
export interface SeatSet {
  count: number;
  from: string[];
}
export interface Verdict {
  bot?: Bot;
  seats?: SeatSet[];
  maxAgeMs?: number | null;
}
export interface Override {
  if: Cond;
  verdict?: Verdict;
  reuse?: Cond;
}
export interface Rule {
  purpose: string;
  paths: string[];
  if: Cond;
  mode: "enforce" | "observe";
  verdict: Verdict;
  override: Override[];
  reuse?: Cond;
  advisory: Call[];
  nested: Nested;
  run: RunOrder;
}
export interface Policy {
  mode: "enforce" | "observe";
  rules: Rule[];
  locals: Locals;
  /** Every different call (kind, name, inputs) that the file names, with output null. */
  calls: Call[];
}
export interface PolicyFile {
  path: string;
  dir: string;
  kind: "account" | "repo";
  policy: Policy;
}

const MAX_BYTES = 448 * 1024;
const MAX_CLASSIFIERS = 16;
// reviewer/code_review always runs, so naming it under advisory adds no call
const BUILT_IN = ["reviewer/code_review"];
const NOT_YET = ["findings"];
const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const KEYWORDS = ["humans", "bots", "everyone", "nobody", "pr/authors", "pr/opened_by"];

function ageMs(s: string): number | null | undefined {
  if (s === "unset") return null;
  const m = /^([1-9]\d*)([mhd])$/.exec(s);
  const ms = m ? Number(m[1]) * UNITS[m[2]] : undefined;
  return ms !== undefined && ms >= 60_000 && ms <= 83 * UNITS.d ? ms : undefined;
}
const isLogin = (item: string) => /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(item) && !KEYWORDS.includes(item);

const cond = z.union([z.boolean(), z.string()]);
const reuse = z.union([cond, z.strictObject({ seats: cond })]);
const seatSet = z.strictObject({
  count: z.int().min(1, "count in a set must be 1 to 16").max(16, "count in a set must be 1 to 16"),
  from: z.union([z.string(), z.array(z.string()).min(1, "from cannot be empty")]),
});
// a union would hide the message of the branch that fits
const seatsCount = z.int().min(0, "seats must be 0 to 16").max(16, "seats must be 0 to 16");
const seatsSets = z.array(seatSet).min(1, "seats needs at least 1 set").max(8, "seats can have at most 8 sets");
const seats = z.custom<number | z.infer<typeof seatSet>[]>().superRefine((v, ctx) => {
  const r = (Array.isArray(v) ? seatsSets : seatsCount).safeParse(v);
  if (!r.success) for (const i of r.error.issues) ctx.addIssue({ code: "custom", message: [...i.path, i.message].join(": "), path: [] });
});
const verdict = z
  .strictObject({
    bot: z.enum(["approves", "comments", "blocks"]).optional(),
    seats: seats.optional(),
    max_age: z.string().refine((s) => ageMs(s) !== undefined, "max_age must be unset, or a number with m, h or d, from 1m to 83d").optional(),
  })
  .refine((v) => !(v.bot === "blocks" && v.seats !== undefined), "seats cannot be used with bot: blocks");
const override = z
  .strictObject({ if: cond, verdict: verdict.optional(), reuse: reuse.optional() })
  .refine((o) => (o.verdict === undefined) !== (o.reuse === undefined), "an override needs exactly one of verdict and reuse");
const rule = z.strictObject({
  purpose: z.string().min(1, "purpose cannot be empty").max(1000, "purpose can have at most 1,000 characters").refine((s) => !s.includes("\n"), "purpose must be 1 line"),
  paths: z
    .array(z.string().refine((p) => !/^!?(\/|\.\/|\.\.)/.test(p), "a path pattern has no leading /, ./ or .."))
    .max(256, "paths can have at most 256 patterns")
    .refine((a) => a.some((p) => !p.startsWith("!")), "paths needs 1 item without !"),
  if: cond.optional(),
  mode: z.enum(["enforce", "observe"]).optional(),
  verdict,
  override: z.array(override).max(16, "a rule can have at most 16 overrides").optional(),
  reuse: reuse.optional(),
  advisory: z.array(z.string()).optional(),
  nested: z.enum(["overwrite", "inherit", "bypass"]).optional(),
  run: z.enum(["sequential", "parallel"]).optional(),
});
const file = z.strictObject({
  version: z.literal(1, "version must be the number 1"),
  mode: z.enum(["enforce", "observe"]).optional(),
  nested: z.enum(["overwrite", "inherit", "bypass"]).optional(),
  run: z.enum(["sequential", "parallel"]).optional(),
  locals: z.record(z.string().regex(/^[a-z_][a-z0-9_]*$/, "a local name has lower-case letters, digits and _"), z.unknown()).optional(),
  rules: z.array(rule).min(1, "rules needs at least 1 rule").max(512, "a file can have at most 512 rules"),
});

function quotedPathsErrors(doc: Document): string[] {
  const out: string[] = [];
  const rules = isMap(doc.contents) ? doc.contents.get("rules", true) : undefined;
  if (!isSeq(rules)) return out;
  rules.items.forEach((r, i) => {
    const paths = isMap(r) ? r.get("paths", true) : undefined;
    if (isSeq(paths) && paths.items.some((p) => !(isScalar(p) && (p.type === "QUOTE_DOUBLE" || p.type === "QUOTE_SINGLE")))) out.push(`rule ${i + 1}: every item in paths must be a quoted string`);
  });
  return out;
}

const callsOf = (c: Cond | undefined): Call[] => (typeof c !== "object" ? [] : "join" in c ? c.items.flatMap(callsOf) : c.call ? [c.call] : []);

/** `classifier` finds a repo/ or org/ definition; without it a classifier fact is refused as not available yet. */
export function parsePolicy(text: string, opts: { above?: Locals; account?: boolean; classifier?: ClassifierLookup } = {}): { ok: true; policy: Policy } | { ok: false; errors: string[] } {
  const bad = (...errors: string[]) => ({ ok: false as const, errors });
  if (Buffer.byteLength(text) > MAX_BYTES) return bad("The policy file is over 448 KiB");
  const docs = parseAllDocuments(text);
  if (docs.length > 1) return bad("The policy file must have 1 document");
  const doc = docs[0];
  if (doc?.warnings.length) return bad(...doc.warnings.map((w) => `${w.message.split("\n")[0]} (put "!" items in quotes)`));
  if (!doc || doc.errors.length) return bad(...(doc?.errors.map((e) => e.message.split("\n")[0]) ?? ["The policy file is empty"]));
  const quoteErrors = quotedPathsErrors(doc);
  if (quoteErrors.length) return bad(...quoteErrors);

  let raw = doc.toJS() as Record<string, unknown> | null;
  const errors: string[] = [];
  let locals: Locals = {};
  let scopes: ReturnType<typeof expandLocals>["scopes"] = new WeakMap();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const ex = expandLocals(raw, opts.above ?? {});
    ({ raw, locals, scopes } = ex);
    errors.push(...ex.errors);
  }
  const rawRules = raw && Array.isArray(raw.rules) ? (raw.rules as Record<string, unknown>[]) : [];
  // a condition reads the locals of the file that wrote it, which differs for a key that use copied from a file above
  const condLookup = (obj: unknown, key: string) => lookup((typeof obj === "object" && obj ? scopes.get(obj)?.[key] : undefined) ?? locals);
  const dropNotYet = (o: unknown, where: string) => {
    if (typeof o !== "object" || o === null) return;
    for (const k of NOT_YET) if (k in o) errors.push(`${where}${where ? ": " : ""}${k} is not available yet`);
    for (const k of NOT_YET) delete (o as Record<string, unknown>)[k];
  };
  dropNotYet(raw, "");
  rawRules.forEach((r, i) => {
    dropNotYet(r, `rule ${i + 1}`);
    if (r && Array.isArray(r.override)) r.override.forEach((o, j) => dropNotYet(o, `rule ${i + 1}: override ${j + 1}`));
  });

  const parsed = file.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const [head, idx, ...rest] = issue.path;
      const extra = issue.code === "unrecognized_keys" ? `: ${issue.keys.join(", ")}` : "";
      const where = rest.length ? `${rest.join(".")}: ` : "";
      errors.push(head === "rules" && typeof idx === "number" ? `${ruleName(idx, (rawRules[idx] as { purpose?: unknown } | undefined)?.purpose)}: ${where}${issue.message}${extra}` : `${issue.path.join(".") ? `${issue.path.join(".")}: ` : ""}${issue.message}${extra}`);
    }
    return bad(...errors);
  }
  if (errors.length) return bad(...errors);

  let total = 0;
  const rules = parsed.data.rules.map((r, i): Rule => {
    const name = ruleName(i, r.purpose);
    const tryParse = <T,>(what: string, f: () => T): T | undefined => {
      try {
        return f();
      } catch (e) {
        if (!(e instanceof PolicyError)) throw e;
        errors.push(`${name}: ${what}: ${e.message}`);
      }
    };
    const toVerdict = (v: z.infer<typeof verdict>, where: string): Verdict => {
      const out: Verdict = {};
      if (v.bot) out.bot = v.bot;
      if (v.seats !== undefined) {
        out.seats = (typeof v.seats === "number" ? (v.seats ? [{ count: v.seats, from: "humans" }] : []) : v.seats).map((s) => ({ count: s.count, from: [s.from].flat() }));
        for (const s of out.seats) {
          for (const f of s.from) {
            const item = f.replace(/^!/, "");
            if (item !== "nobody" && !KEYWORDS.includes(item) && !/^bot:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item) && !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(item)) errors.push(`${name}: ${where}seats: "${f}" is not a login, bot:<name> or one of ${KEYWORDS.join(", ")}`);
          }
          if (s.from.some((f) => f.replace(/^!/, "") === "nobody")) errors.push(`${name}: ${where}seats: nobody cannot be used in from`);
          const logins = new Set(s.from);
          if (s.from.every(isLogin) && s.count > logins.size) errors.push(`${name}: ${where}seats: count ${s.count} is more than the ${logins.size} login(s) in from`);
        }
      }
      if (v.max_age !== undefined) out.maxAgeMs = ageMs(v.max_age);
      return out;
    };
    const rawRule = rawRules[i];
    const rawOverrides = (rawRule.override ?? []) as unknown[];
    const toReuse = (x: z.infer<typeof reuse> | undefined, where: string, owner: unknown) =>
      x === undefined ? undefined : tryParse(where, () => parseCondition(typeof x === "object" ? x.seats : x, true, condLookup(owner, "reuse"), opts.classifier));

    const overrides = (r.override ?? []).map((o, j): Override => {
      const w = `override ${j + 1}`;
      const out: Override = { if: tryParse(`${w} if`, () => parseCondition(o.if, false, condLookup(rawOverrides[j], "if"), opts.classifier)) ?? true };
      if (o.verdict) {
        out.verdict = toVerdict(o.verdict, `${w} `);
        if (r.verdict.bot === "blocks" && o.verdict.bot && o.verdict.bot !== "blocks" && o.verdict.seats === undefined) errors.push(`${name}: ${w}: must write seats when the rule blocks`);
      }
      const ru = toReuse(o.reuse, `${w} reuse`, rawOverrides[j]);
      if (ru !== undefined) out.reuse = ru;
      return out;
    });
    total += overrides.length;
    const out: Rule = {
      purpose: r.purpose,
      paths: r.paths,
      if: r.if === undefined ? true : (tryParse("if", () => parseCondition(r.if as string | boolean, false, condLookup(rawRule, "if"), opts.classifier)) ?? true),
      mode: r.mode ?? "enforce",
      verdict: toVerdict(r.verdict, ""),
      override: overrides,
      advisory: (r.advisory ?? []).flatMap((a) => (BUILT_IN.includes(a.trim()) ? [] : (tryParse("advisory", () => parseCall(a, opts.classifier, condLookup(rawRule, "advisory"))) ?? []))),
      nested: r.nested ?? parsed.data.nested ?? "overwrite",
      run: r.run ?? parsed.data.run ?? "sequential",
    };
    const ru = toReuse(r.reuse, "reuse", rawRule);
    if (ru !== undefined) out.reuse = ru;
    for (const p of r.paths) {
      const item = p.replace(/^!/, "");
      // localizeAccount keeps only org: items, so a plain item would drop out unseen
      if (!item.startsWith("org:")) {
        if (opts.account) errors.push(`${name}: "${p}" needs the form org:<repo>/<path> in the account policy`);
        continue;
      }
      if (!opts.account) {
        errors.push(`${name}: "org:" paths work only in the account policy`);
        break;
      }
      const repo = item.slice(4).split("/")[0];
      if (!repo) errors.push(`${name}: "${item}" needs a repo name after "org:"`);
      else if (!item.includes("/", 4) || item.endsWith(`org:${repo}/`)) errors.push(`${name}: "${item}" needs a path after the repo name`);
      else if (/[^A-Za-z0-9._*-]/.test(repo)) errors.push(`${name}: "${item}": * is the only wildcard allowed in the repo name`);
    }
    return out;
  });
  if (total > 128) errors.push("A file can have at most 128 overrides");
  const all = rules.flatMap((r) => [r.if, r.reuse, ...r.override.flatMap((o) => [o.if, o.reuse])].flatMap(callsOf).concat(r.advisory));
  if (new Set(all.map((c) => `${c.kind}/${c.name}`)).size > MAX_CLASSIFIERS) errors.push(`A file can have at most ${MAX_CLASSIFIERS} repo/ and org/ classifiers`);
  const calls = new Map<string, Call>();
  for (const c of all) {
    const key = `${c.kind}/${c.name}${JSON.stringify(Object.entries(c.inputs).sort())}`;
    if (!calls.has(key)) calls.set(key, { ...c, output: null });
  }
  return errors.length ? bad(...errors) : { ok: true, policy: { mode: parsed.data.mode ?? "enforce", rules, locals, calls: [...calls.values()] } };
}
