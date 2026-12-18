import assert from "node:assert/strict";
import { test } from "node:test";
import type { Permission, Trigger } from "../src/artifacts.ts";
import type { PrFacts } from "../src/route.ts";
import { decideSteward, type StewardEvent } from "../src/steward-route.ts";
import type { Watch } from "../src/steward.ts";

const pr: PrFacts = { number: 7, state: "open", isDraft: false, isFork: false, body: "", author: { login: "ann", isBot: false }, headSha: "h" };
const row = (over: Partial<Watch> = {}): Watch => ({ status: "watching", by_person: false, person_at: "t", person_sha: "a", fix_at: "t", comment_id: null, instruction: null, instruction_id: null, ...over });
const ev = (trigger: Trigger, over: Partial<StewardEvent> = {}): StewardEvent => ({ trigger, arg: null, isFix: false, isStop: false, pushSha: null, commentId: null, ...over });
const fix = ev("command", { isFix: true, arg: "" });
const stop = ev("command", { isStop: true });
function decide(event: StewardEvent, over: { pr?: Partial<PrFacts>; watch?: Watch | "none"; mode?: "auto" | "manual" | "off"; comments?: boolean; actor?: Permission; author?: Permission; drafts?: boolean } = {}) {
  return decideSteward({
    event, pr: { ...pr, ...over.pr }, watch: over.watch ?? "none", steward: { mode: over.mode ?? "auto", comments: over.comments ?? true, checks: true, findings: true, drafts: over.drafts ?? false, update: "only_on_conflicts", workflows: false },
    actorPermission: over.actor ?? "write", authorPermission: over.author ?? "write",
  });
}
const run = (change: string) => ({ act: "run", change, ...(change === "restart" ? { instruction: null } : {}) });
const skip = (reply: string | null = null) => ({ act: "skip", reply });
const gist = ({ reason: _, ...d }: any) => d;

test("what an event does to the watch", () => {
  const automatic: Trigger[] = ["pr_opened", "pr_pushed", "ci_completed", "reviewer_result", "review_comment", "conflict"];
  for (const t of automatic) {
    assert.deepEqual(decide(ev(t)), run("start"), `${t} without a row`);
    assert.deepEqual(decide(ev(t), { watch: row({ status: "closed" }) }), run("start"), `${t} on a closed row`);
    assert.deepEqual(decide(ev(t), { watch: row() }), run("none"), `${t} on a watching row`);
    assert.deepEqual(gist(decide(ev(t), { watch: row({ status: "stopped" }) })), skip(), `${t} on a stopped row`);
  }
  assert.deepEqual(decide(ev("pr_closed")), { act: "close" });
  assert.deepEqual(decide(stop, { watch: row() }), { act: "stop" });
  assert.deepEqual(decide(stop), { act: "stop" });
  assert.deepEqual(decide(fix, { watch: row({ status: "stopped" }) }), run("restart"));
  assert.deepEqual(decide(ev("label_added")), run("restart"));
  assert.deepEqual(decide(ev("label_removed"), { watch: row() }), { act: "stop" });
  assert.equal(decide(ev("label_removed")).act, "skip");
  assert.equal(decide(ev("label_removed"), { watch: row({ status: "stopped" }) }).act, "skip");
});

test("stopped stays stopped for a push, a reopened PR, a CI result and a conflict", () => {
  const watch = row({ status: "stopped" });
  for (const t of ["pr_pushed", "pr_opened", "ci_completed", "conflict"] as const) {
    assert.equal(decide(ev(t, { pushSha: "z" }), { watch }).act, "skip", t);
  }
  assert.equal(decide(ev("pr_closed"), { watch }).act, "close");
});

test("a person can start the Steward on a draft and on a PR of a bot, and later events then run", () => {
  for (const over of [{ isDraft: true }, { author: { login: "d[bot]", isBot: true } }]) {
    assert.equal(decide(ev("pr_opened"), { pr: over }).act, "skip");
    assert.deepEqual(decide(fix, { pr: over }), run("restart"));
    assert.deepEqual(decide(ev("ci_completed"), { pr: over, watch: row({ by_person: true }) }), run("none"));
    assert.equal(decide(ev("ci_completed"), { pr: over, watch: row() }).act, "skip");
  }
  assert.equal(decide(ev("pr_opened"), { author: "read" }).act, "skip");
  assert.deepEqual(decide(ev("ci_completed"), { author: "read", watch: row({ by_person: true }) }), run("none"));
});

test("steward.drafts makes a draft a normal PR, but not a bot PR or an author without write access", () => {
  const draft = { isDraft: true };
  assert.deepEqual(decide(ev("pr_opened"), { pr: draft, drafts: true }), run("start"));
  assert.equal(decide(ev("pr_opened"), { pr: draft, drafts: false }).act, "skip");
  assert.equal(decide(ev("pr_opened"), { pr: { ...draft, author: { login: "d[bot]", isBot: true } }, drafts: true }).act, "skip");
  assert.equal(decide(ev("pr_opened"), { pr: draft, author: "read", drafts: true }).act, "skip");
});

test("manual mode needs a watching row", () => {
  assert.equal(decide(ev("pr_opened"), { mode: "manual" }).act, "skip");
  assert.equal(decide(ev("ci_completed"), { mode: "manual", watch: row({ status: "closed" }) }).act, "skip");
  assert.deepEqual(decide(ev("ci_completed"), { mode: "manual", watch: row() }), run("none"));
  assert.deepEqual(decide(fix, { mode: "manual" }), run("restart"));
});

test("the same push counts 1 time", () => {
  const head = { pr: { headSha: "b" } };
  assert.deepEqual(decide(ev("pr_pushed", { pushSha: "a" }), { watch: row(), ...head }), run("none"));
  assert.deepEqual(decide(ev("pr_pushed", { pushSha: "b" }), { watch: row(), ...head }), run("person_push"));
  assert.deepEqual(decide(ev("conflict", { pushSha: "b" }), { watch: row(), ...head }), run("person_push"));
  assert.deepEqual(decide(ev("pr_pushed", { pushSha: "b" }), head), run("start"));
});

test("a late event of an older push does not count as a new push", () => {
  assert.deepEqual(decide(ev("pr_pushed", { pushSha: "old" }), { watch: row(), pr: { headSha: "newer" } }), run("none"));
});

test("fix with a text restarts with the instruction", () => {
  const withText = (arg: string) => ({ ...fix, arg, commentId: 55 });
  assert.deepEqual(decide(withText("rename lastItems to tail")), { act: "run", change: "restart", instruction: { id: 55, text: "rename lastItems to tail" } });
  assert.equal((decide(withText("x".repeat(1500))) as any).instruction.text.length, 1000);
  assert.equal((decide(fix) as any).instruction, null);
});

test("fix with a text from a person without write access starts nothing and gets no reply", () => {
  const d: any = decide({ ...fix, arg: "only lint", commentId: 5 }, { actor: "read" });
  assert.equal(d.act, "skip");
  assert.equal(d.reply, null);
});

test("fix with a text while the Steward is off gets the off reply", () => {
  assert.equal((decide({ ...fix, arg: "only lint", commentId: 5 }, { mode: "off" }) as any).reply, "The Steward is off in this repo.");
});

test("fix gets the reply that names the reason", () => {
  const reply = (over: Parameters<typeof decide>[1]) => (decide(fix, over) as any).reply;
  assert.equal(reply({ mode: "off" }), "The Steward is off in this repo.");
  assert.equal(reply({ pr: { state: "closed" } }), "The PR is closed, so the Steward did not start.");
  assert.equal(reply({ pr: { isFork: true } }), "The Steward cannot push to a fork.");
  assert.equal(reply({ pr: { body: "<!-- pr-agents-disable: steward -->" } }), "The PR description turns the Steward off.");
  assert.equal(decide(ev("ci_completed"), { mode: "off" }).act, "skip");
  assert.equal((decide(ev("ci_completed"), { mode: "off" }) as any).reply, null);
});

test("a stranger gets no reply and starts nothing", () => {
  for (const event of [fix, stop, ev("label_added")]) {
    assert.deepEqual(gist(decide(event, { actor: "read", mode: "off", watch: row() })), skip(), JSON.stringify(event));
  }
});

test("both opt-out markers stop a watch that runs", () => {
  for (const body of ["<!-- pr-agents-disable: steward -->", "<!-- pr-agents-steward-disable -->"]) {
    assert.equal(decide(ev("ci_completed"), { pr: { body }, watch: row() }).act, "skip", body);
  }
});

test("a closed PR, a fork and a mode off skip automatic events", () => {
  assert.equal(decide(ev("ci_completed"), { pr: { state: "closed" }, watch: row() }).act, "skip");
  assert.equal(decide(ev("ci_completed"), { pr: { isFork: true }, watch: row() }).act, "skip");
  assert.equal(decide(ev("ci_completed"), { mode: "off", watch: row() }).act, "skip");
});

test("a review wakes a watched PR and never starts a watch", () => {
  assert.deepEqual(decide(ev("review"), { watch: row() }), run("none"));
  assert.deepEqual(decide(ev("review"), { watch: row(), mode: "manual" }), run("none"));
  for (const watch of ["none", row({ status: "closed" })] as const) {
    assert.deepEqual(decide(ev("review"), { watch }), { act: "skip", reason: "the PR is not watched", reply: null });
  }
  assert.equal(decide(ev("review"), { watch: row({ status: "stopped" }) }).act, "skip");
  assert.deepEqual(decide(ev("review"), { watch: row(), comments: false }), { act: "skip", reason: "steward.comments is off", reply: null });
});
