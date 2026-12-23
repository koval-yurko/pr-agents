import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createTraceId } from "@langfuse/tracing";
import { ZERO_SHA } from "../../../approvals/src/people.ts";
import { approvalsStateSchema } from "../approvals.ts";
import { type RunContext, writeArtifact } from "../artifacts.ts";
import { OPT_OUT_CHECK } from "../approvals-render.ts";
import { loadConfig } from "../config.ts";
import { contextPr, type GitHub, openGitHub } from "../github.ts";
import { agentTitle, CHECK_KEYS, handlers as allHandlers, handlerKey, type Handler } from "../handlers.ts";
import { reviewStateSchema } from "../findings.ts";
import { learnedRules } from "../learned-rules.ts";
import { judgeClosed } from "../nightly.ts";
import { canWrite, classify, decide } from "../route.ts";
import { applySteward, checkConflicts, type StewardPrepareGitHub } from "../steward-prepare.ts";
import { decideSteward } from "../steward-route.ts";
import { openStore, runStart, type Store } from "../store.ts";
import { stopReviews, TIP_MANUAL, TIP_NO_WRITE } from "../subscription.ts";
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
  gh: Pick<GitHub, "pr" | "prForSha" | "permission" | "defaultBranchFile" | "readState" | "react" | "comment" | "checkRun"> & Partial<StewardPrepareGitHub>
    & Partial<Pick<GitHub, "dispatch" | "closedPrs" | "newestCheck" | "openFilePr" | "prOutcome" | "defaultBranchProtected">>;
  /** `watch` and `saveWatch` are needed for the Steward only, `unjudgedPrs` for the nightly judge only. */
  store: Pick<Store, "monthCost" | "startRun"> & Partial<Pick<Store, "watch" | "saveWatch" | "unjudgedPrs" | "candidateRules" | "updateCandidateRule">>;
  handlers?: Record<string, Handler>;
}

const isCommit = (v: unknown) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
/** The payload of a dispatch event comes from outside, so only 2 commit IDs pass. */
const commitPair = (v: any): { before: string; after: string } | null => (isCommit(v?.before) && isCommit(v?.after) ? { before: v.before, after: v.after } : null);

/** Trusted job: decides if the agent runs, and collects its input. Returns the job outputs. */
export async function prepare(input: PrepareInput): Promise<Record<string, string>> {
  const { agent, payload, gh, store, handlers = allHandlers } = input;
  const skip = (reason: string) => {
    console.log(`${agent} does not run: ${reason}`);
    return { run: "false" };
  };

  const readConfig = async () => {
    const { config, warnings } = loadConfig(await gh.defaultBranchFile(".pr-agents/config.yml"), input.configVariable);
    for (const warning of warnings) console.warn(`::warning::${warning}`);
    return config;
  };
  const steward = { gh: gh as StewardPrepareGitHub, store: store as Pick<Store, "watch" | "saveWatch"> };

  // A push has no PR number: the conflict check finds the PRs itself.
  if (input.eventName === "push") {
    if (agent === "steward") await checkConflicts({ payload, repo: input.repo, steward: (await readConfig()).steward, ...steward });
    return skip("a push needs no run of its own");
  }
  // The nightly run has no PR: the judge dispatches a close run for each PR it picks.
  if (input.eventName === "schedule" || input.eventName === "workflow_dispatch") {
    if (agent === "reviewer") {
      await judgeClosed({
        repo: input.repo, gh: gh as Pick<GitHub, "closedPrs" | "dispatch">, store: store as Pick<Store, "unjudgedPrs" | "monthCost">,
        monthlyCapUsd: (await readConfig()).monthlyCapUsd, now: new Date(),
      });
    }
    const config = agent === "steward" ? await readConfig() : null;
    if (config && config.steward.mode !== "off") {
      await learnedRules({
        repo: input.repo, gh: gh as Pick<GitHub, "defaultBranchFile" | "openFilePr" | "prOutcome">, store: store as Pick<Store, "candidateRules" | "updateCandidateRule">, now: new Date(),
        level: config.reviewer.level, rulesProtected: (await gh.defaultBranchProtected?.()) ?? false,
      });
    }
    return skip("the nightly run starts no agent job");
  }

  const event = classify(input.eventName, payload, agent, input.ownAppIds);
  if (!event) return skip("the event is not for this agent");
  const { trigger, command } = event;
  // `review stop` only writes the marker, so it needs no budget and no agent job.
  if (command?.name === "review stop") {
    if (!canWrite(await gh.permission(payload.sender.login))) return skip("the commenter has no write access");
    const pr = await gh.pr(event.pr!);
    // The same closed-PR and opt-out replies as the other review commands; the budget does not count.
    const d = decide({
      agent, trigger, command, pr, actorPermission: "write", authorPermission: "none",
      monthCost: 0, monthlyCapUsd: Infinity, reviewerMode: "manual",
    });
    if (!d.run) {
      await gh.comment(pr.number, `${agentTitle(agent)} did not run: ${d.reason}.`);
      return skip(d.reason);
    }
    await stopReviews({ gh: gh as Pick<GitHub, "newestCheck" | "checkRun" | "comment">, pr });
    return skip("review stop needs no agent job");
  }
  const byComment = trigger === "command" || trigger === "suggest";
  const handler = handlers[handlerKey({ agent, trigger, command })];
  // The Steward also handles events that end a watch. They need no handler.
  const stewardPath = agent === "steward" && command?.name !== "ping";
  const ends = trigger === "pr_closed" || trigger === "label_removed" || command?.name === "stop";
  if (!handler && !byComment && !(stewardPath && ends)) return skip(`there is no handler for ${trigger} yet`);

  const number = event.pr ?? (await gh.prForSha(event.sha!));
  if (number === null) return skip("no open PR has this commit as its head");
  const pr = await gh.pr(number);
  // A stop, a removed label and a close need no config, so a broken file cannot block them.
  const config = stewardPath && ends ? null : await readConfig();

  // A bot that pushes and renames at once (a Dependabot rebase) starts an edit run next to the push run. When the edit run goes first,
  // the push record does not reach the new head, so it sees `unknown` and gives a wrong verdict. The push run gives the verdict.
  if (agent === "approvals" && trigger === "pr_edited" && payload.sender.type === "Bot") {
    const record = approvalsStateSchema.safeParse(await gh.readState("approvals", pr.number)).data?.record;
    if (record && !record.gap && record.head !== pr.headSha) return skip("the run of the new push gives the verdict");
  }
  const actor: string = payload.sender.login;
  const actorPermission = await gh.permission(actor);
  const authorPermission = byComment ? "none" : await gh.permission(pr.author.login);
  let decision: { group: string; cancel: boolean };
  let notice: RunContext["notice"];
  // undefined: not read yet.
  let prState: unknown | null | undefined;
  // A push by a person: the event of the PR, or the payload of the conflict dispatch.
  const push: { before: string; after: string } | null = stewardPath
    ? (trigger === "pr_pushed" ? { before: payload.before, after: payload.after } : commitPair(payload.client_payload?.push))
    // Only `opened` starts a new record; a reused ZERO_SHA would wipe a gap.
    : agent === "approvals"
      // The head of the event, not of now: a later push has its own run.
      ? (payload.action === "opened" ? { before: ZERO_SHA, after: payload.pull_request.head.sha } : payload.action === "synchronize" ? commitPair(payload) : null)
      : null;
  if (stewardPath) {
    const watch = await steward.store.watch(input.repo, pr.number);
    const d = decideSteward({
      event: { trigger, arg: command?.arg ?? null, isFix: command?.name === "fix", isStop: command?.name === "stop", pushSha: push?.after ?? null, commentId: byComment ? payload.comment.id : null },
      pr, watch: watch ?? "none", steward: config?.steward ?? loadConfig(null, null).config.steward, actorPermission, authorPermission,
    });
    if (d.act === "run" && !handler) {
      if (byComment) await gh.comment(pr.number, `\`@pr-agents ${command!.name}\` is not available yet.`);
      return skip("the Steward has no handler for this event yet");
    }
    if (!(await applySteward(d, { repo: input.repo, pr, watch, pushSha: push?.after ?? null, ...steward, now: new Date() }))) {
      return skip(d.act === "skip" ? d.reason : `the Steward did ${d.act === "run" ? "not start" : d.act}`);
    }
    decision = { group: `agent-steward-pr-${pr.number}`, cancel: false };
  } else {
    // One read gives the subscription and the state of the context. A failed read leaves the decision to the repo mode.
    if (agent === "reviewer" && trigger === "pr_pushed") {
      prState = await gh.readState("reviewer", pr.number).catch((e: Error) => {
        console.warn(`::warning::The Reviewer state could not be read, so reviewer.mode decides: ${e.message}`);
        // undefined: a run without collect reads it again, so it never gets a lost state as null.
        return undefined;
      });
    }
    const d = decide({
      agent, trigger, command, pr, actorPermission, authorPermission,
      monthCost: await store.monthCost(input.repo),
      monthlyCapUsd: config!.monthlyCapUsd,
      reviewerMode: config!.reviewer.mode,
      // A marker without the field, or no readable marker, means "default".
      subscription: reviewStateSchema.safeParse(prState).data?.subscription ?? "default",
      // A draft gets no tip, so ready_for_review is its first open.
      firstOpen: payload.action === "opened" || payload.action === "ready_for_review",
    });
    if (!d.run) {
      const text = `${agentTitle(agent)} did not run: ${d.reason}.`;
      const { checkName } = AGENTS[agent];
      const tip = d.notice === "tip_manual" ? TIP_MANUAL : d.notice === "tip_no_write" ? TIP_NO_WRITE : null;
      if (tip) {
        if (config!.reviewer.tips) await gh.comment(pr.number, tip);
      } else if (d.notice === "reply" || (d.notice === "budget" && byComment)) await gh.comment(pr.number, text);
      else if (d.notice !== "none" && checkName) {
        // The Approvals check is the merge gate, and GitHub accepts "neutral" as passed. A draft keeps its head commit when it is made ready, so it blocks too.
        const row = agent === "approvals" && d.notice === "opt_out"
          ? OPT_OUT_CHECK
          : d.notice === "draft"
            ? { title: "Draft: not evaluated yet", summary: text, conclusion: "action_required" as const }
            : { title: "Skipped for budget", summary: text, conclusion: agent === "approvals" ? "action_required" as const : "neutral" as const };
        // The Approvals check holds the push record, and only the run group writes it. So collect and publish write this notice; the agent asks no model.
        if (agent === "approvals") notice = { title: row.title, summary: row.summary };
        else await gh.checkRun(pr.headSha, { name: checkName, ...row, text: "" });
      }
      if (!notice) return skip(d.reason);
      console.log(`${agent} writes only a notice: ${d.reason}`);
      decision = { group: `agent-${agent}-pr-${pr.number}`, cancel: false };
    } else if (!handler) {
      await gh.comment(pr.number, `\`@pr-agents ${command!.name}\` is not available yet.`);
      return skip("the command has no handler yet");
    } else decision = d;
  }
  // Both paths returned already when there is no handler.
  const run = handler!;

  const runId = randomUUID();
  const traceId = await createTraceId(runId);
  const isInfo = trigger === "suggest" || command?.name === "ping";
  const context: RunContext = {
    schema: 1, runId, agent, trigger, command, commentText: event.commentText,
    commentId: byComment ? payload.comment.node_id : null, repo: input.repo,
    pr: contextPr(pr),
    actor: { login: actor, permission: actorPermission },
    config: config!, agentVersion: input.agentVersion, traceId,
    state: isInfo || run.collect ? null : prState !== undefined ? prState : await gh.readState(agent, pr.number),
    ...(push ? { push } : {}),
    ...(notice ? { notice } : {}),
    ...(event.attempt ? { attempt: event.attempt } : {}),
  };
  writeArtifact(input.contextDir, "context", context);
  if (byComment) await gh.react(payload.comment.id);
  // A handler that plans gets its row from collect, after the budget check.
  if (!run.plans) await store.startRun(runStart(context, run.stage));
  // Last, so a failed step above leaves no check that never ends. A required check then blocks the merge until publish completes it.
  if (agent === "reviewer" && CHECK_KEYS.includes(handlerKey(context))) {
    await gh.checkRun(pr.headSha, { name: AGENTS.reviewer.checkName!, conclusion: "in_progress", title: "Review in progress", summary: "The Reviewer is reviewing this commit.", text: "" });
  }
  return {
    run: "true", collect: String(run.collect !== undefined), run_id: runId, concurrency_group: decision.group, cancel: String(decision.cancel),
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
    gh: openGitHub(env.GITHUB_APP_TOKEN!, repo, Number(env.APP_ID), undefined, env.SECOND_TOKEN),
    store: openStore(env.SUPABASE_URL ?? "", env.SUPABASE_SERVICE_KEY ?? ""),
  }).catch((e: Error) => {
    appendFileSync(env.GITHUB_STEP_SUMMARY!, `**${env.AGENT} did not start.** ${e.message}\n`);
    throw e;
  });
  appendFileSync(env.GITHUB_OUTPUT!, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(""));
}
