import type { z } from "zod";
import type { ModelChoice } from "../../core/src/config.ts";
import { CapReached, type Runner } from "../../core/src/opencode.ts";

/** No new session may start: the part of the cost cap for this step, or the time, is used. */
export class Stop extends Error {
  readonly reason: "cost" | "time";
  constructor(reason: "cost" | "time") {
    super(`no new session: the ${reason} limit is reached`);
    this.reason = reason;
  }
}

const AT_THE_SAME_TIME = 4;

export const isLimit = (e: unknown): boolean => e instanceof CapReached || e instanceof Stop;

/** Reads the JSON object at the end of the answer, also after a sentence or inside a code fence. */
function readJson(answer: string): unknown {
  const end = answer.lastIndexOf("}") + 1;
  for (let i = answer.indexOf("{"); i >= 0; i = answer.indexOf("{", i + 1)) {
    try { return JSON.parse(answer.slice(i, end)); } catch { /* a brace in the text before the JSON */ }
  }
  throw new Error("the answer has no JSON object");
}

/** Runs 1 session and checks its answer. A limit passes through. After another error the session runs 1 more time. */
export async function askJson<T>(oc: Runner, input: { name: string; model: ModelChoice; prompt: string }, schema: z.ZodType<T>): Promise<T> {
  for (let last = false; ; last = true) {
    try {
      return schema.parse(readJson(await oc.ask(input)));
    } catch (e) {
      if (last || isLimit(e)) throw e;
    }
  }
}

/**
 * Runs `work` for each item, 4 at the same time. Never throws. After a limit, no new work starts, but the open work still counts.
 * A result is undefined when a limit stopped the item or it never started.
 */
export async function askEach<T, R>(
  items: T[], work: (item: T) => Promise<R>,
): Promise<{ results: (R | "failed" | undefined)[]; stop: "cost" | "time" | null }> {
  const results: (R | "failed" | undefined)[] = items.map(() => undefined);
  let started = 0;
  let stop: "cost" | "time" | null = null;
  const worker = async () => {
    while (!stop && started < items.length) {
      const i = started++;
      try {
        results[i] = await work(items[i]!);
      } catch (e) {
        if (isLimit(e)) stop ??= e instanceof Stop ? e.reason : "cost";
        else results[i] = "failed";
      }
    }
  };
  await Promise.all(Array.from({ length: AT_THE_SAME_TIME }, worker));
  return { results, stop };
}
