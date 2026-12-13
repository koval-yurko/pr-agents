import { createClient } from "@supabase/supabase-js";
import type { Trigger } from "./artifacts.ts";
import type { AgentName } from "./types.ts";

export interface RunStart {
  id: string;
  repo: string;
  pr: number;
  agent: AgentName;
  trigger: Trigger;
  head_sha: string;
  agent_version: string;
  model: string;
  level: string | null;
  review_md_hash: string | null;
  cap_usd: number;
  trace_id: string;
}

export interface RunEnd {
  status: "done" | "cap_reached" | "failed" | "cancelled" | "invalid_result";
  cost_usd: number;
  /** true: the real cost is not known, so this is the full cap. */
  cost_estimated: boolean;
}

export interface Store {
  /** Cost of the repo in this UTC month. null: Supabase did not answer. */
  monthCost(repo: string): Promise<number | null>;
  startRun(run: RunStart): Promise<void>;
  finishRun(id: string, end: RunEnd): Promise<void>;
}

/** No method throws: without Supabase the agents still run, and the caps per run and per key stay. */
export function openStore(url: string, key: string, timeoutMs = 5_000): Store {
  const call = async <T>(what: string, fn: (db: ReturnType<typeof createClient<any>>) => PromiseLike<{ data: T; error: unknown }>): Promise<T | null> => {
    try {
      const db = createClient<any>(url, key, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) }) },
      });
      const { data, error } = await fn(db);
      if (error) throw new Error(JSON.stringify(error));
      return data;
    } catch (e) {
      console.warn(`::warning::Supabase ${what} failed: ${(e as Error).message.slice(0, 300).replaceAll("\n", " ")}`);
      return null;
    }
  };
  return {
    async monthCost(repo) {
      const cost = await call<unknown>("budget check", (db) => db.rpc("month_cost", { p_repo: repo }));
      return typeof cost === "number" ? cost : null;
    },
    async startRun(run) {
      await call("run start", (db) => db.from("runs").insert(run));
    },
    async finishRun(id, end) {
      await call("run end", (db) => db.from("runs").update({ ...end, finished_at: new Date().toISOString() }).eq("id", id));
    },
  };
}
