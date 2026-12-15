import { execFileSync } from "node:child_process";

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

/** Paths in .github/workflows/ whose content in `commit` is in none of the `allowed` commits. A missing file is a content too. */
export function foreignWorkflows(dir: string, commit: string, allowed: string[]): string[] {
  const [now, ...others] = [commit, ...allowed].map((c) => listFiles(dir, c));
  const paths = new Set([now, ...others].flatMap((files) => [...files.keys()].filter(isWorkflow)));
  return [...paths].filter((path) => !others.some((files) => files.get(path) === now.get(path))).sort().map(pathText);
}
