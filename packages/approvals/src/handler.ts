import type { Handler } from "../../core/src/handlers.ts";
import type { ApprovalsInput } from "../../core/src/approvals.ts";
import { answerQuestions } from "./diff.ts";
import type { DiffClass } from "./evaluate.ts";
import { runClassifiers, WORK_MS } from "./classify/run.ts";
import { collectApprovals } from "./collect.ts";
import { revertedPrs } from "./signals.ts";

// The agent job answers the reviewer/diff questions of collect, then runs the classifiers that the rules need. Nothing to ask: no model call.
const classify: Handler = {
  stage: "approvals.classify", collect: collectApprovals,
  async run(context, oc, dir) {
    const now = new Date();
    const { answers } = await answerQuestions(context, oc);
    // the answers feed the classifier rounds, as publish reads them
    const input = context.input as ApprovalsInput;
    const diffs = Object.fromEntries(answers.map((a) => [a.key, { value: a.value as DiffClass, at: now.toISOString() }]));
    const next = answers.length ? { ...context, input: { ...input, eval: { ...input.eval, diffs: { ...input.eval.diffs, ...diffs } } } } : context;
    return { actions: [], approvals: { answers, classifiers: await runClassifiers(next, oc, now, dir, now.getTime() + WORK_MS) } };
  },
};

export const approvalsHandlers: Record<string, Handler> = {
  "approvals:pr_opened": classify,
  "approvals:pr_pushed": classify,
  // A person adds or removes the opt-out marker.
  "approvals:pr_edited": classify,
  "approvals:review": classify,
  "approvals:reviewer_result": classify,
  // Drops the classifier results and the reviewer/diff answers in collect, and runs again.
  "command:rerun approvals": classify,
  // Counts as the approval of the commenter; the evaluator decides the rest.
  "command:approve": classify,
  // The evaluator decides the closes; publish answers the comment.
  "command:resolve": classify,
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
