import { type ApprovalsInput, type ApprovalsResult, approvalsInputSchema, approvalsNoticeSchema } from "../../../core/src/approvals.ts";
import type { RunContext } from "../../../core/src/artifacts.ts";
import { cleanCheckout } from "../../../core/src/checkout.ts";
import { BudgetReached, CapReached, type PermissionRule, type Runner, TimeReached } from "../../../core/src/opencode.ts";
import { type ClassifierResult, evaluate, type Outcome } from "../evaluate.ts";
import { mergeAnswer } from "../findings.ts";
import { callsOf } from "../policy.ts";
import { type Call, callId, callKey } from "./def.ts";
import { defLookup, findKey } from "./lookup.ts";
import { classifierPrompt, readAnswer } from "./prompt.ts";

type Answer = NonNullable<ApprovalsResult["classifiers"]>[number];
const MAX_ROUNDS = 8;
const MAX_ANSWERS = 32;
/** the agent job is stopped at 25 minutes; this leaves time to hand the answers back */
export const WORK_MS = 20 * 60_000;
export const DENY_ALL: PermissionRule[] = [{ action: "*", resource: "*", effect: "deny" }];
const READ = ["read", "grep", "glob"];
const HIDDEN = [".pr-agents/**", "**/.pr-agents/**", "CLAUDE.md", "**/CLAUDE.md", "AGENTS.md", "**/AGENTS.md"];
/** The tool `code`: read-only in the PR checkout; the last matching rule wins. The hidden files are also deleted from the checkout first. */
const CODE: PermissionRule[] = [
  ...DENY_ALL,
  ...READ.map((action) => ({ action, resource: "*", effect: "allow" as const })),
  ...READ.flatMap((action) => HIDDEN.map((resource) => ({ action, resource, effect: "deny" as const }))),
  ...["shell", "edit", "write", "webfetch"].map((action) => ({ action, resource: "*", effect: "deny" as const })),
];

/**
 * Evaluates, asks the calls that the next step needs in parallel, and evaluates again, at most 8 rounds.
 * At the cap it stops: the calls not asked stay without a result, and every answer gets `capReached`.
 * `dir` is the PR checkout of the agent job; `now` stamps the results. After `deadline` (the run deadline) no round starts,
 * and no session runs past it: a session stopped there reads `incomplete`, and the answers already given are kept.
 */
export async function runClassifiers(context: RunContext, oc: Runner, now: Date, dir: string, deadline = Date.now() + WORK_MS): Promise<Answer[]> {
  if (approvalsNoticeSchema.safeParse(context.input).success) return [];
  const input = approvalsInputSchema.parse(context.input) as ApprovalsInput;
  const { policies, defs, eval: ev } = input;
  if (!Array.isArray(policies)) return [];
  const lookup = defLookup(defs);
  const results: Record<string, ClassifierResult> = { ...input.classifiers };
  const out: Answer[] = [];
  // the answers merged as publish merges them, so the same calls are asked
  const findings = structuredClone(input.findings);
  const pr = {
    title: context.pr.title, body: context.pr.body, author: context.pr.author, files: ev.files.map((f) => f.path), diff: input.pr.diff, cut: input.pr.cut,
    approvals: [...new Set(ev.approvals.filter((a) => a.fingerprint === ev.fingerprint).map((a) => a.by))], reviewers: input.pr.reviewers,
  };
  const trigger = context.command ? `@pr-agents ${context.command.name}` : context.trigger;
  let capped = false;
  let cleaned = false;
  let selected: Outcome["selected"] = [];
  const keyOf = (c: Call, d: string) => {
    const def = lookup(c.kind, c.name, d);
    return def && callKey(c, def);
  };

  const ask = async ({ key, call, dir: at }: Outcome["calls"][number]): Promise<Answer | null> => {
    const ref = findKey(defs, call.kind, call.name, at) as string;
    const def = defs[ref];
    const none = { key, ref, outputs: {}, costUsd: 0 };
    // collect refuses a policy file that names a broken definition, so this is only a guard
    if ("error" in def) return { ...none, status: "error" };
    // the classifier did not see the whole change
    if (pr.cut && !def.tools.includes("code")) return { ...none, status: "incomplete" };
    const rules = selected.filter(({ rule: r, dir: d }) =>
      [r.if, r.reuse, ...r.override.flatMap((o) => [o.if, o.reuse])].flatMap(callsOf).concat(r.advisory).some((c) => keyOf(c, d) === key)).map(({ rule }) => rule);
    const code = def.tools.includes("code");
    if (code && !cleaned) (cleanCheckout(dir, { classifier: true }), (cleaned = true));
    const last = input.state.classifiers[key];
    const open = (input.state.findings[`${call.kind}/${def.name}`] ?? []).filter((f) => f.open);
    const before = oc.costUsd();
    // shortcut: the cost is the run cost while the session ran, so parallel sessions count each other; exact needs a cost from Runner.ask
    const cost = () => Math.max(0, oc.costUsd() - before);
    try {
      const text = await oc.ask({
        name: callId(call), model: def.model, budgetUsd: def.budget.cost, deadline: Math.min(Date.now() + def.budget.time * 1000, deadline),
        permissions: code ? CODE : DENY_ALL,
        prompt: classifierPrompt({
          def, call, pr, trigger, rules: rules.map((r) => ({ purpose: r.purpose, paths: r.paths })),
          last: last ? { status: last.status, outputs: last.outputs, at: last.at } : null,
          open: open.map(({ id, severity, file, title }) => ({ id, severity, file, title })),
        }),
      });
      return { ...none, ...readAnswer(text, def, pr.files, open.map((f) => f.id)), costUsd: cost() };
    } catch (e) {
      if (e instanceof CapReached) return ((capped = true), null);
      return { ...none, status: e instanceof BudgetReached || e instanceof TimeReached ? "incomplete" : "error", costUsd: cost() };
    }
  };

  for (let round = 0; round < MAX_ROUNDS && !capped && Date.now() < deadline; round++) {
    const o = evaluate({ ...ev, policies, canWrite: (a) => ev.canWrite.includes(a), classifiers: results, defs: lookup, now,
      findings, closes: input.state.closes, resolve: input.resolve && "ids" in input.resolve ? input.resolve : null });
    selected = o.selected;
    // round 1 also asks the advisory calls and every call of a rule with run: parallel
    const upfront = round > 0 ? [] : selected.flatMap(({ rule, dir: d }) =>
      [...rule.advisory, ...(rule.run === "parallel" ? [rule.if, ...rule.override.map((x) => x.if)].flatMap(callsOf) : [])].flatMap((c) => {
        const key = keyOf(c, d);
        return key && !Object.hasOwn(results, key) ? [{ key, call: { ...c, output: null }, dir: d }] : [];
      }));
    const todo = [...new Map([...o.calls, ...upfront].map((c) => [c.key, c])).values()].slice(0, MAX_ANSWERS - out.length);
    if (!todo.length) break;
    for (const a of await Promise.all(todo.map(ask))) {
      if (!a) continue;
      out.push(a);
      results[a.key] = { status: a.status, outputs: a.outputs, at: now.toISOString() };
      if (a.status === "ok") mergeAnswer(findings, a.key.slice(0, a.key.indexOf("(")), a, input.state.closes);
    }
  }
  return capped ? out.map((a) => ({ ...a, capReached: true })) : out;
}
