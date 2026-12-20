import { z } from "zod";
import { type ApprovalsInput, type ApprovalsNotice, carryState, MAX_DIFF } from "../../core/src/approvals.ts";
import type { RunContext } from "../../core/src/artifacts.ts";
import { decodeFindingMarker, FINDING_ID, reviewStateSchema } from "../../core/src/findings.ts";
import { type ChangedFileData, contextPr, type GitHub, type Thread } from "../../core/src/github.ts";
import { decodeState } from "../../core/src/state.ts";
import type { Collected, CollectTools } from "../../core/src/handlers.ts";
import { type Approval, type ChangedFile, evaluate, type ReviewerResult } from "./evaluate.ts";
import { type Finding, hasThread, NO_THREAD } from "./findings.ts";
import { fingerprint } from "./fingerprint.ts";
import { type Account, account, prAuthors, UNKNOWN } from "./people.ts";
import { localizeAccount } from "./account.ts";
import type { Locals } from "./locals.ts";
import { isPolicyPath, parsePolicy, policyDir, policyPathError, type PolicyFile } from "./policy.ts";
import { callKey, parseDef } from "./classify/def.ts";
import { defLookup, type Defs, findKey, parseLookup } from "./classify/lookup.ts";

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
const CLASSIFIERS = ".pr-agents/classifiers/";
/** `<dir>/.pr-agents/classifiers/<name>/<file>`; `dir` is "" at the root. */
const CLASSIFIER_FILE = /^(?:(.*)\/)?\.pr-agents\/classifiers\/([^/]+)\/(.+)$/;
const MAX_REFS = 20;
/** GitHub reads that run at the same time */
const MAX_READS = 8;
const MAX_FOLDERS = 64;
/** shortcut: no limit is given for a reference file, so it gets the one of prompt.md; change it if the spec gives one. */
const MAX_REF = 512 * 1024;
const severitySchema = z.object({ important: z.int().min(0), nit: z.int().min(0), pre_existing: z.int().min(0) });

/** A symlink, a submodule pointer and a file whose mode is not known are protected too. */
export function isProtected(path: string, mode: string | undefined): boolean {
  return mode === undefined || mode === "120000" || mode === "160000" || PROTECTED.some((p) => p.test(path));
}

/** The diff text for the model. Untrusted: it only goes into the agent input. */
const diffText = (files: ChangedFileData[]) =>
  files.map((f) => `--- ${f.previous ?? f.path}\n+++ ${f.path}\n${f.patch ?? `(no text diff, blob ${f.sha})`}`).join("\n");

const USAGE = "Write `@pr-agents resolve` and 1 to 8 finding IDs, for example `@pr-agents resolve f-1a2b3c4d`.";
const CLASSIFIER_ID = /^f-[0-9a-f]{8}$/;
const APPROVALS_MARKER = /<!-- pr-agents-approvals-finding:v1 (\{.*?\}) -->/g;
const approvalsMarkerSchema = z.object({ id: z.string(), classifier: z.string() });
const MAX_SEEN = 50;
const AUTHOR_APPROVE = "The author of a PR cannot approve it.";
const STALE_APPROVE = "This approval came before the newest push. Post `@pr-agents approve` again.";
const APPROVE_USAGE = "Write only `@pr-agents approve` in the comment, with no other text.";
/** GitHub gives ISO times; a review without a time sorts first. */
const time = (at: string) => Date.parse(at) || 0;
const REVIEWER_SEVERITY = { important: "high", nit: "minimal", pre_existing: "minimal" } as const;

/** The marker of an Approvals thread. Call this only on text that our own App wrote. */
function approvalsMarker(body: string): z.infer<typeof approvalsMarkerSchema> | null {
  try {
    return approvalsMarkerSchema.parse(JSON.parse([...body.matchAll(APPROVALS_MARKER)].at(-1)?.[1] ?? ""));
  } catch {
    return null;
  }
}

/** Bots as `bot:<name>`. GitHub may not say who resolved a thread: that counts as a bot, so it closes nothing. */
const resolver = (t: Thread): Account | null => (!t.isResolved ? null : t.resolvedBy && !t.resolvedBy.isBot ? account(t.resolvedBy.login) : account(`${t.resolvedBy?.login ?? "unknown"}[bot]`));

/** The Reviewer findings: its threads, and from its state marker the open findings without a thread. null when they cannot be read. */
async function reviewerFindings(number: number, check: Awaited<ReturnType<GitHub["reviewerCheck"]>>, tools: CollectTools): Promise<Finding[] | null> {
  const state = check?.slug ? reviewStateSchema.safeParse(decodeState(check.text)).data : undefined;
  if (!check || !state) return null;
  let threads: Thread[];
  try {
    threads = await tools.as(tools.ownAppIds[0]!, check.slug).reviewThreads(number, check.slug);
  } catch {
    return null;
  }
  const fromThreads = threads.flatMap((t): Finding[] => {
    const m = decodeFindingMarker(t.body);
    const first = t.body.split("\n")[0]!;
    return m ? [{
      id: m.id, severity: REVIEWER_SEVERITY[m.severity], file: t.path, line: t.line || null, title: (/\*\*(.+?)\*\*/.exec(first)?.[1] ?? first).slice(0, 200),
      text: null, open: !m.closed, closedBy: m.closed ? "reviewer" : null, threadId: t.threadId, resolvedBy: resolver(t),
    }] : [];
  });
  const withoutThread = state.findings.filter((f) => f.status === "open").map((f): Finding => ({
    id: f.id, severity: REVIEWER_SEVERITY[f.severity], file: f.path, line: f.line, title: f.title.slice(0, 200),
    text: f.detail.slice(0, 2000), open: true, closedBy: null, threadId: null, resolvedBy: null,
  }));
  return [...fromThreads, ...withoutThread];
}

/** `@pr-agents resolve`: 1 to 8 IDs, split on spaces and commas. */
function resolveRequest(context: RunContext): ApprovalsInput["resolve"] {
  if (context.command?.name !== "resolve") return null;
  const by = account(context.actor.login);
  const ids = context.command.arg.split(/[\s,]+/).filter(Boolean);
  const good = ids.length >= 1 && ids.length <= 8 && ids.every((id) => CLASSIFIER_ID.test(id) || FINDING_ID.test(id));
  return good ? { by, ids } : { by, error: USAGE };
}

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

type Read = (file: string) => Promise<string | null>;
type Gate = <T>(read: () => Promise<T>) => Promise<T>;

/** A gate that runs at most `n` reads at a time. */
function limiter(n: number): Gate {
  let active = 0;
  const queue: (() => void)[] = [];
  return async (read) => {
    while (active >= n) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await read();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** Reads def.yml and prompt.md of 1 classifier folder. `read` gives null for a missing file. The reference files come later, in readRefs. */
async function readClassifier(name: string, files: string[], read: Read, capUsd: number): Promise<Defs[string] | null> {
  if (!files.includes("def.yml")) return null;
  const [defYml, promptMd] = await Promise.all([read("def.yml"), files.includes("prompt.md") ? read("prompt.md") : null]);
  if (defYml === null) return { error: "def.yml could not be read" };
  const r = parseDef({ name, defYml, promptMd, refs: {}, capUsd });
  return r.ok ? r.def : { error: r.errors[0]! };
}

/** At most 20 other text files of the folder, each at most 512 KiB. */
async function readRefs(files: string[], read: Read): Promise<Record<string, string>> {
  const names = files.filter((f) => f !== "def.yml" && f !== "prompt.md").sort().slice(0, MAX_REFS);
  const texts = await Promise.all(names.map(read));
  // A binary file reads as text with NUL or replacement characters.
  return Object.fromEntries(names.flatMap((f, k) => {
    const t = texts[k];
    return t != null && !/[\u0000\uFFFD]/.test(t) && Buffer.byteLength(t) <= MAX_REF ? [[f, t]] : [];
  }));
}

/**
 * The classifier folders next to the policy files of the default branch, and the account folders. A string is the error of too many folders.
 * `refs` reads the reference files of the given keys into their definitions.
 */
async function readDefs(context: RunContext, gh: GitHub, gate: Gate, treePaths: string[], dirs: string[]): Promise<{ defs: Defs; refs: (keys: string[]) => Promise<void> } | string> {
  const capUsd = context.config.capsUsd.approvals;
  const defs: Defs = {};
  const sources = new Map<string, { files: string[]; read: Read }>();
  const folders = new Map<string, string[]>();
  for (const path of treePaths) {
    const m = CLASSIFIER_FILE.exec(path);
    const dir = m?.[1] ?? "";
    if (!m || !dirs.includes(dir)) continue;
    const key = `repo/${m[2]}@${dir}`;
    folders.set(key, [...(folders.get(key) ?? []), m[3]!]);
  }
  if (folders.size > MAX_FOLDERS) return `${folders.size} classifier folders; the limit is ${MAX_FOLDERS}.`;
  await Promise.all([...folders].map(async ([key, files]) => {
    const [, name, dir] = /^repo\/(.+)@(.*)$/.exec(key)!;
    const base = `${dir ? `${dir}/` : ""}${CLASSIFIERS}${name}/`;
    const read: Read = (f) => gate(() => gh.defaultBranchFile(base + f));
    const def = await readClassifier(name!, files, read, capUsd);
    if (def) (defs[key] = def), sources.set(key, { files, read });
  }));
  const account = context.config.approvals.account;
  if (account) {
    const [owner, repo, ...folder] = account.split("/");
    const full = `${owner}/${repo}`;
    const base = `${folder.join("/")}/classifiers`;
    const names = (await gate(() => gh.otherRepoDir(full, base))) ?? [];
    if (names.length > MAX_FOLDERS) return `${names.length} account classifier folders; the limit is ${MAX_FOLDERS}.`;
    await Promise.all(names.map(async (name) => {
      const files = await gate(() => gh.otherRepoDir(full, `${base}/${name}`));
      const read: Read = (f) => gate(() => gh.otherRepoFile(full, `${base}/${name}/${f}`));
      const def = files && (await readClassifier(name, files, read, capUsd));
      if (def) (defs[`org/${name}@`] = def), sources.set(`org/${name}@`, { files: files!, read });
    }));
  }
  const refs = async (keys: string[]) => {
    await Promise.all([...new Set(keys)].map(async (key) => {
      const def = defs[key];
      const source = sources.get(key);
      if (def && !("error" in def) && source) def.refs = await readRefs(source.files, source.read);
    }));
  };
  return { defs, refs };
}

/**
 * The policy of the default branch, in the order the evaluator trusts, and the errors of the policy files that the PR changes.
 * Each file reads the locals of the nearest file above it; the account policy is above the root file.
 */
async function readPolicies(context: RunContext, gh: GitHub, files: ChangedFileData[], headSha: string) {
  const tree = await gh.defaultBranchTree();
  const paths = tree.paths.filter(isPolicyPath).sort(byDepth);
  let defs: Defs = {};
  const gate = limiter(MAX_READS);
  /** the default-branch policy files that loaded, by path */
  const loaded = new Map<string, string>();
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
    const read = await readDefs(context, gh, gate, tree.paths, paths.filter((p) => !policyPathError(p)).map(policyDir));
    if (typeof read === "string") return { title: "Too many classifier folders to read", errors: [read] };
    defs = read.defs;
    const account = context.config.approvals.account;
    if (account) {
      const [owner, repo, ...folder] = account.split("/");
      const path = `${account}/approvals.yml`;
      const text = await gh.otherRepoFile(`${owner}/${repo}`, `${folder.join("/")}/approvals.yml`);
      const parsed = text === null ? null : parsePolicy(text, { account: true, classifier: (kind, name) => (kind === "org" ? parseLookup(defs, "")(kind, name) : null) });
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
    const texts = await Promise.all(readable.map((p) => gate(() => gh.defaultBranchFile(p))));
    readable.forEach((path, k) => {
      const text = texts[k];
      // The tree listed it, so a merge removed it since: fail closed, the next run reads the new tree.
      if (text == null) return void errors.push(`${path}: the file could not be read`);
      const dir = policyDir(path);
      const parsed = parsePolicy(text, { above: localsAbove(dir), classifier: parseLookup(defs, dir) });
      if (!parsed.ok) return void errors.push(...parsed.errors.map((e) => `${path}: ${e}`));
      localsByDir.set(dir, parsed.policy.locals);
      loaded.set(path, text);
      // A local holds its scope, a circle that JSON cannot write: the locals stay in localsByDir.
      list.push({ path, dir, kind: "repo", policy: { ...parsed.policy, locals: {} } });
    });
    if (errors.length) return { errors };
    // only a classifier that a rule names gets its reference files read
    await read.refs(list.flatMap((f) => f.policy.calls.flatMap((c) => findKey(defs, c.kind, c.name, f.dir) ?? [])));
    return list.length ? list : null;
  })();

  // A PR version is only validated, with the locals of the default-branch files above it.
  const touched = [...new Set(files.flatMap((f) => [f.path, f.previous ?? ""]))];
  const changed = touched.filter(isPolicyPath).sort(byDepth);
  if (changed.length > MAX_POLICY_FILES) return { policies, defs, headPolicyErrors: [`${changed.length} changed policy files; the limit is ${MAX_POLICY_FILES}.`] };
  // A changed classifier folder is validated without its reference files, and the head policy files see its head version.
  const folders = [...new Set(touched.flatMap((p) => {
    const m = CLASSIFIER_FILE.exec(p);
    return m ? [`${m[1] ? `${m[1]}/` : ""}${CLASSIFIERS}${m[2]}`] : [];
  }))].sort();
  if (folders.length > MAX_POLICY_FILES) return { policies, defs, headPolicyErrors: [`${folders.length} changed classifier folders; the limit is ${MAX_POLICY_FILES}.`] };
  const headDefs: Defs = { ...defs };
  const defErrors = (await Promise.all(folders.map(async (folder) => {
    const [defYml, promptMd] = await Promise.all([gate(() => gh.fileAt(`${folder}/def.yml`, headSha)), gate(() => gh.fileAt(`${folder}/prompt.md`, headSha))]);
    const m = CLASSIFIER_FILE.exec(`${folder}/def.yml`)!;
    const key = `repo/${m[2]}@${m[1] ?? ""}`;
    // A removed folder is gone for the head policy files too.
    if (defYml == null) {
      delete headDefs[key];
      return [];
    }
    const r = parseDef({ name: m[2]!, defYml, promptMd, refs: {}, capUsd: context.config.capsUsd.approvals });
    headDefs[key] = r.ok ? r.def : { error: r.errors[0]! };
    return r.ok ? [] : r.errors.map((e) => `${folder}/def.yml: ${e}`);
  }))).flat();
  const heads = await Promise.all(changed.map((p) => (policyPathError(p) ? null : gate(() => gh.fileAt(p, headSha)))));
  let validated = folders.length > 0;
  const errors = defErrors.concat(changed.flatMap((path, k) => {
    const pathError = policyPathError(path);
    if (pathError) return (validated = true), [pathError];
    const text = heads[k];
    // A removed file, or the old path of a rename, has no head version.
    if (text == null) return [];
    validated = true;
    const parsed = parsePolicy(text, { above: localsAbove(policyDir(path)), classifier: parseLookup(headDefs, policyDir(path)) });
    return parsed.ok ? [] : parsed.errors.map((e) => `${path}: ${e}`);
  }));
  // A removed or broken classifier must not leave a default-branch rule that reads it after the merge.
  if (folders.length) {
    for (const [path, text] of loaded) {
      if (changed.includes(path)) continue;
      const parsed = parsePolicy(text, { above: localsAbove(policyDir(path)), classifier: parseLookup(headDefs, policyDir(path)) });
      if (!parsed.ok) errors.push(...parsed.errors.map((e) => `${path}: ${e}`));
    }
  }
  return { policies, defs, headPolicyErrors: validated ? errors : null };
}

/** Trusted job: reads the PR of now into the evaluator input, and lists the reviewer/diff questions for the model. */
export async function collectApprovals(context: RunContext, gh: GitHub, tools: CollectTools): Promise<Collected> {
  const number = context.pr.number;
  const state = carryState(await gh.readState("approvals", number), context.push ? { ...context.push, by: context.actor.login } : null);
  const now = new Date();
  // A draft run records its head too, or a comment of that time binds to an older head.
  const see = (sha: string) => {
    if (state.seen.at(-1)?.sha !== sha) state.seen = [...state.seen, { sha, at: now.toISOString() }].slice(-MAX_SEEN);
  };
  // A draft, the opt-out marker or no budget: only the push record and the seen head go on, inside the run group.
  if (context.notice) {
    see(context.pr.headSha);
    return { input: { notice: context.notice, state } satisfies ApprovalsNotice };
  }
  const pr = await gh.pr(number);
  const newHead = state.seen.at(-1)?.sha !== pr.headSha;
  see(pr.headSha);
  const [files, commits, reviews, comments, visibility, check, running, ownThreads] = await Promise.all([
    gh.prFiles(number), gh.prCommitInfo(number), gh.reviews(number), gh.issueComments(number), gh.visibility(),
    gh.reviewerCheck(pr.headSha, tools.ownAppIds[0]!), gh.reviewerRunning(pr.headSha),
    // only a stored finding with a thread needs the threads
    Object.values(state.findings).flat().some(hasThread) ? gh.reviewThreads(number, gh.appSlug) : [],
  ]);
  const reviewer = reviewerResult(check, running);
  const reviewerList = reviewer.state === "pass" || reviewer.state === "fail" ? await reviewerFindings(number, check, tools) : null;
  const byMarker = new Map(ownThreads.flatMap((t) => {
    const m = approvalsMarker(t.body);
    return m ? [[`${m.classifier}\0${m.id}`, t] as const] : [];
  }));
  const findings: Record<string, Finding[]> = Object.fromEntries(Object.entries(state.findings).filter(([c]) => c !== "reviewer/code_review").map(([c, list]) => [c, list.map((f) => {
    if (!hasThread(f)) return { ...f, resolvedBy: null };
    const t = byMarker.get(`${c}\0${f.id}`);
    // a lost thread is marked, so publish does not open a second one
    return { ...f, threadId: t?.threadId ?? NO_THREAD, resolvedBy: t ? resolver(t) : null };
  })]));
  if (reviewerList) findings["reviewer/code_review"] = reviewerList;
  const resolve = resolveRequest(context);

  // Only the policy files of the default branch decide.
  const { policies, defs, headPolicyErrors } = await readPolicies(context, gh, files, pr.headSha);
  const lookup = defLookup(defs);
  // `rerun approvals` asks every classifier and every reviewer/diff question again; the record stays.
  if (context.command?.name === "rerun approvals") (state.classifiers = {}), (state.diffs = {});
  const named = new Set(Array.isArray(policies) ? policies.flatMap((f) => f.policy.calls.flatMap((c) => {
    const def = lookup(c.kind, c.name, f.dir);
    return def ? [callKey(c, def)] : [];
  })) : []);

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
  // An approve comment is an APPROVED review on the newest head seen at or before it; older than every entry, it binds to nothing.
  const bind = (at: string) => state.seen.findLast((e) => time(e.at) <= time(at))?.sha ?? null;
  // leading whitespace never starts a run, so it must not count either
  const exact = (body: string) => /^@pr-agents[ \t]+approve\s*$/i.test(body);
  const entries = [
    ...reviews.filter((r) => !r.isBot && DECIDES.includes(r.state)).map((r) => ({ by: account(r.login), state: r.state, commitId: r.commitId, at: r.submittedAt })),
    ...comments.flatMap((c) => {
      const sha = bind(c.createdAt);
      const valid = exact(c.body) && c.updatedAt === c.createdAt && !c.isBot && account(c.login) !== openedBy && sha;
      return valid ? [{ by: account(c.login), state: "APPROVED", commitId: sha, at: c.createdAt }] : [];
    }),
  ].sort((a, b) => time(a.at) - time(b.at));
  const latest = new Map<Account, { state: string; commitId: string }>();
  for (const e of entries) latest.set(e.by, e);
  const resolvers = Object.values(findings).flat().flatMap((f) => f.resolvedBy ?? []);
  const people = [...new Set([...authors, ...latest.keys(), ...resolvers, ...(resolve ? [resolve.by] : [])])].filter((a) => a !== UNKNOWN && !a.startsWith("bot:"));
  const permissions = await Promise.all(people.map((a) => gh.permission(a)));
  const canWrite = people.filter((_, k) => permissions[k] === "admin" || permissions[k] === "write");
  const writers = [...latest].filter(([a]) => canWrite.includes(a));

  const headPrint = fingerprint(files);
  // A result counts for the diff it was made for, while a rule still names its call.
  const classifiers = Object.fromEntries(Object.entries(state.classifiers).flatMap(([key, { fingerprint: print, ...r }]) => (print === headPrint && named.has(key) ? [[key, r]] : [])));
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
  // the reply of an approve run: why its comment does not count for the head now
  const approve = ((): ApprovalsInput["approve"] => {
    if (context.command?.name !== "approve") return null;
    const by = account(context.actor.login);
    const c = comments.find((x) => x.nodeId === context.commentId);
    if (by === openedBy) return { by, error: AUTHOR_APPROVE, older: false };
    if (c && !exact(c.body)) return { by, error: APPROVE_USAGE, older: false };
    const r = latest.get(by);
    const valid = !!c && r?.state === "APPROVED" && canWrite.includes(by);
    const same = valid && prints.get(r.commitId) === headPrint;
    // `reuse` can still keep the approval of another diff; only publish has the answers for it
    return { by, error: same ? null : STALE_APPROVE, older: valid && !same };
  })();
  const kept = state.review?.id != null ? reviews.find((r) => r.id === state.review!.id) : undefined;
  // GitHub dismisses the review of an older commit at a push (stale approvals); any other dismissal is a person's
  const auto = kept?.state === "DISMISSED" && newHead && kept.commitId !== pr.headSha;
  if (auto) state.review = null;
  const reviewDismissed = kept?.state === "DISMISSED" && !auto;
  const input: ApprovalsInput = {
    eval: {
      files: changed, authors, openedBy, openerCanWrite: !pr.author.isBot && canWrite.includes(openedBy), canWrite,
      base: pr.baseRef, visibility, fingerprint: headPrint, approvals,
      changesRequested: writers.filter(([, r]) => r.state === "CHANGES_REQUESTED").map(([a]) => a),
      reviewer: { ...reviewer, findings: reviewerList !== null }, diffs: state.diffs,
    },
    policies, headPolicyErrors, defs, classifiers, state, findings, resolve, approve, reviewDismissed, questions: [],
    // GitHub leaves out the patch of a large text file: the diff is not complete then either
    pr: { diff: texts.get(headPrint)!.slice(0, MAX_DIFF), cut: texts.get(headPrint)!.length > MAX_DIFF || files.some((f) => f.patch === null && f.additions + f.deletions > 0), reviewers: pr.reviewers },
  };
  if (Array.isArray(policies)) {
    for (const q of evaluate({ ...input.eval, policies, canWrite: (a) => canWrite.includes(a), classifiers, defs: lookup, now, findings, closes: state.closes, resolve: resolve && "ids" in resolve ? resolve : null }).questions) {
      const [fromDiff, toDiff] = [texts.get(q.from)!, texts.get(q.to)!];
      // state.diffs is input.eval.diffs too
      if (q.from.startsWith("cut:") || fromDiff.length > MAX_DIFF || toDiff.length > MAX_DIFF) state.diffs[q.key] = { value: "different", at: now.toISOString() };
      else input.questions.push({ ...q, fromDiff, toDiff });
    }
  }
  return { input, pr: contextPr(pr) };
}
