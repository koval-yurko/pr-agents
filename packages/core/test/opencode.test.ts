import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionUsage } from "../src/artifacts.ts";
import { BudgetReached, CapReached, type Client, redact, runSessions, serverEnv, TimeReached } from "../src/opencode.ts";

interface Plan { costs: number[]; outcome?: "succeeded" | "failed"; text?: string; noAnswer?: boolean; getFailsAt?: number }

/** Each session.get moves a session 1 step through its costs. The last cost ends it. */
function fakeClient(plans: Record<string, Plan>) {
  const sessions = new Map<string, { plan: Plan; step: number; interrupted: boolean }>();
  const log = { created: [] as any[], interrupted: [] as string[] };
  const client: Client = {
    session: {
      async create(input: any) {
        log.created.push(input);
        sessions.set(input.title, { plan: plans[input.title]!, step: -1, interrupted: false });
        return { id: input.title };
      },
      async prompt() {},
      async interrupt({ sessionID }: any) {
        log.interrupted.push(sessionID);
        sessions.get(sessionID)!.interrupted = true;
      },
      async get({ sessionID }: any) {
        const s = sessions.get(sessionID)!;
        if (!s.interrupted) s.step = Math.min(s.step + 1, s.plan.costs.length - 1);
        if (s.step === s.plan.getFailsAt) throw new Error("the server does not answer");
        const ended = s.interrupted || s.step === s.plan.costs.length - 1;
        return {
          cost: s.plan.costs[Math.max(s.step, 0)]!,
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 2, write: 0 } },
          outcome: !ended ? undefined : s.interrupted ? "interrupted" : (s.plan.outcome ?? "succeeded"),
          time: { created: 1000, updated: 2000 },
        };
      },
    },
    message: {
      async list({ sessionID }: any) {
        if (sessions.get(sessionID)!.plan.noAnswer) return { data: [{ type: "user", text: "prompt" }] };
        return { data: [
          { type: "idle" },
          { type: "assistant", finish: "stop", content: [{ type: "reasoning", text: "hmm" }, { type: "text", text: sessions.get(sessionID)!.plan.text ?? "newest" }] },
          { type: "assistant", content: [{ type: "text", text: "older" }] },
          { type: "user", text: "prompt" },
        ] };
      },
    },
  } as unknown as Client;
  return { client, log };
}

const haiku = { model: "claude-haiku-5-5" };
const ask = (name: string) => ({ name, model: haiku, prompt: `do ${name}` });
const options = (over: object = {}) => ({ directory: "/pr", capUsd: 1, onUsage: () => {}, pollMs: 1, ...over });

test("ask returns the newest assistant text, and the usage has the cost of each session", async () => {
  const { client, log } = fakeClient({ a: { costs: [0.1, 0.2] }, b: { costs: [0.3] } });
  const run = await runSessions(client, options(), (oc) =>
    Promise.all([oc.ask({ ...ask("a"), model: { model: "claude-opus-5-5", effort: "high" } }), oc.ask(ask("b"))]));
  assert.deepEqual(run.value, ["newest", "newest"]);
  assert.equal(run.status, "done");
  assert.equal(run.usage.costUsd, 0.5);
  assert.equal(run.usage.estimated, false);
  assert.deepEqual(run.usage.sessions.map((s) => [s.name, s.costUsd, s.inputTokens, s.outputTokens, s.cacheReadTokens]), [
    ["a", 0.2, 10, 5, 2], ["b", 0.3, 10, 5, 2],
  ]);
  assert.deepEqual([run.usage.sessions[0]!.prompt, run.usage.sessions[0]!.output], ["do a", "newest"]);
  assert.deepEqual(log.created[0], {
    title: "a", location: { directory: "/pr" }, model: { providerID: "ocp", id: "claude-opus-5-5", variant: "high" },
  });
  assert.deepEqual(log.created[1].model, { providerID: "ocp", id: "claude-haiku-5-5" });
});

test("at the cap all open sessions stop and their cost counts", async () => {
  const slow = Array(1000).fill(0.6);
  const { client, log } = fakeClient({ a: { costs: slow }, b: { costs: slow } });
  const run = await runSessions(client, options(), (oc) => Promise.all([oc.ask(ask("a")), oc.ask(ask("b"))]));
  assert.equal(run.status, "cap_reached");
  assert.equal(run.value, null);
  assert.deepEqual(log.interrupted.sort(), ["a", "b"]);
  assert.equal(run.usage.costUsd, 1.2);
});

test("after the cap no session starts, also when the handler catches the error", async () => {
  const { client, log } = fakeClient({ a: { costs: [2] }, b: { costs: [1] } });
  const run = await runSessions(client, options(), async (oc) => {
    await oc.ask(ask("a"));
    try {
      await oc.ask(ask("b"));
    } catch (e) {
      assert.ok(e instanceof CapReached);
      return "partial";
    }
  });
  assert.deepEqual([run.status, run.value, log.created.length], ["cap_reached", "partial", 1]);
});

test("ask interrupts the session at its deadline and throws TimeReached", async () => {
  const { client, log } = fakeClient({ a: { costs: Array(1000).fill(0.01) }, b: { costs: [0.01] } });
  const run = await runSessions(client, options(), async (oc) => {
    await assert.rejects(oc.ask({ ...ask("a"), deadline: Date.now() + 30 }), TimeReached);
    // After the deadline no new session starts.
    await assert.rejects(oc.ask({ ...ask("b"), deadline: Date.now() - 1 }), TimeReached);
    return "kept";
  });
  assert.deepEqual([run.status, run.value, log.interrupted, log.created.length], ["done", "kept", ["a"], 1]);
});

test("ask interrupts the session at its budget and throws BudgetReached", async () => {
  const { client, log } = fakeClient({ a: { costs: [0.1, 0.3, ...Array(1000).fill(0.3)] } });
  const run = await runSessions(client, options(), (oc) =>
    assert.rejects(oc.ask({ ...ask("a"), budgetUsd: 0.25 }), BudgetReached));
  assert.deepEqual(log.interrupted, ["a"]);
  assert.equal(run.status, "done");
  assert.equal(run.usage.costUsd, 0.3);
});

test("a session that ends over its budget before a poll sees it throws BudgetReached", async () => {
  const { client } = fakeClient({ a: { costs: [0.0002] }, b: { costs: [0.0002] } });
  await runSessions(client, options(), async (oc) => {
    await assert.rejects(oc.ask({ ...ask("a"), budgetUsd: 0.0001 }), BudgetReached);
    assert.equal(typeof (await oc.ask({ ...ask("b"), budgetUsd: 0.25 })), "string");
  });
});

test("an error of the runner interrupts the open session before it leaves ask", async () => {
  const { client, log } = fakeClient({ a: { costs: Array(1000).fill(0.01), getFailsAt: 2 } });
  await runSessions(client, options(), async (oc) => {
    await assert.rejects(oc.ask(ask("a")), /the server does not answer/);
    assert.deepEqual(log.interrupted, ["a"]);
  });
});

test("a cap of 0 starts nothing", async () => {
  const { client, log } = fakeClient({ a: { costs: [1] } });
  const run = await runSessions(client, options({ capUsd: 0 }), (oc) => oc.ask(ask("a")));
  assert.deepEqual([run.status, log.created.length, run.usage.costUsd], ["cap_reached", 0, 0]);
});

test("a session without a price counts as the full cap", async () => {
  const { client } = fakeClient({ a: { costs: [0] } });
  const run = await runSessions(client, options(), (oc) => oc.ask(ask("a")));
  assert.deepEqual([run.usage.costUsd, run.usage.estimated], [1, true]);
});

test("a provider without usage counts as the full cap during the run, and stops it", async () => {
  const seen: [number, boolean][] = [];
  const { client, log } = fakeClient({ a: { costs: Array(1000).fill(0) } });
  const run = await runSessions(client, options({ onUsage: (u: { costUsd: number; estimated: boolean }) => seen.push([u.costUsd, u.estimated]) }), (oc) => oc.ask(ask("a")));
  assert.deepEqual(seen.at(-1), [1, true]);
  assert.deepEqual(log.interrupted, ["a"]);
  assert.equal(run.status, "cap_reached");
});

test("until the first model step ends, the cost on disk is marked as not exact", async () => {
  const seen: [number, boolean][] = [];
  const { client } = fakeClient({ a: { costs: [0, 0, 0.2], noAnswer: true } });
  const run = await runSessions(client, options({ onUsage: (u: { costUsd: number; estimated: boolean }) => seen.push([u.costUsd, u.estimated]) }), (oc) => oc.ask(ask("a")));
  assert.deepEqual(seen, [[0, true], [0.2, false]]);
  assert.equal(run.usage.estimated, false);
});

test("a session that failed before an answer costs nothing", async () => {
  const { client } = fakeClient({ a: { costs: [0], outcome: "failed", noAnswer: true } });
  const run = await runSessions(client, options(), (oc) => Promise.allSettled([oc.ask(ask("a"))]));
  assert.deepEqual([run.usage.costUsd, run.usage.estimated], [0, false]);
});

test("a failed session throws, and the others continue", async () => {
  const { client } = fakeClient({ a: { costs: [0.1], outcome: "failed" }, b: { costs: [0.1, 0.1, 0.1] } });
  const run = await runSessions(client, options(), (oc) => Promise.allSettled([oc.ask(ask("a")), oc.ask(ask("b"))]));
  assert.deepEqual(run.value?.map((r) => r.status), ["rejected", "fulfilled"]);
  assert.equal(run.usage.costUsd, 0.2);
});

test("other errors of the handler reach the caller", async () => {
  const { client } = fakeClient({});
  await assert.rejects(runSessions(client, options(), async () => { throw new Error("bug"); }), /bug/);
});

test("onUsage reports the cost while a session runs", async () => {
  const seen: number[] = [];
  const { client } = fakeClient({ a: { costs: [0.1, 0.2, 0.3] } });
  await runSessions(client, options({ onUsage: (u: { costUsd: number; sessions: SessionUsage[] }) => seen.push(u.costUsd) }), (oc) => oc.ask(ask("a")));
  assert.deepEqual(seen, [0, 0.1, 0.2, 0.3]);
});

test("redact removes the key, also in its JSON form", () => {
  assert.equal(redact("x sk-1 y sk-1", "sk-1"), "x *** y ***");
  assert.equal(redact('{"a":"k\\"1"}', 'k"1'), '{"a":"***"}');
  assert.equal(redact("abc", ""), "abc");
});

test("serverEnv keeps GitHub tokens out and adds extraEnv", () => {
  process.env.GH_TOKEN = "secret";
  const env = serverEnv({ modelApiKey: "k", password: "p", configFile: "/c.json", home: "/tmp/h",
    extraEnv: { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } });
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.HOME, "/tmp/h");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.deepEqual(Object.keys(serverEnv({ modelApiKey: "k", password: "p", configFile: "/c.json", home: "/h" })).sort(),
    ["HOME", "MODEL_API_KEY", "OPENCODE_CONFIG", "OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_PASSWORD", "PATH"]);
});

test("extraEnv cannot replace the fixed keys", () => {
  const env = serverEnv({ modelApiKey: "k", password: "p", configFile: "/c.json", home: "/h", extraEnv: { HOME: "/root", MODEL_API_KEY: "x" } });
  assert.equal(env.HOME, "/h");
  assert.equal(env.MODEL_API_KEY, "k");
});
