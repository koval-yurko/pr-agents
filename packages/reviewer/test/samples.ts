import type { KnownFinding, ReviewInput } from "../../core/src/findings.ts";
import type { Runner } from "../../core/src/opencode.ts";
import { sampleContext } from "../../core/test/samples.ts";
import type { DiffFile } from "../src/diff.ts";
import type { Candidate } from "../src/find.ts";
import type { Shared } from "../src/prompt.ts";

type Ask = Parameters<Runner["ask"]>[0];

/** Answers by session name. An Error is thrown, an object is sent as JSON. */
export function fakeRunner(answer: (name: string, nth: number) => unknown) {
  const asks: Ask[] = [];
  const oc: Runner = {
    costUsd: () => 0,
    async ask(input) {
      asks.push(input);
      const value = answer(input.name, asks.filter((a) => a.name === input.name).length);
      if (value instanceof Error) throw value;
      return typeof value === "string" ? value : JSON.stringify(value);
    },
  };
  return { oc, asks };
}

export const sampleInput = (over: Partial<ReviewInput> = {}): ReviewInput => ({
  reviewed: false, merged: false, state: null, known: [], comments: [], rules: [], rulesLeftOut: [], reviewMdHash: null, rulesProtected: true, includesMissing: [], ...over,
});

export const sampleFile = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({
  path, binary: false, lines: new Set([10, 11, 12]), changed: null,
  patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -10,2 +10,3 @@ run() {\n one\n-two\n+TWO\n+three\n`, ...over,
});

export function sampleShared(over: { files?: DiffFile[]; input?: Partial<ReviewInput>; mode?: "full" | "incremental"; body?: string } = {}): Shared {
  const files = over.files ?? [sampleFile("src/a.ts"), sampleFile("src/b.ts")];
  const context = sampleContext();
  return {
    context: { ...context, pr: { ...context.pr, body: over.body ?? "B" } },
    input: sampleInput(over.input), files,
    diff: { files, fingerprint: "f".repeat(64), mode: over.mode ?? "full" },
  };
}

export const sampleCandidate = (over: Partial<Candidate> = {}): Candidate => ({
  path: "src/a.ts", line: 11, severity: "important", category: "logic",
  title: "T", explanation: "E", evidence: "V", fix: null, ...over,
});

export const sampleKnown = (over: Partial<KnownFinding> = {}): KnownFinding => ({
  id: "0123456789ab", run: "r", severity: "important", category: "logic", path: "src/a.ts", line: 11, title: "T", body: "B",
  status: "open", inline: true, replies: [], reactions: [], ...over,
});
