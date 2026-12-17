import { LangfuseSpanProcessor } from "@langfuse/otel";
import { setLangfuseTracerProvider, startObservation } from "@langfuse/tracing";
import { NodeTracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace-node";
import type { AgentResult, RunContext } from "./artifacts.ts";
import type { FailedCaseRow } from "./store.ts";

const TIME_LIMIT_MS = 10_000;

/** Makes the trace 1 item of a Langfuse experiment run. `input` and `output` replace those of the root. */
export interface Experiment {
  id: string; name: string; datasetId: string; itemId: string; expectedOutput: unknown; input?: unknown; output?: unknown;
}

/**
 * Sends 1 trace for the run and returns the span ID of its root, or null when it failed.
 * Reads LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL.
 * Does not throw: a lost trace must not stop the publish job.
 */
export async function sendTrace(context: RunContext, result: AgentResult, exporter?: SpanExporter, experiment?: Experiment): Promise<string | null> {
  return exportSpans(exporter, () => record(context, result, experiment));
}

/** Sends 1 small trace for a failed-case candidate, with the trace ID of the row. Does not throw. */
export async function sendCaseTrace(row: FailedCaseRow, exporter?: SpanExporter): Promise<boolean> {
  const { repo, pr, source, key, title, expected, evidence, agent } = row;
  const sent = await exportSpans(exporter, () => {
    startObservation(
      "failed-case",
      {
        input: { repo, pr, source, title, expected, evidence },
        metadata: { candidate: `${repo}#${pr}:${source}:${key}`, source, agent, findingId: row.finding_id, reviewTraceId: row.review_trace_id },
      },
      { asType: "span", parentSpanContext: { traceId: row.trace_id, spanId: "0000000000000001", traceFlags: 1 } },
    ).end();
    return true;
  });
  return sent === true;
}

/** Runs `make` on a fresh provider, flushes it within the time limit, and returns its result or null after a failure. */
async function exportSpans<T>(exporter: SpanExporter | undefined, make: () => T): Promise<T | null> {
  try {
    const provider = new NodeTracerProvider({ spanProcessors: [new LangfuseSpanProcessor(exporter ? { exporter } : {})] });
    setLangfuseTracerProvider(provider);
    const made = make();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("time limit")), TIME_LIMIT_MS);
    });
    await Promise.race([provider.shutdown(), limit]).finally(() => clearTimeout(timer));
    return made;
  } catch (e) {
    console.warn(`::warning::Langfuse failed: ${(e as Error).message}`);
    return null;
  }
}

function record(context: RunContext, result: AgentResult, experiment?: Experiment): string {
  const { sessions, costUsd, estimated } = result.usage;
  const now = Date.now();
  const root = startObservation(
    `${context.agent} ${context.command?.name ?? context.trigger}`,
    {
      input: experiment?.input ?? { title: context.pr.title, comment: context.commentText },
      output: experiment?.output ?? { status: result.status, actions: result.actions },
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
  const rootId = root.otelSpan.spanContext().spanId;
  // Langfuse links each span to the experiment item by these attributes.
  const item = experiment && {
    "langfuse.experiment.id": experiment.id,
    "langfuse.experiment.name": experiment.name,
    "langfuse.experiment.dataset.id": experiment.datasetId,
    "langfuse.experiment.item.id": experiment.itemId,
    "langfuse.experiment.item.root_observation_id": rootId,
  };
  if (item) root.otelSpan.setAttributes({ ...item, "langfuse.experiment.item.expected_output": JSON.stringify(experiment.expectedOutput) });
  for (const s of sessions) {
    const child = startObservation(
      s.name,
      {
        model: s.model,
        input: s.prompt,
        output: s.output,
        usageDetails: { input: s.inputTokens, output: s.outputTokens, input_cached_tokens: s.cacheReadTokens },
        costDetails: { total: s.costUsd },
      },
      { asType: "generation", startTime: new Date(s.startedAt), parentSpanContext: root.otelSpan.spanContext() },
    );
    if (item) child.otelSpan.setAttributes(item);
    child.end(new Date(s.endedAt));
  }
  root.end(new Date(Math.max(...(sessions.length ? sessions.map((s) => s.endedAt) : [now]))));
  return rootId;
}
