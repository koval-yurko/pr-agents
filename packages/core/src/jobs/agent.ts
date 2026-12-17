import { type AgentResult, readArtifact, writeArtifact } from "../artifacts.ts";
import { handlers as allHandlers, handlerKey, type Handler } from "../handlers.ts";
import { redact, withOpenCode as realWithOpenCode, type Usage } from "../opencode.ts";

/** Below the 40 minutes of the job, with time for its other steps, so the last cost can still leave as an artifact. */
const TIME_LIMIT_MS = 25 * 60_000;
const MAX_TRACE_TEXT = 20_000;

export interface AgentInput {
  contextDir: string;
  resultDir: string;
  prDir: string;
  modelApiKey: string;
  handlers?: Record<string, Handler>;
  withOpenCode?: typeof realWithOpenCode;
  /** Test only: the repo variable PR_AGENTS_TEST_FAIL. Its agent fails the first attempt, so a live test can prove the retry. */
  testFail?: string;
}

/** Untrusted job: the only secret here is the model key. */
export async function runAgent(input: AgentInput): Promise<void> {
  const { handlers = allHandlers, withOpenCode = realWithOpenCode } = input;
  const context = readArtifact(input.contextDir, "context");
  const save = (result: Omit<AgentResult, "schema">) => {
    // Redact before the cut: a key at the cut point would stay in part.
    const cut = (text: string) => redact(text, input.modelApiKey).slice(0, MAX_TRACE_TEXT);
    const sessions = result.usage.sessions.map((s) => ({ ...s, prompt: cut(s.prompt), output: cut(s.output) }));
    const value = { schema: 1, ...result, usage: { ...result.usage, sessions } };
    writeArtifact(input.resultDir, "result", JSON.parse(redact(JSON.stringify(value), input.modelApiKey)));
  };
  // A failed result is on disk from the start, so a killed job still reports its cost.
  const saveFailed = (usage: Usage) => save({ status: "failed", actions: [], usage });
  saveFailed({ costUsd: 0, estimated: false, sessions: [] });
  if (input.testFail && input.testFail === context.agent && !context.attempt) {
    throw new Error(`test fault: PR_AGENTS_TEST_FAIL=${input.testFail} fails the first attempt`);
  }

  const handler = handlers[handlerKey(context)];
  if (!handler) throw new Error("there is no handler for this run");
  const capUsd = context.config.capsUsd[context.agent];
  const { value, status, usage } = await withOpenCode(
    { directory: input.prDir, capUsd, modelApiKey: input.modelApiKey, onUsage: saveFailed },
    (oc) => handler.run(context, oc, input.prDir, input.resultDir),
  );
  save({
    status,
    actions: value?.actions ?? [{ type: "comment", body: `The run stopped at its cost cap of $${capUsd} and has no result.` }],
    ...(value?.state === undefined ? {} : { state: value.state }),
    ...(value?.review === undefined ? {} : { review: value.review }),
    ...(value?.steward === undefined ? {} : { steward: value.steward }),
    ...(value?.approvals === undefined ? {} : { approvals: value.approvals }),
    usage,
  });
}

if (import.meta.main) {
  const env = process.env as Record<string, string>;
  setTimeout(() => {
    console.error("The run reached its time limit.");
    process.exit(1);
  }, TIME_LIMIT_MS).unref();
  await runAgent({ contextDir: env.CONTEXT_DIR!, resultDir: env.RESULT_DIR!, prDir: env.PR_DIR!, modelApiKey: env.MODEL_API_KEY!, testFail: env.PR_AGENTS_TEST_FAIL });
  process.exit(0);
}
