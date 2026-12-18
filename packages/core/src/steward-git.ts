import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { AUTHOR, CLOSES, InvalidResult, LIMITS, MAX_SUBJECT, SKIP_CI, type StewardPlan, type StewardResult } from "./steward.ts";

const CONFIG = [
  "core.hooksPath=/dev/null", "core.fsmonitor=false", "core.attributesFile=/dev/null", "core.excludesFile=/dev/null",
  "core.quotepath=false", "credential.helper=", "push.gpgSign=false", "push.recurseSubmodules=no", "gc.auto=0", "maintenance.auto=false",
].flatMap((c) => ["-c", c]);
// Only these variables: an inherited GIT_* variable or HOME can select another repo, a config or a program.
const ENV = {
  PATH: process.env.PATH, LC_ALL: "C",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GIT_EDITOR: ":", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1",
};

/**
 * Each call: no shell, no hooks, no external program, no user config, no prompt. `env` can add the auth header.
 * The config of the repo can still name a filter or a merge driver, so write files only with a Git folder that no PR code changed.
 * `latin1` keeps each byte of a file name that is not valid UTF-8. It also applies to a string input, so give other text as a Buffer.
 */
export function git(
  dir: string, args: string[], env: Record<string, string> = {}, io: { input?: string | Buffer; encoding?: "latin1" } = {},
): string {
  return execFileSync("git", ["--literal-pathspecs", ...CONFIG, ...args], {
    cwd: dir, env: { ...ENV, ...env }, input: io.input ?? "", encoding: io.encoding ?? "utf8",
    maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
  });
}

export const pathText = (latin1: string): string => Buffer.from(latin1, "latin1").toString();

/** All files of a commit or tree: the path in latin1, and "<mode> <type> <id>". */
export function listFiles(dir: string, commit: string): Map<string, string> {
  const rows = git(dir, ["ls-tree", "-r", "-z", "--full-tree", commit], {}, { encoding: "latin1" }).split("\0").slice(0, -1);
  return new Map(rows.map((row) => [row.slice(row.indexOf("\t") + 1), row.slice(0, row.indexOf("\t"))]));
}

/** Also the folder itself, because a link or a submodule can take its place. */
export const isWorkflow = (path: string): boolean => /^\.github(\/workflows(\/|$)|$)/i.test(path);

/** The thin workflow starts the Steward. With steward.workflows, these paths stay protected: the folders can be replaced by a link. */
export const THIN_WORKFLOW = ".github/workflows/pr-agents.yml";
export const isProtectedWorkflow = (path: string): boolean => /^\.github(\/workflows(\/pr-agents\.ya?ml)?)?$/i.test(path);

/**
 * Paths in .github/workflows/ whose content in `commit` is in none of the `allowed` commits. A missing file is a content too.
 * With `allowWorkflows`, only the protected paths count.
 */
export function foreignWorkflows(dir: string, commit: string, allowed: string[], o: { allowWorkflows?: boolean } = {}): string[] {
  const [now, ...others] = [commit, ...allowed].map((c) => listFiles(dir, c));
  const paths = new Set([now, ...others].flatMap((files) => [...files.keys()].filter(o.allowWorkflows ? isProtectedWorkflow : isWorkflow)));
  return [...paths].filter((path) => !others.some((files) => files.get(path) === now.get(path))).sort().map(pathText);
}

export interface Remote { url: string; token: string | null }
export interface PushJob {
  workDir: string; bundle: string; remote: Remote; headRef: string; headSha: string; baseRef: string; plan: StewardPlan; result: StewardResult;
  /** steward.workflows: the Steward may change workflow files, except the protected paths. */
  workflows: boolean;
}

const REPO = "steward.git";
const BUNDLE_REF = "refs/heads/steward";
const PERSON = `${AUTHOR.name} <${AUTHOR.email}>`;

/** The token goes only into the environment: an argument or a URL can reach a log or an error text. */
const auth = ({ token }: Remote): Record<string, string> => token ? {
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
  GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
} : {};

/** The name comes from the PR. A leading dash would be read as an option. */
function checkBranch(run: typeof git, dir: string, name: string): void {
  let valid = false;
  try { valid = !name.startsWith("-") && run(dir, ["check-ref-format", "--branch", name]).trim() === name; } catch { /* not valid */ }
  if (!valid) throw new InvalidResult(`the branch name ${JSON.stringify(name)} is not allowed`);
}

/** Exit code 1 of a Git question is "no". */
function yes(run: typeof git, dir: string, args: string[]): boolean {
  try { run(dir, args); return true; } catch (e) { if ((e as { status?: number }).status === 1) return false; throw e; }
}

/** Reads the bundle into a new bare repo. Throws InvalidResult when a rule of "Checks before the push" is broken. Returns the new commits, oldest first. `run` lets a test see each Git call. */
export function checkBundle(job: PushJob, run: typeof git = git): { sha: string; subject: string; key: string; merge: boolean }[] {
  const { plan, result, headSha } = job;
  const keys = new Set(plan.problems.map((p) => p.key));
  if (result.problems.some((a) => !keys.has(a.key))) throw new InvalidResult("the result has a problem that is not in the plan");
  if (new Set(result.problems.map((a) => a.key)).size !== result.problems.length) throw new InvalidResult("the result has 2 answers for 1 problem");
  const named = result.problems.filter((a) => a.answer === "fixed");

  const dir = join(job.workDir, REPO);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  run(dir, ["init", "-q", "--bare", "--template="]);
  checkBranch(run, dir, job.headRef);
  checkBranch(run, dir, job.baseRef);

  const file = (() => { try { return lstatSync(job.bundle); } catch { return null; } })();
  if (!file) {
    if (named.length) throw new InvalidResult("a problem is fixed, but there is no bundle");
    return [];
  }
  if (!file.isFile()) throw new InvalidResult("the bundle is not a file");
  if (file.size > LIMITS.bundleBytes) throw new InvalidResult(`the bundle has ${file.size} bytes; the limit is ${LIMITS.bundleBytes}`);

  run(dir, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", job.remote.url, `${headSha}:refs/pr/head`, `refs/heads/${job.baseRef}:refs/pr/base`], auth(job.remote));
  const base = run(dir, ["rev-parse", "--verify", "refs/pr/base^{commit}"]).trim();
  const path = resolve(job.bundle);
  let heads: string[];
  try {
    heads = run(dir, ["bundle", "list-heads", path]).trim().split("\n");
    if (heads.length === 1 && heads[0].endsWith(` ${BUNDLE_REF}`)) {
      run(dir, ["bundle", "verify", "-q", path]);
      run(dir, ["-c", "transfer.fsckObjects=true", "fetch", "-q", "--no-tags", "--no-write-fetch-head", path, `${BUNDLE_REF}:refs/steward`]);
    }
  } catch {
    throw new InvalidResult("Git cannot read the bundle");
  }
  if (heads.length !== 1 || !heads[0].endsWith(` ${BUNDLE_REF}`)) throw new InvalidResult(`the bundle must have exactly 1 ref, ${BUNDLE_REF}`);
  const tip = run(dir, ["rev-parse", "--verify", "refs/steward^{commit}"]).trim();

  const shas = run(dir, ["rev-list", "--reverse", "--topo-order", tip, `^${headSha}`, `^${base}`]).split("\n").filter(Boolean);
  if (!shas.length) throw new InvalidResult("the bundle has no new commit");
  if (shas.length > LIMITS.commits) throw new InvalidResult(`the bundle has ${shas.length} commits; the limit is ${LIMITS.commits}`);

  let merges = 0;
  let allowed = [headSha];
  const commits = shas.map((sha) => {
    const raw = run(dir, ["cat-file", "commit", sha]);
    const end = raw.indexOf("\n\n");
    const message = end < 0 ? "" : raw.slice(end + 2);
    const parents: string[] = [];
    const people: Record<string, string> = {};
    const lines = (end < 0 ? raw : raw.slice(0, end)).split("\n");
    const names = lines.map((line) => (line.includes(" ") ? line.slice(0, line.indexOf(" ")) : ""));
    // Only the headers in the order Git writes them. Git ignores a parent after the author, a second committer can be shown
    // instead of the one checked here, and encoding or gpgsig change how GitHub shows the commit.
    if (!/^tree( parent)* author committer$/.test(names.join(" "))) throw new InvalidResult(`the commit ${sha} has a header that is not allowed`);
    lines.forEach((line, i) => {
      const value = line.slice(names[i].length + 1);
      if (names[i] === "parent") parents.push(value);
      else people[names[i]] = value;
    });
    for (const role of ["author", "committer"]) {
      const value = people[role] ?? "";
      if (!value.startsWith(`${PERSON} `) || !/^ \d+ [+-]\d{4}$/.test(value.slice(PERSON.length))) {
        throw new InvalidResult(`the ${role} of the commit ${sha} is not the Steward`);
      }
    }
    if (parents.length > 2) throw new InvalidResult(`the commit ${sha} has ${parents.length} parents`);
    if (parents.length === 2) {
      if (!keys.has("conflict")) throw new InvalidResult(`the merge commit ${sha} is in a run without a conflict`);
      if (++merges > 1) throw new InvalidResult("the bundle has more than 1 merge commit");
      // A parent that the head already has merges nothing, so it is no fix of the conflict.
      if (!yes(run, dir, ["merge-base", "--is-ancestor", parents[1], base]) || yes(run, dir, ["merge-base", "--is-ancestor", parents[1], headSha])) {
        throw new InvalidResult(`the second parent of the merge commit ${sha} is not a new commit of the base branch`);
      }
      // The current base, not the second parent: an older base commit can have an old workflow file.
      allowed = [headSha, base];
    }
    // Each commit, not only the last: a commit in between also runs its workflows when somebody checks it out in CI.
    const foreign = foreignWorkflows(dir, sha, allowed, { allowWorkflows: job.workflows });
    if (foreign.length) throw new InvalidResult(`the commit ${sha} changes a workflow file: ${foreign.join(", ")}`);
    if (message.search(SKIP_CI) >= 0) throw new InvalidResult(`the message of the commit ${sha} makes GitHub skip CI`);
    // A body can add co-authors or other trailers, so only the 1 line that the job makes is allowed.
    const subject = message.replace(/\n$/, "");
    if (subject.includes("\n") || subject.length > MAX_SUBJECT) throw new InvalidResult(`the message of the commit ${sha} is not 1 line of at most ${MAX_SUBJECT} characters`);
    if (subject.search(CLOSES) >= 0) throw new InvalidResult(`the message of the commit ${sha} closes an issue`);
    return { sha, parents, subject };
  });

  // The first parents lead from the tip back to the head commit, through all new commits.
  const byId = new Map(commits.map((c) => [c.sha, c]));
  const chain: typeof commits = [];
  for (let at = tip; at !== headSha;) {
    const c = byId.get(at);
    if (!c || chain.includes(c)) throw new InvalidResult("the new commits do not start at the head commit");
    chain.unshift(c);
    at = c.parents[0];
  }
  if (chain.length !== commits.length) throw new InvalidResult("the new commits do not start at the head commit");

  if (named.some((a) => !a.commit || !byId.has(a.commit))) throw new InvalidResult("a fixed problem named a commit that is not in the bundle");
  return chain.map((c) => {
    const owners = named.filter((a) => a.commit === c.sha);
    if (owners.length !== 1) throw new InvalidResult(`the commit ${c.sha} is named by ${owners.length} problems; it must be 1`);
    const merge = c.parents.length === 2;
    if (merge && owners[0].key !== "conflict") throw new InvalidResult(`the merge commit ${c.sha} is named by another problem than the conflict`);
    if (keys.has(owners[0].key) && ["comment", "instruction"].includes(plan.problems.find((p) => p.key === owners[0].key)?.kind ?? "")) {
      // The same count as the checkout of the session: a binary file is 1 file and 0 lines.
      const rows = run(dir, ["diff-tree", "--numstat", "-r", "--no-renames", c.parents[0], c.sha]).split("\n").filter(Boolean);
      const lines = rows.reduce((n, r) => n + (Number(r.split("\t")[0]) || 0) + (Number(r.split("\t")[1]) || 0), 0);
      if (rows.length > LIMITS.commentFiles || lines > LIMITS.commentLines) {
        throw new InvalidResult(`the commit ${c.sha} has ${rows.length} files and ${lines} lines; the limit for a review comment or an instruction is ${LIMITS.commentFiles} files and ${LIMITS.commentLines} lines`);
      }
    }
    return { sha: c.sha, subject: c.subject, key: owners[0].key, merge };
  });
}

/** moved: somebody pushed first. refused: GitHub said no for another reason. */
export function pushHead(job: PushJob, sha: string, run: typeof git = git): { state: "pushed" } | { state: "moved" } | { state: "refused"; reason: string } {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new InvalidResult("the commit to push is not a SHA");
  const dir = join(job.workDir, REPO);
  checkBranch(run, dir, job.headRef);
  const ref = `refs/heads/${job.headRef}`;
  const env = auth(job.remote);
  // Also a branch that a person moved back: a push that goes forward from there would bring the removed commits back.
  const now = run(dir, ["ls-remote", job.remote.url, ref], env).split("\n").find((line) => line.endsWith(`\t${ref}`))?.split("\t")[0];
  if (now !== job.headSha) return { state: "moved" };
  // shortcut: a person who moves the branch back between ls-remote and the push gets the old commits back, and the rules forbid
  // --force-with-lease. Upgrade when a push API with an expected old SHA can be used without force.
  try {
    run(dir, ["push", "--porcelain", "--no-verify", job.remote.url, `${sha}:${ref}`], env);
    return { state: "pushed" };
  } catch (e) {
    const failed = e as { stdout?: string; stderr?: string };
    const line = (failed.stdout ?? "").split("\n").find((l) => l.startsWith("!\t"));
    if (!line) throw e;
    const summary = line.split("\t")[2] ?? "";
    if (summary.startsWith("[rejected]") || /\((fetch first|non-fast-forward)\)/.test(summary)) return { state: "moved" };
    const remote = (failed.stderr ?? "").split("\n").filter((l) => l.startsWith("remote: ")).map((l) => l.slice(8).trim()).filter(Boolean);
    let reason = [summary, ...remote].join("\n").slice(0, 2000);
    if (job.remote.token) reason = reason.replaceAll(job.remote.token, "***");
    return { state: "refused", reason };
  }
}
