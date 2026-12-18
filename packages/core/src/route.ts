import type { Permission, Trigger } from "./artifacts.ts";
import type { Config } from "./config.ts";
import type { Subscription } from "./findings.ts";
import { type Command, parseComment } from "./commands.ts";
import { DISPATCH_EVENT, WATCH_LABEL } from "./steward.ts";
import { AGENTS, type AgentName, THIN_WORKFLOW_NAME } from "./types.ts";

export const JUDGE_EVENT = "pr-agents-judge";
export const RETRY_EVENT = "pr-agents-retry";

export interface Classified {
  trigger: Trigger;
  command: Command | null;
  commentText: string;
  /** null: find the PR by its SHA. */
  pr: number | null;
  sha: string | null;
  /** 2: the run is the retry of a failed run. */
  attempt?: 2;
}

const PULL_REQUEST: Record<string, [Trigger, AgentName[]]> = {
  opened: ["pr_opened", ["reviewer", "steward", "approvals"]],
  reopened: ["pr_opened", ["reviewer", "steward", "approvals"]],
  ready_for_review: ["pr_opened", ["reviewer", "steward", "approvals"]],
  synchronize: ["pr_pushed", ["reviewer", "steward", "approvals"]],
  edited: ["pr_edited", ["approvals"]],
  closed: ["pr_closed", ["reviewer", "steward", "approvals"]],
};

/** Which agent an event is for. null: not for this agent. */
export function classify(eventName: string, payload: any, agent: AgentName, ownAppIds: number[]): Classified | null {
  const event = (trigger: Trigger, pr: number | null, sha: string | null = null): Classified =>
    ({ trigger, command: null, commentText: "", pr, sha });
  switch (eventName) {
    case "pull_request": {
      if (payload.action === "labeled" || payload.action === "unlabeled") {
        const watching = payload.label?.name === WATCH_LABEL && payload.sender.type !== "Bot";
        return agent === "steward" && watching ? event(payload.action === "labeled" ? "label_added" : "label_removed", payload.pull_request.number) : null;
      }
      // Our own push is not a person's push. The checks of the new commit wake the Steward.
      if (agent === "steward" && payload.action === "synchronize" && payload.sender.type === "Bot") return null;
      const hit = Object.hasOwn(PULL_REQUEST, payload.action) ? PULL_REQUEST[payload.action]! : null;
      return hit?.[1].includes(agent) ? event(hit[0], payload.pull_request.number) : null;
    }
    case "pull_request_review":
    case "pull_request_review_comment":
      // Our own reviews and replies arrive here too.
      if (payload.sender.type === "Bot") return null;
      if (eventName === "pull_request_review_comment" && agent === "approvals") return null;
      // The Steward reads the threads of a review, so it needs the submitted review, and a reply sends one too.
      if (agent === "steward" && (eventName === "pull_request_review_comment" || payload.action !== "submitted")) return null;
      return event(eventName === "pull_request_review" ? "review" : "review_comment", payload.pull_request.number);
    case "issue_comment": {
      if (payload.action !== "created" || !payload.issue.pull_request || payload.comment.user.type === "Bot") return null;
      const command = parseComment(payload.comment.body ?? "");
      if (!command) return null;
      const pr: number = payload.issue.number;
      if (command.name === "unknown") {
        return agent === "reviewer" ? { ...event("suggest", pr), commentText: command.text } : null;
      }
      return command.agent === agent ? { ...event("command", pr), command, commentText: command.name } : null;
    }
    case "repository_dispatch": {
      const pr = payload.client_payload?.pr;
      if (agent === "reviewer" && Number.isInteger(pr) && pr > 0) {
        if (payload.action === JUDGE_EVENT) return event("pr_closed", pr);
        if (payload.action === RETRY_EVENT) {
          return { ...event(payload.client_payload.trigger === "pr_closed" ? "pr_closed" : "retry", pr), attempt: 2 };
        }
      }
      return agent === "steward" && payload.action === DISPATCH_EVENT && Number.isInteger(pr) && pr > 0 ? event("conflict", pr) : null;
    }
    case "schedule":
    case "workflow_dispatch":
      return agent === "reviewer" ? event("nightly", null) : null;
    case "workflow_run":
      if (agent !== "steward" || payload.workflow_run.name === THIN_WORKFLOW_NAME) return null;
      return event("ci_completed", null, payload.workflow_run.head_sha);
    case "check_run": {
      const { name, head_sha: sha, app } = payload.check_run;
      if (!ownAppIds.includes(app?.id)) return agent === "steward" ? event("ci_completed", null, sha) : null;
      return name === AGENTS.reviewer.checkName && agent !== "reviewer" ? event("reviewer_result", null, sha) : null;
    }
    case "status":
      return agent === "steward" && payload.state !== "pending" ? event("ci_completed", null, payload.sha) : null;
    default:
      return null;
  }
}

export interface PrFacts {
  number: number;
  state: "open" | "closed";
  isDraft: boolean;
  isFork: boolean;
  body: string;
  author: { login: string; isBot: boolean };
  headSha: string;
}

export interface DecideInput {
  agent: AgentName;
  trigger: Trigger;
  command: Command | null;
  pr: PrFacts;
  actorPermission: Permission;
  authorPermission: Permission;
  /** null: Supabase did not answer. */
  monthCost: number | null;
  monthlyCapUsd: number;
  reviewerMode: Config["reviewer"]["mode"];
  /** Default: "default". */
  subscription?: Subscription;
  /** The PR is opened for the first time (not reopened). Default: false. */
  firstOpen?: boolean;
}

export type Notice = "none" | "reply" | "budget" | "opt_out" | "draft" | "tip_manual" | "tip_no_write";
export type Decision =
  | { run: true; group: string; cancel: boolean }
  | { run: false; reason: string; notice: Notice };

export const canWrite = (p: Permission) => p === "admin" || p === "write";

export function optedOut(agent: AgentName, body: string): boolean {
  if (agent === "steward" && /<!--\s*pr-agents-steward-disable\s*-->/i.test(body)) return true;
  return [...body.matchAll(/<!--\s*pr-agents-disable:([^>]*)-->/gi)]
    .some((m) => m[1]!.toLowerCase().split(/[|,\s]+/).includes(agent));
}

/** Only a new review or a closed PR makes the running review useless. */
function startsReview(trigger: Trigger, command: Command | null): boolean {
  return ["pr_opened", "pr_pushed", "pr_closed", "retry"].includes(trigger)
    || (command !== null && ["review", "review always", "review once"].includes(command.name));
}

export function decide(input: DecideInput): Decision {
  const { agent, trigger, command, pr } = input;
  const skip = (reason: string, notice: Notice = "none"): Decision => ({ run: false, reason, notice });
  const byComment = trigger === "command" || trigger === "suggest";

  if (trigger === "retry") {
    // Only a token with contents: write can send the dispatch, and the first run already passed the gate. So only the shared rules below apply.
    if (pr.state === "closed") return skip("the PR is closed");
  } else if (byComment) {
    // Silence: a stranger must not be able to make the bot post.
    if (!canWrite(input.actorPermission)) return skip("the commenter has no write access");
    if (pr.state === "closed" && command?.agent === "reviewer" && command.name.startsWith("review")) {
      return skip("the PR is closed", "reply");
    }
  } else {
    if (pr.state === "closed" && trigger !== "pr_closed") return skip("the PR is closed");
    // A closed draft still gets its final judgement.
    if (pr.isDraft && !(agent === "reviewer" && trigger === "pr_closed")) {
      return skip("the PR is a draft", agent === "approvals" && pr.state === "open" ? "draft" : "none");
    }
    if (pr.isFork) return skip("the PR is from a fork");
    // Approvals also judges bot PRs (Dependabot): the policy decides who may approve.
    const botPr = agent === "approvals" && pr.author.isBot;
    if (pr.author.isBot && !botPr) return skip("a bot opened the PR");
    // The tips are for the Reviewer on the first open only.
    const tip = agent === "reviewer" && trigger === "pr_opened" && input.firstOpen === true;
    if (!botPr && !canWrite(input.authorPermission)) return skip("the PR author has no write access", tip ? "tip_no_write" : "none");
    if (agent === "reviewer" && trigger === "pr_pushed") {
      const subscription = input.subscription ?? "default";
      if (subscription === "stopped") return skip("reviews of each push are stopped");
      if (subscription === "default" && input.reviewerMode !== "every_push") return skip("reviewer.mode ignores pushes");
    }
    if (agent === "reviewer" && trigger === "pr_opened" && input.reviewerMode === "manual") return skip("reviewer.mode is manual", tip ? "tip_manual" : "none");
  }
  if (optedOut(agent, pr.body)) {
    const notice = byComment ? "reply" : agent === "approvals" && pr.state === "open" ? "opt_out" : "none";
    return skip(`the PR description turns ${agent} off`, notice);
  }
  if ((input.monthCost ?? 0) >= input.monthlyCapUsd) {
    // A closed PR is not worth a notice.
    return skip(`the monthly budget of $${input.monthlyCapUsd} is used`, pr.state === "closed" ? "none" : "budget");
  }
  // Other runs have their own group, so they never cancel or delay a main run.
  const main = AGENTS[agent].concurrency === "cancel" ? startsReview(trigger, command) : trigger !== "suggest" && command?.name !== "ping";
  return {
    run: true,
    group: `agent-${agent}-pr-${pr.number}${main ? "" : "-info"}`,
    cancel: main && AGENTS[agent].concurrency === "cancel",
  };
}
