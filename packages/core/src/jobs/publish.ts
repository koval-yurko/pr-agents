import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AgentResult, readArtifact, type RunContext } from "../artifacts.ts";
import { type GitHub, openGitHub } from "../github.ts";
import type { ReviewResult } from "../findings.ts";
import { agentTitle, handlerKey } from "../handlers.ts";
import { checkReviewResult, type CheckWrite, InvalidResult, planWrites, type Write } from "../publish-validate.ts";
import { publishReview, type ReviewGitHub } from "../review-publish.ts";
import { openStore, type RunEnd, type Store } from "../store.ts";
import { sendTrace as realSendTrace } from "../traces.ts";
import { type AgentName, AGENTS } from "../types.ts";

export interface PublishInput {
  contextDir: string;
  resultDir: string;
  /** The result of the agent job in GitHub Actions. */
  agentJob: string;
  runUrl: string;
  /** The outputs of prepare. The agent job cannot change them. */
  expected: { agent: string; runId: string; pr: number; headSha: string };
  gh: Pick<GitHub, "comment"> & ReviewGitHub;
  store: Pick<Store, "finishRun">;
  sendTrace?: typeof realSendTrace;
}

/** Without a state, so the next push covers the same changes again. Without a severity line, so nobody reads it as a result. */
const failedCheck = (runUrl: string): CheckWrite => ({
  type: "check_run", name: AGENTS.reviewer.checkName!, conclusion: "neutral",
  title: "Review did not finish: the run failed", summary: `See the [log](${runUrl}).`, text: "",
});

function failureWrites(context: RunContext, runUrl: string): Write[] {
  const key = handlerKey(context);
  // Nobody waits for the result of a close run.
  if (key === "reviewer:pr_closed") return [];
  // A missing check would block Approvals for ever.
  if (["reviewer:pr_opened", "reviewer:pr_pushed", "command:review"].includes(key)) return [failedCheck(runUrl)];
  return [{ type: "comment", body: `The ${agentTitle(context.agent)} run failed. See the [log](${runUrl}).` }];
}

/** Trusted job: checks the result of the untrusted job, then writes. */
export async function publish(input: PublishInput): Promise<void> {
  const { gh, store, expected, sendTrace = realSendTrace } = input;
  const context = readArtifact(input.contextDir, "context");
  if (context.agent !== expected.agent || context.runId !== expected.runId
    || context.pr.number !== expected.pr || context.pr.headSha !== expected.headSha) {
    throw new Error("the context does not match the outputs of prepare");
  }

  if (input.agentJob === "cancelled" && !existsSync(join(input.resultDir, "result.json"))) {
    // The first step of the agent job writes a result, so this job never started.
    await store.finishRun(context.runId, { status: "cancelled", cost_usd: 0, cost_estimated: true });
    return;
  }

  let result: AgentResult | null = null;
  let status: RunEnd["status"];
  let writes: Write[] = [];
  let review: ReviewResult | undefined;
  try {
    result = readArtifact(input.resultDir, "result");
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
    writes = failureWrites(context, input.runUrl);
  }

  let githubError: unknown;
  try {
    for (const write of writes) {
      if (write.type === "comment") await gh.comment(context.pr.number, write.body);
      else await gh.checkRun(context.pr.headSha, write);
    }
    if (review) ({ githubError } = await publishReview(context, review, gh));
  } catch (e) {
    githubError = e;
  }
  if (githubError) {
    status = "failed";
    if (review) {
      await gh.checkRun(context.pr.headSha, failedCheck(input.runUrl))
        .catch((e: Error) => console.error(`::error::The check could not be written: ${e.message.slice(0, 500).replaceAll("\n", " ")}`));
    }
  }
  if (result) await sendTrace(context, result);
  await store.finishRun(context.runId, {
    status,
    // Without a result the cost is not known, so the full cap counts.
    cost_usd: result?.usage.costUsd ?? context.config.capsUsd[context.agent],
    cost_estimated: result?.usage.estimated ?? true,
  });
  if (githubError) throw githubError;
}

if (import.meta.main) {
  const env = process.env as Record<string, string>;
  await publish({
    contextDir: env.CONTEXT_DIR!,
    resultDir: env.RESULT_DIR!,
    agentJob: env.AGENT_JOB!,
    runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    expected: { agent: env.AGENT as AgentName, runId: env.RUN_ID!, pr: Number(env.PR), headSha: env.HEAD_SHA! },
    gh: openGitHub(env.GITHUB_APP_TOKEN!, env.GITHUB_REPOSITORY!, Number(env.APP_ID), undefined, env.RESOLVE_TOKEN, env.APP_SLUG),
    store: openStore(env.SUPABASE_URL ?? "", env.SUPABASE_SERVICE_KEY ?? ""),
  });
  // The Langfuse exporter can keep a timer alive after an error.
  process.exit(0);
}
