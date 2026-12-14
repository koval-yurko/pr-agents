import { Octokit } from "@octokit/rest";
import { PERMISSIONS, type Permission, type RunContext } from "./artifacts.ts";
import type { CheckWrite } from "./publish-validate.ts";
import type { PrFacts } from "./route.ts";
import { decodeState } from "./state.ts";
import { AGENTS, type AgentName } from "./types.ts";

export type PrData = PrFacts & Pick<RunContext["pr"], "title" | "baseSha" | "baseRef"> & { merged: boolean };
export type GitHub = ReturnType<typeof openGitHub>;

/** shortcut: looks for a state on the newest 20 commits; raise it if a PR gets more pushes than that without a run. */
const STATE_COMMITS = 20;

export function openGitHub(token: string, fullName: string, appId: number, fetch = globalThis.fetch) {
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

  return {
    async pr(number: number): Promise<PrData> {
      const { data } = await api.rest.pulls.get({ owner, repo, pull_number: number });
      return {
        number: data.number,
        state: data.state,
        isDraft: data.draft ?? false,
        // The head repo is null when the fork was deleted.
        isFork: data.head.repo?.full_name !== fullName,
        title: data.title,
        body: data.body ?? "",
        author: { login: data.user.login, isBot: data.user.type === "Bot" },
        headSha: data.head.sha,
        baseSha: data.base.sha,
        baseRef: data.base.ref,
        merged: data.merged,
      };
    },

    async prForSha(sha: string): Promise<number | null> {
      const { data } = await api.rest.repos.listPullRequestsAssociatedWithCommit({ owner, repo, commit_sha: sha });
      return data.find((p) => p.state === "open" && p.head.sha === sha && p.base.repo.full_name === fullName)?.number ?? null;
    },

    async permission(login: string): Promise<Permission> {
      const reply = await orNull(api.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: login }));
      return PERMISSIONS.find((p) => p === reply?.data.permission) ?? "none";
    },

    /** Sends no ref, so GitHub reads the default branch. A PR cannot change the answer. */
    async defaultBranchFile(path: string): Promise<string | null> {
      const reply = await orNull(api.rest.repos.getContent({ owner, repo, path }));
      if (!reply || Array.isArray(reply.data) || reply.data.type !== "file") return null;
      return Buffer.from(reply.data.content, "base64").toString("utf8");
    },

    async react(commentId: number): Promise<void> {
      await api.rest.reactions.createForIssueComment({ owner, repo, comment_id: commentId, content: "eyes" });
    },

    async comment(pr: number, body: string): Promise<void> {
      await api.rest.issues.createComment({ owner, repo, issue_number: pr, body });
    },

    async checkRun(headSha: string, check: Omit<CheckWrite, "type">): Promise<void> {
      const { name, conclusion, title, summary, text } = check;
      await api.rest.checks.create({
        owner, repo, name, head_sha: headSha, status: "completed", conclusion,
        output: { title, summary, ...(text ? { text } : {}) },
      });
    },

    /** The last state that our own App wrote on the PR. Text from other Apps and users does not count. */
    async readState(agent: AgentName, pr: number): Promise<unknown | null> {
      const { checkName } = AGENTS[agent];
      if (!checkName) {
        const comments = await api.paginate(api.rest.issues.listComments, { owner, repo, issue_number: pr, per_page: 100 });
        return newestState(comments.filter((c) => c.performed_via_github_app?.id === appId).map((c) => c.body ?? ""));
      }
      const commits = await api.paginate(api.rest.pulls.listCommits, { owner, repo, pull_number: pr, per_page: 100 });
      for (const { sha } of commits.slice(-STATE_COMMITS).reverse()) {
        const { data } = await api.rest.checks.listForRef({ owner, repo, ref: sha, check_name: checkName, filter: "all", per_page: 100 });
        const own = data.check_runs.filter((c) => c.app?.id === appId).sort((a, b) => a.id - b.id);
        const state = newestState(own.map((c) => c.output.text ?? ""));
        if (state !== null) return state;
      }
      return null;
    },
  };
}

function newestState(texts: string[]): unknown | null {
  return texts.reverse().map(decodeState).find((s) => s !== null) ?? null;
}
