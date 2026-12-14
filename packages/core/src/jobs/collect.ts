import { readArtifact, writeArtifact } from "../artifacts.ts";
import { type GitHub, openGitHub } from "../github.ts";
import { handlers as allHandlers, handlerKey, type Handler } from "../handlers.ts";

export interface CollectInput {
  contextDir: string;
  gh: GitHub;
  handlers?: Record<string, Handler>;
}

/** Trusted job: runs the handler `collect` and writes its output into `context.input`. */
export async function collect(input: CollectInput): Promise<void> {
  const { handlers = allHandlers } = input;
  const context = readArtifact(input.contextDir, "context");
  const handler = handlers[handlerKey(context)];
  if (!handler?.collect) throw new Error("there is no collect step for this run");
  writeArtifact(input.contextDir, "context", { ...context, input: await handler.collect(context, input.gh) });
}

if (import.meta.main) {
  const env = process.env as Record<string, string>;
  // No resolve token: collect only reads. The context goes into an artifact, so it holds no secret.
  const gh = openGitHub(env.GITHUB_APP_TOKEN!, env.GITHUB_REPOSITORY!, Number(env.APP_ID), undefined, undefined, env.APP_SLUG!);
  await collect({ contextDir: env.CONTEXT_DIR!, gh });
}
