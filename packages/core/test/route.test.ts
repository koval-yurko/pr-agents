import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, decide, type DecideInput } from "../src/route.ts";
import type { AgentName } from "../src/types.ts";

const OWN = [1, 2, 3];
const ALL: AgentName[] = ["reviewer", "steward", "approvals"];
const human = { login: "ann", type: "User" };
const bot = { login: "x[bot]", type: "Bot" };
const pr = { number: 7 };
const triggers = (event: string, payload: unknown) =>
  ALL.map((agent) => classify(event, payload, agent, OWN)?.trigger ?? null);

const table: [string, string, object, (string | null)[]][] = [
  // name, event, payload, expected trigger for reviewer, steward, approvals
  ["opened", "pull_request", { action: "opened", pull_request: pr }, ["pr_opened", "pr_opened", "pr_opened"]],
  ["reopened", "pull_request", { action: "reopened", pull_request: pr }, ["pr_opened", "pr_opened", "pr_opened"]],
  ["ready", "pull_request", { action: "ready_for_review", pull_request: pr }, ["pr_opened", "pr_opened", "pr_opened"]],
  ["push by our bot", "pull_request", { action: "synchronize", pull_request: pr, sender: bot }, ["pr_pushed", null, "pr_pushed"]],
  ["edited", "pull_request", { action: "edited", pull_request: pr }, [null, null, "pr_edited"]],
  ["closed", "pull_request", { action: "closed", pull_request: pr }, ["pr_closed", "pr_closed", "pr_closed"]],
  ["labeled", "pull_request", { action: "labeled", pull_request: pr }, [null, null, null]],
  ["review", "pull_request_review", { action: "submitted", pull_request: pr, sender: human }, ["review", "review", "review"]],
  ["review dismissed", "pull_request_review", { action: "dismissed", pull_request: pr, sender: human }, ["review", null, "review"]],
  ["review by a bot", "pull_request_review", { action: "submitted", pull_request: pr, sender: bot }, [null, null, null]],
  ["review comment", "pull_request_review_comment", { action: "created", pull_request: pr, sender: human }, ["review_comment", null, null]],
  ["CI run", "workflow_run", { action: "completed", workflow_run: { name: "CI", head_sha: "s" } }, [null, "ci_completed", null]],
  ["our own workflow", "workflow_run", { action: "completed", workflow_run: { name: "PR Agents", head_sha: "s" } }, [null, null, null]],
  ["external check", "check_run", { action: "completed", check_run: { name: "Vercel", head_sha: "s", app: { id: 99 } } }, [null, "ci_completed", null]],
  ["our Reviewer check", "check_run", { action: "completed", check_run: { name: "PR Agents Review", head_sha: "s", app: { id: 1 } } }, [null, "reviewer_result", "reviewer_result"]],
  ["a fake Reviewer check", "check_run", { action: "completed", check_run: { name: "PR Agents Review", head_sha: "s", app: { id: 99 } } }, [null, "ci_completed", null]],
  ["our Approvals check", "check_run", { action: "completed", check_run: { name: "PR Agents Approvals", head_sha: "s", app: { id: 3 } } }, [null, null, null]],
  ["status failure", "status", { state: "failure", sha: "s" }, [null, "ci_completed", null]],
  ["status pending", "status", { state: "pending", sha: "s" }, [null, null, null]],
  ["unknown event", "push", {}, [null, null, null]],
];
for (const [name, event, payload, expected] of table) {
  test(`classifies: ${name}`, () => assert.deepEqual(triggers(event, payload), expected));
}

test("label events count only for the watching label and only from a person", () => {
  const label = (action: string, name: string, sender: object) => ({ action, pull_request: pr, label: { name }, sender });
  const steward = (p: object) => classify("pull_request", p, "steward", OWN);
  assert.equal(steward(label("labeled", "pr-agents-steward-watching", human))?.trigger, "label_added");
  assert.equal(steward(label("unlabeled", "pr-agents-steward-watching", human))?.trigger, "label_removed");
  assert.equal(steward(label("labeled", "bug", human)), null);
  assert.equal(steward(label("labeled", "pr-agents-steward-watching", bot)), null);
  assert.deepEqual(triggers("pull_request", label("labeled", "pr-agents-steward-watching", human)), [null, "label_added", null]);
});

test("a push by a bot does not wake the Steward, but it still wakes the Reviewer", () => {
  assert.deepEqual(triggers("pull_request", { action: "synchronize", pull_request: pr, sender: bot }), ["pr_pushed", null, "pr_pushed"]);
  assert.deepEqual(triggers("pull_request", { action: "synchronize", pull_request: pr, sender: human }), ["pr_pushed", "pr_pushed", "pr_pushed"]);
});

test("the dispatch event gives a conflict run for the PR of the payload, to the Steward only", () => {
  const p = { action: "pr-agents-steward", client_payload: { pr: 9, push: null }, sender: human };
  assert.deepEqual(triggers("repository_dispatch", p), [null, "conflict", null]);
  assert.equal(classify("repository_dispatch", p, "steward", OWN)?.pr, 9);
  assert.equal(classify("repository_dispatch", { ...p, action: "other" }, "steward", OWN), null);
  assert.equal(classify("repository_dispatch", { ...p, client_payload: { pr: "9" } }, "steward", OWN), null);
});

test("a CI event has the SHA and no PR number", () => {
  const c = classify("status", { state: "error", sha: "abc" }, "steward", OWN);
  assert.equal(c?.pr, null);
  assert.equal(c?.sha, "abc");
});

const comment = (body: string, user = human, issue: object = { number: 7, pull_request: {} }) => ({ action: "created", issue, comment: { id: 5, body, user } });
test("a command goes to its agent only", () => {
  assert.deepEqual(triggers("issue_comment", comment("@pr-agents ping steward")), [null, "command", null]);
  assert.equal(classify("issue_comment", comment("@pr-agents ping steward"), "steward", OWN)?.pr, 7);
});
test("an unknown command gives 1 suggestion, from Reviewer", () => {
  assert.deepEqual(triggers("issue_comment", comment("@pr-agents revew")), ["suggest", null, null]);
  assert.equal(classify("issue_comment", comment("@pr-agents revew"), "reviewer", OWN)?.commentText, "revew");
});
test("comments from bots, on issues and without the prefix are ignored", () => {
  assert.deepEqual(triggers("issue_comment", comment("@pr-agents ping", bot)), [null, null, null]);
  assert.deepEqual(triggers("issue_comment", comment("@pr-agents ping", human, { number: 7 })), [null, null, null]);
  assert.deepEqual(triggers("issue_comment", comment("nice work")), [null, null, null]);
});

const input = (over: Partial<DecideInput> = {}, prOver: object = {}): DecideInput => ({
  agent: "reviewer", trigger: "pr_pushed", command: null,
  pr: { number: 7, state: "open", isDraft: false, isFork: false, body: "", author: { login: "ann", isBot: false }, headSha: "s", ...prOver },
  actorPermission: "write", authorPermission: "write", monthCost: 0, monthlyCapUsd: 40, reviewerMode: "every_push", ...over,
});
const ping = { trigger: "command", command: { name: "ping", agent: "reviewer", arg: "" } } as const;
const review = { trigger: "command", command: { name: "review", agent: "reviewer", arg: "" } } as const;

test("an automatic run starts on a normal PR", () => {
  assert.deepEqual(decide(input()), { run: true, group: "agent-reviewer-pr-7", cancel: true });
  assert.deepEqual(decide(input({ agent: "steward" })), { run: true, group: "agent-steward-pr-7", cancel: false });
});
for (const [name, over, prOver] of [
  ["a draft", {}, { isDraft: true }],
  ["a fork", {}, { isFork: true }],
  ["a bot author", {}, { author: { login: "b", isBot: true } }],
  ["an author without write access", { authorPermission: "read" }, {}],
  ["a closed PR", {}, { state: "closed" }],
] as const) {
  test(`an automatic run skips ${name} without a notice`, () => {
    const d = decide(input(over, prOver));
    assert.equal(d.run, false);
    assert.equal(!d.run && d.notice, "none");
  });
}
test("the closed event runs on a closed PR", () => {
  assert.equal(decide(input({ trigger: "pr_closed" }, { state: "closed" })).run, true);
});
test("a command runs on a draft and on a fork", () => {
  assert.equal(decide(input(review, { isDraft: true, isFork: true, author: { login: "eve", isBot: false } })).run, true);
  assert.equal(decide(input({ ...review, authorPermission: "none" }, { isFork: true })).run, true);
});
const retry = { trigger: "retry" } as const;
test("a retry runs on a draft PR", () => {
  assert.equal(decide(input(retry, { isDraft: true })).run, true);
  assert.equal(decide(input({ ...retry, authorPermission: "none" }, { isFork: true, author: { login: "x", isBot: true } })).run, true);
});
test("a retry runs on a PR whose author has no write access", () => {
  assert.equal(decide(input({ ...retry, authorPermission: "none", reviewerMode: "manual" })).run, true);
});
test("a retry on a closed PR is skipped", () => {
  assert.equal(decide(input(retry, { state: "closed" })).run, false);
});
test("a retry with the budget used is skipped", () => {
  assert.equal(decide(input({ ...retry, monthCost: 40 })).run, false);
});
test("a command without write access is ignored in silence", () => {
  for (const actorPermission of ["read", "none"] as const) {
    const d = decide(input({ ...review, actorPermission }));
    assert.equal(!d.run && d.notice, "none");
  }
  assert.equal(decide(input({ ...review, actorPermission: "admin" })).run, true);
  assert.equal(decide(input({ trigger: "suggest", actorPermission: "read" })).run, false);
});
test("the opt-out markers stop only the named agents", () => {
  const off = (body: string) => ALL.map((agent) => !decide(input({ agent }, { body })).run);
  assert.deepEqual(off("<!-- pr-agents-disable: steward -->"), [false, true, false]);
  assert.deepEqual(off("text\n<!-- pr-agents-disable: reviewer|approvals -->"), [true, false, true]);
  assert.deepEqual(off("<!-- pr-agents-steward-disable -->"), [false, true, false]);
  assert.deepEqual(off("pr-agents-disable: steward"), [false, false, false]);
});
test("a command on an opted-out PR gets a reply", () => {
  const d = decide(input(review, { body: "<!-- pr-agents-disable: reviewer -->" }));
  assert.equal(!d.run && d.notice, "reply");
});
test("the monthly cap stops the run; a Supabase error does not", () => {
  const at = (monthCost: number | null, monthlyCapUsd = 40) => decide(input({ monthCost, monthlyCapUsd }));
  const d = at(40);
  assert.equal(!d.run && d.notice, "budget");
  assert.equal(at(39.99).run, true);
  assert.equal(at(null).run, true);
  assert.equal(at(null, 0).run, false);
});
test("ping and suggestions never cancel a review", () => {
  const expected = { run: true, group: "agent-reviewer-pr-7-info", cancel: false };
  assert.deepEqual(decide(input(ping)), expected);
  assert.deepEqual(decide(input({ trigger: "suggest" })), expected);
  assert.deepEqual(decide(input(review)), { run: true, group: "agent-reviewer-pr-7", cancel: true });
});

test("only a new review replaces a running review", () => {
  const group = (over: Partial<DecideInput>) => decide(input(over));
  const main = { run: true, group: "agent-reviewer-pr-7", cancel: true };
  const info = { run: true, group: "agent-reviewer-pr-7-info", cancel: false };
  const cmd = (name: "review always" | "review once" | "review stop" | "feedback") =>
    ({ trigger: "command", command: { name, agent: "reviewer", arg: "" } }) as const;
  for (const over of [{ trigger: "pr_opened" }, { trigger: "pr_pushed" }, { trigger: "pr_closed" }, cmd("review always"), cmd("review once")] as const) {
    assert.deepEqual(group(over), main, JSON.stringify(over));
  }
  for (const over of [{ trigger: "review" }, { trigger: "review_comment" }, cmd("review stop"), cmd("feedback")] as const) {
    assert.deepEqual(group(over), info, JSON.stringify(over));
  }
});

test("once ignores pushes, manual ignores pushes and opened PRs, and both still run commands and pr_closed", () => {
  const run = (reviewerMode: "once" | "manual", over: Partial<DecideInput>) => decide(input({ reviewerMode, ...over })).run;
  assert.deepEqual([run("once", { trigger: "pr_pushed" }), run("manual", { trigger: "pr_pushed" })], [false, false]);
  assert.deepEqual([run("once", { trigger: "pr_opened" }), run("manual", { trigger: "pr_opened" })], [true, false]);
  for (const mode of ["once", "manual"] as const) {
    assert.equal(run(mode, review), true);
    assert.equal(run(mode, { trigger: "pr_closed" }), true);
  }
  assert.equal(decide(input({ agent: "steward", reviewerMode: "manual" })).run, true);
});
test("a closed draft runs for pr_closed", () => {
  const closed = (over: object) => decide(input({ trigger: "pr_closed" }, { state: "closed", ...over })).run;
  assert.equal(closed({ isDraft: true }), true);
  assert.equal(closed({ isFork: true }), false);
  assert.equal(closed({ author: { login: "b", isBot: true } }), false);
});
test("a review command on a closed PR gets a reply, but ping still runs", () => {
  assert.deepEqual(decide(input(review, { state: "closed" })), { run: false, reason: "the PR is closed", notice: "reply" });
  assert.equal(decide(input(ping, { state: "closed" })).run, true);
});
test("a closed PR over the budget gives no notice", () => {
  const d = decide(input({ trigger: "pr_closed", monthCost: 40 }, { state: "closed" }));
  assert.equal(!d.run && d.notice, "none");
});

test("a Dependabot PR runs for Approvals and skips for the Reviewer and the Steward", () => {
  const over = { authorPermission: "none" } as const, dependabot = { author: { login: "dependabot[bot]", isBot: true } };
  assert.equal(decide(input({ ...over, agent: "approvals" }, dependabot)).run, true);
  for (const agent of ["reviewer", "steward"] as const) assert.equal(decide(input({ ...over, agent }, dependabot)).run, false);
});
test("a draft gives a notice for Approvals only", () => {
  const notice = (agent: AgentName) => { const d = decide(input({ agent }, { isDraft: true })); return !d.run && d.notice; };
  assert.deepEqual(ALL.map(notice), ["none", "none", "draft"]);
});
test("the marker gives an opt_out notice to an automatic Approvals run only", () => {
  const body = "<!-- pr-agents-disable: reviewer|steward|approvals -->";
  const notice = (agent: AgentName, over: object = {}) => { const d = decide(input({ agent, ...over }, { body })); return !d.run && d.notice; };
  assert.deepEqual(ALL.map((a) => notice(a)), ["none", "none", "opt_out"]);
  assert.equal(notice("reviewer", review), "reply");
});

const dispatch = (action: string, client_payload: object, agent: AgentName = "reviewer") =>
  classify("repository_dispatch", { action, client_payload, sender: human }, agent, OWN);

test("schedule and workflow_dispatch are the nightly trigger of the Reviewer only", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.deepEqual(triggers(event, {}), ["nightly", null, null]);
    assert.deepEqual(classify(event, {}, "reviewer", OWN), { trigger: "nightly", command: null, commentText: "", pr: null, sha: null });
  }
});

test("a judge dispatch is a close run of the Reviewer", () => {
  assert.equal(dispatch("pr-agents-judge", { pr: 9 })?.trigger, "pr_closed");
  assert.equal(dispatch("pr-agents-judge", { pr: 9 })?.pr, 9);
  assert.equal(dispatch("pr-agents-judge", { pr: 9 })?.attempt, undefined);
});

test("a retry dispatch is a retry with attempt 2", () => {
  const c = dispatch("pr-agents-retry", { pr: 9, trigger: "pr_pushed" });
  assert.equal(c?.trigger, "retry");
  assert.equal(c?.attempt, 2);
  assert.equal(c?.pr, 9);
});

test("a retry dispatch of a close run is a close run with attempt 2", () => {
  const c = dispatch("pr-agents-retry", { pr: 9, trigger: "pr_closed" });
  assert.equal(c?.trigger, "pr_closed");
  assert.equal(c?.attempt, 2);
});

test("a dispatch with a bad PR number is ignored", () => {
  for (const action of ["pr-agents-judge", "pr-agents-retry"]) {
    for (const body of [{ pr: "5" }, { pr: 0 }, { pr: -1 }, {}]) assert.equal(dispatch(action, body), null, `${action} ${JSON.stringify(body)}`);
  }
});

test("the Steward ignores the judge and retry dispatches", () => {
  assert.equal(dispatch("pr-agents-judge", { pr: 9 }, "steward"), null);
  assert.equal(dispatch("pr-agents-retry", { pr: 9 }, "steward"), null);
  assert.equal(dispatch("pr-agents-steward", { pr: 9 }, "reviewer"), null);
});

test("subscription stopped skips pushes in every mode; always runs them in once and manual", () => {
  const d = decide(input({ subscription: "stopped" }));
  assert.deepEqual(d, { run: false, reason: "reviews of each push are stopped", notice: "none" });
  for (const reviewerMode of ["once", "manual"] as const) {
    assert.equal(decide(input({ subscription: "always", reviewerMode })).run, true);
    assert.equal(decide(input({ subscription: "default", reviewerMode })).run, false);
  }
});

test("a retry runs in the mode manual, and a close run runs when stopped", () => {
  assert.deepEqual(decide(input({ trigger: "retry", reviewerMode: "manual" })), { run: true, group: "agent-reviewer-pr-7", cancel: true });
  assert.equal(decide(input({ trigger: "pr_closed", subscription: "stopped" }, { state: "closed" })).run, true);
});

test("the first open of a PR in the mode manual gets a tip", () => {
  const notice = (over: Partial<DecideInput>, prOver: object = {}) => {
    const d = decide(input({ trigger: "pr_opened", reviewerMode: "manual", ...over }, prOver));
    return d.run ? "run" : d.notice;
  };
  assert.equal(notice({ firstOpen: true }), "tip_manual");
  assert.equal(notice({ firstOpen: false }), "none");
  assert.equal(notice({ firstOpen: true, authorPermission: "read" }), "tip_no_write");
  assert.equal(notice({ firstOpen: true }, { isDraft: true }), "none");
  assert.equal(notice({ firstOpen: true }, { isFork: true }), "none");
  assert.equal(notice({ firstOpen: true, agent: "approvals" }), "run");
});

test("a retry is a main run that cancels", () => {
  assert.deepEqual(decide(input({ trigger: "retry" })), { run: true, group: "agent-reviewer-pr-7", cancel: true });
});
