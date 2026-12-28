import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ApprovalsPublishGitHub, publishApprovals } from "../approvals-publish.ts";
import { type AgentResult, readArtifact, type RunContext } from "../artifacts.ts";
import { closeCandidates, feedbackCase, type FinalOutcome, projectId, queueCases as realQueueCases } from "../failed-cases.ts";
import { type GitHub, openGitHub } from "../github.ts";
import { isWriter, learnedIds, type Person, type ReviewInput, reviewInputSchema, type ReviewResult } from "../findings.ts";
import { agentTitle, CHECK_KEYS, handlerKey } from "../handlers.ts";
import { checkReviewResult, type CheckWrite, InvalidResult, planWrites, type Write } from "../publish-validate.ts";
import { type Published, publishReview, type ReviewGitHub } from "../review-publish.ts";
import { closeScores, sendScores as realSendScores } from "../scores.ts";
import { type FeedbackRow, type FindingRow, openStore, type RunEnd, type Store } from "../store.ts";
import { RETRY_EVENT } from "../route.ts";
import { type Remote } from "../steward-git.ts";
import { publishSteward, type StewardPublishGitHub } from "../steward-publish.ts";
import { stewardPlanSchema, type StewardResult, WORK_LABEL } from "../steward.ts";
import { sendTrace as realSendTrace } from "../traces.ts";
import { type AgentName, AGENTS } from "../types.ts";

export interface PublishInput {
  contextDir: string;
  resultDir: string;
  /** The results of the 2 jobs in GitHub Actions. */
  collectJob: string;
  agentJob: string;
  runUrl: string;
  /** The outputs of prepare. The agent job cannot change them. */
  expected: { agent: string; runId: string; pr: number; headSha: string };
  gh: Pick<GitHub, "comment" | "dispatch"> & ReviewGitHub & StewardPublishGitHub & ApprovalsPublishGitHub;
  store: Omit<Store, "monthCost" | "startRun">;
  /** The Steward pushes here. */
  remote: Remote;
  sendTrace?: typeof realSendTrace;
  sendScores?: typeof realSendScores;
  queueCases?: typeof realQueueCases;
}

/**
 * Without a state, so the next push covers the same changes again. Without a severity line, so nobody reads it as a result.
 * GitHub accepts "neutral" as passed, so a required check would let a PR without a review merge.
 */
const failedCheck = (runUrl: string, retrying: boolean, again = "review"): CheckWrite => ({
  type: "check_run", name: AGENTS.reviewer.checkName!, conclusion: "action_required",
  title: "Review did not finish: the run failed",
  summary: `See the [log](${runUrl}). ${retrying ? "A second attempt starts now." : again === "review" ? "Comment `@pr-agents review` to run the review again." : `Comment \`@pr-agents ${again}\` to run it again.`}`, text: "",
});

/** The two subscription commands get no retry, so their final check names the same command. */
const subscriptionCommand = (context: RunContext) => context.command?.name.match(/^review (always|once)$/)?.[0];

/** A retry has no command, so it would lose the subscription of review always and review once. Nobody waits for a close run, but it retries. */
const RETRY_KEYS = [...CHECK_KEYS.filter((k) => !k.startsWith("command:review ")), "reviewer:pr_closed"];

function failureWrites(context: RunContext, runUrl: string, retrying: boolean): Write[] {
  const key = handlerKey(context);
  // Nobody waits for the result of a close run.
  if (key === "reviewer:pr_closed") return [];
  if (CHECK_KEYS.includes(key)) return [failedCheck(runUrl, retrying, subscriptionCommand(context))];
  return [{ type: "comment", body: `The ${agentTitle(context.agent)} run failed. See the [log](${runUrl}).` }];
}

function findingRows(context: RunContext, findings: Published["findings"]): FindingRow[] {
  return findings.map((f) => ({
    repo: context.repo, pr: context.pr.number, finding_id: f.id, run_id: context.runId, severity: f.severity, category: f.category,
    path: f.path, line: f.line, title: f.title, body: [f.explanation, f.fix && `Suggested fix: ${f.fix}`].filter(Boolean).join("\n\n"),
    reasoning: f.reasoning, inline: f.inline,
  }));
}

const author = (by: Person) => ({ author: by.login, permission: by.permission, trusted: isWriter(by) });

/**
 * Saves what a closed PR tells about its findings. The order matters: an outcome needs the row of its finding.
 * `missed` is null without a final result: then nothing judged the PR, so it makes no candidate.
 */
async function saveClose(
  context: RunContext, input: ReviewInput, outcomes: FinalOutcome[], missed: { commentId: string; reason: string }[] | null,
  store: PublishInput["store"], queueCases: typeof realQueueCases,
): Promise<void> {
  const { known, merged } = input;
  const base = { repo: context.repo, pr: context.pr.number };
  await store.saveFindings(known.map((f) => ({
    ...base, finding_id: f.id, run_id: f.run, severity: f.severity, category: f.category, path: f.path, line: f.line,
    title: f.title, body: f.body, reasoning: null, inline: f.inline,
  })));
  await store.saveOutcomes(outcomes.map((o) => ({ ...base, finding_id: o.id, run_id: context.runId, outcome: o.outcome, reason: o.reason, merged })));
  await store.saveFeedback(known.flatMap((f): FeedbackRow[] => [
    ...f.reactions.map((r) => ({ github_id: r.githubId, ...base, finding_id: f.id, kind: "reaction" as const, value: r.value, body: null, ...author(r.by) })),
    ...f.replies.filter((r) => !r.isReviewer)
      .map((r) => ({ github_id: r.githubId, ...base, finding_id: f.id, kind: "reply" as const, value: null, body: r.body, ...author(r.by) })),
  ]));
  if (!missed) return;
  await store.saveFailedCases(await closeCandidates(context, input, outcomes, missed));
  // Also the rows of an earlier close that Langfuse did not take.
  await queueCases(await store.unqueuedCases(context.repo, context.pr.number) ?? [], { markQueued: store.markQueued });
}

/** Saves the text of the feedback command, and queues a trusted one for a person. Returns the reply. */
async function saveCommand(context: RunContext, store: PublishInput["store"], queueCases: typeof realQueueCases): Promise<string> {
  // A bot cannot start a command.
  const by = author({ ...context.actor, isBot: false });
  const saved = await store.saveFeedback([{
    github_id: context.commentId!, repo: context.repo, pr: context.pr.number, finding_id: null, kind: "command", value: null,
    body: context.command!.arg, ...by,
  }]);
  if (!saved) return "Not saved: the store did not answer.";
  // Only the note of a writer feeds the evals.
  if (by.trusted && context.command!.arg) {
    const runs = await store.latestRuns(context.repo, context.pr.number, context.runId) ?? [];
    await store.saveFailedCases([await feedbackCase(context, by.author, runs, await projectId())]);
    await queueCases(await store.unqueuedCases(context.repo, context.pr.number) ?? [], { markQueued: store.markQueued });
  }
  return "Saved. Thank you.";
}

/** Trusted job: checks the result of the untrusted job, then writes. */
export async function publish(input: PublishInput): Promise<void> {
  const { gh, store, expected, sendTrace = realSendTrace, sendScores = realSendScores, queueCases = realQueueCases } = input;
  const context = readArtifact(input.contextDir, "context");
  if (context.agent !== expected.agent || context.runId !== expected.runId
    || context.pr.number !== expected.pr || context.pr.headSha !== expected.headSha) {
    throw new Error("the context does not match the outputs of prepare");
  }

  /** The Steward removes its working label also after a failure or a cancel. A failed collect made no plan, so it reports nothing. */
  const steward = async (result: StewardResult | null, cancelled: boolean): Promise<{ status: "done" | "invalid_result"; githubError: unknown }> => {
    const plan = stewardPlanSchema.safeParse(context.input).data;
    if (plan) return publishSteward({ context, plan, result, cancelled, resultDir: input.resultDir, runUrl: input.runUrl, gh, store, remote: input.remote });
    return { status: "done", githubError: await gh.removeLabel(context.pr.number, WORK_LABEL).then(() => undefined, (e: unknown) => e) };
  };

  // The first step of the agent job writes a result, so a cancelled job without one never started.
  const neverStarted = input.agentJob === "skipped" || (input.agentJob === "cancelled" && !existsSync(join(input.resultDir, "result.json")));
  // Only a failed collect or a cancel skips the agent job.
  if (neverStarted && input.collectJob !== "failure") {
    const { githubError } = context.agent === "steward" ? await steward(null, true) : { githubError: undefined };
    await store.finishRun(context.runId, { status: "cancelled", cost_usd: 0, cost_estimated: true });
    if (githubError) throw githubError;
    return;
  }

  let result: AgentResult | null = null;
  let status: RunEnd["status"];
  let writes: Write[] = [];
  let review: ReviewResult | undefined;
  try {
    result = neverStarted
      ? { schema: 1, status: "failed", actions: [], usage: { costUsd: 0, estimated: false, sessions: [] } }
      : readArtifact(input.resultDir, "result");
    status = result.status;
    if (status !== "failed") {
      writes = planWrites(context.agent, result);
      checkReviewResult(context, result);
      review = result.review;
    }
  } catch (e) {
    console.error(`::error::The result is not valid: ${(e as Error).message.slice(0, 500).replaceAll("\n", " ")}`);
    status = "invalid_result";
    if (result && !(e instanceof InvalidResult)) throw e;
  }

  if (input.agentJob === "cancelled") {
    // A newer run replaced this one: only its cost matters.
    status = "cancelled";
    writes = [];
    review = undefined;
  } else if (status === "failed" || status === "invalid_result") {
    // Only 1 retry, and only for a failed run: an invalid result would fail again.
    let retrying = false;
    if (status === "failed" && context.agent === "reviewer" && !context.attempt && RETRY_KEYS.includes(handlerKey(context))) {
      try {
        await gh.dispatch(RETRY_EVENT, { pr: context.pr.number, trigger: context.trigger, attempt: 2 });
        retrying = true;
      } catch (e) {
        console.error(`::error::The retry could not be started: ${(e as Error).message.slice(0, 500).replaceAll("\n", " ")}`);
      }
    }
    writes = failureWrites(context, input.runUrl, retrying);
  }

  let githubError: unknown;
  if (context.agent === "steward") {
    // A run that stopped at the cap still has its complete fixes.
    const out = await steward(status === "done" || status === "cap_reached" ? result!.steward ?? null : null, status === "cancelled");
    if (out.status === "invalid_result") status = out.status;
    githubError = out.githubError;
    // publishSteward writes its own failure comment.
    writes = [];
  }
  if (context.agent === "approvals") {
    // A cancelled run has a newer one, and a close run writes no check.
    if (status !== "cancelled" && context.trigger !== "pr_closed") {
      const out = await publishApprovals({ context, result: status === "done" || status === "cap_reached" ? result : null, runUrl: input.runUrl, gh, store });
      if (out.status === "invalid_result") status = out.status;
      githubError = out.githubError;
    }
    // Only publishApprovals writes: the check of the untrusted job must not reach GitHub.
    writes = [];
  }
  let posted: Published["findings"] = [];
  try {
    for (const write of writes) {
      if (write.type === "comment") await gh.comment(context.pr.number, write.body);
      else await gh.checkRun(context.pr.headSha, write);
    }
    if (review) ({ findings: posted, githubError } = await publishReview(context, review, gh));
    if (review?.kind === "feedback") await gh.comment(context.pr.number, await saveCommand(context, store, queueCases));
  } catch (e) {
    githubError = e;
  }
  if (githubError) {
    status = "failed";
    if (review && review.kind !== "feedback") {
      await gh.checkRun(context.pr.headSha, failedCheck(input.runUrl, false, subscriptionCommand(context)))
        .catch((e: Error) => console.error(`::error::The check could not be written: ${e.message.slice(0, 500).replaceAll("\n", " ")}`));
    }
  }

  // Not there for a run without a collect step.
  const reviewInput = reviewInputSchema.safeParse(context.input).data;
  // Also after a failed agent job: the findings and the feedback come from the trusted context.
  const close = context.agent === "reviewer" && context.trigger === "pr_closed" && status !== "cancelled" && reviewInput?.reviewed ? reviewInput : null;
  const judged = review?.kind === "final" ? review.outcomes : null;
  // The result is untrusted and can leave out a finding.
  const outcomes = judged && close?.known.map(({ id }) =>
    judged.find((o) => o.id === id) ?? { id, outcome: "unclear" as const, reason: "The result has no judgement of this finding.", disputed: false });
  if (review?.kind === "review") await store.saveFindings(findingRows(context, posted));
  if (review?.kind === "review" && reviewInput) {
    // The result is untrusted: only IDs of rules that the trusted input has count.
    const known = learnedIds(reviewInput.rules);
    const ids = review.matchedRules.filter((id) => known.has(id));
    if (ids.length) await store.matchRules(context.repo, ids, new Date());
  }
  if (close) await saveClose(context, close, outcomes ?? [], outcomes && review?.kind === "final" ? review.missed : null, store, queueCases);
  if (result) await sendTrace(context, result);
  if (outcomes) {
    const others = await store.prCost(context.repo, context.pr.number, context.runId);
    await sendScores(await closeScores(context, outcomes, others === null ? null : others + result!.usage.costUsd));
  }
  await store.finishRun(context.runId, {
    status,
    // Without a result the cost is not known, so the full cap counts.
    cost_usd: result?.usage.costUsd ?? context.config.capsUsd[context.agent],
    cost_estimated: result?.usage.estimated ?? true,
    ...(reviewInput && context.trigger !== "pr_closed" ? { review_md_hash: reviewInput.reviewMdHash } : {}),
  });
  if (githubError) throw githubError;
}

if (import.meta.main) {
  const env = process.env as Record<string, string>;
  await publish({
    contextDir: env.CONTEXT_DIR!,
    resultDir: env.RESULT_DIR!,
    collectJob: env.COLLECT_JOB!,
    agentJob: env.AGENT_JOB!,
    runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    expected: { agent: env.AGENT as AgentName, runId: env.RUN_ID!, pr: Number(env.PR), headSha: env.HEAD_SHA! },
    // The second token: the Reviewer resolves threads with it, the Steward pushes and starts jobs again.
    gh: openGitHub(env.GITHUB_APP_TOKEN!, env.GITHUB_REPOSITORY!, Number(env.APP_ID), undefined, env.RESOLVE_TOKEN || env.SECOND_TOKEN, env.APP_SLUG),
    store: openStore(env.SUPABASE_URL ?? "", env.SUPABASE_SERVICE_KEY ?? ""),
    remote: { url: `https://github.com/${env.GITHUB_REPOSITORY}.git`, token: env.SECOND_TOKEN || null },
  });
  // The Langfuse exporter can keep a timer alive after an error.
  process.exit(0);
}
