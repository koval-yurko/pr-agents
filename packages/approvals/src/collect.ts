import { z } from "zod";
import { type ApprovalsInput, type ApprovalsNotice, carryState, MAX_DIFF } from "../../core/src/approvals.ts";
import type { RunContext } from "../../core/src/artifacts.ts";
import { type ChangedFileData, contextPr, type GitHub } from "../../core/src/github.ts";
import type { Collected, CollectTools } from "../../core/src/handlers.ts";
import { type Approval, type ChangedFile, evaluate, type ReviewerResult } from "./evaluate.ts";
import { fingerprint } from "./fingerprint.ts";
import { type Account, account, prAuthors, UNKNOWN } from "./people.ts";
import { localizeAccount } from "./account.ts";
import type { Locals } from "./locals.ts";
import { isPolicyPath, parsePolicy, policyDir, policyPathError, type PolicyFile } from "./policy.ts";

const PROTECTED = [/(^|\/)\.pr-agents\//, /^REVIEW\.md$/, /^\.gitmodules$/, /(^|\/)\.gitattributes$/, /^(\.github\/|docs\/)?CODEOWNERS$/];
const STATUS: Record<string, ChangedFile["status"]> = { added: "added", removed: "removed", renamed: "renamed", copied: "added" };
/** Only these reviews change the state of a person: a comment keeps an approval. */
const DECIDES = ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"];
/** GitHub limits: a compare gives at most 300 files, the commit list of a PR at most 250 commits. */
const MAX_COMPARE = 300;
const MAX_PR_COMMITS = 250;
const MAX_POLICY_FILES = 64;
const TOO_MANY = "Too many policy files to read";
/** Fewest "/" first, then by path: a file comes after every file above it. */
const byDepth = (a: string, b: string) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0);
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

/**
 * The policy of the default branch, in the order the evaluator trusts, and the errors of the policy files that the PR changes.
 * Each file reads the locals of the nearest file above it; the account policy is above the root file.
 */
async function readPolicies(context: RunContext, gh: GitHub, files: ChangedFileData[], headSha: string) {
  const tree = await gh.defaultBranchTree();
  const paths = tree.paths.filter(isPolicyPath).sort(byDepth);
  const localsByDir = new Map<string, Locals>();
  let accountLocals: Locals = {};
  const localsAbove = (dir: string): Locals => {
    while (dir) {
      dir = dir.slice(0, Math.max(dir.lastIndexOf("/"), 0));
      const locals = localsByDir.get(dir);
      if (locals) return locals;
    }
    return accountLocals;
  };

  const policies = await (async (): Promise<ApprovalsInput["policies"]> => {
    if (tree.truncated) return { title: TOO_MANY, errors: ["The tree of the default branch is cut."] };
    if (paths.length > MAX_POLICY_FILES) return { title: TOO_MANY, errors: [`${paths.length} policy files; the limit is ${MAX_POLICY_FILES}.`] };
    const list: PolicyFile[] = [];
    const account = context.config.approvals.account;
    if (account) {
      const [owner, repo, ...folder] = account.split("/");
      const path = `${account}/approvals.yml`;
      const text = await gh.otherRepoFile(`${owner}/${repo}`, `${folder.join("/")}/approvals.yml`);
      const parsed = text === null ? null : parsePolicy(text, { account: true });
      if (!parsed?.ok) {
        return { title: "The account policy did not load", errors: parsed ? parsed.errors.map((e) => `${path}: ${e}`) : [`${path}: the file is not on the default branch`] };
      }
      const policy = localizeAccount(parsed.policy, context.repo.split("/")[1]!);
      accountLocals = policy.locals;
      // With no rule for this repo the check is the same as without the account policy; its locals still serve the files below.
      if (policy.rules.length) list.push({ path, dir: "", kind: "account", policy: { ...policy, locals: {} } });
    }
    const errors = paths.flatMap((p) => policyPathError(p) ?? []);
    const readable = paths.filter((p) => !policyPathError(p));
    const texts = await Promise.all(readable.map((p) => gh.defaultBranchFile(p)));
    readable.forEach((path, k) => {
      const text = texts[k];
      // The tree listed it, so a merge removed it since: fail closed, the next run reads the new tree.
      if (text == null) return void errors.push(`${path}: the file could not be read`);
      const dir = policyDir(path);
      const parsed = parsePolicy(text, { above: localsAbove(dir) });
      if (!parsed.ok) return void errors.push(...parsed.errors.map((e) => `${path}: ${e}`));
      localsByDir.set(dir, parsed.policy.locals);
      // A local holds its scope, a circle that JSON cannot write: the locals stay in localsByDir.
      list.push({ path, dir, kind: "repo", policy: { ...parsed.policy, locals: {} } });
    });
    if (errors.length) return { errors };
    return list.length ? list : null;
  })();

  // A PR version is only validated, with the locals of the default-branch files above it.
  const changed = [...new Set(files.flatMap((f) => [f.path, f.previous ?? ""]).filter(isPolicyPath))].sort(byDepth);
  if (changed.length > MAX_POLICY_FILES) return { policies, headPolicyErrors: [`${changed.length} changed policy files; the limit is ${MAX_POLICY_FILES}.`] };
  const heads = await Promise.all(changed.map((p) => (policyPathError(p) ? null : gh.fileAt(p, headSha))));
  let validated = false;
  const errors = changed.flatMap((path, k) => {
    const pathError = policyPathError(path);
    if (pathError) return (validated = true), [pathError];
    const text = heads[k];
    // A removed file, or the old path of a rename, has no head version.
    if (text == null) return [];
    validated = true;
    const parsed = parsePolicy(text, { above: localsAbove(policyDir(path)) });
    return parsed.ok ? [] : parsed.errors.map((e) => `${path}: ${e}`);
  });
  return { policies, headPolicyErrors: validated ? errors : null };
}

/** Trusted job: reads the PR of now into the evaluator input, and lists the reviewer/diff questions for the model. */
export async function collectApprovals(context: RunContext, gh: GitHub, tools: CollectTools): Promise<Collected> {
  const number = context.pr.number;
  const state = carryState(await gh.readState("approvals", number), context.push ? { ...context.push, by: context.actor.login } : null);
  // A draft, the opt-out marker or no budget: only the push record goes on, inside the run group.
  if (context.notice) return { input: { notice: context.notice, state } satisfies ApprovalsNotice };
  const pr = await gh.pr(number);
  const [files, commits, reviews, visibility, check, running] = await Promise.all([
    gh.prFiles(number), gh.prCommitInfo(number), gh.reviews(number), gh.visibility(),
    gh.reviewerCheck(pr.headSha, tools.ownAppIds[0]!), gh.reviewerRunning(pr.headSha),
  ]);

  // Only the policy files of the default branch decide.
  const { policies, headPolicyErrors } = await readPolicies(context, gh, files, pr.headSha);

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
    policies, headPolicyErrors, state, questions: [],
  };
  if (Array.isArray(policies)) {
    for (const q of evaluate({ ...input.eval, policies, canWrite: (a) => canWrite.includes(a), classifiers: {}, defs: () => null, now }).questions) {
      const [fromDiff, toDiff] = [texts.get(q.from)!, texts.get(q.to)!];
      // state.diffs is input.eval.diffs too
      if (q.from.startsWith("cut:") || fromDiff.length > MAX_DIFF || toDiff.length > MAX_DIFF) state.diffs[q.key] = { value: "different", at: now.toISOString() };
      else input.questions.push({ ...q, fromDiff, toDiff });
    }
  }
  return { input, pr: contextPr(pr) };
}
