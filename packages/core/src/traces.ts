import { LangfuseSpanProcessor } from "@langfuse/otel";
import { setLangfuseTracerProvider, startObservation } from "@langfuse/tracing";
import { NodeTracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace-node";
import type { AgentResult, RunContext } from "./artifacts.ts";

const TIME_LIMIT_MS = 10_000;

/**
 * Sends 1 trace for the run. Reads LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL.
 * Does not throw: a lost trace must not stop the publish job.
 */
export async function sendTrace(context: RunContext, result: AgentResult, exporter?: SpanExporter): Promise<void> {
  try {
    const provider = new NodeTracerProvider({ spanProcessors: [new LangfuseSpanProcessor(exporter ? { exporter } : {})] });
    setLangfuseTracerProvider(provider);
    record(context, result);
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("time limit")), TIME_LIMIT_MS);
    });
    await Promise.race([provider.shutdown(), limit]).finally(() => clearTimeout(timer));
  } catch (e) {
    console.warn(`::warning::Langfuse failed: ${(e as Error).message}`);
  }
}

function record(context: RunContext, result: AgentResult): void {
  const { sessions, costUsd, estimated } = result.usage;
  const now = Date.now();
  const root = startObservation(
    `${context.agent} ${context.command?.name ?? context.trigger}`,
    {
      input: { title: context.pr.title, comment: context.commentText },
      output: { status: result.status, actions: result.actions },
      version: context.agentVersion,
      metadata: {
        runId: context.runId, repo: context.repo, pr: context.pr.number, headSha: context.pr.headSha,
        agent: context.agent, trigger: context.trigger, status: result.status,
        agentVersion: context.agentVersion, costUsd, costEstimated: estimated,
      },
    },
    {
      asType: "agent",
      startTime: new Date(Math.min(now, ...sessions.map((s) => s.startedAt))),
      // The parent does not exist. It only sets the trace ID that the runs table already has.
      parentSpanContext: { traceId: context.traceId, spanId: "0000000000000001", traceFlags: 1 },
    },
  );
  for (const s of sessions) {
    startObservation(
      s.name,
      {
        model: s.model,
        input: s.prompt,
        output: s.output,
        usageDetails: { input: s.inputTokens, output: s.outputTokens, input_cached_tokens: s.cacheReadTokens },
        costDetails: { total: s.costUsd },
      },
      { asType: "generation", startTime: new Date(s.startedAt), parentSpanContext: root.otelSpan.spanContext() },
    ).end(new Date(s.endedAt));
  }
  root.end(new Date(Math.max(...(sessions.length ? sessions.map((s) => s.endedAt) : [now]))));
}
