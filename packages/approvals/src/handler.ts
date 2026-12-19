import type { Handler } from "../../core/src/handlers.ts";
import { answerQuestions } from "./diff.ts";
import { collectApprovals } from "./collect.ts";
import { revertedPrs } from "./signals.ts";

// The agent job answers the reviewer/diff questions of collect. No questions: no model call.
const classify: Handler = { stage: "approvals.classify", collect: collectApprovals, run: async (context, oc) => ({ actions: [], approvals: await answerQuestions(context, oc) }) };

export const approvalsHandlers: Record<string, Handler> = {
  "approvals:pr_opened": classify,
  "approvals:pr_pushed": classify,
  // A person adds or removes the opt-out marker.
  "approvals:pr_edited": classify,
  "approvals:review": classify,
  "approvals:reviewer_result": classify,
  // Drops the classifier results and the reviewer/diff answers in collect, and runs again.
  "command:rerun approvals": classify,
  // A merged PR that reverts earlier PRs marks their last passing decision. There is no work for the agent or the publish job.
  "approvals:pr_closed": {
    plans: true, stage: "approvals.classify", run: async () => ({ actions: [] }),
    async collect(context, gh, { store }) {
      const pr = await gh.pr(context.pr.number);
      if (!pr.merged) return null;
      const prs = await revertedPrs({
        body: pr.body, repo: context.repo, mergedShasToPr: (sha) => gh.mergedPrForSha(sha),
        commitMessages: await gh.prCommitMessages(pr.number),
      });
      for (const n of prs) if (n !== pr.number) await store.markReverted(context.repo, n);
      return null;
    },
  },
};
