import { type ClassifierResult, type DiffClass, evaluate, isObserve, MAX_FILES, type Outcome } from "../../approvals/src/evaluate.ts";
import { type Call, callKey } from "../../approvals/src/classify/def.ts";
import { defLookup, type Defs, findKey } from "../../approvals/src/classify/lookup.ts";
import { readAnswer } from "../../approvals/src/classify/prompt.ts";
import { callsOf, type PolicyFile, type Rule } from "../../approvals/src/policy.ts";
import { type ApprovalsInput, approvalsInputSchema, approvalsNoticeSchema, type ApprovalsResult, type ApprovalsState, carryState } from "./approvals.ts";
import { type ClassifierNotes, OPT_OUT_CHECK, overrideWarnings, renderCheck, renderComment } from "./approvals-render.ts";
import type { AgentResult, RunContext } from "./artifacts.ts";
import type { GitHub, PrData } from "./github.ts";
import { safeText } from "./review-render.ts";
import { optedOut } from "./route.ts";
import { encodeState } from "./state.ts";
import type { Store } from "./store.ts";
import { AGENTS } from "./types.ts";

export type ApprovalsPublishGitHub = Pick<GitHub, "pr" | "checkRun" | "upsertComment" | "readState" | "addLabel" | "removeLabel" | "repoLabels"
  | "deleteComment" | "requestReviewers" | "removeReviewers" | "commitAuthor">;
type Answer = NonNullable<ApprovalsResult["classifiers"]>[number];
type Requests = { comment: string[]; labels: { add: string[]; remove: string[] }; reviewers: { add: string[]; remove: string[] } };

const NAME = AGENTS.approvals.checkName!;
const WORDS: string[] = ["trivial", "same_intent", "different"] satisfies DiffClass[];
/** Blocks: it sits on a commit that is not the head anymore, but a check must never pass by mistake. */
const SUPERSEDED_CHECK = {
  conclusion: "action_required", title: "Superseded by a newer push", summary: "The run of the newer head commit gives the verdict.",
} as const;
const MAX_LABELS = 8;
const MAX_REVIEWERS = 8;
const MAX_COMMENT = 5000;
const RESERVED_LABEL = /^(pr-agents|approvals:)/i;

/** Each call of a rule, and whether it is only advisory. */
const ruleCalls = (r: Rule): { call: Call; advisory: boolean }[] => [
  ...[r.if, r.reuse, ...r.override.flatMap((o) => [o.if, o.reuse])].flatMap(callsOf).map((call) => ({ call, advisory: false })),
  ...r.advisory.map((call) => ({ call, advisory: true })),
];
const classifierOf = (c: Call) => `${c.kind}/${c.name}`;
const resultLine = (key: string, r: ClassifierResult) =>
  `${key.slice(0, key.lastIndexOf("#"))}: ${r.status === "ok" ? Object.entries(r.outputs).map(([k, v]) => `${k}=${v}`).join(", ") || "ok" : r.status}`;

/** Every call key that the policy files name, with the `defs` keys it resolves to; `advisory` when only advisory lists name it. */
function namedCalls(policies: PolicyFile[], defs: Defs): Map<string, { refs: Set<string>; advisory: boolean }> {
  const out = new Map<string, { refs: Set<string>; advisory: boolean }>();
  for (const pf of policies) for (const r of pf.policy.rules) for (const { call, advisory } of ruleCalls(r)) {
    const ref = findKey(defs, call.kind, call.name, pf.dir);
    const def = ref === undefined ? undefined : defs[ref];
    if (!ref || !def || "error" in def) continue;
    const key = callKey(call, def);
    const was = out.get(key) ?? { refs: new Set<string>(), advisory: true };
    out.set(key, { refs: was.refs.add(ref), advisory: was.advisory && advisory });
  }
  return out;
}

/** The answer checked again, since the agent job is untrusted: a ref or a key that does not fit, a word or a tool the definition does not have is incomplete. */
function checkAnswer(a: Answer, named: ReturnType<typeof namedCalls>, defs: Defs): { status: ClassifierResult["status"]; outputs: ClassifierResult["outputs"]; requests?: Partial<Requests> } {
  const def = Object.hasOwn(defs, a.ref) ? defs[a.ref] : undefined;
  if (!named.get(a.key)?.refs.has(a.ref) || !def || "error" in def) return { status: "incomplete", outputs: {} };
  if (a.status !== "ok") return { status: a.status, outputs: {} };
  const { comment, labels, reviewers } = a;
  const r = readAnswer(JSON.stringify({ ...a.outputs, comment, labels, reviewers }), def);
  const { status, outputs, ...asked } = r;
  return { status, outputs, requests: { ...asked, comment: asked.comment === undefined ? undefined : [asked.comment] } };
}

/** Drops results until the state marker fits: advisory and unnamed calls first, then the oldest. */
function trim(state: ApprovalsState, named: ReturnType<typeof namedCalls>) {
  const fits = () => {
    try {
      return !!encodeState(state);
    } catch {
      return false;
    }
  };
  const rank = (k: string) => (named.get(k)?.advisory === false ? 1 : 0);
  const order = Object.entries(state.classifiers).sort(([ka, a], [kb, b]) => rank(ka) - rank(kb) || Date.parse(a.at) - Date.parse(b.at));
  for (const [k] of order) {
    if (fits()) return;
    delete state.classifiers[k];
  }
}

const outcome = (conclusion: Outcome["conclusion"], title: string, lines: string[] = []): Outcome =>
  ({ conclusion, title, lines, rules: [], seats: { asked: 0, filled: 0 }, questions: [], calls: [], selected: [], advisory: [], closes: [], refused: [] });

/**
 * Trusted: decides and writes the Approvals check. The input comes only from the context, which collect wrote;
 * from the untrusted result only the answers to the questions of collect count.
 */
export async function publishApprovals(i: {
  context: RunContext;
  /** null: the agent job failed, or its result is not valid. */
  result: AgentResult | null;
  runUrl: string; gh: ApprovalsPublishGitHub; store: Pick<Store, "saveDecision">; now?: () => Date;
}): Promise<{ status: "done" | "invalid_result" | "skipped"; githubError: unknown }> {
  const { context, result, gh } = i;
  const { number, headSha } = context.pr;
  const now = (i.now ?? (() => new Date()))();
  // Not there when collect failed.
  const input = approvalsInputSchema.safeParse(context.input).data;
  const notice = approvalsNoticeSchema.safeParse(context.input).data;
  let status: "done" | "invalid_result" = "done";
  let commentId = (input ?? notice)?.state.commentId ?? null;
  let githubError: unknown;

  try {
    // The notice of prepare needs no answer, so it does not wait for the agent job.
    if (notice) {
      await gh.checkRun(headSha, { name: NAME, conclusion: "action_required", ...notice.notice, text: encodeState(notice.state) });
      return { status: "skipped", githubError: undefined };
    }
    const usable = input && result && result.status !== "failed";
    // An Approvals result has only answers: a check of the untrusted job must not reach GitHub.
    if (usable && (result.actions.length || result.state !== undefined)) status = "invalid_result";
    else if (usable) return await decide(input, result);
  } catch (e) {
    githubError = e;
  }

  // collect already added the push of this run to its state. Without that state, read it as collect does.
  try {
    const carried = input ?? notice;
    const state = carried
      ? carryState(carried.state, null)
      : carryState(await gh.readState("approvals", number), context.push ? { ...context.push, by: context.actor.login } : null);
    await gh.checkRun(headSha, {
      name: NAME, conclusion: "failure", title: "Approvals did not finish: the run failed", summary: `See the [log](${i.runUrl}).`,
      text: encodeState({ ...state, commentId: commentId ?? state.commentId }),
    });
  } catch (e) {
    console.error(`::error::The check could not be written: ${(e as Error).message.slice(0, 500).replaceAll("\n", " ")}`);
    githubError ??= e;
  }
  return { status, githubError };

  async function decide(input: ApprovalsInput, result: AgentResult) {
    const state: ApprovalsState = structuredClone(input.state);
    const asked = new Set(input.questions.map((q) => q.key));
    for (const a of result.approvals?.answers ?? []) {
      if (asked.has(a.key) && WORDS.includes(a.value)) state.diffs[a.key] = { value: a.value as DiffClass, at: now.toISOString() };
    }
    const policies = Array.isArray(input.policies) ? input.policies : [];
    const named = namedCalls(policies, input.defs);
    const read: Record<string, ClassifierResult> = { ...input.classifiers };
    const kept: { key: string; costUsd: number; result: ClassifierResult; requests?: Partial<Requests> }[] = [];
    // an answer for a call that no policy names is dropped
    for (const a of result.approvals?.classifiers ?? []) {
      if (!named.has(a.key) || kept.some((k) => k.key === a.key)) continue;
      const { requests, ...r } = checkAnswer(a, named, input.defs);
      const res = { ...r, at: now.toISOString() };
      read[a.key] = res;
      state.classifiers[a.key] = { ...res, fingerprint: input.eval.fingerprint };
      kept.push({ key: a.key, costUsd: a.costUsd, result: res, requests });
    }
    trim(state, named);
    // The newest check with the name decides, so a newer push or the marker must win over this run.
    const pr = await gh.pr(number);
    if (pr.headSha !== headSha) {
      // No verdict for an old head, but its push must reach the record, or the run of the newer push sees a gap.
      await gh.checkRun(headSha, { name: NAME, ...SUPERSEDED_CHECK, text: encodeState(state) });
      return { status: "skipped" as const, githubError: undefined };
    }
    if (optedOut("approvals", pr.body)) {
      await gh.checkRun(headSha, { name: NAME, ...OPT_OUT_CHECK, text: encodeState(state) });
      return { status: "skipped" as const, githubError: undefined };
    }

    const { headPolicyErrors } = input;
    let o: Outcome;
    if (!input.policies) o = outcome("neutral", "No policy file");
    else if (!Array.isArray(input.policies)) o = outcome("failure", input.policies.title ?? "The policy file cannot be used", input.policies.errors.slice(0, 1));
    else {
      o = evaluate({ ...input.eval, policies, diffs: state.diffs, canWrite: (a) => input.eval.canWrite.includes(a), classifiers: read, defs: defLookup(input.defs), now, findings: {}, closes: {}, resolve: null });
      if (headPolicyErrors?.length && !isObserve(policies) && o.conclusion === "success") o = { ...o, conclusion: "failure", title: "This change breaks the policy file" };
    }

    const notes: string[] = [];
    // the classifiers and the call keys that the selected rules name; only they apply tools and keep theirs
    const lookup = defLookup(input.defs);
    const selectedCalls = o.selected.flatMap(({ rule, dir }) => ruleCalls(rule).map(({ call }) => ({ call, def: lookup(call.kind, call.name, dir) })));
    const live = new Set(selectedCalls.map(({ call }) => classifierOf(call)));
    const liveKeys = new Set(selectedCalls.flatMap(({ call, def }) => (def ? [callKey(call, def)] : [])));
    if (Array.isArray(input.policies)) {
      if (!isObserve(policies) && !pr.isFork) await applyTools(kept.filter((k) => liveKeys.has(k.key)), pr, state, notes);
      // these stop the evaluation before the rules are selected
      if (!input.eval.changesRequested.length && input.eval.files.length <= MAX_FILES) await cleanUp(live, state, notes);
      notes.push(...overrideWarnings(policies));
      trim(state, named);
    } else if (input.policies === null) await cleanUp(live, state, notes);
    // budget warnings only for the classifiers that a selected rule names
    const liveRefs = new Set(o.selected.flatMap(({ rule, dir }) => ruleCalls(rule).flatMap(({ call }) => findKey(input.defs, call.kind, call.name, dir) ?? [])));
    for (const [ref, d] of Object.entries(input.defs)) if (liveRefs.has(ref) && !("error" in d)) notes.push(...d.warnings.map((w) => `${ref.replace(/@$/, "")}: ${w}`));
    // an early cap gives no answer at all
    if (result.status === "cap_reached" || result.approvals?.classifiers?.some((a) => a.capReached)) notes.push("The cost cap of the run was reached");
    const c: ClassifierNotes = {
      // costUsd of 1 call can be too high in a parallel round, so it is shown for each call and never summed
      lines: [
        ...kept.map(({ key, costUsd, result: r }) => `${resultLine(key, r)} ($${costUsd < 0.01 ? costUsd.toFixed(4) : costUsd.toFixed(3)})`),
        // the carried results of this evaluation, from an earlier run
        ...Object.entries(input.classifiers).filter(([key]) => liveKeys.has(key) && !kept.some((k) => k.key === key)).map(([key, r]) => `${resultLine(key, r)} (earlier run)`),
      ],
      notes,
    };

    // neutral passes on GitHub. in_progress is not a verdict yet, so it starts no comment.
    if (commentId !== null || o.conclusion === "failure") {
      // Before the check, so the check keeps the ID also of a comment that had to be posted again.
      commentId = state.commentId = await gh.upsertComment(number, commentId, renderComment(o, headPolicyErrors, c));
    }
    const check = renderCheck(o, headPolicyErrors, state, c);
    await gh.checkRun(headSha, { name: NAME, conclusion: o.conclusion, ...check });

    const { reviewer } = input.eval;
    // Without Supabase the check still counts.
    await i.store.saveDecision({
      run_id: context.runId, repo: context.repo, pr: number, head_sha: headSha, mode: policies.length && isObserve(policies) ? "observe" : "enforce",
      conclusion: o.conclusion, title: check.title, rules: o.rules, seats_asked: o.seats.asked, seats_filled: o.seats.filled,
      reviewer: reviewer.severity ? `${reviewer.state}/${reviewer.severity}` : reviewer.state, classifiers: read,
    });
    return { status: "done" as const, githubError: undefined };
  }

  /** The tool requests of the answers, merged for each classifier and checked against the hard limits. A refused request is 1 note; the run goes on. */
  async function applyTools(kept: { key: string; requests?: Partial<Requests> }[], pr: PrData, state: ApprovalsState, notes: string[]) {
    const asks = new Map<string, Requests>();
    for (const { key, requests } of kept) {
      if (!requests) continue;
      const name = key.slice(0, key.indexOf("("));
      const r = asks.get(name) ?? { comment: [], labels: { add: [], remove: [] }, reviewers: { add: [], remove: [] } };
      r.comment.push(...(requests.comment ?? []));
      for (const t of ["labels", "reviewers"] as const) {
        r[t].add.push(...(requests[t]?.add ?? []));
        r[t].remove.push(...(requests[t]?.remove ?? []));
      }
      asks.set(name, r);
    }
    // GitHub logins do not depend on case
    const has = (list: string[], l: string) => list.some((x) => x.toLowerCase() === l.toLowerCase());
    let headAuthor: string | null | undefined;
    for (const [c, r] of asks) {
      const own = state.tools[c] ?? { commentId: null, labels: [], reviewers: [] };
      const refuse = (what: string, items: string[], why: string) => {
        if (items.length) notes.push(`${c}: refused the ${what} ${[...new Set(items)].join(", ")}: ${why}`);
      };
      const step = async (tool: string, run: () => Promise<void>) => {
        try {
          await run();
        } catch (e) {
          notes.push(`${c}: the tool ${tool} failed: ${(e as Error).message.slice(0, 200)}`);
        }
      };
      await step("comment", async () => {
        if (!r.comment.length) return;
        const text = r.comment.join("\n\n");
        if (text.length > MAX_COMMENT) notes.push(`${c}: refused the comment: it is over ${MAX_COMMENT.toLocaleString("en-US")} characters`);
        else own.commentId = await gh.upsertComment(number, own.commentId, `### Classifier ${c}\n\n${safeText(text)}`);
      });
      await step("labels", async () => {
        // GitHub label names do not depend on case either
        const remove = r.labels.remove.map((l) => l.trim());
        refuse("label removals", remove.filter((l) => !has(own.labels, l)), "this classifier did not add them");
        for (const l of own.labels.filter((x) => has(remove, x))) {
          await gh.removeLabel(number, l);
          own.labels = own.labels.filter((x) => x !== l);
        }
        let add = r.labels.add.map((l) => l.trim()).filter((l) => !has(own.labels, l));
        refuse("labels", add.filter((l) => RESERVED_LABEL.test(l)), "a label cannot start with pr-agents or approvals:");
        // a label already on the PR is not its own, so it never removes it
        add = add.filter((l) => !RESERVED_LABEL.test(l) && !has(pr.labels, l));
        if (!add.length) return;
        const exist = await gh.repoLabels();
        const spelling = (l: string) => exist.find((x) => x.toLowerCase() === l.toLowerCase());
        refuse("labels", add.filter((l) => !spelling(l)), "they do not exist in the repo");
        add = [...new Set(add.flatMap((l) => spelling(l) ?? []))];
        const room = Math.max(MAX_LABELS - own.labels.length, 0);
        refuse("labels", add.slice(room), `over the limit of ${MAX_LABELS}`);
        for (const l of add.slice(0, room)) {
          await gh.addLabel(number, l);
          own.labels.push(l);
        }
      });
      await step("reviewers", async () => {
        refuse("reviewer removals", r.reviewers.remove.filter((l) => !has(own.reviewers, l)), "this classifier did not request them");
        const mine = own.reviewers.filter((l) => has(r.reviewers.remove, l));
        if (mine.length) {
          await gh.removeReviewers(number, mine);
          own.reviewers = own.reviewers.filter((l) => !mine.includes(l));
        }
        let add = [...new Set(r.reviewers.add)].filter((l) => !has(own.reviewers, l));
        if (!add.length) return;
        if (headAuthor === undefined) headAuthor = await gh.commitAuthor(headSha);
        const never = [pr.author.login, ...(headAuthor ? [headAuthor] : [])];
        refuse("reviewers", add.filter((l) => has(never, l)), "the author of the head commit or of the PR cannot be requested");
        // an already requested reviewer is not its own
        add = add.filter((l) => !has(never, l) && !has(pr.reviewers, l));
        const room = Math.max(MAX_REVIEWERS - own.reviewers.length, 0);
        refuse("reviewers", add.slice(room), `over the limit of ${MAX_REVIEWERS}`);
        if (add.slice(0, room).length) {
          await gh.requestReviewers(number, add.slice(0, room));
          own.reviewers.push(...add.slice(0, room));
        }
      });
      if (own.commentId !== null || own.labels.length || own.reviewers.length) state.tools[c] = own;
      else delete state.tools[c];
    }
  }

  /** A classifier that no selected rule names any more loses its comment, its labels and its reviewers. */
  async function cleanUp(live: Set<string>, state: ApprovalsState, notes: string[]) {
    for (const [c, own] of Object.entries(state.tools)) {
      if (live.has(c)) continue;
      try {
        if (own.commentId !== null) await gh.deleteComment(own.commentId);
        for (const l of own.labels) await gh.removeLabel(number, l);
        if (own.reviewers.length) await gh.removeReviewers(number, own.reviewers);
        delete state.tools[c];
      } catch (e) {
        notes.push(`${c}: the clean-up failed: ${(e as Error).message.slice(0, 200)}`);
      }
    }
  }
}
