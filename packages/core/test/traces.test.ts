import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemorySpanExporter, type SpanExporter } from "@opentelemetry/sdk-trace-node";
import type { FailedCaseRow } from "../src/store.ts";
import { sendCaseTrace, sendTrace } from "../src/traces.ts";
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

const experiment = { id: "e1", name: "abc push", datasetId: "ds1", itemId: "case-1", expectedOutput: { bugs: [{ path: "a.js", line: 3 }] } };

test("with an experiment, the root span has the experiment and item attributes, and root_observation_id is its own span ID", async () => {
  const exporter = new Keep();
  const returned = await sendTrace(sampleContext(), sampleResult(), exporter, experiment);
  const spans = exporter.getFinishedSpans();
  const root = spans.find((s) => s.attributes["langfuse.observation.type"] === "agent")!;
  const child = spans.find((s) => s !== root)!;
  const rootId = root.spanContext().spanId;
  assert.equal(returned, rootId);
  for (const s of [root, child]) {
    assert.equal(s.attributes["langfuse.experiment.id"], "e1");
    assert.equal(s.attributes["langfuse.experiment.name"], "abc push");
    assert.equal(s.attributes["langfuse.experiment.dataset.id"], "ds1");
    assert.equal(s.attributes["langfuse.experiment.item.id"], "case-1");
    assert.equal(s.attributes["langfuse.experiment.item.root_observation_id"], rootId);
  }
  assert.deepEqual(JSON.parse(String(root.attributes["langfuse.experiment.item.expected_output"])), experiment.expectedOutput);
});

test("without an experiment, no langfuse.experiment attribute is set", async () => {
  const exporter = new Keep();
  await sendTrace(sampleContext(), sampleResult(), exporter);
  for (const s of exporter.getFinishedSpans()) assert.ok(!Object.keys(s.attributes).some((k) => k.startsWith("langfuse.experiment")));
});

test("sendCaseTrace sends 1 span named failed-case with the trace ID of the row", async () => {
  const exporter = new Keep();
  const row = {
    repo: "o/r", pr: 3, source: "wrong_finding", key: "f1", agent: "reviewer", finding_id: "f1", base_sha: null, head_sha: null,
    title: "t", expected: "x", evidence: { a: 1 }, review_trace_id: "r".repeat(32), trace_id: "ab".repeat(16), queue_item_id: null,
  } as FailedCaseRow;
  assert.equal(await sendCaseTrace(row, exporter), true);
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.name, "failed-case");
  assert.equal(spans[0]!.spanContext().traceId, row.trace_id);
  assert.match(JSON.stringify(spans[0]!.attributes), /o\/r#3:wrong_finding:f1/);
});
