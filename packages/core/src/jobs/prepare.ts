import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createTraceId } from "@langfuse/tracing";
import { writeArtifact } from "../artifacts.ts";
import { loadConfig } from "../config.ts";
import { type GitHub, openGitHub } from "../github.ts";
import { agentTitle, handlers as allHandlers, handlerKey, type Handler } from "../handlers.ts";
import { classify, decide } from "../route.ts";
import { openStore, type Store } from "../store.ts";
import { AGENTS, type AgentName } from "../types.ts";

export interface PrepareInput {
  agent: AgentName;
  eventName: string;
  payload: any;
  repo: string;
  ownAppIds: number[];
  agentVersion: string;
  configVariable: string | null;
  contextDir: string;
  gh: Pick<GitHub, "pr" | "prForSha" | "permission" | "defaultBranchFile" | "readState" | "react" | "comment" | "checkRun">;
  store: Pick<Store, "monthCost" | "startRun">;
  handlers?: Record<string, Handler>;
}

/** Trusted job: decides if the agent runs, and collects its input. Returns the job outputs. */
export async function prepare(input: PrepareInput): Promise<Record<string, string>> {
  const { agent, payload, gh, store, handlers = allHandlers } = input;
  const skip = (reason: string) => {
    console.log(`${agent} does not run: ${reason}`);
    return { run: "false" };
  };

  const event = classify(input.eventName, payload, agent, input.ownAppIds);
  if (!event) return skip("the event is not for this agent");
  const { trigger, command } = event;
  const byComment = trigger === "command" || trigger === "suggest";
  const handler = handlers[handlerKey({ agent, trigger, command })];
  if (!handler && !byComment) return skip(`there is no handler for ${trigger} yet`);

  const number = event.pr ?? (await gh.prForSha(event.sha!));
  if (number === null) return skip("no open PR has this commit as its head");
  const pr = await gh.pr(number);
  const { config, warnings } = loadConfig(await gh.defaultBranchFile(".pr-agents/config.yml"), input.configVariable);
  for (const warning of warnings) console.warn(`::warning::${warning}`);

  const actor: string = payload.sender.login;
  const actorPermission = await gh.permission(actor);
  const decision = decide({
    agent, trigger, command, pr, actorPermission,
    authorPermission: byComment ? "none" : await gh.permission(pr.author.login),
    monthCost: await store.monthCost(input.repo),
    monthlyCapUsd: config.monthlyCapUsd,
    reviewerMode: config.reviewer.mode,
  });
  if (!decision.run) {
    const text = `${agentTitle(agent)} did not run: ${decision.reason}.`;
    const { checkName } = AGENTS[agent];
    if (decision.notice === "reply" || (decision.notice === "budget" && byComment)) await gh.comment(pr.number, text);
    else if (decision.notice === "budget" && checkName) {
      // The Approvals check is the merge gate, and GitHub accepts "neutral" as passed.
      const conclusion = agent === "approvals" ? "action_required" : "neutral";
      await gh.checkRun(pr.headSha, { name: checkName, title: "Skipped for budget", summary: text, text: "", conclusion });
    } else if (decision.notice === "budget" && trigger === "pr_opened") {
      // Steward has no check. 1 comment for each PR is enough.
      await gh.comment(pr.number, text);
    }
    return skip(decision.reason);
  }
  if (!handler) {
    await gh.comment(pr.number, `\`@pr-agents ${command!.name}\` is not available yet.`);
    return skip("the command has no handler yet");
  }

  const runId = randomUUID();
  const traceId = await createTraceId(runId);
  const isInfo = trigger === "suggest" || command?.name === "ping";
  writeArtifact(input.contextDir, "context", {
    schema: 1, runId, agent, trigger, command, commentText: event.commentText,
    commentId: byComment ? payload.comment.node_id : null, repo: input.repo,
    pr: {
      number: pr.number, title: pr.title, body: pr.body, author: pr.author.login, headSha: pr.headSha, headRef: pr.headRef,
      baseSha: pr.baseSha, baseRef: pr.baseRef, isFork: pr.isFork, isDraft: pr.isDraft, createdAt: pr.createdAt,
    },
    actor: { login: actor, permission: actorPermission },
    config, agentVersion: input.agentVersion, traceId,
    state: isInfo || handler.collect ? null : await gh.readState(agent, pr.number),
  });
  if (byComment) await gh.react(payload.comment.id);
  await store.startRun({
    id: runId, repo: input.repo, pr: pr.number, agent, trigger, head_sha: pr.headSha, agent_version: input.agentVersion,
    model: config.models[handler.stage].model, level: null, review_md_hash: null, cap_usd: config.capsUsd[agent], trace_id: traceId,
  });
  return {
    run: "true", collect: String(handler.collect !== undefined), run_id: runId, concurrency_group: decision.group, cancel: String(decision.cancel),
    pr: String(pr.number), head_sha: pr.headSha,
  };
}

if (import.meta.main) {
  const env = process.env as Record<string, string>;
  const repo = env.GITHUB_REPOSITORY!;
  const outputs = await prepare({
    agent: env.AGENT as AgentName,
    eventName: env.GITHUB_EVENT_NAME!,
    payload: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")),
    repo,
    ownAppIds: env.OWN_APP_IDS!.split(",").map(Number),
    agentVersion: env.AGENT_VERSION!,
    configVariable: env.CONFIG || null,
    contextDir: env.CONTEXT_DIR!,
    gh: openGitHub(env.GITHUB_APP_TOKEN!, repo, Number(env.APP_ID)),
    store: openStore(env.SUPABASE_URL ?? "", env.SUPABASE_SERVICE_KEY ?? ""),
  }).catch((e: Error) => {
    appendFileSync(env.GITHUB_STEP_SUMMARY!, `**${env.AGENT} did not start.** ${e.message}\n`);
    throw e;
  });
  appendFileSync(env.GITHUB_OUTPUT!, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(""));
}
