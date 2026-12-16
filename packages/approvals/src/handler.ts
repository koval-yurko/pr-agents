import type { Handler } from "../../core/src/handlers.ts";
import { answerQuestions } from "./diff.ts";
import { collectApprovals } from "./collect.ts";

// The agent job answers the reviewer/diff questions of collect. No questions: no model call.
const classify: Handler = { stage: "approvals.classify", collect: collectApprovals, run: async (context, oc) => ({ actions: [], approvals: await answerQuestions(context, oc) }) };

export const approvalsHandlers: Record<string, Handler> = {
  "approvals:pr_opened": classify,
  "approvals:pr_pushed": classify,
  // A person adds or removes the opt-out marker.
  "approvals:pr_edited": classify,
  "approvals:review": classify,
  "approvals:reviewer_result": classify,
  // The signals of a closed PR come in a later task; until then a close has no work.
  "approvals:pr_closed": { plans: true, stage: "approvals.classify", collect: async () => null, run: async () => ({ actions: [] }) },
};
