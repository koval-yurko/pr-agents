import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { cleanCheckout } from "../../core/src/checkout.ts";
import { AUTHOR, CLOSES, MAX_SUBJECT } from "../../core/src/steward.ts";
import { foreignWorkflows, git as run, isProtectedWorkflow, isWorkflow, listFiles, pathText } from "../../core/src/steward-git.ts";

/**
 * collision: a new file or folder of the session takes the place of a file that the Platform removed.
 * lost_base: the merge result undid changes of the base that Git merged by itself, for example after `git merge --abort`.
 */
export type Refusal = "no_change" | "workflow" | "markers" | "collision" | "lost_base" | "too_large";
export type Committed = { sha: string } | { refused: Refusal; detail: string };
export interface Checkout {
  /** All changes since the last commit, without the files that the Platform removed. */
  commit(message: string, limit?: { files: number; lines: number }): Committed;
  /** Back to the last commit. Ignored files such as node_modules stay. */
  reset(): void;
  startMerge(): { state: "up_to_date" | "clean" | "conflict"; files: string[] };
  commitMerge(): Committed;
  readonly commits: string[];
  /** false: there is no commit. */
  bundle(file: string): boolean;
}

const EXCLUDE = "node_modules/\n.venv/\n__pycache__/\ncoverage/\n*.log\n";
export interface Person { name: string; email: string }
const person = (p: Person) => ({
  GIT_AUTHOR_NAME: p.name, GIT_AUTHOR_EMAIL: p.email, GIT_COMMITTER_NAME: p.name, GIT_COMMITTER_EMAIL: p.email,
});
const NO_FILE = "0".repeat(40);
/** Git leaves a line of this form: `<<<<<<< ` or `>>>>>>> `, longer with the attribute conflict-marker-size. */
export const MARKER = /^(<{7,}|>{7,}) /m;
// A session can leave these behind; the next session must find no merge, rebase or lock.
const STATE = ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE", "CHERRY_PICK_HEAD", "REVERT_HEAD", "ORIG_HEAD",
  "rebase-merge", "rebase-apply", "sequencer", "index.lock", "HEAD.lock", "info/attributes", "info/sparse-checkout", "shallow"];

/** The subject of the merge commit, at most 100 characters. A branch name like "fix#12" must not close an issue. */
export const mergeSubject = (baseRef: string): string =>
  `chore: merge ${baseRef} into the PR branch`.replace(CLOSES, (m) => `${m.slice(0, -1)} `).replace(/ {2,}/g, " ").slice(0, MAX_SUBJECT);

const nul = (text: string) => text.split("\0").slice(0, -1);
const refused = (kind: Refusal, paths: string[]): Committed => ({ refused: kind, detail: paths.join(", ") });

/**
 * Call it after withOpenCode cleaned the checkout.
 * The session has a shell in the checkout and can change all of `.git`. So code uses its own Git folder outside the checkout,
 * made before the first session: refs, config, hooks, attributes and the index of the checkout never reach a commit.
 * The checkout reads the objects of that folder, and after each step it gets HEAD, the index and its config back.
 */
export function openCheckout(dir: string, pr: { headSha: string; baseRef: string }, o: { author?: Person; workflows?: boolean } = {}): Checkout {
  const own = join(mkdtempSync(join(tmpdir(), "steward-git-")), "repo");
  const shown = join(dir, ".git");
  const base = run(dir, ["rev-parse", "--verify", `refs/remotes/origin/${pr.baseRef}^{commit}`]).trim();
  const config = readFileSync(join(shown, "config"), "utf8");
  const exclude = (() => { try { return readFileSync(join(shown, "info/exclude"), "utf8"); } catch { return ""; } })() + EXCLUDE;
  run(dir, ["clone", "-q", "--bare", "--local", "--no-tags", "--template=", ".", own]);
  rmSync(join(own, "packed-refs"), { force: true });
  rmSync(join(own, "refs"), { recursive: true });
  mkdirSync(join(own, "refs/heads"), { recursive: true });
  mkdirSync(join(own, "info"));
  writeFileSync(join(own, "info/exclude"), exclude);
  writeFileSync(join(own, "HEAD"), `${pr.headSha}\n`);

  const env = { GIT_DIR: own, GIT_WORK_TREE: dir, ...person(o.author ?? AUTHOR) };
  const git = (args: string[], input?: string | Buffer) =>
    run(dir, ["-c", "core.bare=false", ...args], env, { input, encoding: "latin1" });
  const commits: string[] = [];
  let last = pr.headSha;
  /** The commit or tree that the worktree came from. */
  let start = last;
  /** The files that cleanCheckout removed: "<mode> <id>\t<path>" for update-index. */
  let removed: string[] = [];
  let merge: { tree: string; conflicts: string[]; stages: string } | null = null;

  /** Gives HEAD, the index and the config back to the checkout, so the next session sees a usable repo. */
  const show = () => {
    const put = (path: string, data: string | Buffer) => {
      rmSync(join(shown, path), { recursive: true, force: true });
      mkdirSync(join(shown, path, ".."), { recursive: true });
      writeFileSync(join(shown, path), data);
    };
    try { if (!lstatSync(shown).isDirectory()) rmSync(shown); } catch { /* missing: made below */ }
    for (const path of STATE) rmSync(join(shown, path), { recursive: true, force: true });
    mkdirSync(join(shown, "refs"), { recursive: true });
    put("config", config);
    put("info/exclude", exclude);
    put("objects/info/alternates", `${join(own, "objects")}\n`);
    put("HEAD", `${last}\n`);
    if (merge) {
      git(["update-index", "-z", "--index-info"], merge.conflicts.map((p) => `0 ${NO_FILE}\t${p}\0`).join("") + merge.stages);
      put("MERGE_HEAD", `${base}\n`);
    }
    put("index", readFileSync(join(own, "index")));
  };
  /**
   * The tracked files that cleanCheckout would remove. Ignored folders keep their links, for example .venv/bin/python,
   * and node_modules is not read again.
   */
  const cleanTracked = () => {
    const root = realpathSync(dir);
    const inside = (path: string) => existsSync(path) && (realpathSync(path) + sep).startsWith(root + sep);
    for (const row of nul(git(["ls-files", "-z", "--stage"]))) {
      const path = join(dir, pathText(row.slice(row.indexOf("\t") + 1)));
      if (basename(path) === "AGENTS.md" || (row.startsWith("120000 ") && !inside(path))) rmSync(path, { force: true });
    }
  };
  /** Puts the worktree at `to`, then removes what OpenCode would trust and remembers it. */
  const settle = (to: string, first = false) => {
    git(["read-tree", "--reset", "-u", to]);
    git(["clean", "-ffdq"]);
    // A .gitignore that a session left and that ignores itself would hide the files of the next session.
    // A .gitignore in a folder that is fully ignored, such as .pytest_cache/, stays: Git lists only the folder.
    const hiding = nul(git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]))
      .filter((p) => basename(p) === ".gitignore");
    if (hiding.length) {
      for (const p of hiding) unlinkSync(join(dir, pathText(p)));
      git(["clean", "-ffdq"]);
    }
    // read-tree trusts the stat data, so a folder that the session moved behind a link is written again here.
    // checkout-index skips a file whose stat data matches, so the time of an unchanged file stays.
    git(["checkout-index", "-a", "-f", "-u", "-q"]);
    if (first) cleanCheckout(dir);
    else cleanTracked();
    removed = [];
    const rows = nul(git(["diff-files", "-z", "--diff-filter=D", "--ignore-submodules=all"]));
    for (let i = 0; i + 1 < rows.length; i += 2) {
      const [mode, , id] = rows[i].slice(1).split(" ");
      removed.push(`${mode} ${id}\t${rows[i + 1]}`);
    }
    start = to;
    show();
  };
  /** The index gets the worktree and the removed files. Returns the removed files that a new path of the session pushes out. */
  const stage = (): string[] => {
    git(["read-tree", "--reset", start]);
    const rows = nul(git(["diff-files", "-z", "--no-renames", "--ignore-submodules=dirty"]));
    const gone: string[] = [];
    const paths: string[] = [];
    for (let i = 0; i + 1 < rows.length; i += 2) (rows[i].endsWith(" D") ? gone : paths).push(rows[i + 1]);
    // A trailing slash is a new folder with its own Git repo: it is not part of the PR.
    const added = nul(git(["ls-files", "-z", "--others", "--exclude-standard"])).filter((p) => !p.endsWith("/"));
    git(["update-index", "-z", "--index-info"], gone.map((p) => `0 ${NO_FILE}\t${p}\0`).join(""));
    git(["update-index", "-z", "--add", "--remove", "--replace", "--stdin"], [...added, ...paths].map((p) => `${p}\0`).join(""));
    git(["update-index", "-z", "--index-info"], removed.map((r) => `${r}\0`).join(""));
    const back = removed.map((r) => r.slice(r.indexOf("\t") + 1));
    return back.filter((b) => [...added, ...paths].some((p) => p.startsWith(`${b}/`) || b.startsWith(`${p}/`)));
  };
  const save = (message: string, parents: string[], allowed: string[], limit?: { files: number; lines: number }): Committed => {
    const collide = stage();
    if (collide.length) {
      const paths = collide.map(pathText).join(", ");
      const detail = `The session put a file or a folder in the place of these files, which the Platform removed: ${paths}`;
      return { refused: "collision", detail };
    }
    const tree = git(["write-tree"]).trim();
    if (!merge && tree === git(["rev-parse", `${last}^{tree}`]).trim()) return { refused: "no_change", detail: "The session changed no file." };
    if (limit) {
      const rows = git(["diff-tree", "--numstat", "-r", "--no-renames", last, tree]).split("\n").filter(Boolean);
      // A binary file shows "-" and counts as 1 file and 0 lines.
      const lines = rows.reduce((n, r) => n + (Number(r.split("\t")[0]) || 0) + (Number(r.split("\t")[1]) || 0), 0);
      if (rows.length > limit.files || lines > limit.lines) {
        return { refused: "too_large", detail: `The change has ${rows.length} files and ${lines} lines. The limit for a review comment is ${limit.files} files and ${limit.lines} lines.` };
      }
    }
    const sha = git(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], Buffer.from(message)).trim();
    const foreign = foreignWorkflows(own, sha, allowed, { allowWorkflows: o.workflows });
    if (foreign.length) return refused("workflow", foreign);
    return { sha };
  };
  const done = (result: Committed): Committed => {
    if ("sha" in result) {
      last = result.sha;
      commits.push(last);
      merge = null;
      settle(last);
    }
    return result;
  };
  const merged = () => commits.length > 0 && git(["rev-list", "--merges", "-n1", `${pr.headSha}..${last}`]).trim() !== "";
  const allowed = () => (merged() ? [pr.headSha, base] : [pr.headSha]);

  settle(last, true);
  return {
    commits,
    commit(message, limit) {
      if (merge) throw new Error("a merge is open: call commitMerge or reset");
      return done(save(message, [last], allowed(), limit));
    },
    reset() {
      merge = null;
      settle(last);
    },
    startMerge() {
      if (!git(["rev-list", "-n1", `${last}..${base}`]).trim()) return { state: "up_to_date", files: [] };
      let out: string;
      try {
        out = git(["merge-tree", "--write-tree", "-z", "--no-messages", last, base]);
      } catch (e) {
        const failed = e as { status?: number; stdout?: string };
        if (failed.status !== 1 || !failed.stdout) throw e;
        out = failed.stdout;
      }
      const [tree, ...rest] = out.split("\0");
      const stages = rest.slice(0, rest.indexOf(""));
      const conflicts = [...new Set(stages.map((s) => s.slice(s.indexOf("\t") + 1)))];
      merge = { tree, conflicts, stages: stages.map((s) => `${s}\0`).join("") };
      settle(tree);
      return { state: conflicts.length ? "conflict" : "clean", files: conflicts.map(pathText) };
    },
    commitMerge() {
      if (!merge) throw new Error("no merge is open");
      const { tree, conflicts } = merge;
      const back = new Set(removed.map((r) => r.slice(r.indexOf("\t") + 1)));
      const hidden = conflicts.filter((p) => back.has(p) || basename(p) === "AGENTS.md");
      const workflows = conflicts.filter(o.workflows ? (p) => isProtectedWorkflow(p) : isWorkflow);
      if (workflows.length) return refused("workflow", workflows.map(pathText));
      const result = save(`${mergeSubject(pr.baseRef)}\n`, [last, base], [pr.headSha, base]);
      if (!("sha" in result)) return result;
      if (hidden.length) return refused("markers", hidden.map(pathText));
      // A file that the session changed or that had a conflict must have no marker left.
      const now = listFiles(own, result.sha);
      const before = listFiles(own, tree);
      const marked = [...now].filter(([path, entry]) => (conflicts.includes(path) || before.get(path) !== entry)
        && entry.includes(" blob ") && MARKER.test(git(["cat-file", "blob", entry.split(" ")[2]])));
      if (marked.length) return refused("markers", marked.map(([path]) => pathText(path)));
      // Changes of the base that Git merged itself and that the session undid, for example with `git merge --abort`.
      const ours = listFiles(own, last);
      const lost = [...new Set([...before.keys(), ...ours.keys()])].filter((path) => !conflicts.includes(path)
        && before.get(path) !== ours.get(path) && now.get(path) === ours.get(path));
      if (lost.length) return { refused: "lost_base", detail: `The merge result lost changes of the base: ${lost.map(pathText).join(", ")}` };
      return done(result);
    },
    bundle(file) {
      if (!commits.length) return false;
      git(["update-ref", "refs/heads/steward", last]);
      run(dir, ["bundle", "create", "-q", resolve(file), "refs/heads/steward", `^${pr.headSha}`, `^${base}`], { GIT_DIR: own });
      return true;
    },
  };
}

