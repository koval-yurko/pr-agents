# PR Agents: epics

Dec 13, 2026 · Status: draft, epics only. Each epic gets a detailed plan before work on it starts.

Sources: the requirement names come from the [PRD](PRD-opencode-pr-agents.md). The design sections are named, for example "design: Reviewer", and are in the [system design](system-design.md).

## Rules for all epics

- Build in dependency order: Reviewer first, because the other 2 agents use its output.
- Each epic ships to the test repo `koval-yurko/pr-agents-sandbox` first, in observe or comment-only mode. Enable it on more repos only after that.
- Each epic is done when its "Done when" items pass on the sandbox.
- From epic Reviewer complete onward, an epic that changes a prompt, a model or the orchestrator runs the offline eval replay before merge: the workflow `eval.yml` runs it and gates the PR.

## Overview

| Name | Depends on | Status |
| --- | --- | --- |
| Platform | none | done on 13 Dec 2026; the live fork test was dropped by decision |
| Reviewer MVP | Platform | done |
| Reviewer complete | Reviewer MVP | done on 17 Dec 2026; the live tests are in README "Proven mechanics" |
| Steward MVP | Reviewer MVP | done on 15 Dec 2026; the live tests are in README "Proven mechanics" |
| Steward complete | Steward MVP | done on 19 Dec 2026; the live tests are in README "Proven mechanics" |
| Approvals MVP | Reviewer MVP | done on 16 Dec 2026; the live tests are in README "Proven mechanics", and the sandbox requires the check |
| Approvals complete | Approvals MVP | done on 20 Dec 2026; the live tests are in README "Proven mechanics" (the phase 1 to phase 4 rows of the Approvals complete epic) |

Epics Reviewer complete, Steward MVP and Approvals MVP can run in parallel after epic Reviewer MVP.

## Platform

**Goal:** the shared base that all 3 agents use, with no agent logic.

**Scope:**
- The public monorepo `koval-yurko/pr-agents`, TypeScript on Node 24 (design: repositories).
- The 3 GitHub Apps and their secrets (design: identities and secrets). The Apps exist from the spikes; this epic sets their final permissions.
- Run rules (drafts, forks, opt-out marker, 1 run per agent per PR) and the model config (PRD: shared platform).
- The run model: `prepare` (with `route` merged in), `agent` and `publish` jobs, and the capped model key. Fork PRs get only the capped key (design: run model).
- The event router: `workflow_run` lists, `check_run` and `status` for external CI, and the stale-list guard (design: event routing).
- The comment parser with the `@pr-agents` prefix, the 3 routing layers and the permission check.
- The state marker (design: data and state).
- The OpenCode runner: 1 `opencode serve` per run, model profiles with Claude prices.
- Langfuse tracing through `publish`.
- Cost caps per run and per repo.
- The outcome store in Supabase and the run version for each result.

**Done when:**
- A test command on a sandbox PR goes through all 3 jobs and posts a reply as the correct App.
- The `agent` job has no GitHub write token.
- A run over its cap stops, and the cost shows in Supabase and Langfuse.

**Done already:** the merge-gate spike, the trust-split spike, the CI-event spike, the OpenCode orchestration spike, the job start-up spike, the eval spike.

## Reviewer MVP

**Goal:** the Reviewer finds bugs on a PR and posts them, and we measure if the findings are correct.

**Scope:**
- The find, verify, rank and post pipeline, severity and finding body (design: Reviewer).
- The check run, its conclusion and the machine-readable JSON line.
- The repo mode with `every_push`, and `@pr-agents review`.
- Incremental scope, auto-resolve, replies, keep earlier result.
- Repo instructions from `CLAUDE.md`/`AGENTS.md` and `REVIEW.md`.
- The resolution judge, explicit feedback, feedback trust and the dashboard (design: feedback and evals).
- About 10 planted-bug cases in the sandbox for the eval dataset.

**Done when:**
- The Reviewer finds the planted bugs on sandbox PRs and posts no findings on clean PRs.
- Each closed PR gets a judged outcome for each finding. PRs from forks and bots, and PRs over the monthly budget, are the exception.

## Reviewer complete

**Goal:** the full Reviewer, and the loop that improves it from failed cases.

**Scope:**
- Retry and re-run, tip comments.
- The subscriptions `review always`, `review once`, `review stop`.
- A nightly judge for closed PRs without an outcome.
- Includes, protected rules, review levels, local mode `/review`.
- Missed bugs.
- The failed-case dataset and the review queue in Langfuse.
- The offline replay with the gate that blocks a change when scores drop below the last `master` run.
- Learned rules as PRs to `REVIEW.md`.

**Done when:**
- A prompt change with lower scores fails its gate.
- A confirmed failed case goes into the eval dataset.

**Failed-case loop (built).** The 4 sources are in the PRD section "Feedback and evals". The tables `failed_cases` and `eval_cases` hold the candidates and the confirmed cases. A separate workflow `failed-cases.yml` runs the nightly sync. Until the nightly judge of phase 3 (reliable runs) exists, the sync reads the fix PRs from `pr-agents`. Only public repos work for fix PRs and for the replay of a real case.

## Steward MVP

**Goal:** the Steward fixes failing checks, merge conflicts and Important findings on a PR.

**Scope:**
- Auto-start, repo mode, labels, commands (`@pr-agents fix`, `@pr-agents stop`), opt-out marker.
- Failing and flaky checks, merge conflicts, lockfiles and generated files.
- Reviewer findings, the Approvals check.
- Approach, 1 edited status comment, 1 new comment with undo for each push, commits (design: Steward).
- The check for merge conflicts after each push to a branch.
- Push scope, sandbox, comment intake, loop guard.
- Steward signals.

**Done when:**
- The Steward fixes a failing CI run on a sandbox PR and stops at the loop limit.
- Its commits never touch workflow files.

## Steward complete

**Goal:** the full Steward, which also acts on comments from human reviewers.

**Scope:**
- Human review comments: small, specific requests get a push, a reply and a resolved thread; large requests get a reply only.
- Comment steering with `@pr-agents fix <instruction>`, repo instructions in `.pr-agents/steward.md`, priority, toggles.
- The workflow-file opt-in and local mode `/steward`.
- The branch update modes and automatic runs on drafts.

**Done when:**
- The Steward makes a small change that a human review comment asks for, and only replies to a large request.
- The Steward follows a `@pr-agents fix <instruction>` comment and the rules in `.pr-agents/steward.md`.

## Approvals MVP

**Goal:** the `PR Agents Approvals` check decides if a PR can merge, based on `.pr-agents/approvals.yml`.

**Scope:**
- The policy file, rules, verdict, conditions, combining and edge cases (design: Approvals). Only the root file `.pr-agents/approvals.yml` counts. Policy files in subdirectories and `nested` are in epic Approvals complete.
- People lists, author seat, approval counting, the rule after a push.
- The built-in classifiers `reviewer/code_review` and `reviewer/diff`.
- The check, the comment, modes with observe mode, the recommended ruleset, protected files.
- Policy validation and Approvals signals.
- Opt-out marker `pr-agents-disable: approvals` (PRD: shared platform, opt-out). Today an automatic run stops without a check, so a PR with a required check waits and shows no reason:
  - `packages/core/src/route.ts`: for an automatic Approvals run on such a PR, `decide` returns a new notice in place of `none`. Reviewer and Steward stay silent.
  - `packages/core/src/jobs/prepare.ts`: for this notice, post the check with `action_required`, and name the marker in the text. The budget case is the model. Do not use `neutral`, because GitHub accepts it as passed.
  - `prepare` stops before it reads the marker when a trigger has no handler. So each automatic Approvals trigger needs a handler, also `pr_edited`, which starts a run when a person adds or removes the marker.
  - `README.md`: say that the marker blocks the PR when the check is required.
- Bot PRs from the same repo (PRD: Approvals, bot PRs):
  - `templates/pr-agents.yml`: the `approvals` job no longer skips PRs with a bot author. It still skips forks. The `reviewer` and `steward` jobs do not change.
  - `packages/core/src/route.ts`: for Approvals, `decide` skips neither a bot author nor a bot without write access. GitHub reports the permission `none` for App bots, so the write-access test must not apply to them.
  - `pr/authors`: it also holds each account that pushed to the PR branch, from a push record in the state marker. A gap in the record adds `unknown`.
  - `README.md`: the setup lists the Dependabot secrets, and says that a key rotation changes both copies.
  - Set the Dependabot secrets in the sandbox. The user adds `APPROVALS_APP_KEY`, because agents have no access to the App keys.

**Done when:**
- The required check blocks and allows merges on the sandbox as the policy says.
- On a real Dependabot PR in the sandbox, the check arrives without a command, and again after a rebase. It blocks with `seats: 1` until a person approves in the GitHub review screen. It passes alone with a `seats: 0` rule for Dependabot, and it blocks again after a person pushes a commit to that branch.
- Do not make the check required in a repo before the Dependabot test passes.
- A sandbox PR with the opt-out marker shows the reason and stays blocked. It can merge after a person removes the marker and the policy passes, and it is blocked again when the marker returns. A trial with a stub handler proved this on 14 Dec 2026 ([sandbox PR 7](https://github.com/koval-yurko/pr-agents-sandbox/pull/7)).
- The test table for each Approvals rule passes.
- The `bot:steward` rule (author seat) needs Steward PRs to test, so test it after epic Steward MVP.

## Approvals complete

**Goal:** the full Approvals agent.

**Scope:**
- Custom classifiers with their tools, missing answers and budget.
- `findings.resolution`.
- The approving review as information only.
- The commands `@pr-agents approve`, `@pr-agents rerun approvals`, `@pr-agents resolve`.
- Policy files in subdirectories, and `nested`.
- The account policy, `locals` and `use`.

**Done when:** a custom classifier decides a rule on a sandbox PR, and each of the 3 commands works.
