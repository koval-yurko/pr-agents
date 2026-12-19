import { type ApprovalsInput, type ApprovalsResult, approvalsInputSchema, approvalsNoticeSchema } from "../../../core/src/approvals.ts";
import type { RunContext } from "../../../core/src/artifacts.ts";
import { BudgetReached, CapReached, type PermissionRule, type Runner, TimeReached } from "../../../core/src/opencode.ts";
import { type ClassifierResult, evaluate, type Outcome } from "../evaluate.ts";
import { callsOf } from "../policy.ts";
import { callId, callKey } from "./def.ts";
import { defLookup, findKey } from "./lookup.ts";
import { classifierPrompt, readAnswer } from "./prompt.ts";

type Answer = NonNullable<ApprovalsResult["classifiers"]>[number];
const MAX_ROUNDS = 8;
const MAX_ANSWERS = 32;
const DENY_ALL: PermissionRule[] = [{ action: "*", resource: "*", effect: "deny" }];
const READ = ["read", "grep", "list", "glob"];
const HIDDEN = [".pr-agents/**", "**/.pr-agents/**", "CLAUDE.md", "**/CLAUDE.md", "AGENTS.md", "**/AGENTS.md"];
/** The tool `code`: read-only in the PR checkout; the last matching rule wins. */
const CODE: PermissionRule[] = [
  ...DENY_ALL,
  ...READ.map((action) => ({ action, resource: "*", effect: "allow" as const })),
  ...READ.flatMap((action) => HIDDEN.map((resource) => ({ action, resource, effect: "deny" as const }))),
  ...["bash", "shell", "edit", "write", "webfetch"].map((action) => ({ action, resource: "*", effect: "deny" as const })),
];

/**
 * Evaluates, asks the calls that the next step needs in parallel, and evaluates again, at most 8 rounds.
 * At the cap it stops: the calls not asked stay without a result, and every answer gets `capReached`.
 */
export async function runClassifiers(context: RunContext, oc: Runner, now: Date): Promise<Answer[]> {
  if (approvalsNoticeSchema.safeParse(context.input).success) return [];
  const input = approvalsInputSchema.parse(context.input) as ApprovalsInput;
  const { policies, defs, eval: ev } = input;
  if (!Array.isArray(policies)) return [];
  const lookup = defLookup(defs);
  const results: Record<string, ClassifierResult> = { ...input.classifiers };
  const out: Answer[] = [];
  const pr = {
    title: context.pr.title, body: context.pr.body, author: context.pr.author, files: ev.files.map((f) => f.path), diff: input.pr.diff, cut: input.pr.cut,
    approvals: [...new Set(ev.approvals.filter((a) => a.fingerprint === ev.fingerprint).map((a) => a.by))], reviewers: input.pr.reviewers,
  };
  const trigger = context.command ? `@pr-agents ${context.command.name}` : context.trigger;
  let capped = false;

  const ask = async ({ key, call, dir }: Outcome["calls"][number]): Promise<Answer | null> => {
    const ref = findKey(defs, call.kind, call.name, dir) as string;
    const def = defs[ref];
    const none = { key, ref, outputs: {}, costUsd: 0 };
    // collect refuses a policy file that names a broken definition, so this is only a guard
    if ("error" in def) return { ...none, status: "error" };
    // the classifier did not see the whole change
    if (pr.cut && !def.tools.includes("code")) return { ...none, status: "incomplete" };
    const rules = policies.flatMap((pf) => pf.policy.rules.filter((r) =>
      [r.if, r.reuse, ...r.override.flatMap((o) => [o.if, o.reuse])].flatMap(callsOf).concat(r.advisory).some((c) => {
        const d = lookup(c.kind, c.name, pf.dir);
        return d !== null && callKey(c, d) === key;
      })));
    const last = input.state.classifiers[key];
    const before = oc.costUsd();
    // shortcut: the cost is the run cost while the session ran, so parallel sessions count each other; exact needs a cost from Runner.ask
    const cost = () => Math.max(0, oc.costUsd() - before);
    try {
      const text = await oc.ask({
        name: callId(call), model: def.model, budgetUsd: def.budget.cost, deadline: now.getTime() + def.budget.time * 1000,
        permissions: def.tools.includes("code") ? CODE : DENY_ALL,
        prompt: classifierPrompt({
          def, call, pr, trigger, rules: rules.map((r) => ({ purpose: r.purpose, paths: r.paths })),
          last: last ? { status: last.status, outputs: last.outputs, at: last.at } : null,
        }),
      });
      return { ...none, ...readAnswer(text, def), costUsd: cost() };
    } catch (e) {
      if (e instanceof CapReached) return ((capped = true), null);
      return { ...none, status: e instanceof BudgetReached || e instanceof TimeReached ? "incomplete" : "error", costUsd: cost() };
    }
  };

  for (let round = 0; round < MAX_ROUNDS && !capped; round++) {
    const o = evaluate({ ...ev, policies, canWrite: (a) => ev.canWrite.includes(a), classifiers: results, defs: lookup, now });
    const todo = [...new Map([...o.calls, ...(round === 0 ? o.upfront : [])].map((c) => [c.key, c])).values()].slice(0, MAX_ANSWERS - out.length);
    if (!todo.length) break;
    for (const a of await Promise.all(todo.map(ask))) {
      if (!a) continue;
      out.push(a);
      results[a.key] = { status: a.status, outputs: a.outputs, at: now.toISOString() };
    }
  }
  return capped ? out.map((a) => ({ ...a, capReached: true })) : out;
}
