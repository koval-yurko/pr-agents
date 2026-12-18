import type { AgentResult, RunContext } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import type { AttemptRow, StewardPlan, Watch } from "../src/steward.ts";
import type { KnownFinding, NewFinding, ReviewInput, ReviewResult, ReviewState } from "../src/findings.ts";

export const sampleContext = (over: Partial<RunContext> = {}): RunContext => ({
  schema: 1,
  runId: "0b6f3c9e-5f0e-4b51-9a55-6d1f5c0a1b2c",
  agent: "reviewer",
  trigger: "command",
  command: { name: "ping", agent: "reviewer", arg: "" },
  commentText: "ping",
  commentId: "IC_5",
  repo: "o/r",
  pr: { number: 7, title: "T", body: "B", author: "ann", headSha: "a".repeat(40), headRef: "feat", baseSha: "b".repeat(40), baseRef: "main", isFork: false, isDraft: false, createdAt: "2026-12-01T10:00:00Z" },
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

export const sampleFinding = (over: Partial<NewFinding> = {}): NewFinding => ({
  id: "0123456789ab", severity: "important", category: "logic", path: "src/cart.js", line: 13,
  title: "`lastItems` returns one item too many", explanation: "`items.length - n - 1` starts too early.",
  fix: "use `items.slice(items.length - n)`.", reasoning: "Followed the call with n = 1.", inline: true, ...over,
});

export const sampleReview = (over: Partial<Extract<ReviewResult, { kind: "review" }>> = {}): Extract<ReviewResult, { kind: "review" }> => ({
  kind: "review", mode: "full", incomplete: null, fingerprint: "f".repeat(64), summary: "The PR adds a cart.", findings: [], rechecks: [],
  notPosted: { nit: 0, pre_existing: 0 }, notes: [], unchecked: 0, matchedRules: [], ...over,
});

export const sampleKnown = (over: Partial<KnownFinding> = {}): KnownFinding => ({
  id: "a".repeat(12), run: "r0", severity: "important", category: "logic", path: "src/old.js", line: 5, title: "Old bug", body: "B",
  status: "open", inline: true, replies: [], reactions: [], ...over,
});

export const sampleState = (over: Partial<ReviewState> = {}): ReviewState => ({
  v: 1, reviewed: { sha: "0".repeat(40), baseRef: "main", fingerprint: "e".repeat(64) }, incomplete: 0, openImportant: [], findings: [], ...over,
});

/** The context of a review run, as the collect job makes it. */
export const reviewContext = (input: Partial<ReviewInput> = {}, over: Partial<RunContext> = {}): RunContext => sampleContext({
  trigger: "pr_pushed", command: null, commentText: "", commentId: null,
  input: { reviewed: false, merged: false, state: null, known: [], comments: [], rules: [], rulesLeftOut: [], reviewMdHash: null, rulesProtected: true, includesMissing: [], ...input }, ...over,
});

export const sampleWatch = (over: Partial<Watch> = {}): Watch => ({
  status: "watching", by_person: false, person_at: "2026-12-15T10:00:00Z", person_sha: null, fix_at: "2026-12-15T10:00:00Z", comment_id: null, instruction: null, instruction_id: null, ...over,
});

export const sampleAttempt = (over: Partial<AttemptRow> = {}): AttemptRow => ({
  repo: "o/r", pr: 7, run_id: "run-1", key: "check:test", kind: "check", result: "pushed", head_sha: "a".repeat(40),
  commit_sha: "c".repeat(40), text: "T", created_at: "2026-12-15T10:01:00Z", ...over,
});

export const samplePlan = (over: Partial<StewardPlan> = {}): StewardPlan => ({
  problems: [{ kind: "conflict", key: "conflict", label: "merge conflict", earlier: [] }], rules: [], pushesInRow: 0, startedAt: "2026-12-15T11:00:00.000Z", ...over,
});
