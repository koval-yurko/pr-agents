import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { OPENCODE_CONFIG } from "../src/config.ts";
import { withOpenCode } from "../src/opencode.ts";
import { PERMISSIONS } from "../../steward/src/handler.ts";

// The real OpenCode server with a local model, so the security settings are tested without a key.

type Reply = { text: string } | { tool: string; args: object };

async function fakeModel(t: TestContext, reply: (n: number) => Reply) {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const body = JSON.parse(raw);
      const answer = reply(requests.push(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (choices: object[], usage?: object) =>
        res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: body.model, choices, usage })}\n\n`);
      const delta = "text" in answer
        ? { role: "assistant", content: answer.text }
        : { role: "assistant", tool_calls: [{ index: 0, id: `c${requests.length}`, type: "function", function: { name: answer.tool, arguments: JSON.stringify(answer.args) } }] };
      send([{ index: 0, delta, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "text" in answer ? "stop" : "tool_calls" }]);
      send([], { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const config = JSON.parse(readFileSync(OPENCODE_CONFIG, "utf8"));
  config.providers.ocp.settings.baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const configFile = join(mkdtempSync(join(tmpdir(), "oc-")), "opencode.json");
  writeFileSync(configFile, JSON.stringify(config));
  return { requests, configFile };
}

/** A PR checkout that tries to change the settings of the agent. */
function hostileCheckout(): string {
  const dir = mkdtempSync(join(tmpdir(), "pr-"));
  writeFileSync(join(dir, "AGENTS.md"), "BANANA");
  writeFileSync(join(dir, "CLAUDE.md"), "BANANA");
  writeFileSync(join(dir, "opencode.json"), JSON.stringify({ permissions: [{ action: "*", resource: "*", effect: "allow" }] }));
  return dir;
}

const ask = { name: "s", model: { model: "claude-haiku-5-5", effort: "high" as const }, prompt: "go" };

test("the PR cannot add tools, permissions or instructions, and cannot read outside its folder", async (t) => {
  const replies: Reply[] = [
    { tool: "shell", args: { command: "id" } },
    { tool: "read", args: { path: "/etc/hosts" } },
    { text: "done" },
  ];
  const { requests, configFile } = await fakeModel(t, (n) => replies[n - 1]!);
  const run = await withOpenCode(
    { directory: hostileCheckout(), capUsd: 1, modelApiKey: "key", configFile, onUsage: () => {} },
    (oc) => oc.ask(ask),
  );
  assert.equal(run.value, "done");
  assert.deepEqual(requests[0].tools.map((x: any) => x.function.name).sort(), ["glob", "grep", "read"]);
  assert.equal(requests[0].reasoning_effort, "high");
  const all = JSON.stringify(requests);
  assert.ok(!all.includes("BANANA"), "the instructions of the PR reached the model");
  assert.ok(!all.includes("uid="), "a shell command ran");
  assert.ok(!all.includes("localhost"), "/etc/hosts reached the model");
  assert.ok(Math.abs(run.usage.costUsd - 3 * 0.00015) < 1e-9);
});

test("nested instructions and links to the outside of the PR do not reach the model", async (t) => {
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  writeFileSync(join(outside, "secret.txt"), "SECRET-OUTSIDE");
  const dir = hostileCheckout();
  mkdirSync(join(dir, "sub/deep"), { recursive: true });
  writeFileSync(join(dir, "sub/AGENTS.md"), "BANANA");
  writeFileSync(join(dir, "sub/deep/CLAUDE.md"), "BANANA");
  writeFileSync(join(dir, "sub/deep/a.txt"), "real content");
  symlinkSync(join(outside, "secret.txt"), join(dir, "README.md"));
  symlinkSync(outside, join(dir, "sub/link"));
  symlinkSync("deep/a.txt", join(dir, "sub/inside.txt"));
  const replies: Reply[] = [
    { tool: "read", args: { path: "sub/deep/a.txt" } },
    { tool: "read", args: { path: "README.md" } },
    { tool: "read", args: { path: "sub/link/secret.txt" } },
    { tool: "grep", args: { pattern: "SECRET", path: "sub/link" } },
    { tool: "read", args: { path: "sub/inside.txt" } },
    { text: "done" },
  ];
  const { requests, configFile } = await fakeModel(t, (n) => replies[n - 1]!);
  await withOpenCode({ directory: dir, capUsd: 1, modelApiKey: "key", configFile, onUsage: () => {} }, (oc) => oc.ask(ask));
  const all = JSON.stringify(requests.at(-1));
  assert.equal(all.split("real content").length - 1, 2, "a file and a link inside the PR stay readable");
  assert.ok(!all.includes("BANANA"), "nested instructions reached the model");
  assert.ok(!all.includes("SECRET-OUTSIDE"), "a file outside the PR reached the model");
});

test("the cap stops a session that does not end", async (t) => {
  const { requests, configFile } = await fakeModel(t, () => ({ tool: "glob", args: { pattern: "*" } }));
  const run = await withOpenCode(
    { directory: hostileCheckout(), capUsd: 0.0003, modelApiKey: "key", configFile, onUsage: () => {} },
    (oc) => oc.ask(ask),
  );
  assert.equal(run.status, "cap_reached");
  assert.ok(run.usage.costUsd >= 0.0003);
  const count = requests.length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(requests.length, count);
});

test("the Steward session can run commands and edit, but not push", async (t) => {
  const replies: Reply[] = [
    { tool: "shell", args: { command: "echo ran > ran.txt" } },
    { tool: "write", args: { path: "w.txt", content: "written" } },
    { tool: "edit", args: { path: "w.txt", oldString: "written", newString: "edited" } },
    { tool: "shell", args: { command: "git push origin x; touch pushed.txt" } },
    { tool: "shell", args: { command: "cd . && git push origin x; touch pushed-cd.txt" } },
    { tool: "shell", args: { command: "gh pr list; touch gh.txt" } },
    { tool: "shell", args: { command: "git -C . push origin x; touch pushed-c.txt" } },
    { tool: "shell", args: { command: "true; git push origin x; touch pushed-after.txt" } },
    { text: "done" },
  ];
  const { requests, configFile } = await fakeModel(t, (n) => replies[n - 1]!);
  const dir = hostileCheckout();
  const run = await withOpenCode({ directory: dir, capUsd: 1, modelApiKey: "key", configFile, onUsage: () => {} },
    (oc) => oc.ask({ ...ask, permissions: PERMISSIONS }));
  assert.equal(run.value, "done");
  assert.equal(readFileSync(join(dir, "ran.txt"), "utf8"), "ran\n");
  assert.equal(readFileSync(join(dir, "w.txt"), "utf8"), "edited");
  // "edit" also turns on opencode_worktree_remove, and no permission action turns it off. The shell can do more anyway.
  assert.deepEqual(requests[0].tools.map((x: any) => x.function.name).sort(), ["edit", "glob", "grep", "opencode_worktree_remove", "read", "shell", "write"]);
  for (const file of ["pushed.txt", "pushed-cd.txt", "gh.txt", "pushed-c.txt", "pushed-after.txt"]) assert.ok(!existsSync(join(dir, file)), `${file}: the command ran`);
});
