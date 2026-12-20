import { type Account, inList, UNKNOWN } from "./people.ts";
import { selectRules } from "./nested.ts";
import { type Call, type ClassifierDef, callId, callKey } from "./classify/def.ts";
import { type Cmp, type Cond, matchGlob, matchPaths, type PolicyFile, type Resolution, type Rule, type SeatSet, type Verdict } from "./policy.ts";
import { type Finding, SEVERITIES, worst } from "./findings.ts";

export interface ChangedFile {
  path: string;
  previous: string | null;
  status: "added" | "removed" | "modified" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
  protected: boolean;
}
export type DiffClass = "trivial" | "same_intent" | "different";
/** `fingerprint` is the diff fingerprint of the approved commit. */
export interface Approval {
  by: Account;
  fingerprint: string;
}
export interface ReviewerResult {
  state: "pass" | "fail" | "incomplete" | "error" | "none" | "wait";
  severity: "none" | "minimal" | "high" | null;
  at: string | null;
  /** true when `findings["reviewer/code_review"]` is the full list of the Reviewer findings; else the severity line decides */
  findings?: boolean;
}
export interface ClassifierResult {
  status: "ok" | "error" | "incomplete";
  outputs: Record<string, string | number>;
  at: string;
}
export interface EvalInput {
  /** the account, the root file, then the directory files by depth (fewest "/" first, then by path) */
  policies: PolicyFile[];
  files: ChangedFile[];
  authors: Account[];
  openedBy: Account;
  openerCanWrite: boolean;
  canWrite: (a: Account) => boolean;
  base: string;
  visibility: "public" | "private";
  fingerprint: string;
  approvals: Approval[];
  changesRequested: Account[];
  reviewer: ReviewerResult;
  diffs: Record<string, { value: DiffClass; at: string }>;
  /** by call key */
  classifiers: Record<string, ClassifierResult>;
  /** the definition that the policy file at `dir` sees ("" for the root and the account); null when not found */
  defs: (kind: "repo" | "org", name: string, dir: string) => ClassifierDef | null;
  now: Date;
  /** by classifier: "<kind>/<name>" or "reviewer/code_review" */
  findings: Record<string, Finding[]>;
  /** the stored person closes: the login by finding ID */
  closes: Record<string, string>;
  /** the request of `@pr-agents resolve` in this run */
  resolve: { by: Account; ids: string[] } | null;
}
/** `key` is `${from}:${to}`, the 2 diff fingerprints. */
export interface DiffQuestion {
  key: string;
  from: string;
  to: string;
}
export interface Outcome {
  conclusion: "success" | "failure" | "neutral" | "in_progress";
  title: string;
  lines: string[];
  rules: string[];
  seats: { asked: number; filled: number };
  questions: DiffQuestion[];
  /** the calls read with no result, without duplicates, in reading order */
  calls: { key: string; call: Call; dir: string }[];
  /** the rules that the paths and the files above them select, with the dir of their policy file */
  selected: { rule: Rule; dir: string }[];
  /** the rules whose paths match a file of the PR, also when their own if is false; their classifiers keep their findings */
  matched: { rule: Rule; dir: string }[];
  /** 1 line for each advisory call of the rules that apply */
  advisory: string[];
  /** new person closes that the lists allow */
  closes: { id: string; classifier: string; by: Account }[];
  refused: { id: string; by: Account; text: string }[];
  /** true only on success when every rule that decides says bot: approves */
  approves: boolean;
  /** by approver: an approval counts for every rule that asks for seats, is stale for at least one, or the run did not decide its `reuse` */
  approvalState: Record<Account, "counts" | "stale" | "open">;
}

export const MAX_FILES = 2000;
const ORDER: Record<string, string[]> = {
  "reviewer/code_review.severity": ["none", "minimal", "high"],
  "reviewer/diff": ["trivial", "same_intent", "different"],
};

type Value = boolean | "none" | "wait";
interface Ctx {
  files: ChangedFile[];
  /** the dir of the policy file of the rule */
  dir: string;
  approval?: Approval;
  /** times of the classifier results read, for max_age */
  reads: string[];
  noResult: string[];
  /** calls of the own if with no result; they count only when the rule is selected */
  asked?: Outcome["calls"];
  /** the calls of the own if read by `= error` / `= incomplete` with no result; asked even when the rule is not selected */
  missing?: Outcome["calls"];
  /** the finding that the if of a findings.resolution set reads */
  finding?: Finding;
}

function compare(fact: string, left: number | string, cmp: Cmp, right: number | string, ord = ORDER[fact]): boolean {
  const [a, b] = ord ? [ord.indexOf(left as string), ord.indexOf(right as string)] : [left, right];
  switch (cmp) {
    case "=": return a === b;
    case "!=": return a !== b;
    case "<": return a < b;
    case "<=": return a <= b;
    case ">": return a > b;
    case ">=": return a >= b;
  }
}

function counts(files: ChangedFile[]) {
  // a rename counts as 1 added and 1 removed file
  const renamed = files.filter((f) => f.status === "renamed").length;
  return {
    files_changed: files.length + renamed,
    files_added: files.filter((f) => f.status === "added").length + renamed,
    files_removed: files.filter((f) => f.status === "removed").length + renamed,
    diff_lines: files.some((f) => f.binary) ? Infinity : files.reduce((n, f) => n + f.additions + f.deletions, 0),
  };
}

const observes = (f: PolicyFile) => f.policy.mode === "observe" || f.policy.rules.every((r) => r.mode === "observe");
/** True when every policy file observes. */
export const isObserve = (policies: PolicyFile[]) => policies.every(observes);

export function evaluate(i: EvalInput): Outcome {
  // pass 1 leaves every person resolve open: its winning overrides give the lists; pass 2 applies the allowed closes
  const first = decide(i, null);
  const out = first.closes.length ? { ...decide(i, new Set(first.closes.map((c) => c.id))), closes: first.closes, refused: first.refused } : first;
  if (!isObserve(i.policies)) return out;
  // "Would wait on ..." as the spec example says, not "Would waiting on ..."
  const title = out.title.replace(/^Waiting /, "wait ").replace(/^Approved:/, "approve:").replace(/^Held /, "be held ");
  return { ...out, conclusion: "neutral", title: `(observe mode) Would ${title[0].toLowerCase()}${title.slice(1)}` };
}

const OBSERVE_RESOLVE = "Approvals is in observe mode, so `@pr-agents resolve` closes nothing.";
const STOPPED = "Approvals stopped early in this run, so `@pr-agents resolve` closes nothing. Write it again later.";
const HIGH = SEVERITIES.indexOf("high");

/** `closed` holds the person closes of this run; null in pass 1, which decides them. */
function decide(i: EvalInput, closed: Set<string> | null): Outcome {
  const questions = new Map<string, DiffQuestion>();
  const calls = new Map<string, Outcome["calls"][number]>();
  const anyProtected = i.files.some((f) => f.protected);
  const canReuse = !anyProtected && i.policies.some((f) => f.policy.rules.some((r) => r.reuse !== undefined || r.override.some((o) => o.reuse !== undefined)));
  // an early stop reads no reuse condition, so this is its answer
  let extra: Partial<Outcome> = { approvalState: Object.fromEntries(i.approvals.map((a) => [a.by, a.fingerprint === i.fingerprint ? "counts" : canReuse ? "open" : "stale"])) };
  const result = (conclusion: Outcome["conclusion"], title: string, lines: string[] = []): Outcome => ({
    conclusion, title, lines, rules: [], seats: { asked: 0, filled: 0 }, advisory: [], selected: [], matched: [], closes: [], refused: [], approves: false, approvalState: {}, ...extra, questions: [...questions.values()], calls: [...calls.values()],
  });
  /** the result of a call, and its key; no key when the definition is not found */
  const classifier = (call: Call, dir: string) => {
    const def = i.defs(call.kind, call.name, dir);
    const key = def && callKey(call, def);
    return { def, key, r: key && Object.hasOwn(i.classifiers, key) ? i.classifiers[key] : undefined };
  };

  // an early stop decides no close; a resolve request gets an answer, a thread resolve is read again in the next run
  const stopped = (o: Outcome): Outcome => ({ ...o, refused: [...new Set(i.resolve?.ids ?? [])].map((id) => ({ id, by: (i.resolve as { by: Account }).by, text: STOPPED })) });
  if (i.files.length > MAX_FILES) return stopped( result("failure", "Change too large to evaluate", [`${i.files.length} files changed; the limit is ${MAX_FILES}.`]));
  const blockers = [...new Set(i.changesRequested)];
  if (blockers.length) return stopped(result("failure", `Changes requested by ${blockers.join(", ")}`));

  // openerCanWrite is the trusted answer for the opener, who may not be in the reviewer permission list
  const canWrite = (a: Account) => (a === i.openedBy ? i.openerCanWrite : i.canWrite(a));
  const people = (forSeat: boolean) => ({ authors: i.authors, openedBy: i.openedBy, canWrite, forSeat });
  const approvedBy = [...new Set(i.approvals.filter((a) => a.fingerprint === i.fingerprint).map((a) => a.by))].filter((a) => inList(a, ["humans"], people(true)));
  const prCounts = counts(i.files);
  const open = (classifier: string) => (i.findings[classifier] ?? []).filter((f) => f.open && !Object.hasOwn(i.closes, f.id) && !closed?.has(f.id));

  function fact(c: Exclude<Cond, boolean | { join: unknown }>, x: Ctx): Value {
    const is = (r: boolean) => (c.cmp === "=" ? r : !r);
    const list = (accounts: Account[]) => {
      // != is element-wise: ANY != X is true when 1 account is not in X, ALL != X when none is; an empty list gives false with =, true with !=
      if (!accounts.length) return c.cmp === "!=";
      const ok = (a: Account) => is(inList(a, c.value as string[], people(false)));
      return c.quant === "ALL" ? accounts.every(ok) : accounts.some(ok);
    };
    const [scope, name] = c.fact.split("/");
    if (c.call) {
      const { def, key, r } = classifier(c.call, x.dir);
      const ask = { key: key as string, call: { ...c.call, output: null }, dir: x.dir };
      // after selection (overrides, reuse) a call goes straight to the shared list
      if (key && !r) x.asked ? x.asked.push(ask) : calls.has(ask.key) || calls.set(ask.key, ask);
      if (key && !r && x.missing && (c.value === "error" || c.value === "incomplete")) x.missing.push(ask);
      if (r) x.reads.push(r.at);
      // only = error and = incomplete read a missing result; no result makes them false
      if (c.value === "error" || c.value === "incomplete") return r?.status === c.value;
      // .severity is no declared output: it reads the worst open finding of an ok result
      const sev = c.call.output === "severity";
      const spec = sev ? { type: "ordinal" as const, values: [...SEVERITIES] as string[] } : def?.outputs[c.call.output as string];
      const v = r?.status !== "ok" ? undefined : sev ? worst(open(`${c.call.kind}/${c.call.name}`)) : r.outputs[c.call.output as string];
      // a word that is not a value of the output, or a number of the wrong type, reads as missing
      const known = spec && v !== undefined && ("values" in spec ? spec.values.includes(v as string) : typeof v === "number");
      if (!known) {
        x.noResult.push(c.fact);
        return "none";
      }
      return compare(c.fact, v, c.cmp, c.value as number | string, spec.type === "ordinal" ? spec.values : undefined);
    }
    switch (c.fact) {
      case "pr/authors": return list(i.authors);
      case "pr/opened_by": return list([i.openedBy]);
      case "pr/approved_by": return c.value === "empty" ? is(approvedBy.length === 0) : list(approvedBy);
      case "pr/base": return is((c.value as string[]).some((p) => matchGlob(i.base, p)));
      case "settings/repo_visibility": return compare(c.fact, i.visibility, c.cmp, c.value as string);
      case "finding/severity": return compare(c.fact, (x.finding as Finding).severity, c.cmp, c.value as string, [...SEVERITIES]);
      case "reviewer/code_review":
      case "reviewer/code_review.severity": {
        if (i.reviewer.state === "wait") return "wait";
        let { state, severity } = i.reviewer;
        if (i.reviewer.findings && (state === "pass" || state === "fail")) {
          // the open Reviewer findings decide, mapped to the 3 words of the severity line
          const w = SEVERITIES.indexOf(worst(open("reviewer/code_review")));
          severity = w >= HIGH ? "high" : w > 0 ? "minimal" : "none";
          state = severity === "high" ? "fail" : "pass";
        }
        const v = c.fact === "reviewer/code_review" ? (state === "none" ? null : state) : severity;
        if (v === null) {
          x.noResult.push("reviewer/code_review");
          return "none";
        }
        if (i.reviewer.at) x.reads.push(i.reviewer.at);
        return compare(c.fact, v, c.cmp, c.value as string);
      }
      case "reviewer/diff": {
        const a = x.approval as Approval;
        const key = `${a.fingerprint}:${i.fingerprint}`;
        const d = i.diffs[key];
        if (!d) {
          questions.set(key, { key, from: a.fingerprint, to: i.fingerprint });
          x.noResult.push("reviewer/diff");
          return "none";
        }
        x.reads.push(d.at);
        return compare(c.fact, d.value, c.cmp, c.value as string);
      }
      default: {
        const n = (scope === "rule" ? counts(x.files) : prCounts)[name as keyof typeof prCounts];
        return compare(c.fact, n, c.cmp, c.value as number);
      }
    }
  }
  function ev(c: Cond, x: Ctx): Value {
    if (typeof c === "boolean") return c;
    if (!("join" in c)) return fact(c, x);
    const vs = c.items.map((item) => ev(item, x));
    const settles = c.join === "OR";
    if (vs.includes(settles)) return settles;
    if (vs.includes("wait")) return "wait";
    if (vs.includes("none")) return "none";
    return !settles;
  }

  // the rules of each enforcing file; when all files observe, all count as enforcing
  const paths = (f: ChangedFile) => (f.previous ? [f.path, f.previous] : [f.path]);
  const enforcing = isObserve(i.policies) ? i.policies : i.policies.filter((f) => !observes(f));
  /** the path as the file at `dir` sees it, or null when the path is not under `dir` */
  const local = (dir: string, p: string) => (!dir ? p : p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : null);
  const matches = (pf: PolicyFile, rule: Rule, p: string) => {
    const lp = local(pf.dir, p);
    return lp !== null && matchPaths(lp, rule.paths);
  };
  const entries = enforcing.flatMap((pf) => {
    // an overwrite rule leaves the files under a deeper enforcing file out of its rule/* facts: that file decides them
    const deeper = enforcing.map((q) => q.dir).filter((d) => d && d !== pf.dir && local(pf.dir, d) !== null);
    const decidedBelow = (p: string) => deeper.some((d) => local(d, p) !== null);
    return pf.policy.rules.filter((rule) => rule.mode !== "observe").map((rule) => {
      const files = i.files.filter((f) => paths(f).some((p) => matches(pf, rule, p)));
      const counted = rule.nested === "overwrite" ? files.filter((f) => paths(f).some((p) => matches(pf, rule, p) && !decidedBelow(p))) : files;
      const x: Ctx = { files: counted, dir: pf.dir, reads: [], noResult: [], asked: [], missing: [] };
      const label = pf.kind === "account" ? `${rule.purpose} (account policy)` : pf.dir ? `${rule.purpose} (${pf.path})` : rule.purpose;
      return { pf, rule, label, x, own: files.length ? ev(rule.if, x) : false, matched: files.length > 0 };
    });
  });

  // for each path of each file, the chain of the files above it picks the rules that decide
  const covered = new Set<ChangedFile>();
  const settled = new Set<ChangedFile>();
  const selected = new Set<Rule>();
  // the rules that would be selected if their missing `= error` / `= incomplete` read true
  const hopeful = new Set<Rule>();
  for (const f of i.files) {
    for (const p of paths(f)) {
      const levels = enforcing
        .filter((pf) => local(pf.dir, p) !== null)
        .map((pf) => entries.filter((e) => e.pf === pf).map((e) => ({ rule: e.rule, match: matches(pf, e.rule, p), own: e.own, missing: !!e.x.missing?.length })));
      if (levels.some((l) => l.some((e) => e.match))) covered.add(f);
      const picked = selectRules(levels.map((l) => l.map((e) => ({ rule: e.rule, applies: e.match && e.own !== false }))));
      if (picked.length) settled.add(f);
      for (const r of picked) selected.add(r);
      for (const r of selectRules(levels.map((l) => l.map((e) => ({ rule: e.rule, applies: e.match && (e.own !== false || e.missing) }))))) hopeful.add(r);
    }
  }

  const applied: { rule: Rule; label: string; verdict: Verdict; reuse?: Cond; x: Ctx }[] = [];
  /** the findings.resolution of the override that won, by rule */
  const lists = new Map<Rule, Resolution | undefined>();
  const noResult: string[] = [];
  let waits = false;
  for (const { rule, label, x, own } of entries) {
    // a rule that is not selected cannot change the verdict, so its calls are not asked, except a missing `= error` / `= incomplete` that could select it
    if (!selected.has(rule)) {
      if (hopeful.has(rule)) for (const c of x.missing ?? []) if (!calls.has(c.key)) calls.set(c.key, c);
      continue;
    }
    for (const c of x.asked ?? []) if (!calls.has(c.key)) calls.set(c.key, c);
    x.asked = undefined;
    if (own === "none") noResult.push(...x.noResult);
    if (own === "wait") waits = true;
    if (own !== true) continue;

    // overrides: the first true one wins; one with no result stops the reading
    let verdict = rule.verdict;
    let reuse = rule.reuse;
    for (const o of rule.override) {
      const v = ev(o.if, x);
      if (v === false) continue;
      if (v === "wait") waits = true;
      if (v === true) {
        verdict = { ...rule.verdict, ...o.verdict };
        reuse = o.reuse ?? rule.reuse;
        if (o.findings) lists.set(rule, o.findings);
      }
      break;
    }
    applied.push({ rule, label, verdict, reuse, x });
  }
  if (!closed) extra = { ...extra, ...decideCloses() };

  /** The spec section "findings.resolution": the person closes of this run that the lists allow. */
  function decideCloses(): Pick<Outcome, "closes" | "refused"> {
    const closes: Outcome["closes"] = [];
    const refused: Outcome["refused"] = [];
    const rules = entries.filter((e) => selected.has(e.rule));
    const allowed = (f: Finding, classifier: string, by: Account) => {
      const onFile = f.file === null ? [] : rules.filter((e) => matches(e.pf, e.rule, f.file as string));
      let says = 0;
      for (const e of onFile.length ? onFile : rules) {
        const list = lists.has(e.rule) ? lists.get(e.rule) : e.rule.findings;
        const sets = list && (list.byClassifier[classifier] ?? list.all);
        if (!sets) continue;
        says++;
        // the first set whose if is true decides; an if with no result stops the reading and refuses
        let from: string[] | null = null;
        for (const s of sets) {
          const v = ev(s.if, { ...e.x, reads: [], noResult: [], asked: undefined, missing: undefined, finding: f });
          if (v === false) continue;
          if (v === true) from = s.from;
          break;
        }
        if (!from || !inList(by, from, people(true))) return false;
      }
      return says > 0;
    };
    const ask = (f: Finding, classifier: string, by: Account, refusal: string) => {
      if (allowed(f, classifier, by)) closes.push({ id: f.id, classifier, by });
      else refused.push({ id: f.id, by, text: refusal });
    };
    const all = Object.keys(i.findings).flatMap((c) => open(c).map((f) => ({ f, c })));
    for (const { f, c } of all) {
      // a thread that a bot or a deleted account (unknown) resolved closes nothing
      if (f.resolvedBy && f.resolvedBy !== UNKNOWN && !f.resolvedBy.startsWith("bot:")) ask(f, c, f.resolvedBy, `Resolved by ${f.resolvedBy}, who is not on the list of this rule`);
    }
    if (i.resolve && isObserve(i.policies)) refused.push({ id: i.resolve.ids.join(" "), by: i.resolve.by, text: OBSERVE_RESOLVE });
    else if (i.resolve) {
      const { by } = i.resolve;
      for (const id of new Set(i.resolve.ids)) {
        if (closes.some((c) => c.id === id)) continue;
        const hit = all.find(({ f }) => f.id === id);
        if (!hit) refused.push({ id, by, text: `${id} is not an open finding of this PR` });
        else ask(hit.f, hit.c, by, `@${by} is not on the list for ${hit.c}`);
      }
    }
    return { closes, refused };
  }
  const advisory = applied.flatMap(({ rule, x }) =>
    rule.advisory.map((call) => {
      const { r } = classifier(call, x.dir);
      const said = !r ? "has not run" : r.status !== "ok" ? r.status : Object.entries(r.outputs).map(([k, v]) => `${k}=${v}`).join(", ");
      return `${callId(call)}: ${said}`;
    }),
  );
  extra = { ...extra, advisory: [...new Set(advisory)], selected: entries.filter((e) => selected.has(e.rule)).map((e) => ({ rule: e.rule, dir: e.pf.dir })),
    matched: entries.filter((e) => e.matched).map((e) => ({ rule: e.rule, dir: e.pf.dir })) };
  if (noResult.length) return result("failure", `${noResult[0]} had no result`);
  const orphans = [...covered].filter((f) => !settled.has(f));
  if (orphans.length) {
    const more = orphans.length > 1 ? ` and ${orphans.length - 1} more` : "";
    return result("failure", `No rule applies to ${orphans[0].path}${more}`, orphans.map((f) => `No rule applies to ${f.path}`));
  }
  if (!covered.size && !anyProtected) return result("neutral", "Nothing to check: no rule covers these files");
  extra = { ...extra, rules: applied.map((a) => a.label) };
  if (waits) return result("in_progress", "Waiting for the Reviewer");

  // combine
  const block = applied.find((a) => a.verdict.bot === "blocks");
  if (block) return result("failure", `Held by the rule '${block.rule.purpose}'`);

  // seats
  const sets: { set: SeatSet; approvers: Account[] }[] = [];
  const reads: { seated: boolean; values: Value[] }[] = [];
  for (const a of applied) {
    // a protected file in the diff drops every approval of another diff, whatever reuse says
    const values = i.approvals.map((ap) => ap.fingerprint === i.fingerprint || (!anyProtected && a.reuse !== undefined && ev(a.reuse, { ...a.x, approval: ap })));
    const approvers = i.approvals.filter((_, k) => values[k] === true).map((ap) => ap.by);
    reads.push({ seated: !!a.verdict.seats?.length, values });
    for (const set of a.verdict.seats ?? []) sets.push({ set, approvers });
  }
  if (anyProtected) sets.push({ set: { count: 1, from: ["humans"] }, approvers: i.approvals.filter((ap) => ap.fingerprint === i.fingerprint).map((ap) => ap.by) });
  // a rule without seats needs no approval, so it decides only when no rule asks for one
  const deciding = reads.some((r) => r.seated) ? reads.filter((r) => r.seated) : reads;
  extra = { ...extra, approvalState: Object.fromEntries(i.approvals.map((ap, k) => {
    const values = deciding.map((r) => r.values[k]);
    if (ap.fingerprint === i.fingerprint) return [ap.by, "counts"];
    return [ap.by, !values.length || values.includes(false) ? "stale" : values.every((v) => v === true) ? "counts" : "open"];
  })) };
  const unknown = i.authors.includes(UNKNOWN);
  const filled = sets.map(({ set, approvers }) => {
    if (unknown && set.from.includes("!pr/authors")) return 0;
    // the opener holds the author seat; inList refuses a bot opener and one without write access
    return Math.min(set.count, [...new Set([i.openedBy, ...approvers])].filter((p) => inList(p, set.from, people(true))).length);
  });
  const who = (s: SeatSet) => s.from.map((f) => (f === "humans" ? "any person" : f.startsWith("!") ? `not ${f.slice(1)}` : f)).join(", ");
  const asked = sets.reduce((n, s) => n + s.set.count, 0);
  const total = filled.reduce((n, f) => n + f, 0);
  const lines = sets.map(({ set }, k) => `Human review from ${who(set)}: ${filled[k]}/${set.count}`);
  extra = { ...extra, seats: { asked, filled: total } };
  const short = sets.map((s, k) => (filled[k] < s.set.count ? k : -1)).filter((k) => k >= 0);
  if (short.some((k) => unknown && sets[k].set.from.includes("!pr/authors"))) {
    return result("failure", "Cannot tell who pushed this change", [...lines, "Nobody can tell who made a push to this PR. To clear this, open a new PR from the same branch."]);
  }
  if (short.length) {
    const k = short[0];
    return result("failure", `Waiting on human review from ${who(sets[k].set)} (${filled[k]}/${sets[k].set.count})`, lines);
  }

  // max_age: the oldest classifier result read against the shortest max_age
  const ages = applied.map((a) => a.verdict.maxAgeMs).filter((m) => typeof m === "number");
  const times = applied.flatMap((a) => a.x.reads).map((t) => Date.parse(t));
  if (ages.length && times.length && i.now.getTime() - Math.min(...times) > Math.min(...ages)) {
    return result("failure", "Results are older than the policy allows", [...lines, `The oldest result is from ${new Date(Math.min(...times)).toISOString()}.`]);
  }
  extra = { ...extra, approves: applied.length > 0 && applied.every((a) => a.verdict.bot === "approves") };
  return result("success", `Approved: ${total} of ${asked} seats filled`, lines);
}
