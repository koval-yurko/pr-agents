export type AgentName = "reviewer" | "steward" | "approvals";

export interface AgentInfo {
  /** Highest cost of 1 run in USD. */
  capUsd: number;
  /** null: the Steward App can only read checks. */
  checkName: string | null;
  /** What a new run does to a running one on the same PR. */
  concurrency: "cancel" | "queue";
}

export const AGENTS: Record<AgentName, AgentInfo> = {
  reviewer: { capUsd: 3, checkName: "PR Agents Review", concurrency: "cancel" },
  steward: { capUsd: 6, checkName: null, concurrency: "queue" },
  approvals: { capUsd: 1, checkName: "PR Agents Approvals", concurrency: "queue" },
};

/** The `name:` of templates/pr-agents.yml. */
export const THIN_WORKFLOW_NAME = "PR Agents";
