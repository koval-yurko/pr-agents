// Missed bugs from fix PRs: a fix PR that changes lines a reviewed PR added shows a bug the Reviewer missed.
// git blame finds the PR of each changed line, no model. The nightly sync (evals/sync.ts) runs this step.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTraceId } from "@langfuse/tracing";
import type { FailedCaseRow } from "../packages/core/src/store.ts";
import type { Git } from "../packages/reviewer/src/local.ts";
import { cut } from "../packages/reviewer/src/prompt.ts";
import { cloneBare } from "./replay.ts";
import type { SyncStore } from "./sync.ts";

export interface FixPr { repo: string; number: number; title: string; url: string; mergeSha: string; mergedAt: string }
export interface ReviewedPr { number: number; title: string; mergedAt: string; mergeSha: string; baseSha: string; headSha: string; commits: string[] }

const DAY = 86_400_000;
const WINDOW_DAYS = 30;
// 2 days, so 1 failed night loses no fix PR. The unique key keeps a second save out.
const FIX_DAYS = 2;
/** The time of 1 git call, and of the whole step, so the job of 15 minutes still applies the scores. */
const GIT_TIMEOUT_MS = 60_000;
const BUDGET_MS = 8 * 60_000;
const FIX_WORDS = new Set(["fix", "fixes", "fixed", "bug", "bugfix", "hotfix", "revert"]);

export function isFixPr(pr: { title: string; headRef: string; labels: string[] }): boolean {
  const fixWord = (words: string[]) => words.some((w) => FIX_WORDS.has(w.toLowerCase()));
  return pr.title.startsWith('Revert "') || fixWord(pr.title.split(/[^A-Za-z]+/)) || fixWord(pr.headRef.split(/[/_-]/)) || fixWord(pr.labels);
}

/** The old-side lines that the diff removes or changes. */
export function removedLines(git: Git, before: string, after: string): { path: string; line: number }[] {
  const out: { path: string; line: number }[] = [];
  let path: string | null = null;
  let header = false;
  const diff = git(["-c", "core.quotePath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", before, after]);
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) header = true;
    // Inside a hunk, "--- " can be a removed line that starts with "-- ".
    // git ends the line with a tab when the path has a space.
    else if (header && l.startsWith("--- ")) path = l.startsWith("--- a/") ? l.slice(6).replace(/\t$/, "") : null;
    const m = /^@@ -(\d+)(?:,(\d+))? /.exec(l);
    if (!m) continue;
    header = false;
    const start = Number(m[1]);
    const n = m[2] === undefined ? 1 : Number(m[2]);
    if (path) for (let i = 0; i < n; i++) out.push({ path, line: start + i });
  }
  return out;
}

export async function fixCandidates(git: Git, fix: FixPr, reviewed: ReviewedPr[]): Promise<FailedCaseRow[]> {
  const fixedAt = Date.parse(fix.mergedAt);
  const recent = reviewed.filter((r) => { const age = fixedAt - Date.parse(r.mergedAt); return age >= 0 && age <= WINDOW_DAYS * DAY; });
  if (!recent.length) return [];
  // shortcut: for a rebase-merged fix PR, the first parent is its own earlier commit, so only its last commit is blamed; read the PR commits when such fixes are missed.
  const before = `${fix.mergeSha}^1`;
  const lines = new Map<ReviewedPr, { path: string; line: number }[]>();
  // shortcut: blames at most 300 changed lines of a fix PR, so a big revert stays in the job time; raise it when big fixes are missed.
  for (const { path, line } of removedLines(git, before, fix.mergeSha).slice(0, 300)) {
    let out: string;
    // 1 line that cannot be blamed must not drop the others.
    try { out = git(["-c", "core.quotePath=false", "blame", "--porcelain", "-L", `${line},${line}`, before, "--", path]); } catch { continue; }
    const [sha, origLine] = out.split(" ");
    // shortcut: the line of a squash commit is used as the line of the PR head; when the base moved during the PR, the line can be off. The compare tolerance of 3 lines covers small moves.
    const pr = recent.find((r) => r.mergeSha === sha || r.commits.includes(sha!));
    if (!pr) continue;
    const file = /^filename (.*)$/m.exec(out)?.[1] ?? path;
    lines.set(pr, [...(lines.get(pr) ?? []), { path: file, line: Number(origLine) }]);
  }
  const key = `fix:${fix.number}`;
  const title = cut(fix.title, 200);
  return Promise.all([...lines].map(async ([r, found]) => ({
    repo: fix.repo, pr: r.number, source: "missed_fix" as const, key, agent: "reviewer" as const, finding_id: null, base_sha: r.baseSha, head_sha: r.headSha,
    title: cut(r.title, 200),
    expected: { bugs: found.slice(0, 20).map((l) => ({ ...l, description: `Changed by fix PR #${fix.number}: ${title}` })), notBugs: [] },
    evidence: { fixPr: fix.number, title, url: fix.url },
    review_trace_id: null, trace_id: await createTraceId(`failed-case:${fix.repo}#${r.number}:missed_fix:${key}`), queue_item_id: null,
  })));
}

const API = "https://api.github.com";

/** All pages of a GitHub list. `more` stops the read after a page. */
async function list(fetchFn: typeof fetch, token: string, path: string, more: (page: any[]) => boolean = () => true): Promise<any[]> {
  const out: any[] = [];
  for (let next: string | null = `${API}${path}`; next;) {
    // The token goes only to the API, also when a link header points elsewhere.
    if (!next.startsWith(`${API}/`)) throw new Error(`unexpected next page ${next}`);
    const res: Response = await fetchFn(next, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${new URL(next).pathname}`);
    const page = await res.json() as any[];
    out.push(...page);
    next = more(page) ? /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1] ?? null : null;
  }
  return out;
}

/** The step of the nightly sync: saves the candidates of the fix PRs merged in the last days. A repo that cannot be read gives a warning. */
export async function missedFixes(
  store: Pick<SyncStore, "reviewerPrs" | "saveFailedCases">,
  opts: { token: string; fetch?: typeof fetch; cloneUrl?: (repo: string) => string; budgetMs?: number },
): Promise<void> {
  if (!opts.token) { console.log("GITHUB_TOKEN is empty, so the fix PRs are not read"); return; }
  const deadline = Date.now() + (opts.budgetMs ?? BUDGET_MS);
  const left = () => deadline - Date.now();
  const fetchFn = opts.fetch ?? fetch;
  const cloneUrl = opts.cloneUrl ?? ((repo: string) => `https://github.com/${repo}`);
  const now = Date.now();
  const listSince = now - (WINDOW_DAYS + FIX_DAYS) * DAY;
  const reviewed = new Map<string, Set<number>>();
  // runs.started_at can be some days before the merge; the merge check of fixCandidates decides.
  for (const { repo, pr } of await store.reviewerPrs(WINDOW_DAYS + FIX_DAYS + 7)) reviewed.set(repo, (reviewed.get(repo) ?? new Set()).add(pr));
  const tmp = mkdtempSync(join(tmpdir(), "fixes-"));
  try {
    for (const [repo, numbers] of reviewed) {
      if (left() <= 0) break;
      const rows: FailedCaseRow[] = [];
      try {
        // updated_at is never before merged_at, so the read stops at the first page that ends before the window.
        const prs = (await list(fetchFn, opts.token, `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
          (page) => page.length > 0 && Date.parse(page.at(-1).updated_at) >= listSince)).filter((p) => p.merged_at);
        const fixes: FixPr[] = prs.filter((p) => Date.parse(p.merged_at) >= now - FIX_DAYS * DAY
          && isFixPr({ title: p.title, headRef: p.head.ref, labels: p.labels.map((l: { name: string }) => l.name) }))
          .map((p) => ({ repo, number: p.number, title: p.title, url: p.html_url, mergeSha: p.merge_commit_sha, mergedAt: p.merged_at }));
        const candidates = prs.filter((p) => numbers.has(p.number) && Date.parse(p.merged_at) >= listSince);
        if (!fixes.length || !candidates.length) continue;
        // 1 read after the other, for the secondary rate limit of GitHub.
        const prsReviewed: ReviewedPr[] = [];
        for (const p of candidates) {
          prsReviewed.push({
            number: p.number, title: p.title, mergedAt: p.merged_at, mergeSha: p.merge_commit_sha, baseSha: p.base.sha, headSha: p.head.sha,
            commits: (await list(fetchFn, opts.token, `/repos/${repo}/pulls/${p.number}/commits?per_page=100`)).map((c) => c.sha),
          });
        }
        const dir = join(tmp, repo.replaceAll("/", "__"));
        await cloneBare(cloneUrl(repo), dir, Math.max(1, left()));
        // After the deadline each call throws at once, so fixCandidates ends fast and keeps the lines it found.
        const git: Git = (args) => {
          if (left() <= 0) throw new Error("the time of the fix-PR step is over");
          return execFileSync("git", ["-C", dir, ...args], {
            encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            timeout: Math.min(GIT_TIMEOUT_MS, left()),
          });
        };
        for (const fix of fixes) if (left() > 0) rows.push(...await fixCandidates(git, fix, prsReviewed));
      } catch (e) {
        console.warn(`::warning::could not read the fix PRs of ${repo}: ${(e as Error).message}`);
      }
      // Outside the catch: a lost write must fail the sync.
      await store.saveFailedCases(rows);
    }
    if (left() <= 0) console.warn(`::warning::the fix-PR step stopped after ${(opts.budgetMs ?? BUDGET_MS) / 60_000} minutes; it keeps the candidates found so far`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
