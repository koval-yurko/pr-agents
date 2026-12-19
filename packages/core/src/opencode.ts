import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import type { AgentResult, SessionUsage } from "./artifacts.ts";
import { cleanCheckout } from "./checkout.ts";
import { type ModelChoice, OPENCODE_CONFIG } from "./config.ts";

export type Client = ReturnType<typeof OpenCode.make>;
export type Usage = AgentResult["usage"];
export interface PermissionRule { action: string; resource: string; effect: "allow" | "deny" }

export interface Runner {
  /**
   * Runs 1 session and returns its last answer. Safe to call in parallel. Throws CapReached at the cost cap.
   * `deadline` is in ms since 1970: then the session is interrupted and ask throws TimeReached.
   * `budgetUsd` limits the cost of this session: at it the session is interrupted and ask throws BudgetReached.
   */
  ask(input: { name: string; model: ModelChoice; prompt: string; permissions?: PermissionRule[]; deadline?: number; budgetUsd?: number }): Promise<string>;
  /** The cost of the run until now. */
  costUsd(): number;
}

export interface SessionOptions {
  /** The PR checkout. OpenCode cannot read outside it. */
  directory: string;
  capUsd: number;
  /** Called at the start of a session and on each cost change, so a cancelled job has the latest cost. */
  onUsage: (usage: Usage) => void;
  pollMs?: number;
}

export interface RunOutcome<T> {
  /** null: the cap stopped the handler. */
  value: T | null;
  status: "done" | "cap_reached";
  usage: Usage;
}

export class CapReached extends Error {
  constructor(capUsd: number) {
    super(`the run reached its cost cap of $${capUsd}`);
  }
}

export class TimeReached extends Error {
  constructor() {
    super("the session reached its deadline");
  }
}

export class BudgetReached extends Error {
  constructor(budgetUsd: number) {
    super(`the session reached its budget of $${budgetUsd}`);
  }
}

const OPENCODE_BIN = fileURLToPath(new URL("../../../node_modules/.bin/opencode", import.meta.url));

/** Only these variables: the server works on untrusted code. extraEnv comes first, so it cannot replace a fixed key. */
export function serverEnv(o: { modelApiKey: string; password: string; configFile: string; home: string; extraEnv?: Record<string, string> }): Record<string, string> {
  return {
    ...o.extraEnv,
    PATH: process.env.PATH ?? "",
    HOME: o.home,
    MODEL_API_KEY: o.modelApiKey,
    OPENCODE_PASSWORD: o.password,
    OPENCODE_CONFIG: o.configFile,
    // Without these, the PR can add plugins, permissions and instructions.
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
  };
}

/** Starts 1 OpenCode server for the run and stops it at the end. */
export async function withOpenCode<T>(
  options: SessionOptions & { modelApiKey: string; configFile?: string; extraEnv?: Record<string, string> },
  fn: (oc: Runner) => Promise<T>,
): Promise<RunOutcome<T>> {
  cleanCheckout(options.directory);
  const password = randomUUID();
  const server = spawn(OPENCODE_BIN, ["serve", "--hostname", "127.0.0.1", "--port", String(await freePort())], {
    env: serverEnv({
      modelApiKey: options.modelApiKey,
      password,
      configFile: options.configFile ?? fileURLToPath(OPENCODE_CONFIG),
      home: mkdtempSync(join(tmpdir(), "opencode-home-")),
      extraEnv: options.extraEnv,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>((resolve) => server.once("close", () => resolve()).once("error", () => resolve()));
  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      let log = "";
      const timer = setTimeout(() => reject(new Error(`OpenCode did not start in 60 s: ${log.slice(-500)}`)), 60_000);
      const read = (chunk: Buffer) => {
        log = (log + chunk).slice(-10_000);
        const url = /listening on (http:\S+)/.exec(log)?.[1];
        if (url) { clearTimeout(timer); resolve(url); }
      };
      server.stdout.on("data", read);
      server.stderr.on("data", read);
      void exited.then(() => { clearTimeout(timer); reject(new Error(`OpenCode stopped at the start: ${log.slice(-500)}`)); });
    });
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    return await runSessions(OpenCode.make({ baseUrl, headers: { authorization } }), options, fn);
  } finally {
    server.kill();
    await Promise.race([exited, sleep(5_000, undefined, { ref: false })]);
  }
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

/** Exported for the tests; use withOpenCode. */
export async function runSessions<T>(client: Client, options: SessionOptions, fn: (oc: Runner) => Promise<T>): Promise<RunOutcome<T>> {
  const { capUsd, directory, onUsage, pollMs = 1_000 } = options;
  const sessions: SessionUsage[] = [];
  const open = new Set<Promise<unknown>>();
  // Sessions that have no cost yet: the model works, but the amount is not known.
  const unpriced = new Set<string>();
  let noUsage = false;
  let reported = "";
  let capped = false;
  let stopped = false;

  const usage = (): Usage => {
    const sum = sessions.reduce((total, s) => total + s.costUsd, 0);
    return { costUsd: noUsage ? Math.max(capUsd, sum) : sum, estimated: noUsage || unpriced.size > 0, sessions };
  };
  const report = () => {
    const now = usage();
    const key = `${now.costUsd} ${now.estimated}`;
    if (key !== reported) onUsage(now);
    reported = key;
  };
  const reachCap = () => {
    capped = true;
    return new CapReached(capUsd);
  };

  const run: Runner["ask"] = async ({ name, model, prompt, permissions, deadline = Infinity, budgetUsd = Infinity }) => {
    if (usage().costUsd >= capUsd) throw reachCap();
    if (Date.now() >= deadline) throw new TimeReached();
    const { id: sessionID } = await client.session.create({
      title: name,
      location: { directory },
      model: { providerID: "ocp", id: model.model, ...(model.effort ? { variant: model.effort } : {}) },
      ...(permissions ? { permissions } : {}),
    });
    const entry: SessionUsage = {
      name, model: model.model, startedAt: Date.now(), endedAt: Date.now(),
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, prompt, output: "",
    };
    sessions.push(entry);
    unpriced.add(sessionID);
    report();
    let ended = false;
    try {
      await client.session.prompt({ sessionID, text: prompt });

      // shortcut: the cap is checked between model steps, so each open session can pass it by 1 step;
      // a hard stop needs a limit at the model provider.
      let interrupted: "cap" | "time" | "budget" | null = null;
      for (;;) {
        await sleep(pollMs);
        const info = await client.session.get({ sessionID });
        Object.assign(entry, {
          costUsd: info.cost, endedAt: info.time.updated,
          inputTokens: info.tokens.input, outputTokens: info.tokens.output, cacheReadTokens: info.tokens.cache.read,
        });
        if (info.cost > 0 || info.outcome) unpriced.delete(sessionID);
        // No usage from the provider or no price: the cap cannot work, so count the full cap.
        if (info.cost === 0 && (info.outcome === "succeeded" || (await hasFreeStep(client, sessionID)))) noUsage = true;
        if (info.outcome) {
          ended = true;
          entry.output = await lastAnswer(client, sessionID);
        }
        report();

        // a short session can end before a poll sees its cost: over the budget, the answer does not count
        if (info.outcome === "succeeded") { if (info.cost > budgetUsd) throw new BudgetReached(budgetUsd); return entry.output; }
        if (info.outcome) {
          if (interrupted === "time" && !stopped) throw new TimeReached();
          if (interrupted === "budget" && !stopped) throw new BudgetReached(budgetUsd);
          throw interrupted === "cap" && !stopped ? reachCap() : new Error(`the session "${name}" ended as ${info.outcome}`);
        }
        if (!interrupted && (stopped || usage().costUsd >= capUsd || Date.now() >= deadline || info.cost >= budgetUsd)) {
          interrupted = stopped || usage().costUsd >= capUsd ? "cap" : Date.now() >= deadline ? "time" : "budget";
          await client.session.interrupt({ sessionID });
        }
      }
    } catch (e) {
      // An error of the runner itself: the session must not change files after ask ends.
      if (!ended) await client.session.interrupt({ sessionID }).catch(() => {});
      throw e;
    }
  };
  const ask: Runner["ask"] = (input) => {
    const job = run(input);
    open.add(job);
    job.catch(() => {}).finally(() => open.delete(job));
    return job;
  };

  let value: T | null = null;
  try {
    value = await fn({ ask, costUsd: () => usage().costUsd });
  } catch (e) {
    if (!(e instanceof CapReached)) {
      stopped = true;
      throw e;
    }
  } finally {
    // Sessions that the handler left behind still cost money: wait for their end.
    await Promise.allSettled([...open]);
  }
  return { value, status: capped ? "cap_reached" : "done", usage: usage() };
}

/** True if the model ended a step, but the step has no cost. */
async function hasFreeStep(client: Client, sessionID: string): Promise<boolean> {
  const { data } = await client.message.list({ sessionID });
  return data.some((m) => m.type === "assistant" && m.finish !== undefined && m.finish !== "error" && !m.cost);
}

async function lastAnswer(client: Client, sessionID: string): Promise<string> {
  // message.list gives the newest message first.
  const { data } = await client.message.list({ sessionID });
  for (const message of data) {
    if (message.type !== "assistant") continue;
    const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (text.trim()) return text;
  }
  return "";
}

/** Removes the key from a text that leaves the job. The key is the only secret there. */
export function redact(text: string, secret: string): string {
  if (!secret) return text;
  return text.replaceAll(secret, "***").replaceAll(JSON.stringify(secret).slice(1, -1), "***");
}
