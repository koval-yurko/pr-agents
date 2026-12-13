import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AgentResult, readArtifact } from "../artifacts.ts";
import { type GitHub, openGitHub } from "../github.ts";
import { agentTitle } from "../handlers.ts";
import { InvalidResult, planWrites, type Write } from "../publish-validate.ts";
import { openStore, type RunEnd, type Store } from "../store.ts";
import { sendTrace as realSendTrace } from "../traces.ts";
import type { AgentName } from "../types.ts";

export interface PublishInput {
  contextDir: string;
  resultDir: string;
  /** The result of the agent job in GitHub Actions. */
  agentJob: string;
  runUrl: string;
  /** The outputs of prepare. The agent job cannot change them. */
  expected: { agent: string; runId: string; pr: number; headSha: string };
  gh: Pick<GitHub, "comment" | "checkRun">;
  store: Pick<Store, "finishRun">;
  sendTrace?: typeof realSendTrace;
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
  try {
    result = readArtifact(input.resultDir, "result");
    status = result.status;
    if (status !== "failed") writes = planWrites(context.agent, result);
  } catch (e) {
    console.error(`::error::The result is not valid: ${(e as Error).message.slice(0, 500).replaceAll("\n", " ")}`);
    status = "invalid_result";
    if (result && !(e instanceof InvalidResult)) throw e;
  }

  if (input.agentJob === "cancelled") {
    // A newer run replaced this one: only its cost matters.
    status = "cancelled";
    writes = [];
  } else if (status === "failed" || status === "invalid_result") {
    writes = [{ type: "comment", body: `The ${agentTitle(context.agent)} run failed. See the [log](${input.runUrl}).` }];
  }

  let githubError: unknown;
  try {
    for (const write of writes) {
      if (write.type === "comment") await gh.comment(context.pr.number, write.body);
      else await gh.checkRun(context.pr.headSha, write);
    }
  } catch (e) {
    githubError = e;
    status = "failed";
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
    gh: openGitHub(env.GITHUB_APP_TOKEN!, env.GITHUB_REPOSITORY!, Number(env.APP_ID)),
    store: openStore(env.SUPABASE_URL ?? "", env.SUPABASE_SERVICE_KEY ?? ""),
  });
  // The Langfuse exporter can keep a timer alive after an error.
  process.exit(0);
}
