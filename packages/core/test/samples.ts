import type { AgentResult, RunContext } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";

export const sampleContext = (over: Partial<RunContext> = {}): RunContext => ({
  schema: 1,
  runId: "0b6f3c9e-5f0e-4b51-9a55-6d1f5c0a1b2c",
  agent: "reviewer",
  trigger: "command",
  command: { name: "ping", agent: "reviewer", arg: "" },
  commentText: "ping",
  repo: "o/r",
  pr: { number: 7, title: "T", body: "B", author: "ann", headSha: "a".repeat(40), baseSha: "b".repeat(40), baseRef: "main", isFork: false, isDraft: false },
  actor: { login: "ann", permission: "write" },
  config: loadConfig(null, null).config,
  agentVersion: "c".repeat(40),
  traceId: "d".repeat(32),
  state: null,
  ...over,
});

export const sampleResult = (over: Partial<AgentResult> = {}): AgentResult => ({
  schema: 1,
  status: "done",
  actions: [{ type: "comment", body: "hello" }],
  usage: {
    costUsd: 0.5,
    estimated: false,
    sessions: [{
      name: "ping", model: "claude-haiku-5-5", startedAt: 1_800_000_000_000, endedAt: 1_800_000_002_000,
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, costUsd: 0.5, prompt: "p", output: "o",
    }],
  },
  ...over,
});
