import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemorySpanExporter, type SpanExporter } from "@opentelemetry/sdk-trace-node";
import { sendTrace } from "../src/traces.ts";
import { sampleContext, sampleResult } from "./samples.ts";

/** Keeps the spans after shutdown, which empties the real in-memory exporter. */
class Keep extends InMemorySpanExporter {
  override async shutdown() {}
}

test("1 run gives 1 agent observation with 1 generation for each session", async () => {
  const exporter = new Keep();
  await sendTrace(sampleContext(), sampleResult({ status: "cap_reached" }), exporter);
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 2);
  const root = spans.find((s) => !s.parentSpanContext || s.attributes["langfuse.observation.type"] === "agent")!;
  const child = spans.find((s) => s !== root)!;
  assert.equal(root.attributes["langfuse.observation.type"], "agent");
  assert.equal(child.attributes["langfuse.observation.type"], "generation");
  assert.equal(child.parentSpanContext?.spanId, root.spanContext().spanId);
  for (const s of spans) assert.equal(s.spanContext().traceId, sampleContext().traceId);

  const all = JSON.stringify(root.attributes);
  for (const part of ["o/r", "reviewer", "command", "cap_reached", sampleContext().agentVersion]) assert.ok(all.includes(part), part);
  assert.deepEqual(JSON.parse(String(child.attributes["langfuse.observation.cost_details"])), { total: 0.5 });
  assert.deepEqual(JSON.parse(String(child.attributes["langfuse.observation.usage_details"])), { input: 100, output: 20, input_cached_tokens: 5 });
  assert.equal(child.attributes["langfuse.observation.model.name"], "claude-haiku-5-5");
  assert.deepEqual([child.startTime[0], child.endTime[0]], [1_800_000_000, 1_800_000_002]);
});

test("a rejected export, for example a wrong key, gives a warning", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const rejecting: SpanExporter = {
    export: (_spans, done) => done({ code: 1, error: new Error("401 Unauthorized") }),
    shutdown: async () => {},
  };
  await sendTrace(sampleContext(), sampleResult(), rejecting);
  assert.match(warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), /Langfuse failed: .*401/);
});

test("a failing exporter does not stop the publish job", async (t) => {
  t.mock.method(console, "warn", () => {});
  const broken: SpanExporter = {
    export: () => { throw new Error("down"); },
    shutdown: async () => { throw new Error("down"); },
    forceFlush: async () => { throw new Error("down"); },
  };
  await sendTrace(sampleContext(), sampleResult(), broken);
});
