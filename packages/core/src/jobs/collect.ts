import { appendFileSync } from "node:fs";
import { readArtifact, writeArtifact } from "../artifacts.ts";
import { type GitHub, openGitHub } from "../github.ts";
import { type CollectTools, handlers as allHandlers, handlerKey, type Handler } from "../handlers.ts";
import { openStore } from "../store.ts";

export interface CollectInput {
  contextDir: string;
  /** The output of prepare. */
  runId?: string;
  gh: GitHub;
  tools: CollectTools;
  handlers?: Record<string, Handler>;
}

/** Trusted job: runs the handler `collect` and writes its output into `context.input`. Returns the job outputs. */
export async function collect(input: CollectInput): Promise<{ run: "true" | "false"; head_sha: string; workflows: "true" | "false" }> {
  const { handlers = allHandlers } = input;
  const context = readArtifact(input.contextDir, "context");
  if (input.runId && context.runId !== input.runId) throw new Error("the context does not match the outputs of prepare");
  const handler = handlers[handlerKey(context)];
  if (!handler?.collect) throw new Error("there is no collect step for this run");
  const collected = await handler.collect(context, input.gh, input.tools);
  if (!collected) return { run: "false", head_sha: context.pr.headSha, workflows: "false" };
  const pr = collected.pr ?? context.pr;
  writeArtifact(input.contextDir, "context", { ...context, pr, input: collected.input });
  return { run: "true", head_sha: pr.headSha, workflows: context.agent === "steward" && context.config.steward.workflows ? "true" : "false" };
}

if (import.meta.main) {
  const env = process.env as Record<string, string>;
  // No second token: collect resolves no thread and pushes nothing. The context goes into an artifact, so it holds no secret.
  const as = (appId: number, slug: string) => openGitHub(env.GITHUB_APP_TOKEN!, env.GITHUB_REPOSITORY!, appId, undefined, undefined, slug);
  const outputs = await collect({
    contextDir: env.CONTEXT_DIR!, runId: env.RUN_ID, gh: as(Number(env.APP_ID), env.APP_SLUG!),
    tools: { store: openStore(env.SUPABASE_URL ?? "", env.SUPABASE_SERVICE_KEY ?? ""), ownAppIds: (env.OWN_APP_IDS ?? "").split(",").map(Number), as },
  });
  appendFileSync(env.GITHUB_OUTPUT!, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(""));
}
