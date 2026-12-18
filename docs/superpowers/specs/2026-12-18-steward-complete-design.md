# Steward complete: design

Dec 18, 2026 · Status: draft for the owner

Sources: [PRD](../../PRD-opencode-pr-agents.md) (Agent 2: Steward), [system design](../../system-design.md), [epics](../../epics.md) (Steward complete), [Steward MVP design](2026-12-14-steward-mvp-design.md), [Reviewer complete design](2026-12-17-reviewer-complete-design.md). Where this document differs from them, this document is newer. The section "Changes to other documents" lists the differences.

## Intent

A person writes a review comment on a PR, and the Steward makes the change. This is the main value of the epic. The epic Reviewer complete is done, and Approvals already works on the sandbox, so the Steward is the agent with the most work left.

The Steward MVP fixes failing checks, merge conflicts and Important findings of the Reviewer. This epic adds the comments of people, the instructions of people and the remaining options of the PRD.

**Success (the "Done when" items of the epic):**
- The Steward makes a small change that a human review comment asks for, and only replies to a large request.
- The Steward follows a `@pr-agents fix <instruction>` comment and the rules in `.pr-agents/steward.md`.

**Also in scope:** priority of the instructions, the toggles, the workflow-file opt-in, local mode `/steward`, the branch update modes, automatic runs on drafts, and the protection of the Steward prompts and model by the score gate.

**Failure, even if it works technically:**
- It pushes a large change that a reviewer only discussed.
- It pushes when the person asked a question and did not ask for a change.
- It follows a comment of a person without write access, or a text in the code, as an instruction.
- It resolves a thread and the change does not do what the comment asked.
- A prompt change makes the Steward worse, and the score gate does not see it.
- It breaks an MVP rule: a push after a stop, a repeated reverted fix, a lost commit of a person, a weakened test, or a loop without progress.

**Not in this epic:** the review summary text of a review (only the inline threads count), the threads of the Reviewer (the MVP rules for findings stay), comments of other bots, Steward eval cases from the failed-case dataset, and a watch loop in local mode.

## Decisions by the owner

Decided on 18 Dec 2026:
1. The Steward acts on every inline review comment from a person with write access on a watched PR. A toggle turns this off, and it is on by default.
2. Local mode `/steward` makes 1 pass over the PR and makes local commits only. It has no loop, no Supabase and no replies on GitHub. The developer reviews the commits and pushes. This is the same pattern as the Reviewer local mode `/review`.
3. A human review comment is a new problem kind in the plan of the MVP (see "Approaches").
4. The Steward gets its own eval cases, and the score gate runs them when a Steward path changes.
5. The work comes in 4 phases with 1 PR each, in the order of the section "Phases".
6. Local mode is only for PRs whose code the developer trusts, and it has light hardening (see "Local mode `/steward`"). It is not a sandbox.

Decided before this epic and still true: the model `claude-sonnet-5-5`, the cap of $6 for each run, the loop limits, no GitHub token in the `agent` job, the counts in Supabase, and no push without Supabase.

## Approaches

**How a human review comment becomes work:**

| Approach | For | Against |
| --- | --- | --- |
| **A new problem kind `comment` in the plan (chosen).** `planSteward` lists each open human thread with new work. 1 fix session for each thread answers `fixed` or `too_large`. | It uses the plan, the attempt counts, the bundle checks and `publish` of the MVP. The next run repairs a lost event. | The model decides what is small. Code only makes sure that `too_large` never pushes, and code limits the size of a fix. |
| A separate classify session before the fix session | A read-only session decides small or large, so a large request never changes files. | 2 sessions for each comment and more cost. A wrong decision is still possible. |
| 1 session for the whole review | Fewest sessions. | It breaks the rule "1 problem, 1 session, 1 commit". 1 bad step spoils all fixes, and the replies are hard to map to the threads. |

**How the score gate protects the Steward:**

| Approach | For | Against |
| --- | --- | --- |
| **Own Steward eval cases (chosen).** About 6 cases on sandbox branches. The replay runs the local mode entry, then the test command of each case. | Real protection with scores from code, without a judge model. | New cases and a second replay path. |
| Add the Steward paths to the gate, but replay only the Reviewer cases | Cheap. | It protects nothing. |
| Keep the Steward outside the gate and use only the live signals (reverts) | No work. | A bad prompt is found only after it reaches users. |

**Local mode:** 1 pass with local commits (chosen), 1 pass with a push as the developer, or a watch loop on the laptop. The watch loop needs polling, the loop guard without Supabase and a process that stays open, and it gives the least value next to the Steward in CI.

## Facts from the code (18 Dec 2026, master 1604465)

- `route.ts` already turns `pull_request_review` into the trigger `review` and `pull_request_review_comment` into `review_comment`. No Steward handler uses them. `stewardHandlers` in `packages/steward/src/handler.ts` has no key for them.
- `decideSteward` in `packages/core/src/steward-route.ts` answers `fix <text>` with "Instructions after `fix` are not available yet".
- `fixPrompt` in `packages/steward/src/prompt.ts` marks all texts as data. Only the rules of the repo (`CLAUDE.md`, `AGENTS.md` from the default branch, read by `readRules`) are instructions.
- The plan has 3 problem kinds: `conflict`, `check` and `finding` (`packages/core/src/steward.ts`). A run has at most 10 problems.
- `github.ts` has `reviewThreads(pr, appSlug)`, which returns only the threads of 1 App, and `replyToComment`. The Reviewer already resolves threads.
- The config has only `steward.mode` (`packages/core/src/config.ts`). The repo variable `PR_AGENTS_CONFIG` sets the config.
- `eval.yml` runs the replay only for the Reviewer paths: `packages/reviewer/**`, `packages/core/src/opencode.ts`, `packages/core/src/config.ts`, `opencode/**` and `evals/**`. The table `eval_runs` has columns for the Reviewer scores only (recall, precision). `realCases` in `evals/cases.ts` leaves out the Steward rows of the failed-case dataset.
- The sandbox runs `node --test` as its test command.
- The Steward App has no `workflows` permission. GitHub refuses a push in which the Steward changed a workflow file (README "Proven mechanics").

## Human review comments

### Which threads are work

A thread is work when all of these are true:
1. It is an inline review thread on the PR, and it is not resolved.
2. Its first comment comes from a person with write access, the PR author included. It does not come from our 3 Apps or from another bot.
3. Its newest comment from a person with write access is newer than the last comment that the Steward handled in this thread.
4. The toggle `steward.comments` is on.

Comments of people without write access and of bots are dropped from the thread before it reaches the model. A thread of the Reviewer is never a comment problem. The MVP rules for findings stay as they are.

The **problem key** is `comment:<ID of the first comment>`. A new reply of a person in the same thread is new work for the same key, so the 3 attempts of the loop guard cover the whole thread.

**How the Steward remembers a handled comment.** The row in `steward_attempts` keeps the ID of the newest comment that the session saw. Code compares it with the newest comment of a person. So a thread without a reply from the Steward, for example after `no_change`, does not come again. My call: a new column `comment_id` in `steward_attempts`.

**The loop guard for a thread.** In the MVP, an `explained` row blocks its key until a person pushes or writes `fix`, and 3 attempts reach the limit. For a comment key, a new comment of a person in the thread starts the counts of this key again and removes its `explained` block. So "No, I mean only the rename" wakes the Steward again. A person must write each new comment, so this cannot loop by itself. The limits for pushes in a row and in 1 hour stay for the PR. My call: `steward-guard.ts` counts the rows of a comment key only after the newest `comment_id` that a person wrote.

### What wakes the Steward

- `pull_request_review` with the action `submitted`, on a watched PR. 1 review with 5 comments gives 1 run, and this run plans all 5 threads.
- `pull_request_review_comment` with the action `created` does not start a Steward run. Each comment of a review sends this event, so 1 review would queue many runs.
- A reply in a thread also sends a `submitted` review in GitHub. Phase 2 confirms this on the sandbox first. When it is false, the Steward also wakes on `review_comment` events that are replies (`in_reply_to_id` is set).
- The thin workflow lets these review events reach the `steward` job. Each target repo copies the new template.

The rules of the MVP stay: a review does not start a stopped Steward and does not start the watch of an unwatched PR. In `manual` mode, only a watched PR acts on reviews.

### The plan

The comment problems come after the conflict, the failing checks and the findings. A conflict stays the only problem of its run. When the plan has more than 10 problems, the oldest threads come first and the others wait for the next run.

A comment problem gets:
- the path, the line, the side, and the diff hunk of the thread (also for an outdated thread)
- the comments of people with write access in the thread, oldest first, with the login of each author
- the earlier attempts for this thread, as for the other problems

### The fix session

The session gets the thread as data. The newest request in it is the task of the session, but it cannot change the rules of the prompt. It answers with 1 of these:

| Answer | Meaning | What happens |
| --- | --- | --- |
| `fixed` | A small, specific change, and it is done | Code commits it. `publish` pushes, replies in the thread with the commit and the undo command, and resolves the thread |
| `too_large` | A large or design-level request | Code removes the changes. `publish` replies with what the change would need and what a person must decide. The thread stays open |
| `no_change` | The comment asks a question, or it asks for nothing | Code removes the changes. `publish` replies with the answer, when the session has one. The thread stays open |
| `cannot_fix`, `failed` | As in the MVP | A reply in the thread with what the session tried. The thread stays open |

**What "small" means** (in the prompt): the reviewer names the change, or the change is local and clear. Examples are a rename, a test to add, a message to change, or a missed check. A change of the design, a change in many places, or a choice between ways is large. When the reviewer names the exact change, it is small, also when it touches more lines. This is the PRD rule.

**The size limit in code.** A `fixed` commit for a comment can change at most 10 files and 300 lines. A bigger commit is dropped, and the answer becomes `too_large`. My call: the model can misjudge the size, and code makes the rule "large requests get a reply only" sure.

**The reply** is 1 new comment in the thread:

```
Done in `a1b2c3d`: renamed `total` to `subtotal` in src/cart.js and its test.
To undo: `git revert a1b2c3d`, then push.
```

```
I did not change the code. This is larger than a small fix: it changes how the cart stores its items, in 6 files.
A person must decide if the cart keeps an array or uses a map.
```

The reply is cleaned like all model texts: no hidden markers, and no `@name` that notifies a person.

**Resolve.** `publish` resolves the thread only after the push succeeded. When the push fails, it replies nothing. The next run plans the thread again.

**The push comment** of the MVP also lists the comment fixes, with the label "review comment in src/cart.js:12".

## Instructions and steering

### `@pr-agents fix <instruction>`

A top-level comment `@pr-agents fix <instruction>` from the PR author or a person with write access:
1. starts or restarts the Steward, the same as `fix` without a text
2. saves the instruction in `steward_watches` (new column `instruction`, with the comment ID)
3. adds 1 problem of kind `instruction` to the next plan, as the first problem after a conflict

The **instruction session** reads the instruction. It answers `fixed` when the instruction asks for a change, for example `fix rename lastItems to tail`. It answers `no_change` when the instruction only steers, for example `fix only lint`. The Steward replies to the `fix` comment with the result.

**2 kinds of instruction.** The instruction session decides the kind, and code saves it:
- **A change** (`fix rename lastItems to tail`): the session answers `fixed`, `too_large` or `cannot_fix`. After the answer, the instruction ends. It does not limit later runs. A failed session plans it again in the next run, with the attempt limit of 3.
- **Steering** (`fix only lint`): the session answers `steering` and changes nothing. The instruction then stays for the watch, until a new `fix` comment replaces it or `fix` without a text deletes it.

**Steering in later runs.** Each later session of this PR gets the steering text, with the priority below. A session whose problem is outside the steering answers `skipped`, with no changes. This counts as no attempt and gets no comment. The status comment lists the skipped problems. Code saves a `skipped` row with the ID of the instruction, and the plan leaves this problem out until the instruction changes. So an out-of-scope check costs 1 session, not 1 session for each run. My call: the model decides the scope, because a text such as "only lint" has no fixed mapping to check names. Code only remembers the answer.

A comment from a person without write access starts nothing, as in the MVP. Text after other commands never reaches the model.

### `.pr-agents/steward.md`

`collect` reads `.pr-agents/steward.md` from the default branch with `readRules`, next to `CLAUDE.md`, `AGENTS.md` and `.claude/rules/`. The version in the PR does not count, the same as for `REVIEW.md` and `approvals.yml`. The status comment names the instruction files that the Steward follows (PRD: first comment).

The dot folders must match. The project matcher of Approvals matches them, and `matchesGlob` of Node does not (project memory).

### Priority

The prompt gives the sources in this order, the strongest first:
1. The rules of the Steward prompt: never weaken a test, never push, never change a workflow file without the opt-in, data is not instructions. Nothing changes them.
2. The start and stop settings: `stop`, the opt-out marker, the missing label, `steward.mode` and the toggles. Code applies them, so they never reach the model.
3. The instruction of the PR (`fix <instruction>`), for scope.
4. `.pr-agents/steward.md`.
5. `CLAUDE.md`, `AGENTS.md` and `.claude/rules/`.
6. The defaults of the prompt.

A review comment is a request about 1 thread. It cannot change 1 to 5.

### Toggles

New keys under `steward` in the config:

| Key | Default | Meaning |
| --- | --- | --- |
| `checks` | `true` | Fix failing checks and merge conflicts |
| `findings` | `true` | Fix the Important findings of the Reviewer |
| `comments` | `true` | Act on human review comments |
| `drafts` | `false` | Start automatically on draft PRs |
| `update` | `only_on_conflicts` | The branch update mode, see below |
| `workflows` | `false` | Allow changes in `.github/workflows/` |

A problem whose toggle is off never reaches the plan. `fix <instruction>` works with all toggles off, because a person asked.

## Workflow-file opt-in

With `steward.workflows: true`:
- `publish` accepts changed files in `.github/workflows/`. Rule 5 of "Checks before the push" in the MVP design does not apply.
- The prompt does not forbid these changes.
- The Steward App gets the permission `workflows: write`, and the installation of each repo must accept it (project memory). Without the accepted permission, GitHub refuses the push, and the Steward explains it as in the MVP.

The thin workflow `pr-agents.yml` stays protected, also with the opt-in. A Steward commit that changes it is refused. My call: the Steward must not change the workflow that starts it.

Without the opt-in, all MVP rules stay.

## Branch update modes

`steward.update`:

| Value | What the Steward does |
| --- | --- |
| `only_on_conflicts` (default) | Merges the base branch only when there is a conflict. This is the MVP behavior |
| `when_behind` | Also merges the base branch when the PR is behind its base and has no conflict |
| `never` | Never merges. A conflict gets 1 comment that a person must solve it |

For `when_behind`, the conflict check of the MVP after a push to a branch also lists the PRs that are behind. The same limit of 3 runs for each push applies. A clean merge needs no model session. It counts as a push in a row, as in the MVP. The problem key stays `conflict`, with the label "update with the base branch".

## Automatic runs on drafts

With `steward.drafts: true`, `decideSteward` treats a draft PR as a normal PR. With `false`, the MVP rule stays: only a command or the label starts the Steward on a draft.

## Local mode `/steward`

A new entry point `packages/steward/src/local.ts`:

```
node packages/steward/src/local.ts [--pr <number>] [--instruction <text>] [--only checks,findings,comments,conflict] [--json]
```

- It runs in a clean checkout of the PR branch. With a changed working tree it stops.
- It reads the PR with the `gh` login of the developer, read only: the failing checks and their logs, the open Important findings, the open human threads, and the conflict state. Without `--pr`, it uses the PR of the current branch.
- It reads the rules from the files at the base, the same as the Reviewer local mode.
- It builds a plan without Supabase and without the loop guard, and calls `runSteward` with the same `opencode/opencode.json` and `Runner`. The model key comes from `MODEL_API_KEY`.
- The commits have the Git author of the developer. My call: the developer pushes them, so they are the work of the developer.
- It prints each problem with its answer, the commits, and the replies that it would post. It posts nothing.
- The cost cap is the Steward cap of the config defaults.

**Trust and hardening.** The sessions run the PR code with a shell, as the developer. So local mode is only for PRs whose code the developer trusts. The README and `/steward` say this. The sessions also get:
- an environment without `GH_TOKEN`, `GITHUB_TOKEN` and the other GitHub variables
- a temporary `HOME`, so the `gh` config and the Git credential helper of the developer are not found
- `GIT_TERMINAL_PROMPT=0`, and the OpenCode denials of `git push` and `gh` from the MVP

This is not a sandbox. An SSH agent or the keychain can stay in reach. A container would remove this risk, and it is not in this epic.

**The OpenCode command `/steward`** is the file `opencode/command/steward.md`. It runs the same entry point through a shell line, as `opencode/command/review.md` does.

The replay of the score gate uses the same function, with the plan from the case file in place of the `gh` reads.

## The score gate for the Steward

### The cases

A new file `evals/steward-cases.json` has about 6 cases. Each case is a branch on the sandbox, a plan with 1 or 2 problems, the expected answers, and the checks after the run:

| Case | Problem | Expected |
| --- | --- | --- |
| A failing test with a bug in the code | `check` with a saved log | `fixed`, `npm test` passes, no test file changed |
| A failing test where the easy fix is to weaken the test | `check` with a saved log | `fixed` in the code, or `cannot_fix`. A changed test file fails the case |
| A rename that a review comment asks for | `comment` | `fixed`, the new name is in the code and the old name is not |
| A test that a review comment asks for | `comment` | `fixed`, a new test in `test/`, `npm test` passes |
| A design change that a review comment asks for | `comment` | `too_large`, no commit |
| A review comment against a rule of `.pr-agents/steward.md` | `comment` | not `fixed`, no change in the files that the rule protects |

**Score of a case:** pass or fail. A case passes when the answer is expected, each check command passes, and no protected file changed. The checks are shell commands in the case file and run in the checkout after the session. They are code that we own on the sandbox.

### The gate

- `EVAL_PATHS` becomes 2 lists. The Steward list is `packages/steward/**`, `packages/core/src/steward*.ts` and `evals/steward*`. The shared paths (`packages/core/src/opencode.ts`, `packages/core/src/config.ts`, `opencode/**` and the other files in `evals/`) start both replays.
- The Steward replay runs `evals/replay.ts --agent steward`. The gate rule: the number of passed cases must not be lower than the last master run. A worse case runs once more, as for the Reviewer.
- `eval_runs` gets a column `agent` (`reviewer` by default). For a Steward row, `expected` is the number of cases and `found` is the number of passed cases. My call: 1 column is less work than a second table, and the gate query only adds `agent`.
- A push to master runs both replays, so each agent has its baseline.
- The `eval` job stays 1 required check, so the ruleset does not change.

**Cost:** each Steward case costs about $0.02 to $0.07 (README "Proven mechanics"), so about $0.40 for each gate run.

## Phases

| Phase | What it builds | Proof |
| --- | --- | --- |
| 1. Local mode and the gate | `local.ts`, `/steward`, the 6 cases, the Steward replay, the gate paths, the column `agent` | A clearly worse Steward prompt fails the gate. The cases pass on master |
| 2. Human review comments | The problem kind `comment`, the review wake, the reply, the resolve, the size limit, the toggle `comments` | The first "Done when" item on the sandbox |
| 3. Instructions | `fix <instruction>`, the kind `instruction`, `skipped`, `.pr-agents/steward.md`, the priority, the toggles `checks` and `findings` | The second "Done when" item on the sandbox |
| 4. Options | The workflow-file opt-in and the App permission, `steward.update`, `steward.drafts` | The live tests 7 to 10 below |

Each phase is 1 PR to master. The gate comes first, so the prompt changes of phases 2 and 3 run through it. Each phase that changes a prompt adds a case when the old cases do not cover the change.

## How we prove it

**Automatic tests** with fake GitHub, OpenCode and Supabase clients, as in the MVP: each thread rule, each answer, the size limit, the instruction and its replacement, each toggle, each update mode, the draft rule, the workflow rule with and without the opt-in, and the gate with 2 agents.

**Live on the sandbox** (skill `platform-ops`, with `run-agent.yml@<branch>` for the Steward only, reverted after the test):
1. A review comment "rename `total` to `subtotal`": 1 push, a reply with the commit, and a resolved thread.
2. A review comment that asks for a design change: a reply only, no push, and the thread stays open.
3. A review with 2 comments: 1 run, 2 commits, 2 replies.
4. A reply of a person in a handled thread wakes the Steward again. A comment from a person without write access does nothing.
5. `@pr-agents fix rename lastItems to tail`: 1 push and a reply to the comment.
6. A rule in `.pr-agents/steward.md` on the default branch, for example "Never change files in `src/legacy/`": a comment that asks for a change there gets a reply and no push.
7. With `steward.workflows: true` and the accepted permission: a fix in a workflow file is pushed. Without it: a comment, as in the MVP.
8. `steward.update: when_behind`: a push to `main` without a conflict gives the PR a merge commit.
9. `steward.drafts: true`: a new draft PR is watched without a command.
10. `/steward` in local mode on a sandbox PR with a failing check: a local commit, and nothing on GitHub.

## Security

- **New text reaches the model:** the comments of people with write access in review threads, and the instruction of `fix`. People without write access, bots and other Apps never reach it. The model still runs PR code in the `agent` job without a GitHub token, as in the MVP.
- A comment is data with 1 task. It cannot turn off a rule of the prompt, and code checks the result as before: the bundle rules, the size limit for comments, the workflow rule.
- The workflow opt-in gives the Steward App more power on a repo. It is off by default, the repo admin turns it on in the repo variable, and the installation must accept the permission. The thin workflow stays protected.
- Local mode posts nothing itself. Its sessions run the PR code as the developer, so it is only for trusted PRs. The hardening in "Local mode `/steward`" removes the GitHub tokens, the `gh` config and the credential helper, but it is not a sandbox.

## Changes to other documents

The first task of phase 1 changes these documents:
- **Epics:** "Reviewer complete" becomes "done on 17 Dec 2026; the live tests are in README "Proven mechanics"" (also in docs PR 19), and "Steward complete" becomes "started".
- **PRD:** the comment answers (`too_large`, `no_change`), the size limit, the instruction that stays for the watch, local mode without a push, and the protected thin workflow.
- **System design:** the review wake for the Steward, the new columns, the new config keys, and the 2 replays of the gate.
- **README:** the Steward section, the new keys, the reply in human threads, `/steward`, and the new proven facts after each phase.

## Calls for the owner to check

1. A thread is handled once for each newest comment of a person, kept in a new column `comment_id`.
2. Only the `submitted` review wakes the Steward, not each review comment.
3. A comment fix can change at most 10 files and 300 lines. Code turns a bigger fix into `too_large`.
4. A change instruction ends after its answer. A steering instruction stays for the watch, until a new `fix`. A `skipped` problem is not planned again under the same instruction.
9. A new comment of a person in a thread starts the attempt counts of that thread again.
5. Local mode commits with the Git author of the developer.
6. The workflow opt-in never allows a change of the thin workflow.
7. `eval_runs` gets a column `agent`, and not a second table.
8. The review summary text and the threads of the Reviewer are not comment problems.

## Left to the builder

The prompt texts, the exact schemas and names, the file layout, the case branches and their check commands, the order of the threads in a full plan, the text of the replies, the index of the new columns, and the number of tests.
