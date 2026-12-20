import { Octokit } from "@octokit/rest";
import { PERMISSIONS, type Permission, type RunContext } from "./artifacts.ts";
import type { FilePatch, PrCommit } from "../../steward/src/signals.ts";
import type { CheckWrite } from "./publish-validate.ts";
import type { PrFacts } from "./route.ts";
import type { RawChecks } from "./checks.ts";
import { decodeState } from "./state.ts";
import { AGENTS, type AgentName, THIN_WORKFLOW_NAME } from "./types.ts";
import type { CommitInfo } from "../../approvals/src/people.ts";

export type PrData = PrFacts & Pick<RunContext["pr"], "title" | "baseSha" | "baseRef" | "headRef" | "createdAt"> & { merged: boolean; labels: string[]; reviewers: string[] };
type CheckRun = Awaited<ReturnType<Octokit["rest"]["checks"]["listForRef"]>>["data"]["check_runs"][number];
export type GitHub = ReturnType<typeof openGitHub>;
export interface ChangedFileData { path: string; previous: string | null; status: string; additions: number; deletions: number; patch: string | null; sha: string }
type ApiFile = { filename: string; previous_filename?: string; status: string; additions: number; deletions: number; patch?: string; sha: string | null };
const toFile = (f: ApiFile): ChangedFileData => ({
  path: f.filename, previous: f.previous_filename ?? null, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch ?? null, sha: f.sha ?? "",
});

/** shortcut: looks for a state on the newest 20 commits; raise it if a PR gets more pushes than that without a run. */
const STATE_COMMITS = 20;
/** Newest commits plus the commits that force pushes removed. */
const STATE_COMMITS_MAX = 50;
const ANNOTATIONS_MAX = 50;
const JOB_LOG_TIMEOUT_MS = 30_000;
export const MERGEABLE_ASKS = 12;
export const MERGEABLE_WAIT_MS = 5_000;

/** What the list and the get of the API both give. */
interface PullFields {
  number: number; state: string; draft?: boolean; title: string; body: string | null; created_at: string;
  user: { login: string; type: string } | null; labels: { name: string }[]; requested_reviewers?: { login: string }[] | null;
  head: { sha: string; ref: string; repo: { full_name: string } | null }; base: { sha: string; ref: string };
}

function toPrData(data: PullFields, fullName: string, merged: boolean): PrData {
  return {
    number: data.number,
    state: data.state as PrData["state"],
    isDraft: data.draft ?? false,
    // The head repo is null when the fork was deleted.
    isFork: data.head.repo?.full_name !== fullName,
    title: data.title,
    body: data.body ?? "",
    author: { login: data.user!.login, isBot: data.user!.type === "Bot" },
    headSha: data.head.sha,
    headRef: data.head.ref,
    baseSha: data.base.sha,
    baseRef: data.base.ref,
    merged,
    createdAt: data.created_at,
    labels: data.labels.map((l) => l.name),
    // the requested people; a requested team is left out
    reviewers: (data.requested_reviewers ?? []).map((r) => r.login),
  };
}

export const contextPr = (pr: PrData): RunContext["pr"] => ({
  number: pr.number, title: pr.title, body: pr.body, author: pr.author.login, headSha: pr.headSha, headRef: pr.headRef,
  baseSha: pr.baseSha, baseRef: pr.baseRef, isFork: pr.isFork, isDraft: pr.isDraft, createdAt: pr.createdAt,
});

export interface Thread {
  threadId: string; commentId: number; path: string; line: number; isResolved: boolean; body: string;
  /** who resolved the thread; null when it is open or GitHub does not say */
  resolvedBy: { login: string; isBot: boolean } | null;
  reactions: { githubId: string; login: string; isBot: boolean; value: "up" | "down" }[];
  replies: { githubId: string; login: string; isBot: boolean; body: string }[];
}
export type Annotation = { path: string; line: number; level: "notice" | "warning"; title: string; message: string };
type ReviewComment = { path: string; line: number; body: string };

/** GitHub answered 422: a comment is not on a line of the diff. */
export class InvalidReviewComment extends Error {}

// 40 threads: with 100 comments and 100 reactions each, 50 would be 505,050 nodes, and GitHub refuses above 500,000.
const THREADS_QUERY = `query($owner: String!, $repo: String!, $pr: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { reviewThreads(first: 40, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes { id isResolved resolvedBy { __typename login } path line originalLine comments(first: 100) { nodes {
      id databaseId body author { __typename login }
      reactions(first: 100) { nodes { id content user { __typename login } } }
    } } }
  } } }
}`;

// The same 40 threads, with the hunk instead of the reactions: all authors, so the reactions are not needed.
const HUMAN_THREADS_QUERY = `query($owner: String!, $repo: String!, $pr: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { reviewThreads(first: 40, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes { id isResolved isOutdated path line originalLine comments(first: 100) { nodes {
      databaseId body diffHunk author { __typename login }
    } } }
  } } }
}`;

export interface HumanThread {
  threadId: string; isResolved: boolean; outdated: boolean; path: string; line: number; hunk: string;
  comments: { id: number; login: string; isBot: boolean; body: string }[];
}

const FORCE_PUSH_QUERY = `query($owner: String!, $repo: String!, $pr: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $pr) {
    timelineItems(last: 30, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) { nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } } }
  } }
}`;

interface GqlActor { __typename: string; login: string }
interface GqlThread {
  id: string; isResolved: boolean; resolvedBy?: GqlActor | null; path: string; line: number | null; originalLine: number | null;
  comments: { nodes: { id: string; databaseId: number; body: string; author: GqlActor | null;
    reactions: { nodes: { id: string; content: string; user: GqlActor | null }[] } }[] };
}

export function openGitHub(token: string, fullName: string, appId: number, fetch = globalThis.fetch, secondToken?: string, appSlug = "") {
  const api = new Octokit({ auth: token, request: { fetch } });
  const [owner, repo] = fullName.split("/") as [string, string];
  const orNull = async <T>(call: Promise<T>): Promise<T | null> => {
    try {
      return await call;
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
  };

  /** shortcut: the first 300 files of a change, and GitHub gives no patch for a very large file; read more pages when a signal needs them. */
  const filePatches = async (call: Promise<{ data: { files?: { filename: string; patch?: string }[] } }>): Promise<FilePatch[]> => {
    try {
      return ((await call).data.files ?? []).flatMap((f) => (f.patch ? [{ path: f.filename, patch: f.patch }] : []));
    } catch (e) {
      // GitHub does not know the commit. The 2 calls have different answers for it.
      if ([404, 422].includes((e as { status?: number }).status ?? 0)) return [];
      throw e;
    }
  };

  const contentOf = async (at: { owner: string; repo: string; path: string; ref?: string }): Promise<string | null> => {
    const reply = await orNull(api.rest.repos.getContent(at));
    if (!reply || Array.isArray(reply.data) || reply.data.type !== "file") return null;
    return Buffer.from(reply.data.content, "base64").toString("utf8");
  };
  const fileAt = (path: string, ref?: string) => contentOf({ owner, repo, path, ...(ref ? { ref } : {}) });

  /** The blob paths of the recursive tree of the default branch. GitHub cuts a tree at about 100,000 entries, and says so in `truncated`. */
  const defaultBranchTree = async (): Promise<{ paths: string[]; truncated: boolean }> => {
    const { data: info } = await api.rest.repos.get({ owner, repo });
    const { data } = await api.rest.git.getTree({ owner, repo, tree_sha: info.default_branch, recursive: "1" });
    return { paths: data.tree.filter((t) => t.type === "blob").map((t) => t.path!), truncated: data.truncated };
  };

  const asInvalid = async (call: Promise<unknown>): Promise<void> => {
    try {
      await call;
    } catch (e) {
      if ((e as { status?: number }).status === 422) throw new InvalidReviewComment("GitHub rejected a review comment (HTTP 422)");
      throw e;
    }
  };
  const rightSide = (c: ReviewComment) => ({ path: c.path, line: c.line, side: "RIGHT" as const, body: c.body });

  return {
    appSlug,

    async pr(number: number): Promise<PrData> {
      const { data } = await api.rest.pulls.get({ owner, repo, pull_number: number });
      return toPrData(data, fullName, data.merged);
    },

    /** Same repo, base or head is the branch, newest update first. shortcut: reads the newest 100 open PRs, upgrade for a repo with more. */
    async openPrs(branch: string): Promise<PrData[]> {
      const { data } = await api.rest.pulls.list({ owner, repo, state: "open", sort: "updated", direction: "desc", per_page: 100 });
      return data
        .filter((p) => p.base.ref === branch || (p.head.ref === branch && p.head.repo?.full_name === fullName))
        .map((p) => toPrData(p, fullName, false));
    },

    /** The REST field. null: GitHub did not calculate it yet. */
    async mergeable(pr: number): Promise<boolean | null> {
      const { data } = await api.rest.pulls.get({ owner, repo, pull_number: pr });
      return data.mergeable;
    },

    /** Asks 12 times, 5 s apart. */
    async waitMergeable(pr: number, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<boolean | null> {
      for (let i = 0; ; i++) {
        const state = await this.mergeable(pr);
        if (state !== null || i === MERGEABLE_ASKS - 1) return state;
        await wait(MERGEABLE_WAIT_MS);
      }
    },

    async addLabel(pr: number, label: string): Promise<void> {
      await api.rest.issues.addLabels({ owner, repo, issue_number: pr, labels: [label] });
    },

    async removeLabel(pr: number, label: string): Promise<void> {
      await orNull(api.rest.issues.removeLabel({ owner, repo, issue_number: pr, name: label }));
    },

    /** The label names of the repo. */
    async repoLabels(): Promise<string[]> {
      return (await api.paginate(api.rest.issues.listLabelsForRepo, { owner, repo, per_page: 100 })).map((l) => l.name);
    },

    async requestReviewers(pr: number, logins: string[]): Promise<void> {
      await api.rest.pulls.requestReviewers({ owner, repo, pull_number: pr, reviewers: logins });
    },

    async removeReviewers(pr: number, logins: string[]): Promise<void> {
      await orNull(api.rest.pulls.removeRequestedReviewers({ owner, repo, pull_number: pr, reviewers: logins }));
    },

    /** The login of the author of the commit; null when GitHub does not link its email to an account. */
    async commitAuthor(sha: string): Promise<string | null> {
      return (await api.rest.repos.getCommit({ owner, repo, ref: sha })).data.author?.login ?? null;
    },

    async deleteComment(id: number): Promise<void> {
      await orNull(api.rest.issues.deleteComment({ owner, repo, comment_id: id }));
    },

    /** Uses the second token: an event from the App token would start no workflow. */
    async dispatch(eventType: string, payload: Record<string, unknown>): Promise<void> {
      if (!secondToken) throw new Error("dispatch needs the second token, and none was given");
      await new Octokit({ auth: secondToken, request: { fetch } }).rest.repos.createDispatchEvent({
        owner, repo, event_type: eventType, client_payload: payload,
      });
    },

    /** PRs of this repo closed since the date, without fork and bot PRs: a close run skips them, so they could never be judged. The list is newest update first, so it stops at the first older update. */
    async closedPrs(since: Date): Promise<number[]> {
      const out: number[] = [];
      for await (const { data } of api.paginate.iterator(api.rest.pulls.list, { owner, repo, state: "closed", sort: "updated", direction: "desc", per_page: 100 })) {
        for (const p of data) {
          if (new Date(p.updated_at) < since) return out;
          if (p.head.repo?.full_name !== fullName || p.user?.type === "Bot") continue;
          if (p.closed_at && new Date(p.closed_at) >= since) out.push(p.number);
        }
      }
      return out;
    },

    async prForSha(sha: string): Promise<number | null> {
      const { data } = await api.rest.repos.listPullRequestsAssociatedWithCommit({ owner, repo, commit_sha: sha });
      return data.find((p) => p.state === "open" && p.head.sha === sha && p.base.repo.full_name === fullName)?.number ?? null;
    },

    /** The merged PR of this repo that has the commit. */
    async mergedPrForSha(sha: string): Promise<number | null> {
      const { data } = await api.rest.repos.listPullRequestsAssociatedWithCommit({ owner, repo, commit_sha: sha });
      return data.find((p) => p.merged_at && p.base.repo.full_name === fullName)?.number ?? null;
    },

    async permission(login: string): Promise<Permission> {
      const reply = await orNull(api.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: login }));
      return PERMISSIONS.find((p) => p === reply?.data.permission) ?? "none";
    },

    /** Sends no ref, so GitHub reads the default branch. A PR cannot change the answer. */
    defaultBranchFile: (path: string) => fileAt(path),

    /** The file on the default branch of another repo ("owner/repo"); null when it is not there. The token reads a public repo without an installation. */
    otherRepoFile: (otherRepo: string, path: string) => {
      const [o, r] = otherRepo.split("/") as [string, string];
      return contentOf({ owner: o, repo: r, path });
    },

    /** The names in a folder on the default branch of another repo ("owner/repo"); null when it is not there. */
    async otherRepoDir(otherRepo: string, path: string): Promise<string[] | null> {
      const [o, r] = otherRepo.split("/") as [string, string];
      const reply = await orNull(api.rest.repos.getContent({ owner: o, repo: r, path }));
      return reply && Array.isArray(reply.data) ? reply.data.map((e) => e.name) : null;
    },

    /** Puts the file on a branch at the head of the default branch and opens a PR. Uses the second token, like dispatch. Returns the PR number. */
    async openFilePr(i: { branch: string; path: string; text: string; title: string; body: string }): Promise<number> {
      if (!secondToken) throw new Error("openFilePr needs the second token, and none was given");
      const w = new Octokit({ auth: secondToken, request: { fetch } }).rest;
      const { data: info } = await w.repos.get({ owner, repo });
      const { data: base } = await w.repos.getBranch({ owner, repo, branch: info.default_branch });
      try {
        await w.git.createRef({ owner, repo, ref: `refs/heads/${i.branch}`, sha: base.commit.sha });
      } catch (e) {
        if ((e as { status?: number }).status !== 422) throw e;
        // A person's edits on the learned-rule branch are lost at this reset; it only happens after a lost status save.
        await w.git.updateRef({ owner, repo, ref: `heads/${i.branch}`, sha: base.commit.sha, force: true });
      }
      const old = await orNull(w.repos.getContent({ owner, repo, path: i.path, ref: i.branch }));
      const sha = old && !Array.isArray(old.data) ? old.data.sha : undefined;
      await w.repos.createOrUpdateFileContents({
        owner, repo, path: i.path, message: i.title, content: Buffer.from(i.text).toString("base64"), branch: i.branch, ...(sha ? { sha } : {}),
      });
      try {
        return (await w.pulls.create({ owner, repo, head: i.branch, base: info.default_branch, title: i.title, body: i.body })).data.number;
      } catch (e) {
        if ((e as { status?: number }).status !== 422) throw e;
        // A PR of an earlier night is still open on this branch: use it.
        const { data } = await w.pulls.list({ owner, repo, head: `${owner}:${i.branch}`, base: info.default_branch, state: "open" });
        if (!data[0]) throw e;
        return data[0].number;
      }
    },

    async prOutcome(pr: number): Promise<"open" | "merged" | "closed"> {
      const { data } = await api.rest.pulls.get({ owner, repo, pull_number: pr });
      return data.merged ? "merged" : data.state === "closed" ? "closed" : "open";
    },

    /** The file at a commit or branch. Only for a version that decides nothing, such as the policy file of the PR head. */
    fileAt: (path: string, ref: string) => fileAt(path, ref),

    async react(commentId: number): Promise<void> {
      await api.rest.reactions.createForIssueComment({ owner, repo, comment_id: commentId, content: "eyes" });
    },

    async comment(pr: number, body: string): Promise<void> {
      await api.rest.issues.createComment({ owner, repo, issue_number: pr, body });
    },

    /** Edits the comment, or posts a new one when it is gone. Returns its ID. */
    async upsertComment(pr: number, id: number | null, body: string): Promise<number> {
      if (id !== null && await orNull(api.rest.issues.updateComment({ owner, repo, comment_id: id, body }))) return id;
      return (await api.rest.issues.createComment({ owner, repo, issue_number: pr, body })).data.id;
    },

    /**
     * The newest commits up to the head, oldest first. The list of the PR itself would give only its oldest 250.
     * shortcut: 3 pages, also with commits of the base; read more when 1 push brings more commits than that.
     */
    async prCommits(headSha: string): Promise<PrCommit[]> {
      let pages = 0;
      const commits = await api.paginate(api.rest.repos.listCommits, { owner, repo, sha: headSha, per_page: 100 }, (r, done) => {
        if (++pages === 3) done();
        return r.data;
      });
      return commits.reverse().map(({ sha, commit: c }) => ({ sha, message: c.message, authorEmail: c.author?.email ?? "", date: c.committer?.date ?? c.author?.date ?? "" }));
    },

    /** The changes between 2 commits. [] when GitHub does not know a commit, for example after a force push. */
    patches: (before: string, after: string) => filePatches(api.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${before}...${after}` })),

    commitPatches: (sha: string) => filePatches(api.rest.repos.getCommit({ owner, repo, ref: sha })),

    async checkRun(headSha: string, check: Omit<CheckWrite, "type"> & { annotations?: Annotation[] }): Promise<void> {
      const { name, conclusion, title, summary, text, annotations } = check;
      const notes = (annotations ?? []).slice(0, ANNOTATIONS_MAX).map((a) => (
        { path: a.path, start_line: a.line, end_line: a.line, annotation_level: a.level, title: a.title, message: a.message }));
      await api.rest.checks.create({
        owner, repo, name, head_sha: headSha,
        ...(conclusion === "in_progress" ? { status: "in_progress" as const } : { status: "completed" as const, conclusion }),
        output: { title, summary, ...(text ? { text } : {}), ...(notes.length ? { annotations: notes } : {}) },
      });
    },

    /** Only threads whose first comment comes from our App. A text marker proves nothing, so the author decides. */
    async reviewThreads(pr: number, appSlug: string): Promise<Thread[]> {
      const threads: Thread[] = [];
      let cursor: string | null = null;
      do {
        const data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlThread[] } } } } =
          await api.graphql(THREADS_QUERY, { owner, repo, pr, cursor });
        const page = data.repository.pullRequest.reviewThreads;
        for (const t of page.nodes) {
          // shortcut: reads the first 100 comments and reactions of a thread, upgrade when a thread gets more.
          const [first, ...rest] = t.comments.nodes;
          if (first?.author?.__typename !== "Bot" || first.author.login !== appSlug) continue;
          threads.push({
            threadId: t.id, commentId: first.databaseId, path: t.path, line: t.line ?? t.originalLine ?? 0,
            isResolved: t.isResolved, resolvedBy: t.resolvedBy ? { login: t.resolvedBy.login, isBot: t.resolvedBy.__typename === "Bot" } : null, body: first.body,
            reactions: first.reactions.nodes.flatMap((r) => {
              const value = r.content === "THUMBS_UP" ? "up" : r.content === "THUMBS_DOWN" ? "down" : null;
              return value && r.user ? [{ githubId: r.id, login: r.user.login, isBot: r.user.__typename === "Bot", value }] : [];
            }),
            replies: rest.map((c) => ({ githubId: c.id, login: c.author?.login ?? "", isBot: c.author?.__typename === "Bot", body: c.body })),
          });
        }
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (cursor);
      return threads;
    },

    /** Every inline thread with every author. Who counts as work is decided by the caller. */
    async humanThreads(pr: number): Promise<HumanThread[]> {
      const threads: HumanThread[] = [];
      let cursor: string | null = null;
      do {
        const data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: (Omit<GqlThread, "comments"> & { isOutdated: boolean; comments: { nodes: { databaseId: number; body: string; diffHunk: string; author: GqlActor | null }[] } })[] } } } } =
          await api.graphql(HUMAN_THREADS_QUERY, { owner, repo, pr, cursor });
        const page = data.repository.pullRequest.reviewThreads;
        for (const t of page.nodes) {
          // shortcut: reads the first 100 comments of a thread, upgrade when a thread gets more.
          threads.push({
            threadId: t.id, isResolved: t.isResolved, outdated: t.isOutdated, path: t.path, line: t.line ?? t.originalLine ?? 0,
            hunk: t.comments.nodes[0]?.diffHunk ?? "",
            comments: t.comments.nodes.map((c) => ({ id: c.databaseId, login: c.author?.login ?? "", isBot: c.author?.__typename === "Bot", body: c.body })),
          });
        }
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (cursor);
      return threads;
    },

    /**
     * The line comments of the PR reviews, replies included, oldest first. A comment without a line is left out.
     * The line is the one in the commit of the comment, because a later push can fix the bug and make the comment outdated.
     */
    async reviewComments(pr: number) {
      const all = await api.paginate(api.rest.pulls.listReviewComments, { owner, repo, pull_number: pr, per_page: 100 });
      return all.flatMap((c) => {
        const line = c.original_line ?? c.line;
        return line ? [{ githubId: c.node_id, login: c.user?.login ?? "", isBot: c.user?.type === "Bot", path: c.path, line, commitId: c.original_commit_id, body: c.body }] : [];
      });
    },

    /** Every page of every source. An error throws: "no permission" must not read as "no checks". */
    async rawChecks(sha: string): Promise<RawChecks> {
      const [runs, combined, workflows] = await Promise.all([
        api.paginate(api.rest.checks.listForRef, { owner, repo, ref: sha, filter: "all", per_page: 100 }),
        // The answer has other fields than the list, so Octokit does not unwrap it alone.
        api.paginate(api.rest.repos.getCombinedStatusForRef, { owner, repo, ref: sha, per_page: 100 }, (r) => (r.data as unknown as { statuses: { context: string; state: string; description: string | null; target_url: string | null; updated_at: string }[] }).statuses),
        api.paginate(api.rest.actions.listWorkflowRunsForRepo, { owner, repo, head_sha: sha, per_page: 100 }),
      ]);
      return {
        checkRuns: runs.map((c) => ({
          id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, startedAt: c.started_at,
          appId: c.app?.id ?? 0, appSlug: c.app?.slug ?? "", suiteId: c.check_suite?.id ?? 0,
          title: c.output.title ?? "", summary: c.output.summary ?? "", url: c.html_url ?? "",
        })),
        statuses: combined.map((s) => ({ context: s.context, state: s.state, description: s.description ?? "", url: s.target_url ?? "", updatedAt: s.updated_at })),
        workflowRuns: workflows.map((w) => ({ id: w.id, name: w.name ?? "", suiteId: w.check_suite_id ?? 0, event: w.event })),
      };
    },

    /** The end of the log of a job, whole lines, without timestamps and colour codes. "" when GitHub has no log. Throws on a timeout (30 s) or another error. */
    async jobLog(jobId: number, maxBytes: number): Promise<string> {
      const signal = AbortSignal.timeout(JOB_LOG_TIMEOUT_MS);
      let location: string | undefined;
      try {
        // The answer is a redirect to a signed link. We follow it without our token.
        const r = await api.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", { owner, repo, job_id: jobId, request: { redirect: "manual", signal } });
        location = r.headers.location;
      } catch (e) {
        if ([404, 410].includes((e as { status?: number }).status ?? 0)) return "";
        throw e;
      }
      if (!location) throw new Error("GitHub gave no location header for the log of a job");
      const res = await fetch(location, { signal });
      if (res.status === 404 || res.status === 410) return "";
      if (!res.ok || !res.body) throw new Error(`GitHub log download failed (HTTP ${res.status})`);
      // Keeps only the newest raw bytes, so the memory stays below about 8 times maxBytes plus 1 chunk.
      const keep = maxBytes * 4;
      let chunks: Buffer[] = [];
      let size = 0;
      let cut = false;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk));
        size += chunk.byteLength;
        if (size > keep * 2) {
          const all = Buffer.concat(chunks);
          chunks = [all.subarray(-keep)];
          size = keep;
          cut = true;
        }
      }
      let raw = Buffer.concat(chunks);
      if (raw.length > keep) { raw = raw.subarray(-keep); cut = true; }
      let k = 0;
      while (cut && k < 3 && k < raw.length && (raw[k]! & 0xc0) === 0x80) k++;
      const lines = raw.subarray(k).toString("utf8").split("\n");
      // The first line of a cut log is only a part, unless it is the only one.
      if (cut && lines.length > 1) lines.shift();
      if (lines.at(-1) === "") lines.pop();
      const clean = lines.map((l) => l.replace(/\r$/, "").replace(/^\uFEFF/, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ""));
      const out: string[] = [];
      let total = 0;
      for (const line of clean.reverse()) {
        const bytes = Buffer.byteLength(line) + (out.length ? 1 : 0);
        if (total + bytes > maxBytes) break;
        out.unshift(line);
        total += bytes;
      }
      if (out.length) return out.join("\n");
      // The last line alone is longer than the limit: keep its end, on a character border.
      const tail = Buffer.from(clean[0] ?? "").subarray(-maxBytes);
      let j = 0;
      while (j < 3 && (tail[j]! & 0xc0) === 0x80) j++;
      return tail.subarray(j).toString("utf8");
    },

    /** Uses the second token: the App token may not rerun jobs. */
    async rerunJob(jobId: number): Promise<void> {
      if (!secondToken) throw new Error("rerunJob needs the second token, and none was given");
      await new Octokit({ auth: secondToken, request: { fetch } }).rest.actions.reRunJobForWorkflowRun({ owner, repo, job_id: jobId });
    },

    /** Every page. GitHub itself gives at most 3,000 files. */
    async prFiles(pr: number): Promise<ChangedFileData[]> {
      return (await api.paginate(api.rest.pulls.listFiles, { owner, repo, pull_number: pr, per_page: 100 })).map(toFile);
    },

    /** shortcut: the first 300 files of the compare (collect then counts the approval as for another diff); read more pages when that blocks real PRs. [] when GitHub does not know a commit. */
    async compareFiles(base: string, head: string): Promise<ChangedFileData[]> {
      try {
        const { data } = await api.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${base}...${head}` });
        return (data.files ?? []).map(toFile);
      } catch (e) {
        if ([404, 422].includes((e as { status?: number }).status ?? 0)) return [];
        throw e;
      }
    },

    /** True when the head misses commits of the base. */
    async behind(base: string, head: string): Promise<boolean> {
      try {
        const { data } = await api.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${base}...${head}` });
        return data.behind_by > 0;
      } catch (e) {
        // A force-pushed base or a gone head: no update, the plan goes on.
        if ([404, 422].includes((e as { status?: number }).status ?? 0)) return false;
        throw e;
      }
    },

    /** The Git mode of each path that the tree of the commit shows. A path that it does not show is not in the map. shortcut: GitHub cuts a tree at about 100,000 entries. */
    async fileModes(sha: string, paths: string[]): Promise<Map<string, string>> {
      const want = new Set(paths);
      const { data } = await api.rest.git.getTree({ owner, repo, tree_sha: sha, recursive: "1" });
      return new Map(data.tree.flatMap((t) => (t.path && t.mode && want.has(t.path) ? [[t.path, t.mode] as const] : [])));
    },

    /** shortcut: GitHub lists at most 250 commits of a PR (collect then adds unknown to pr/authors); read the commits another way when that blocks real PRs. */
    async prCommitInfo(pr: number): Promise<CommitInfo[]> {
      const commits = await api.paginate(api.rest.pulls.listCommits, { owner, repo, pull_number: pr, per_page: 100 });
      return commits.map((c) => ({ authorLogin: c.author?.login ?? null, committerLogin: c.committer?.login ?? null, authorEmail: c.commit.author?.email ?? "" }));
    },

    /** The messages of the commits of the PR itself, not of the base history. Same limit of 250 as above. */
    async prCommitMessages(pr: number): Promise<string[]> {
      const commits = await api.paginate(api.rest.pulls.listCommits, { owner, repo, pull_number: pr, per_page: 100 });
      return commits.map((c) => c.commit.message);
    },

    /** An internal repo counts as private. */
    async visibility(): Promise<"public" | "private"> {
      return (await api.rest.repos.get({ owner, repo })).data.private ? "private" : "public";
    },

    /** Oldest first. A review whose author was deleted is left out. */
    async reviews(pr: number): Promise<{ id: number; login: string; isBot: boolean; state: string; commitId: string; submittedAt: string }[]> {
      const reviews = await api.paginate(api.rest.pulls.listReviews, { owner, repo, pull_number: pr, per_page: 100 });
      return reviews.flatMap((r) => (r.user ? [{ id: r.id, login: r.user.login, isBot: r.user.type === "Bot", state: r.state, commitId: r.commit_id ?? "", submittedAt: r.submitted_at ?? "" }] : []));
    },

    /** Oldest first, all pages. */
    async issueComments(pr: number): Promise<{ id: number; nodeId: string; login: string; isBot: boolean; body: string; createdAt: string; updatedAt: string }[]> {
      const comments = await api.paginate(api.rest.issues.listComments, { owner, repo, issue_number: pr, per_page: 100 });
      return comments.map((c) => ({ id: c.id, nodeId: c.node_id, login: c.user?.login ?? "", isBot: c.user?.type === "Bot", body: c.body ?? "", createdAt: c.created_at, updatedAt: c.updated_at }));
    },

    /** The newest check of the Reviewer App on the commit. */
    async reviewerCheck(sha: string, reviewerAppId: number): Promise<{ status: string; conclusion: string | null; title: string; text: string; completedAt: string | null; slug: string } | null> {
      const runs = await api.paginate(api.rest.checks.listForRef, { owner, repo, ref: sha, check_name: AGENTS.reviewer.checkName!, filter: "all", per_page: 100 });
      const c = runs.filter((r) => r.app?.id === reviewerAppId).sort((a, b) => b.id - a.id)[0];
      return c ? { status: c.status, conclusion: c.conclusion, title: c.output.title ?? "", text: c.output.text ?? "", completedAt: c.completed_at, slug: c.app?.slug ?? "" } : null;
    },

    /** A Reviewer job of the thin workflow runs on the commit. `reviewer / prepare` alone does not count: it runs on each event and most often skips. */
    async reviewerRunning(sha: string): Promise<boolean> {
      const raw = await this.rawChecks(sha);
      const thin = new Set(raw.workflowRuns.filter((w) => w.name === THIN_WORKFLOW_NAME && w.suiteId !== 0).map((w) => w.suiteId));
      return raw.checkRuns.some((c) => thin.has(c.suiteId) && c.name.startsWith("reviewer / execute / ") && c.status !== "completed");
    },

    async changedPaths(pr: number): Promise<string[]> {
      const files = await api.paginate(api.rest.pulls.listFiles, { owner, repo, pull_number: pr, per_page: 100 });
      return files.map((f) => f.filename);
    },

    defaultBranchTree,

    /** shortcut: GitHub cuts a recursive tree at about 100,000 entries and we do not check it; upgrade for a larger repo. */
    defaultBranchPaths: async (): Promise<string[]> => (await defaultBranchTree()).paths,

    /** False when GitHub does not say: rules that skip findings then stay off, which is the safe side. */
    async defaultBranchProtected(): Promise<boolean> {
      try {
        const { data: info } = await api.rest.repos.get({ owner, repo });
        const rules = await orNull(api.rest.repos.getBranchRules({ owner, repo, branch: info.default_branch }));
        if (rules?.data.some((r) => r.type === "pull_request")) return true;
        const { data } = await api.rest.repos.getBranch({ owner, repo, branch: info.default_branch });
        return data.protected;
      } catch (e) {
        console.log(`::warning::Could not read the protection of the default branch: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      }
    },

    async createReview(pr: number, headSha: string, body: string, comments: ReviewComment[]): Promise<void> {
      await asInvalid(api.rest.pulls.createReview({
        owner, repo, pull_number: pr, commit_id: headSha, event: "COMMENT", body, comments: comments.map(rightSide),
      }));
    },

    async approveReview(pr: number, headSha: string, body: string): Promise<number> {
      return (await api.rest.pulls.createReview({ owner, repo, pull_number: pr, commit_id: headSha, event: "APPROVE", body })).data.id;
    },

    async dismissReview(pr: number, reviewId: number, message: string): Promise<void> {
      await api.rest.pulls.dismissReview({ owner, repo, pull_number: pr, review_id: reviewId, message });
    },

    async createReviewComment(pr: number, headSha: string, c: ReviewComment): Promise<void> {
      await asInvalid(api.rest.pulls.createReviewComment({ owner, repo, pull_number: pr, commit_id: headSha, ...rightSide(c) }));
    },

    async replyToComment(pr: number, commentId: number, body: string): Promise<void> {
      await api.rest.pulls.createReplyForReviewComment({ owner, repo, pull_number: pr, comment_id: commentId, body });
    },

    async editReviewComment(commentId: number, body: string): Promise<void> {
      await api.rest.pulls.updateReviewComment({ owner, repo, comment_id: commentId, body });
    },

    /** Uses the second token: the App token may not resolve threads. */
    async resolveThread(threadId: string): Promise<void> {
      if (!secondToken) throw new Error("resolveThread needs the second token, and none was given");
      await new Octokit({ auth: secondToken, request: { fetch } }).graphql(
        "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }", { id: threadId });
    },

    /** The last state that our own App wrote on the PR. Text from other Apps and users does not count. */
    async readState(agent: AgentName, pr: number): Promise<unknown | null> {
      const { checkName } = AGENTS[agent];
      if (!checkName) {
        const comments = await api.paginate(api.rest.issues.listComments, { owner, repo, issue_number: pr, per_page: 100 });
        return newestState(comments.filter((c) => c.performed_via_github_app?.id === appId).map((c) => c.body ?? ""));
      }
      return await findOnCommits(pr, checkName, (own) => newestState(own.map((c) => c.output.text ?? "")));
    },

    /** The newest own check of the agent whose text has a state marker, on the newest commits of the PR, or null. A failed run has no marker, so it is skipped, as in `readState`. */
    async newestCheck(agent: AgentName, pr: number): Promise<{ sha: string; title: string; summary: string; text: string; conclusion: string } | null> {
      const { checkName } = AGENTS[agent];
      if (!checkName) return null;
      return await findOnCommits(pr, checkName, (own) => {
        const c = own.findLast((c) => decodeState(c.output.text ?? "") !== null);
        return c && { sha: c.head_sha, title: c.output.title ?? "", summary: c.output.summary ?? "", text: c.output.text ?? "", conclusion: c.conclusion ?? "" };
      });
    },
  };

  /** Runs `read` on the own checks of each commit of the PR, newest first, and gives the first answer that is not null. */
  async function findOnCommits<T>(pr: number, checkName: string, read: (own: CheckRun[]) => T | null | undefined): Promise<T | null> {
    const commits = await api.paginate(api.rest.pulls.listCommits, { owner, repo, pull_number: pr, per_page: 100 });
    const found = async (sha: string) => {
      const { data } = await api.rest.checks.listForRef({ owner, repo, ref: sha, check_name: checkName, filter: "all", per_page: 100 });
      return read(data.check_runs.filter((c) => c.app?.id === appId).sort((a, b) => a.id - b.id)) ?? null;
    };
    const newest = commits.slice(-STATE_COMMITS).reverse().map((c) => c.sha);
    const seen = new Set<string>();
    for (const sha of newest) {
      seen.add(sha);
      const hit = await found(sha);
      if (hit !== null) return hit;
    }
    // A force push removes commits from the PR, so the check may sit on a commit that the list no longer shows.
    const data: { repository: { pullRequest: { timelineItems: { nodes: { beforeCommit: { oid: string } | null }[] } } } } =
      await api.graphql(FORCE_PUSH_QUERY, { owner, repo, pr });
    const removed = data.repository.pullRequest.timelineItems.nodes.reverse().flatMap((n) => (n.beforeCommit ? [n.beforeCommit.oid] : []));
    for (const sha of [...new Set(removed)].filter((sha) => !seen.has(sha)).slice(0, STATE_COMMITS_MAX - newest.length)) {
      const hit = await found(sha);
      if (hit !== null) return hit;
    }
    return null;
  }
}

function newestState(texts: string[]): unknown | null {
  return texts.reverse().map(decodeState).find((s) => s !== null) ?? null;
}
