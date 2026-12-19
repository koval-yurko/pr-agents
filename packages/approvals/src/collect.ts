import { z } from "zod";
import { type ApprovalsInput, type ApprovalsNotice, carryState, MAX_DIFF } from "../../core/src/approvals.ts";
import type { RunContext } from "../../core/src/artifacts.ts";
import { type ChangedFileData, contextPr, type GitHub } from "../../core/src/github.ts";
import type { Collected, CollectTools } from "../../core/src/handlers.ts";
import { type Approval, type ChangedFile, evaluate, type ReviewerResult } from "./evaluate.ts";
import { fingerprint } from "./fingerprint.ts";
import { type Account, account, prAuthors, UNKNOWN } from "./people.ts";
import { parsePolicy, POLICY_PATH } from "./policy.ts";

const PROTECTED = [/^\.pr-agents\//, /^REVIEW\.md$/, /^\.gitmodules$/, /(^|\/)\.gitattributes$/, /^(\.github\/|docs\/)?CODEOWNERS$/];
const STATUS: Record<string, ChangedFile["status"]> = { added: "added", removed: "removed", renamed: "renamed", copied: "added" };
/** Only these reviews change the state of a person: a comment keeps an approval. */
const DECIDES = ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"];
/** GitHub limits: a compare gives at most 300 files, the commit list of a PR at most 250 commits. */
const MAX_COMPARE = 300;
const MAX_PR_COMMITS = 250;
const severitySchema = z.object({ important: z.int().min(0), nit: z.int().min(0), pre_existing: z.int().min(0) });

/** A symlink, a submodule pointer and a file whose mode is not known are protected too. */
export function isProtected(path: string, mode: string | undefined): boolean {
  return mode === undefined || mode === "120000" || mode === "160000" || PROTECTED.some((p) => p.test(path));
}

/** The diff text for the model. Untrusted: it only goes into the agent input. */
const diffText = (files: ChangedFileData[]) =>
  files.map((f) => `--- ${f.previous ?? f.path}\n+++ ${f.path}\n${f.patch ?? `(no text diff, blob ${f.sha})`}`).join("\n");

const WAIT: ReviewerResult = { state: "wait", severity: null, at: null };

/** The spec section "reviewer/code_review": the hidden severity line of the Reviewer check. */
export function reviewerResult(check: Awaited<ReturnType<GitHub["reviewerCheck"]>>, running: boolean): ReviewerResult {
  if (running || (check && check.status !== "completed")) return WAIT;
  if (!check) return { state: "none", severity: null, at: null };
  const at = check.completedAt;
  if (check.title.startsWith("Review did not finish")) return { state: "incomplete", severity: null, at };
  // renderCheck writes the line last
  const line = [...check.text.matchAll(/<!-- pr-agents-severity: (\{.*?\}) -->/g)].at(-1)?.[1];
  let counts: z.infer<typeof severitySchema> | null = null;
  try {
    counts = line ? severitySchema.parse(JSON.parse(line)) : null;
  } catch {
    counts = null;
  }
  if (!counts) return { state: "error", severity: null, at };
  const minor = counts.nit + counts.pre_existing;
  return { state: counts.important ? "fail" : "pass", severity: counts.important ? "high" : minor ? "minimal" : "none", at };
}

/** Trusted job: reads the PR of now into the evaluator input, and lists the reviewer/diff questions for the model. */
export async function collectApprovals(context: RunContext, gh: GitHub, tools: CollectTools): Promise<Collected> {
  const number = context.pr.number;
  const state = carryState(await gh.readState("approvals", number), context.push ? { ...context.push, by: context.actor.login } : null);
  // A draft, the opt-out marker or no budget: only the push record goes on, inside the run group.
  if (context.notice) return { input: { notice: context.notice, state } satisfies ApprovalsNotice };
  const pr = await gh.pr(number);
  const [policyText, files, commits, reviews, visibility, check, running] = await Promise.all([
    gh.defaultBranchFile(POLICY_PATH), gh.prFiles(number), gh.prCommitInfo(number), gh.reviews(number), gh.visibility(),
    gh.reviewerCheck(pr.headSha, tools.ownAppIds[0]!), gh.reviewerRunning(pr.headSha),
  ]);

  // Only the root file of the default branch decides. The PR version is only validated.
  const parsed = policyText === null ? null : parsePolicy(policyText);
  const policy = parsed && (parsed.ok ? parsed.policy : { errors: parsed.errors });
  let headPolicyErrors: string[] | null = null;
  if (files.some((f) => f.path === POLICY_PATH || f.previous === POLICY_PATH)) {
    const text = await gh.fileAt(POLICY_PATH, pr.headSha);
    const head = text === null ? null : parsePolicy(text);
    headPolicyErrors = head && (head.ok ? [] : head.errors);
  }

  // A removed file has its mode in the base commit.
  const removed = files.filter((f) => f.status === "removed").map((f) => f.path);
  const [headModes, baseModes] = await Promise.all([
    gh.fileModes(pr.headSha, files.filter((f) => f.status !== "removed").map((f) => f.path)),
    removed.length ? gh.fileModes(pr.baseSha, removed) : new Map<string, string>(),
  ]);
  const changed: ChangedFile[] = files.map((f) => {
    const mode = (f.status === "removed" ? baseModes : headModes).get(f.path);
    return {
      path: f.path, previous: f.previous, status: STATUS[f.status] ?? "modified", additions: f.additions, deletions: f.deletions,
      // GitHub gives no patch for a binary file. A large text file has no patch either, but has its line counts.
      binary: f.patch === null && f.additions + f.deletions === 0 && f.status !== "renamed",
      protected: isProtected(f.path, mode) || (f.previous !== null && isProtected(f.previous, mode)),
    };
  });

  const authors = prAuthors({ openedBy: pr.author.login, commits, record: state.record, headSha: pr.headSha });
  // A cut commit list can hide an author, so nobody can name them all.
  if (commits.length >= MAX_PR_COMMITS && !authors.includes(UNKNOWN)) authors.push(UNKNOWN);
  const openedBy = account(pr.author.login);
  const latest = new Map<Account, { state: string; commitId: string }>();
  for (const r of reviews) if (!r.isBot && DECIDES.includes(r.state)) latest.set(account(r.login), r);
  const people = [...new Set([...authors, ...latest.keys()])].filter((a) => a !== UNKNOWN && !a.startsWith("bot:"));
  const permissions = await Promise.all(people.map((a) => gh.permission(a)));
  const canWrite = people.filter((_, k) => permissions[k] === "admin" || permissions[k] === "write");
  const writers = [...latest].filter(([a]) => canWrite.includes(a));

  const headPrint = fingerprint(files);
  const texts = new Map([[headPrint, diffText(files)]]);
  const prints = new Map([[pr.headSha, headPrint]]);
  const approvals: Approval[] = [];
  for (const [by, r] of writers.filter(([, r]) => r.state === "APPROVED")) {
    if (!prints.has(r.commitId)) {
      const old = await gh.compareFiles(pr.baseRef, r.commitId);
      // A cut compare could equal a head diff of only those files, so it gets a value that matches nothing.
      const print = old.length >= MAX_COMPARE ? `cut:${r.commitId}` : fingerprint(old);
      prints.set(r.commitId, print);
      texts.set(print, diffText(old));
    }
    approvals.push({ by, fingerprint: prints.get(r.commitId)! });
  }

  const now = new Date();
  const input: ApprovalsInput = {
    eval: {
      files: changed, authors, openedBy, openerCanWrite: !pr.author.isBot && canWrite.includes(openedBy), canWrite,
      base: pr.baseRef, visibility, fingerprint: headPrint, approvals,
      changesRequested: writers.filter(([, r]) => r.state === "CHANGES_REQUESTED").map(([a]) => a),
      reviewer: reviewerResult(check, running), diffs: state.diffs,
    },
    policy, headPolicyErrors, state, questions: [],
  };
  if (policy && "rules" in policy) {
    for (const q of evaluate({ ...input.eval, policies: [{ path: POLICY_PATH, dir: "", kind: "repo", policy }], canWrite: (a) => canWrite.includes(a), now }).questions) {
      const [fromDiff, toDiff] = [texts.get(q.from)!, texts.get(q.to)!];
      // state.diffs is input.eval.diffs too
      if (q.from.startsWith("cut:") || fromDiff.length > MAX_DIFF || toDiff.length > MAX_DIFF) state.diffs[q.key] = { value: "different", at: now.toISOString() };
      else input.questions.push({ ...q, fromDiff, toDiff });
    }
  }
  return { input, pr: contextPr(pr) };
}
