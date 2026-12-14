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
