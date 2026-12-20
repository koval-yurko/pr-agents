import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { SignalRow } from "../src/steward.ts";
import { sampleContext, sampleAttempt, sampleWatch } from "./samples.ts";
import { type DecisionRow, type FailedCaseRow, type FeedbackRow, type FindingRow, openStore, type OutcomeRow, type RunStart, runStart, supportCount } from "../src/store.ts";

async function fakeSupabase(t: TestContext, handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => handler(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const json = (res: ServerResponse, status: number, value: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

test("markReverted sets reverted_at on the newest success row only", async (t) => {
  const seen: unknown[] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    seen.push([req.method, decodeURIComponent(req.url!), body]);
    if (req.method === "GET") return json(res, 200, [{ run_id: "r2" }]);
    res.writeHead(204).end();
  });
  assert.equal(await openStore(url, "key").markReverted("o/r", 7), true);
  assert.equal(seen.length, 2);
  const [read, write] = seen as [string, string, string][];
  assert.match(read[1], /approvals_decisions\?select=run_id,reverted_at&repo=eq\.o\/r&pr=eq\.7&conclusion=eq\.success&order=created_at\.desc&limit=1/);
  assert.equal(write[0], "PATCH");
  assert.match(write[1], /approvals_decisions\?run_id=eq\.r2/);
  assert.match(JSON.parse(write[2]).reverted_at, /^\d{4}-/);
});

test("markReverted gives false without a success row or without Supabase", async (t) => {
  t.mock.method(console, "warn", () => {});
  const methods: string[] = [];
  const none = await fakeSupabase(t, (req, _body, res) => (methods.push(req.method!), json(res, 200, [])));
  assert.equal(await openStore(none, "key").markReverted("o/r", 7), false);
  // The newest success row is marked already: nothing is patched, and the limit of 1 keeps the older rows out.
  const marked = await fakeSupabase(t, (req, _body, res) => (methods.push(req.method!), json(res, 200, [{ run_id: "r2", reverted_at: "2026-12-01T10:00:00Z" }])));
  assert.equal(await openStore(marked, "key").markReverted("o/r", 7), false);
  assert.deepEqual(methods, ["GET", "GET"]);
  const down = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "x" }));
  assert.equal(await openStore(down, "key").markReverted("o/r", 7), false);
});

const run: RunStart = {
  id: "0b6f3c9e-5f0e-4b51-9a55-6d1f5c0a1b2c", repo: "o/r", pr: 7, agent: "reviewer", trigger: "command", head_sha: "a",
  agent_version: "c", model: "claude-haiku-5-5", level: null, review_md_hash: null, cap_usd: 3, trace_id: "d",
};

test("monthCost returns the sum from the database function", async (t) => {
  const url = await fakeSupabase(t, (req, body, res) => {
    assert.equal(req.url, "/rest/v1/rpc/month_cost");
    assert.deepEqual(JSON.parse(body), { p_repo: "o/r" });
    json(res, 200, 12.5);
  });
  assert.equal(await openStore(url, "key").monthCost("o/r"), 12.5);
});

test("startRun inserts the row and finishRun updates that row", async (t) => {
  const seen: unknown[] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    const { finished_at, ...value } = JSON.parse(body);
    seen.push([req.method, req.url, value, typeof finished_at]);
    res.writeHead(req.method === "POST" ? 201 : 204).end();
  });
  const store = openStore(url, "key");
  assert.equal(await store.startRun(run), true);
  const end = { status: "done", cost_usd: 0.1, cost_estimated: false } as const;
  await store.finishRun(run.id, end);
  assert.deepEqual(seen, [
    ["POST", "/rest/v1/runs", run, "undefined"],
    ["PATCH", `/rest/v1/runs?id=eq.${run.id}`, end, "string"],
  ]);
});

test("a Supabase error gives null and never throws", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "down" }));
  const store = openStore(url, "key");
  assert.equal(await store.monthCost("o/r"), null);
  assert.equal(await store.startRun(run), false);
  await store.finishRun(run.id, { status: "done", cost_usd: 0, cost_estimated: false });
});

test("a Supabase that does not answer gives null after the time limit", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, () => {});
  assert.equal(await openStore(url, "key", 50).monthCost("o/r"), null);
});

test("a wrong answer, an empty or a broken URL gives null", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, (_req, _body, res) => json(res, 200, "many"));
  assert.equal(await openStore(url, "key").monthCost("o/r"), null);
  for (const bad of ["", "not a url", "http://127.0.0.1:1"]) assert.equal(await openStore(bad, "").monthCost("o/r"), null);
});

const finding: FindingRow = {
  repo: "o/r", pr: 7, finding_id: "a".repeat(12), run_id: run.id, severity: "nit", category: "logic", path: "a.js", line: 1,
  title: "T", body: "B", reasoning: null, inline: true,
};
const outcome: OutcomeRow = { repo: "o/r", pr: 7, finding_id: "a".repeat(12), run_id: run.id, outcome: "fixed", reason: "R", merged: true };
const feedback: FeedbackRow = {
  github_id: "IC_1", repo: "o/r", pr: 7, finding_id: null, kind: "command", value: null, body: "B", author: "ann", permission: "write", trusted: true,
};

test("findings keep existing rows, outcomes and feedback replace them", async (t) => {
  const seen: unknown[][] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    const to = new URL(req.url!, "http://x");
    const { judged_at, ...row } = JSON.parse(body)[0];
    seen.push([to.pathname, to.searchParams.get("on_conflict"), /resolution=([a-z-]+)/.exec(String(req.headers.prefer))?.[1], row, typeof judged_at]);
    res.writeHead(201).end();
  });
  const store = openStore(url, "key");
  assert.deepEqual([await store.saveFindings([finding]), await store.saveOutcomes([outcome]), await store.saveFeedback([feedback])], [true, true, true]);
  assert.deepEqual(seen, [
    ["/rest/v1/findings", "repo,pr,finding_id", "ignore-duplicates", finding, "undefined"],
    ["/rest/v1/finding_outcomes", "repo,pr,finding_id", "merge-duplicates", outcome, "string"],
    ["/rest/v1/feedback_events", "github_id", "merge-duplicates", feedback, "undefined"],
  ]);
});

test("characters that Postgres refuses do not lose the rows", async (t) => {
  let sent = "";
  const url = await fakeSupabase(t, (_req, body, res) => { sent = body; res.writeHead(201).end(); });
  assert.equal(await openStore(url, "key").saveFindings([{ ...finding, title: "a\0b", body: "c\ud83d" }]), true);
  assert.deepEqual([JSON.parse(sent)[0].title, JSON.parse(sent)[0].body], ["ab", "c\ufffd"]);
});

test("a save says false when Supabase is down, and makes no call without rows", async (t) => {
  t.mock.method(console, "warn", () => {});
  let calls = 0;
  const url = await fakeSupabase(t, (_req, _body, res) => { calls++; json(res, 500, { message: "down" }); });
  const store = openStore(url, "key");
  assert.deepEqual([await store.saveFindings([]), await store.saveOutcomes([]), await store.saveFeedback([])], [true, true, true]);
  assert.equal(calls, 0);
  assert.deepEqual([await store.saveFindings([finding]), await store.saveOutcomes([outcome]), await store.saveFeedback([feedback])], [false, false, false]);
  assert.equal(await store.prCost("o/r", 7, run.id), null);
});

test("prCost adds the finished Reviewer runs of the PR, without the given run", async (t) => {
  const url = await fakeSupabase(t, (req, _body, res) => {
    assert.deepEqual(Object.fromEntries(new URL(req.url!, "http://x").searchParams), {
      select: "cost_usd", repo: "eq.o/r", pr: "eq.7", agent: "eq.reviewer", id: `neq.${run.id}`, cost_usd: "not.is.null",
    });
    json(res, 200, [{ cost_usd: 0.5 }, { cost_usd: 1.25 }]);
  });
  assert.equal(await openStore(url, "key").prCost("o/r", 7, run.id), 1.75);
  const none = await fakeSupabase(t, (_req, _body, res) => json(res, 200, []));
  assert.equal(await openStore(none, "key").prCost("o/r", 7, run.id), 0);
});

const attempt = sampleAttempt();
const signal: SignalRow = { repo: "o/r", pr: 7, commit_sha: "c".repeat(40), kind: "reverted", at: "2026-12-15T10:05:00Z" };

test("watch tells a missing row from a missing answer", async (t) => {
  t.mock.method(console, "warn", () => {});
  const row = sampleWatch();
  const url = await fakeSupabase(t, (_req, _body, res) => json(res, 200, [row]));
  assert.deepEqual(await openStore(url, "key").watch("o/r", 7), row);
  const none = await fakeSupabase(t, (_req, _body, res) => json(res, 200, []));
  assert.equal(await openStore(none, "key").watch("o/r", 7), "none");
  const down = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "down" }));
  assert.equal(await openStore(down, "key").watch("o/r", 7), null);
});

test("saveWatch sends only the given fields, and the attempts and signals use their keys", async (t) => {
  const seen: unknown[][] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    const to = new URL(req.url!, "http://x");
    seen.push([to.pathname, to.searchParams.get("on_conflict"), /resolution=([a-z-]+)/.exec(String(req.headers.prefer))?.[1], JSON.parse(body)]);
    res.writeHead(201).end();
  });
  const store = openStore(url, "key");
  assert.deepEqual([await store.saveWatch("o/r", 7, { status: "stopped" }), await store.saveAttempts([attempt]), await store.saveSignals([signal])], [true, true, true]);
  assert.deepEqual(seen, [
    ["/rest/v1/steward_watches", "repo,pr", "merge-duplicates", [{ repo: "o/r", pr: 7, status: "stopped" }]],
    ["/rest/v1/steward_attempts", "repo,pr,run_id,key", "merge-duplicates", [attempt]],
    ["/rest/v1/steward_signals", "repo,pr,commit_sha,kind", "ignore-duplicates", [signal]],
  ]);
});

test("saveWatch with the condition inserts a missing row and changes a row only where it is not stopped", async (t) => {
  const seen: unknown[][] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    const to = new URL(req.url!, "http://x");
    seen.push([req.method, to.pathname, to.search, /resolution=([a-z-]+)/.exec(String(req.headers.prefer))?.[1], JSON.parse(body)]);
    res.writeHead(req.method === "POST" ? 201 : 204).end();
  });
  assert.equal(await openStore(url, "key").saveWatch("o/r", 7, { status: "closed" }, true), true);
  assert.deepEqual(seen, [
    ["POST", "/rest/v1/steward_watches", "?on_conflict=repo%2Cpr&columns=%22repo%22%2C%22pr%22%2C%22status%22", "ignore-duplicates", [{ repo: "o/r", pr: 7, status: "closed" }]],
    ["PATCH", "/rest/v1/steward_watches", "?repo=eq.o%2Fr&pr=eq.7&status=neq.stopped", undefined, { status: "closed" }],
  ]);
});

test("a failed conditional save gives false and never throws", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "down" }));
  assert.equal(await openStore(url, "key").saveWatch("o/r", 7, { status: "closed" }, true), false);
});

test("history reads the newest 1000 rows of both tables, and returns them oldest first", async (t) => {
  const old = { ...attempt, run_id: "old" };
  const urls: string[] = [];
  const url = await fakeSupabase(t, (req, _body, res) => {
    urls.push(req.url!);
    json(res, 200, req.url!.includes("steward_attempts") ? [attempt, old] : [signal]);
  });
  assert.deepEqual(await openStore(url, "key").history("o/r", 7), { attempts: [old, attempt], signals: [signal] });
  for (const [table, column] of [["steward_attempts", "created_at"], ["steward_signals", "at"]])
    assert.ok(urls.some((u) => u.includes(`/${table}?`) && u.includes(`order=${column}.desc`) && u.includes("limit=1000")), table);
});

test("each Steward store call gives null or false when Supabase fails", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "down" }));
  const store = openStore(url, "key");
  assert.deepEqual(
    [await store.watch("o/r", 7), await store.saveWatch("o/r", 7, {}), await store.history("o/r", 7), await store.saveAttempts([attempt]), await store.saveSignals([signal])],
    [null, false, null, false, false]);
});

test("saveDecision writes 1 row for each run", async (t) => {
  const seen: unknown[] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    const to = new URL(req.url!, "http://x");
    seen.push([to.pathname, to.searchParams.get("on_conflict"), /resolution=([a-z-]+)/.exec(String(req.headers.prefer))?.[1], JSON.parse(body)]);
    res.writeHead(201).end();
  });
  const row: DecisionRow = {
    run_id: run.id, repo: "o/r", pr: 7, head_sha: "a", mode: "enforce", conclusion: "success", title: "Approved: 1 of 1 seats filled",
    rules: ["Any change"], seats_asked: 1, seats_filled: 1, reviewer: "pass",
    classifiers: { "repo/x()#abc": { status: "ok", outputs: { docs: "yes" }, at: "2026-12-19T10:00:00Z" } },
  };
  assert.equal(await openStore(url, "key").saveDecision(row), true);
  assert.deepEqual(seen, [["/rest/v1/approvals_decisions", "run_id", "merge-duplicates", [row]]]);
});

const failed: FailedCaseRow = {
  repo: "o/r", pr: 7, source: "wrong_finding", key: "a".repeat(12), agent: "reviewer", finding_id: "a".repeat(12), base_sha: "b", head_sha: "h",
  title: "T", expected: { not_bug: true }, evidence: { reply: "R" }, review_trace_id: null, trace_id: "t".repeat(32), queue_item_id: null,
};

test("saveFailedCases sends on_conflict=repo,pr,source,key and ignores duplicates", async (t) => {
  const seen: unknown[] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    seen.push([req.method, req.url, String(req.headers.prefer), JSON.parse(body)]);
    res.writeHead(201).end();
  });
  const store = openStore(url, "key");
  assert.equal(await store.saveFailedCases([failed]), true);
  assert.equal(await store.saveFailedCases([]), true);
  assert.equal(seen.length, 1);
  const [method, path, prefer, rows] = seen[0] as [string, string, string, unknown];
  assert.equal(method, "POST");
  assert.match(path, /^\/rest\/v1\/failed_cases\?on_conflict=repo%2Cpr%2Csource%2Ckey(&|$)/);
  assert.match(prefer, /resolution=ignore-duplicates/);
  assert.deepEqual(rows, [failed]);
});

test("unqueuedCases reads the rows of the PR without a queue item", async (t) => {
  let sent = "";
  const url = await fakeSupabase(t, (req, _body, res) => { sent = decodeURIComponent(req.url!); json(res, 200, [failed]); });
  assert.deepEqual(await openStore(url, "key").unqueuedCases("o/r", 7), [failed]);
  assert.match(sent, /failed_cases\?.*queue_item_id=is\.null&repo=eq\.o\/r&pr=eq\.7/);
  t.mock.method(console, "warn", () => {});
  const down = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "x" }));
  assert.equal(await openStore(down, "key").unqueuedCases("o/r", 7), null);
});

test("markQueued sets the queue item of 1 trace", async (t) => {
  const seen: unknown[] = [];
  const url = await fakeSupabase(t, (req, body, res) => { seen.push([req.method, req.url, JSON.parse(body)]); res.writeHead(204).end(); });
  assert.equal(await openStore(url, "key").markQueued("tr", "q1"), true);
  assert.deepEqual(seen, [["PATCH", "/rest/v1/failed_cases?trace_id=eq.tr", { queue_item_id: "q1" }]]);
});

test("unjudgedPrs leaves out a PR with a done close run and a PR with a close run of the last 6 hours", async (t) => {
  const urls: string[] = [];
  const url = await fakeSupabase(t, (req, _body, res) => {
    const u = decodeURIComponent(req.url!);
    urls.push(u);
    if (u.includes("trigger=eq.pr_closed")) return json(res, 200, [{ pr: 2 }, { pr: 3 }]);
    json(res, 200, [{ pr: 1 }, { pr: 2 }, { pr: 3 }, { pr: 4 }, { pr: 4 }]);
  });
  assert.deepEqual(await openStore(url, "key").unjudgedPrs("o/r", new Date("2026-12-17T02:23:00Z")), [1, 4]);
  assert.match(urls[0]!, /runs\?select=pr&repo=eq\.o\/r&agent=eq\.reviewer&trigger=in\.\(pr_opened,pr_pushed,command,retry\)&started_at=gte\.2026-09-18T02:23:00\.000Z&order=started_at\.desc&limit=1000/);
  assert.match(urls[1]!, /trigger=eq\.pr_closed&pr=in\.\(1,2,3,4\)&or=\(status\.eq\.done,started_at\.gte\.2026-12-16T20:23:00\.000Z\)/);
});

test("unjudgedPrs gives null without Supabase", async (t) => {
  t.mock.method(console, "warn", () => {});
  const url = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "x" }));
  assert.equal(await openStore(url, "key").unjudgedPrs("o/r", new Date()), null);
});

test("unjudgedPrs makes no close read when no PR has a review run", async (t) => {
  const urls: string[] = [];
  const url = await fakeSupabase(t, (req, _body, res) => (urls.push(req.url!), json(res, 200, [])));
  assert.deepEqual(await openStore(url, "key").unjudgedPrs("o/r", new Date()), []);
  assert.equal(urls.length, 1);
});

test("a reviewer run writes its level and a steward run writes null", () => {
  const config = { ...sampleContext().config, reviewer: { ...sampleContext().config.reviewer, level: "deep" as const } };
  assert.equal(runStart(sampleContext({ agent: "reviewer", config }), "reviewer.find").level, "deep");
  assert.equal(runStart(sampleContext({ agent: "steward", config }), "steward").level, null);
});

test("candidateRules returns null when Supabase fails", async (t) => {
  t.mock.method(console, "warn", () => {});
  const down = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "x" }));
  assert.equal(await openStore(down, "key").candidateRules("o/r"), null);
});

test("matchRules updates only active rows of the repo", async (t) => {
  const seen: [string, string, string][] = [];
  const url = await fakeSupabase(t, (req, body, res) => {
    seen.push([req.method!, decodeURIComponent(req.url!), body]);
    if (req.method === "GET") return json(res, 200, [{ id: "abcdef12-0000-4000-8000-000000000001" }, { id: "99999999-0000-4000-8000-000000000002" }]);
    res.writeHead(204).end();
  });
  const store = openStore(url, "key");
  assert.equal(await store.matchRules("o/r", [], new Date()), true);
  assert.equal(seen.length, 0);
  assert.equal(await store.matchRules("o/r", ["abcdef12"], new Date("2026-12-19T10:00:00Z")), true);
  assert.match(seen[0]![1], /candidate_rules\?select=id&repo=eq\.o\/r&status=eq\.active/);
  assert.equal(seen[1]![0], "PATCH");
  assert.match(seen[1]![1], /candidate_rules\?id=in\.\(abcdef12-0000-4000-8000-000000000001\)/);
  assert.deepEqual(JSON.parse(seen[1]![2]), { last_matched_at: "2026-12-19T10:00:00.000Z" });
});

test("supportCount counts different PRs", () => {
  const s = (pr: number) => ({ failedCaseId: "f", pr, url: "u" });
  assert.equal(supportCount({ support: [s(4), s(4), s(7)] }), 2);
});

test("markDismissed sets dismissed_at only where it is null, and gives false without a row or without Supabase", async (t) => {
  t.mock.method(console, "warn", () => {});
  const seen: [string, string, string][] = [];
  const hit = await fakeSupabase(t, (req, body, res) => (seen.push([req.method!, decodeURIComponent(req.url!), body]), json(res, 200, [{ run_id: "r1" }])));
  assert.equal(await openStore(hit, "key").markDismissed("r1", "2026-12-20T10:00:00Z"), true);
  assert.equal(seen[0]![0], "PATCH");
  assert.match(seen[0]![1], /approvals_decisions\?run_id=eq\.r1&dismissed_at=is\.null/);
  assert.equal(JSON.parse(seen[0]![2]).dismissed_at, "2026-12-20T10:00:00Z");
  const none = await fakeSupabase(t, (_req, _body, res) => json(res, 200, []));
  assert.equal(await openStore(none, "key").markDismissed("r1", "x"), false);
  const down = await fakeSupabase(t, (_req, _body, res) => json(res, 500, { message: "x" }));
  assert.equal(await openStore(down, "key").markDismissed("r1", "x"), false);
  assert.equal(await openStore("", "").markDismissed("r1", "x"), false);
});
