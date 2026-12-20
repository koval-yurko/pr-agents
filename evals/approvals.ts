// The Approvals eval cases: a classifier question (reviewer/diff or a fixture classifier), the PR data, and the right answer.
// replayApprovals asks each question once with withOpenCode; scoreApprovalsCase scores the answer. A case needs no git checkout.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type ClassifierDef, parseDef } from "../packages/approvals/src/classify/def.ts";
import { classifierPrompt, readAnswer } from "../packages/approvals/src/classify/prompt.ts";
import { SEVERITIES, worst, type Finding } from "../packages/approvals/src/findings.ts";
import { DENY_ALL } from "../packages/approvals/src/classify/run.ts";
import { diffPrompt, normalizeAnswer } from "../packages/approvals/src/diff.ts";
import type { RunContext } from "../packages/core/src/artifacts.ts";
import { loadConfig } from "../packages/core/src/config.ts";
import { type Usage, withOpenCode } from "../packages/core/src/opencode.ts";
import { ATTEMPTS, noUsage } from "./replay.ts";
import type { CaseScore } from "./score.ts";

/** The answers of reviewer/diff, from the one that asks for least to the one that asks for most. */
const DIFF_WORDS = ["trivial", "same_intent", "different"];
const FIXTURES = join(import.meta.dirname, "fixtures", "approvals");
const CAP_USD = 1;

const defs = new Map<string, ClassifierDef>();
/** The fixture classifier `name`; its single output lists its values from the one that asks for least. */
export function fixtureDef(name: string): ClassifierDef {
  let def = defs.get(name);
  if (!def) {
    const r = parseDef({ name, defYml: readFileSync(join(FIXTURES, name, "def.yml"), "utf8"), promptMd: null, refs: {}, capUsd: CAP_USD });
    if (!r.ok) throw new Error(`evals/fixtures/approvals/${name}: ${r.errors.join("; ")}`);
    defs.set(name, (def = r.def));
  }
  return def;
}

const values = (kind: string): string[] => {
  if (kind === "diff") return DIFF_WORDS;
  // a fixture with the tool findings and no outputs answers with the worst severity
  if (fixtureDef(kind).tools.includes("findings")) return [...SEVERITIES];
  const out = Object.values(fixtureDef(kind).outputs)[0];
  return out && "values" in out ? out.values : [];
};

const caseSchema = z.strictObject({
  id: z.string(), kind: z.string(), title: z.string(), body: z.string(),
  diff: z.string().optional(), fromDiff: z.string().optional(), toDiff: z.string().optional(),
  expected: z.string(),
}).superRefine((c, ctx) => {
  const ok = c.kind === "diff" ? c.fromDiff !== undefined && c.toDiff !== undefined && c.diff === undefined : c.diff !== undefined && c.fromDiff === undefined && c.toDiff === undefined;
  if (!ok) ctx.addIssue({ code: "custom", message: `${c.id}: a diff case has fromDiff and toDiff, a fixture case has diff` });
  if (!values(c.kind).includes(c.expected)) ctx.addIssue({ code: "custom", message: `${c.id}: ${c.expected} is not an answer of ${c.kind}` });
});

export type ApprovalsCase = z.infer<typeof caseSchema>;

export function loadApprovalsCases(file = join(import.meta.dirname, "approvals-cases.json")): ApprovalsCase[] {
  return z.array(caseSchema).parse(JSON.parse(readFileSync(file, "utf8")));
}

export interface ApprovalsCaseResult {
  id: string; status: "complete" | "error"; error: string | null;
  /** null: the answer did not fit the definition (incomplete). */
  answer: string | null;
  costUsd: number; traceId: string; usage: Usage; context: RunContext | null;
}

const filesOf = (diff: string) => [...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!);

/** 1 session, as the agent job asks it: the reviewer/diff prompt, or the classifier prompt with no tools. */
async function askCase(c: ApprovalsCase, ask: (o: { name: string; model: ClassifierDef["model"]; prompt: string; permissions?: typeof DENY_ALL }) => Promise<string>): Promise<string | null> {
  if (c.kind === "diff") {
    const model = loadConfig(null, null).config.models["approvals.classify"];
    return normalizeAnswer(await ask({ name: "diff", model, prompt: diffPrompt(c.fromDiff!, c.toDiff!) }));
  }
  const def = fixtureDef(c.kind);
  const call = { kind: "repo" as const, name: def.name, inputs: {}, output: null };
  const prompt = classifierPrompt({
    def, call, trigger: "pull_request", last: null, open: [],
    rules: [{ purpose: "eval case", paths: ["**"] }],
    pr: { title: c.title, body: c.body, author: "dev", files: filesOf(c.diff!), diff: c.diff!, cut: false, approvals: [], reviewers: [] },
  });
  const r = readAnswer(await ask({ name: `repo/${def.name}`, model: def.model, prompt, permissions: DENY_ALL }), def, filesOf(c.diff!));
  if (r.status === "ok" && def.tools.includes("findings")) return worst((r.findings ?? []).map((f) => ({ ...f, open: true }) as Finding));
  return r.status === "ok" ? String(Object.values(r.outputs)[0]) : null;
}

/** Asks each case in its own OpenCode server. A wrong answer is a result; only a failed run gets a second try. */
export async function replayApprovals(cases: ApprovalsCase[], o: { only?: string[]; modelApiKey?: string; parallel?: number } = {}): Promise<ApprovalsCaseResult[]> {
  const todo = cases.filter((c) => !o.only || o.only.includes(c.id));
  const modelApiKey = o.modelApiKey ?? process.env.MODEL_API_KEY ?? "";
  const one = async (c: ApprovalsCase): Promise<ApprovalsCaseResult> => {
    let costUsd = 0;
    let usage = noUsage();
    let error = "";
    const traceId = randomUUID();
    for (let i = 0; i < ATTEMPTS; i++) {
      // an empty folder: the session reads no file
      const dir = mkdtempSync(join(tmpdir(), "approvals-eval-"));
      try {
        const r = await withOpenCode({ directory: dir, capUsd: CAP_USD, modelApiKey, onUsage: () => {} }, (oc) => askCase(c, oc.ask));
        costUsd += r.usage.costUsd;
        usage = r.usage;
        if (r.status !== "done") error = `the run ended with the status ${r.status}`;
        else return { id: c.id, status: "complete", error: null, answer: r.value, costUsd, traceId, usage, context: null };
      } catch (e) { error = (e as Error).message; usage = noUsage(); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    return { id: c.id, status: "error", error, answer: null, costUsd, traceId, usage, context: null };
  };
  // Up to `parallel` cases at a time, results in the order of the input.
  const results: ApprovalsCaseResult[] = new Array(todo.length);
  let next = 0;
  const worker = async () => { while (next < todo.length) { const i = next++; results[i] = await one(todo[i]!); } };
  await Promise.all(Array.from({ length: Math.min(o.parallel ?? 3, todo.length) }, worker));
  return results;
}

/** 1 expected per case. A wrong answer that asks for less than the right one is a false positive. */
export function scoreApprovalsCase(c: ApprovalsCase, r: ApprovalsCaseResult): CaseScore {
  const base = { id: c.id, status: r.status, expected: 1, costUsd: r.costUsd };
  if (r.status === "error" || r.answer === null) return { ...base, found: 0, matched: 0, falsePositives: 0 };
  const order = values(c.kind);
  const found = r.answer === c.expected ? 1 : 0;
  const less = order.indexOf(r.answer) < order.indexOf(c.expected);
  return { ...base, found, matched: found, falsePositives: !found && less ? 1 : 0 };
}
