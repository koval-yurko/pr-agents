import { type ClassifierResult, type DiffClass, evaluate, isObserve, MAX_FILES, type Outcome } from "../../approvals/src/evaluate.ts";
import { type Call, callKey } from "../../approvals/src/classify/def.ts";
import { defLookup, type Defs, findKey } from "../../approvals/src/classify/lookup.ts";
import { readAnswer } from "../../approvals/src/classify/prompt.ts";
import { type Asked, type Finding, hasThread, mergeAnswer, NO_THREAD } from "../../approvals/src/findings.ts";
import { callsOf, type PolicyFile, type Rule } from "../../approvals/src/policy.ts";
import { type ApprovalsInput, approvalsInputSchema, approvalsNoticeSchema, type ApprovalsResult, type ApprovalsState, carryState } from "./approvals.ts";
import { type ClassifierNotes, OPT_OUT_CHECK, overrideWarnings, renderCheck, renderComment, titleText } from "./approvals-render.ts";
import type { AgentResult, RunContext } from "./artifacts.ts";
import { type GitHub, InvalidReviewComment, type PrData } from "./github.ts";
import { plainText, safeText } from "./review-render.ts";
import { optedOut } from "./route.ts";
import { encodeState } from "./state.ts";
import type { Store } from "./store.ts";
import { AGENTS } from "./types.ts";

export type ApprovalsPublishGitHub = Pick<GitHub, "pr" | "checkRun" | "upsertComment" | "readState" | "addLabel" | "removeLabel" | "repoLabels"
  | "deleteComment" | "requestReviewers" | "removeReviewers" | "commitAuthor" | "createReviewComment" | "resolveThread" | "comment" | "approveReview" | "dismissReview">;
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
const MAX_THREADS = 16;
const REVIEWER = "reviewer/code_review";
/** createReviewComment gives no thread ID; collect reads the real one by the marker, and only needs to know that a thread exists. */
const NEW_THREAD = "new";
const THREAD_REFUSAL = "Resolved by ";
const SUPERSEDED_REPLY = "A newer push replaced this run, so `@pr-agents resolve` closed nothing. Write the command again.";
const OPTED_OUT_REPLY = "Approvals is turned off in the PR description, so `@pr-agents resolve` closes nothing.";
const REUSE_OPEN = "This approval came before the newest push. If a rule has `reuse`, the approval can still count, but this run did not decide that. To approve the newest commit, post `@pr-agents approve` again.";
/** The reply to `@pr-agents approve`. An approval of another diff is stale only when this run read every `reuse` and one dropped it; without an outcome nothing was read. */
const approveReply = (a: ApprovalsInput["approve"], o?: Outcome): string | null => {
  const state = a?.older ? o?.approvalState[a.by] ?? "open" : "stale";
  return state === "counts" ? null : state === "open" ? REUSE_OPEN : a?.error ?? null;
};
const FORK_REVIEW = "This PR comes from a fork, and Approvals posts no approving review on a fork PR.";
const OBSERVE_REVIEW = "The policy is now in observe mode, and Approvals posts no approving review in observe mode.";
const PROTECTED_REVIEW = "This PR now changes a protected file, so a person must approve it.";
const NOT_APPROVING = "A rule that decides no longer says `bot: approves`.";
const dismissText = (conclusion: string, title: string) => `The check is now ${conclusion}: ${title}.`;
/** What a person's dismissal holds: a new commit, a new approval, a new result or a rerun posts again. */
const reviewKey = (headSha: string, approvals: { by: string; fingerprint: string }[], read: Record<string, ClassifierResult>, reviewerAt: string | null) =>
  JSON.stringify([headSha, approvals.map((a) => [a.by, a.fingerprint]).sort(), Object.keys(read).sort().map((k) => [k, read[k]!.at]), reviewerAt]);

/** Each call of a rule, and whether it is only advisory. */
const ruleCalls = (r: Rule): { call: Call; advisory: boolean }[] => [
  ...[r.if, r.reuse, ...r.override.flatMap((o) => [o.if, o.reuse])].flatMap(callsOf).map((call) => ({ call, advisory: false })),
  ...r.advisory.map((call) => ({ call, advisory: true })),
];
const classifierOf = (c: Call) => `${c.kind}/${c.name}`;
/** "<kind>/<name>" of a call key */
const classifierOfKey = (key: string) => key.slice(0, key.indexOf("("));
/** The model text is untrusted: the title is plain text, the text safe Markdown. collect finds the thread by the marker. */
const threadBody = (c: string, f: Finding) => [
  `**[${f.severity}] ${plainText(f.title)}**`, "", safeText(f.text ?? ""), "", `${c} · ${f.id}`, "",
  `<!-- pr-agents-approvals-finding:v1 ${JSON.stringify({ id: f.id, classifier: c })} -->`,
].join("\n");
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

/**
 * The answer checked again, since the agent job is untrusted: a ref or a key that does not fit, a word or a tool the definition does not have,
 * or a finding on a file outside the PR is incomplete. A close of an ID that is not its own is dropped later, so it does not spoil the answer.
 */
function checkAnswer(a: Answer, named: ReturnType<typeof namedCalls>, defs: Defs, files: string[]): { status: ClassifierResult["status"]; outputs: ClassifierResult["outputs"]; requests?: Partial<Requests>; asked?: Asked } {
  const def = Object.hasOwn(defs, a.ref) ? defs[a.ref] : undefined;
  if (!named.get(a.key)?.refs.has(a.ref) || !def || "error" in def) return { status: "incomplete", outputs: {} };
  if (a.status !== "ok") return { status: a.status, outputs: {} };
  const { comment, labels, reviewers, findings } = a;
  const r = readAnswer(JSON.stringify({ ...a.outputs, comment, labels, reviewers, findings }), def, files);
  if (r.status !== "ok") return { status: r.status, outputs: {} };
  const { status, outputs, findings: found, close, ...asked } = r;
  // readAnswer saw no close; the definition must still have the tool findings
  const own = def.tools.includes("findings") ? a.close : undefined;
  return { status, outputs, requests: { ...asked, comment: asked.comment === undefined ? undefined : [asked.comment] }, asked: { findings: found, close: own } };
}

/**
 * Drops until the state marker fits: the closed findings, then the results of advisory and unnamed calls, then the stored texts of open findings
 * (the comment then shows the title only), then the oldest results, and last the open findings without a thread. Oldest first in each step.
 */
function trim(state: ApprovalsState, named: ReturnType<typeof namedCalls>) {
  const fits = () => {
    try {
      return !!encodeState(state);
    } catch {
      return false;
    }
  };
  if (fits()) return;
  for (const [c, list] of Object.entries(state.findings)) {
    const open = list.filter((f) => f.open);
    if (open.length) state.findings[c] = open;
    else delete state.findings[c];
  }
  // a classifier appends its findings, so a lower place in its list is older
  const byAge = () => Object.entries(state.findings).flatMap(([c, list]) => list.map((f, k) => ({ c, f, k }))).sort((a, b) => a.k - b.k);
  const results = (advisory: boolean) => Object.entries(state.classifiers)
    .filter(([k]) => (named.get(k)?.advisory !== false) === advisory).sort(([, a], [, b]) => Date.parse(a.at) - Date.parse(b.at)).map(([k]) => () => delete state.classifiers[k]);
  const steps = [
    ...results(true),
    ...byAge().filter(({ f }) => f.text !== null).map(({ f }) => () => (f.text = null)),
    ...results(false),
    ...byAge().filter(({ f }) => !hasThread(f)).map(({ c, f }) => () => (state.findings[c] = state.findings[c]!.filter((x) => x !== f))),
  ];
  for (const step of steps) {
    if (fits()) return;
    step();
  }
}

const outcome = (conclusion: Outcome["conclusion"], title: string, lines: string[] = []): Outcome =>
  ({ conclusion, title, lines, rules: [], seats: { asked: 0, filled: 0 }, questions: [], calls: [], selected: [], matched: [], advisory: [], closes: [], refused: [], approves: false, approvalState: {} });

/**
 * Trusted: decides and writes the Approvals check. The input comes only from the context, which collect wrote;
 * from the untrusted result only the answers to the questions of collect count.
 */
export async function publishApprovals(i: {
  context: RunContext;
  /** null: the agent job failed, or its result is not valid. */
  result: AgentResult | null;
  runUrl: string; gh: ApprovalsPublishGitHub; store: Pick<Store, "saveDecision" | "markDismissed">; now?: () => Date;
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
  // the review as this run changed it; the failure path starts from it, so a review posted before a failed write is not lost
  let review: ApprovalsState["review"] | undefined;

  try {
    // The notice of prepare needs no answer, so it does not wait for the agent job.
    if (notice) {
      const state = structuredClone(notice.state);
      await dismiss(state, dismissText("action_required", notice.notice.title));
      review = state.review;
      await gh.checkRun(headSha, { name: NAME, conclusion: "action_required", ...notice.notice, text: encodeState(state) });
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
    if (review !== undefined) state.review = review;
    const title = "Approvals did not finish: the run failed";
    await dismiss(state, dismissText("failure", title));
    await gh.checkRun(headSha, {
      name: NAME, conclusion: "failure", title, summary: `See the [log](${i.runUrl}).`,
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
    // the findings with the threads read now
    const findings: Record<string, Finding[]> = structuredClone(input.findings);
    // an answer for a call that no policy names is dropped
    for (const a of result.approvals?.classifiers ?? []) {
      if (!named.has(a.key) || kept.some((k) => k.key === a.key)) continue;
      const { requests, asked, ...r } = checkAnswer(a, named, input.defs, input.eval.files.map((f) => f.path));
      const res = { ...r, at: now.toISOString() };
      read[a.key] = res;
      state.classifiers[a.key] = { ...res, fingerprint: input.eval.fingerprint };
      kept.push({ key: a.key, costUsd: a.costUsd, result: res, requests });
      if (asked) mergeAnswer(findings, classifierOfKey(a.key), asked, state.closes);
    }
    const keep = () => {
      state.findings = Object.fromEntries(Object.entries(findings).filter(([c]) => c !== REVIEWER)
        .map(([c, list]) => [c, list.map((f) => ({ ...f, text: hasThread(f) ? null : f.text, resolvedBy: null }))]));
    };
    keep();
    trim(state, named);
    // The newest check with the name decides, so a newer push or the marker must win over this run.
    const pr = await gh.pr(number);
    if (pr.headSha !== headSha) {
      // No verdict for an old head, but its push must reach the record, or the run of the newer push sees a gap.
      await gh.checkRun(headSha, { name: NAME, ...SUPERSEDED_CHECK, text: encodeState(state) });
      await reply(resolveReply(SUPERSEDED_REPLY));
      await reply(approveReply(input.approve));
      return { status: "skipped" as const, githubError: undefined };
    }
    if (optedOut("approvals", pr.body)) {
      await dismiss(state, dismissText("action_required", OPT_OUT_CHECK.title));
      review = state.review;
      await gh.checkRun(headSha, { name: NAME, ...OPT_OUT_CHECK, text: encodeState(state) });
      await reply(resolveReply(OPTED_OUT_REPLY));
      await reply(approveReply(input.approve));
      return { status: "skipped" as const, githubError: undefined };
    }

    const { headPolicyErrors } = input;
    let o: Outcome;
    if (!input.policies) o = outcome("neutral", "No policy file");
    else if (!Array.isArray(input.policies)) o = outcome("failure", input.policies.title ?? "The policy file cannot be used", input.policies.errors.slice(0, 1));
    else {
      o = evaluate({
        ...input.eval, policies, diffs: state.diffs, canWrite: (a) => input.eval.canWrite.includes(a), classifiers: read, defs: defLookup(input.defs), now,
        findings, closes: state.closes, resolve: input.resolve && "ids" in input.resolve ? input.resolve : null,
      });
      if (headPolicyErrors?.length && !isObserve(policies) && o.conclusion === "success") o = { ...o, conclusion: "failure", title: "This change breaks the policy file" };
    }
    // a person close stays, also when the list or the access changes later
    for (const { id, classifier, by } of o.closes) {
      state.closes[id] = by;
      const f = findings[classifier]?.find((x) => x.id === id);
      if (f) Object.assign(f, { open: false, closedBy: by });
    }

    const notes: string[] = [];
    // the classifiers and the call keys that the selected rules name; only they apply tools and keep theirs
    const lookup = defLookup(input.defs);
    const selectedCalls = o.selected.flatMap(({ rule, dir }) => ruleCalls(rule).map(({ call }) => ({ call, def: lookup(call.kind, call.name, dir) })));
    const live = new Set(selectedCalls.map(({ call }) => classifierOf(call)));
    const liveKeys = new Set(selectedCalls.flatMap(({ call, def }) => (def ? [callKey(call, def)] : [])));
    // a rule that its own if leaves out still keeps the findings of its classifiers, so a later higher severity is read
    const matched = new Set(o.matched.flatMap(({ rule }) => ruleCalls(rule).map(({ call }) => classifierOf(call))));
    // observe mode and fork PRs: the findings go only into the Approvals comment
    const threads = !pr.isFork && !(Array.isArray(input.policies) && isObserve(policies));
    if (Array.isArray(input.policies)) {
      if (!isObserve(policies) && !pr.isFork) await applyTools(kept.filter((k) => liveKeys.has(k.key)), pr, state, notes);
      // these stop the evaluation before the rules are selected
      if (!input.eval.changesRequested.length && input.eval.files.length <= MAX_FILES) await cleanUp(live, matched, state, notes, findings);
      notes.push(...overrideWarnings(policies));
    } else if (input.policies === null) await cleanUp(live, matched, state, notes, findings);
    if (threads) await writeThreads(notes);
    keep();
    trim(state, named);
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
      findings: [
        ...Object.entries(findings).filter(([c]) => c !== REVIEWER).flatMap(([, list]) => list.filter((f) => f.open).map((f) =>
          `${f.id} [${f.severity}] ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}${hasThread(f) || !f.text ? "" : `: ${f.text}`}`)),
        ...o.refused.filter((r) => r.text.startsWith(THREAD_REFUSAL)).map((r) => `${r.id}: ${r.text}`),
      ],
    };

    // neutral passes on GitHub. in_progress is not a verdict yet, so it starts no comment. A finding without a thread is only seen in the comment.
    const unseen = Object.entries(findings).some(([c, list]) => c !== REVIEWER && list.some((f) => f.open && !hasThread(f)));
    if (commentId !== null || o.conclusion === "failure" || unseen) {
      // Before the check, so the check keeps the ID also of a comment that had to be posted again.
      commentId = state.commentId = await gh.upsertComment(number, commentId, renderComment(o, headPolicyErrors, c));
    }
    const { reviewer } = input.eval;
    const mode = policies.length && isObserve(policies) ? "observe" : "enforce";
    // Before the check, so its state keeps the review.
    const key = reviewKey(headSha, input.eval.approvals, read, reviewer.at);
    if (input.reviewDismissed && state.review?.id) {
      await i.store.markDismissed(state.review.runId, now.toISOString());
      state.review = { id: null, runId: state.review.runId, heldKey: key };
    }
    const never = pr.isFork ? FORK_REVIEW : mode === "observe" ? OBSERVE_REVIEW : input.eval.files.some((f) => f.protected) ? PROTECTED_REVIEW : null;
    const want = o.conclusion === "success" && o.approves && !never;
    if (want && !state.review?.id && (state.review?.heldKey !== key || context.command?.name === "rerun approvals")) {
      try {
        const id = await gh.approveReview(number, headSha, `Approvals approves this PR: ${titleText(o.title)}. This review is information only. The required check \`${NAME}\` is the merge gate.`);
        state.review = { id, runId: context.runId, heldKey: null };
      } catch (e) {
        notes.push(`The approving review could not be posted: ${(e as Error).message.slice(0, 200)}`);
      }
    } else if (!want) {
      const why = o.conclusion === "success" ? never ?? NOT_APPROVING : [never, dismissText(o.conclusion, titleText(o.title))].filter(Boolean).join(" ");
      await dismiss(state, why, notes);
    }
    review = state.review;
    const check = renderCheck(o, headPolicyErrors, state, c);
    await gh.checkRun(headSha, { name: NAME, conclusion: o.conclusion, ...check });
    // only after the check and its state, so a later failure cannot leave a false "Closed"
    await reply(resolveReply(o));
    await reply(approveReply(input.approve, o));

    // Without Supabase the check still counts.
    await i.store.saveDecision({
      run_id: context.runId, repo: context.repo, pr: number, head_sha: headSha, mode,
      conclusion: o.conclusion, title: check.title, rules: o.rules, seats_asked: o.seats.asked, seats_filled: o.seats.filled,
      reviewer: reviewer.severity ? `${reviewer.state}/${reviewer.severity}` : reviewer.state,
      // the findings without their texts
      classifiers: { ...read, ...Object.fromEntries(Object.entries(findings).filter(([c]) => c !== REVIEWER)
        .map(([c, list]) => [c, { findings: list.map(({ id, severity, open, closedBy }) => ({ id, severity, open, closedBy })) }])) },
    });
    return { status: "done" as const, githubError: undefined };

    /**
     * Built from the findings on each run, so the work of a superseded run or a failed call is done later: resolves the thread of each closed finding
     * that is still unresolved, then opens a thread for each open finding with a file and a line that never had one, up to the limit.
     */
    async function writeThreads(notes: string[]) {
      for (const [c, list] of Object.entries(findings)) for (const f of list) {
        // the Reviewer resolves its own closes; a thread that somebody resolved is not resolved again
        const closed = !f.open || Object.hasOwn(state.closes, f.id);
        if (!closed || f.closedBy === "reviewer" || !hasThread(f) || f.threadId === NEW_THREAD || f.resolvedBy) continue;
        try {
          await gh.resolveThread(f.threadId!);
        } catch (e) {
          notes.push(`${c}: the thread of ${f.id} could not be resolved: ${(e as Error).message.slice(0, 200)}`);
        }
      }
      for (const [c, list] of Object.entries(findings)) for (const f of list) {
        if (c === REVIEWER || !f.open || Object.hasOwn(state.closes, f.id) || f.threadId !== null || f.file === null || f.line === null) continue;
        if (list.filter((x) => x.open && hasThread(x)).length >= MAX_THREADS) break;
        try {
          await gh.createReviewComment(number, headSha, { path: f.file, line: f.line, body: threadBody(c, f) });
          f.threadId = NEW_THREAD;
        } catch (e) {
          // the finding stays, without a thread; a 422 (a line outside the diff) is not tried again
          if (e instanceof InvalidReviewComment) f.threadId = NO_THREAD;
          else notes.push(`${c}: the thread of ${f.id} could not be opened: ${(e as Error).message.slice(0, 200)}`);
        }
      }
    }
  }

  /** Posts the reply to `@pr-agents resolve` or `approve` after the check; a failure is only a warning. */
  async function reply(text: string | null) {
    if (!text) return;
    try {
      await gh.comment(number, text);
    } catch (e) {
      console.log(`::warning::The reply to @pr-agents failed: ${(e as Error).message.slice(0, 200).replaceAll("\n", " ")}`);
    }
  }

  /** Dismisses the live approving review. A failure is a warning and keeps the review, so a later run dismisses it again. */
  async function dismiss(state: ApprovalsState, message: string, notes?: string[]) {
    if (!state.review?.id) return;
    try {
      await gh.dismissReview(number, state.review.id, message);
      state.review = null;
    } catch (e) {
      const text = `The approving review could not be dismissed: ${(e as Error).message.slice(0, 200).replaceAll("\n", " ")}`;
      if (notes) notes.push(text);
      else console.log(`::warning::${text}`);
    }
  }

  /** The 1 reply to `@pr-agents resolve`: the closed IDs and the refused texts of the request, or the usage text. */
  function resolveReply(o: Outcome | string): string | null {
    const r = input?.resolve;
    if (!r) return null;
    if ("error" in r) return r.error;
    // a run that gives no verdict closes nothing
    if (typeof o === "string") return o;
    const ids = o.closes.filter((c) => r.ids.includes(c.id)).map((c) => c.id);
    const lines = [
      ...(ids.length ? [`Closed ${[...new Set(ids)].join(", ")}.`] : []),
      // the refusal of the list names no ID; an early stop gives the same text for each ID
      ...new Set(o.refused.filter((x) => !x.text.startsWith(THREAD_REFUSAL)).map((x) => (x.text.startsWith("@") ? `${x.id}: ${x.text}` : x.text))),
    ];
    return lines.length ? lines.join("\n\n") : null;
  }

  /** The tool requests of the answers, merged for each classifier and checked against the hard limits. A refused request is 1 note; the run goes on. */
  async function applyTools(kept: { key: string; requests?: Partial<Requests> }[], pr: PrData, state: ApprovalsState, notes: string[]) {
    const asks = new Map<string, Requests>();
    for (const { key, requests } of kept) {
      if (!requests) continue;
      const name = classifierOfKey(key);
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

  /**
   * A classifier that no selected rule names any more loses its comment, its labels and its reviewers.
   * Its findings close only when no rule whose paths match the PR names it.
   */
  async function cleanUp(live: Set<string>, matched: Set<string>, state: ApprovalsState, notes: string[], findings: Record<string, Finding[]>) {
    for (const [c, list] of Object.entries(findings)) {
      if (c === REVIEWER || matched.has(c)) continue;
      for (const f of list.filter((x) => x.open)) Object.assign(f, { open: false, closedBy: "classifier" });
    }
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
