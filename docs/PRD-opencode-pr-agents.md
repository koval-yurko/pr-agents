# PRD: OpenCode PR agents

Dec 12, 2026 · @Yurii Kovalchuk

## Overview

We will build three GitHub pull request agents on OpenCode (MIT, model-agnostic). They copy the behavior of Anthropic's Claude Ship agents, but run on our own runners with any model we pick. Each requirement below is numbered so it can become a ticket. Where this PRD is silent on a behavior (for example the meaning of a policy key), the linked Claude Ship docs are the reference spec; where they differ, this PRD wins.

| Agent | Claude Ship original | What it does | Writes code? | Can approve? |
| --- | --- | --- | --- | --- |
| **Reviewer** (CR) | Code Review (GA) | Multi-agent review of a PR: find, verify, rank, post inline findings and a check run | No, writes no code | No |
| **Steward** (ST) | PR Steward (beta) | Keeps a PR green: fixes failing CI, merge conflicts and review feedback, then reports each push | Yes, pushes commits to the PR branch | No, never |
| **Approvals** (AP) | Claude Approvals (beta) | Applies a repo policy file to decide who must approve; can post an approving review for routine changes | No | Yes, when policy allows |

**In scope:** github.com repositories, PR events, comment commands, repo-level config files, an owner-level policy repo, cost limits. Target: 3 to 5 **public** repos on one personal GitHub account on the **Free plan**. Public repos get free Actions minutes on GitHub-hosted runners and rulesets on the Free plan (proven in the merge-gate spike); fork PRs from strangers are expected, so the rule for drafts and forks applies from day one.

**Out of scope for v1:** GitHub organizations (teams, org-wide rulesets, org roles), GitHub Enterprise Server, GitLab, a web admin UI (config lives in files and repo variables), per-user settings pages.

## Shared platform

The three agents share one event router and one state store; only the agent logic differs. Each agent has its own GitHub App.

1. **GitHub App identities.** One App per agent, so each has the least permissions it needs. GitHub also lets only the App that created a check run update it, which enforces the rule that each agent writes only its own outputs (see How the agents work together).

   | App | Permissions |
   | --- | --- |
   | `pr-agents-reviewer[bot]` | contents R/W (only to resolve review threads), pull requests R/W, issues R/W, checks R/W, metadata R |
   | `pr-agents-steward[bot]` | contents R/W, pull requests R/W, issues R/W, checks R, statuses R, actions R/W (read logs, re-run jobs for Steward: flaky check), workflows R/W only where Steward: workflow files is opted in, metadata R |
   | `pr-agents-approvals[bot]` | contents R, pull requests R/W, issues R/W, checks R/W, metadata R |

   Steward commits as a fixed author such as `PR Agents Steward <bot@kovalchuk.win>`.
2. **Runtime.** Each run is an OpenCode headless session (`opencode run` or `opencode serve` with JSON events) in GitHub Actions. One reusable workflow for all agents, with the agent name as an input, called from a thin workflow in each repo. Each run has 2 jobs, and only the second job holds GitHub credentials:
   - **Job `agent` (untrusted):** `permissions: {}`, no App private keys. OpenCode runs here, and so does any PR code (tests, lockfile tools). It uploads an artifact: Steward's local commits as a `git bundle`, and the planned comments, findings, labels and check output as JSON.
   - **Job `publish` (trusted, `needs: agent`):** never runs OpenCode or PR code. It validates the artifact (head branch only, no force push, no workflow files unless Steward: workflow files is on, size limits, an allow-list of API calls with no "approve" for Reviewer or Steward), then creates the App token and pushes and posts.
   - **Model key:** the only secret in the `agent` job is a model API key used only by these agents, with a low monthly spend cap set at the provider. A leak costs at most that cap; rotate the key on suspicion. shortcut: a self-hosted model proxy (for example LiteLLM) with per-run keys is stronger; add it if the spend cap is not enough.
   - **Runners:** GitHub-hosted runners run each job on a fresh VM. Self-hosted runners must be ephemeral (a new pod per job) to keep this isolation.
   - **Reviewer tools:** Reviewer gets read and search tools only, no shell.
3. **Event router.** There is no hosted webhook service in v1: the router is the `on:` triggers of the thin workflow in each repo plus a shared routing step in the reusable workflows. It listens to `pull_request` (opened, reopened, ready\_for\_review, synchronize, edited), `issue_comment`, `pull_request_review`, `pull_request_review_comment`, `check_run` completed, `status` and `workflow_run` completed. Routes each event to zero or more agents.
   - **CI in GitHub Actions:** `check_run` and `check_suite` events do not start workflows when GitHub Actions created the check suite, so Actions CI results arrive only through `workflow_run`. The thin workflow in each repo lists the CI workflows by name under `workflow_run.workflows`.
   - **CI outside Actions** (for example Vercel or CircleCI) arrives through `check_run` and `status`.
   - **Stale list guard:** when Steward starts on a PR, it compares the checks on the head commit with the listed names and the external checks, and names any check it does not watch in its first comment (Steward: first comment).
4. **Comment commands.** One shared prefix, `@pr-agents`, at the start of the first line of a new top-level PR comment, case-insensitive. No GitHub account has that name, so nobody is notified (`@pr` and other short names are real users). The commenter must have write, maintain or admin access (checked live via the API). Bot comments never trigger. The agent reacts with 👀 to accept. The text after the prefix is routed in 3 layers:
   - **Layer 1, exact words** for actions that matter: `approve`, `stop`, and the steering form `fix <instruction>`. No model decides these.
   - **Layer 2, a synonym table** (deterministic code with a test table) for everything else. Filler words (`do`, `make`, `please`, `a`, `the`) are removed first. Example: `review`, `do review`, `make review`, `re-review`, `check`, `look` all mean a full review.
   - **Layer 3, suggestion only.** When layers 1 and 2 find nothing, a cheap model (Haiku 5.5) picks the closest command, and the bot replies "Did you mean `@pr-agents review`? Reply with it to run it." Nothing runs from a suggestion. GitHub Actions has no trigger for reactions, so the confirmation is a reply, not a 👍. A suggestion that is then posted by the same user counts as a confirmed synonym (FE signal); the most frequent ones are proposed as a PR to the synonym table.
5. **Trust boundary.** Config and instruction files (`REVIEW.md`, policy, steward skill, classifier definitions) are read from the base or default branch, never from the PR head. PR text, comments and code are treated as untrusted data in every prompt.
6. **State store.** Per-PR state of the Reviewer and Approvals (last reviewed SHA, open findings with stable IDs, subscriptions, evaluations) is kept as a hidden HTML-comment JSON marker in the bot's own check output. The Steward state (watch status, attempts, pushes, signals) is in Supabase, because the loop guard needs counts that a person cannot edit.
7. **Concurrency.** One run per agent per PR at a time (Actions `concurrency` group `agent-<name>-pr-<n>`, cancel-in-progress for Reviewer, queue for Steward).
8. **Drafts and forks.** Automatic runs skip draft PRs, PRs from forks and PRs opened by bots or users without write access. One exception: Approvals runs automatically on bot PRs from the same repo (see Approvals: bot PRs). Comment commands still work on drafts and forks; for fork PRs the `agent` job gets only the capped model key (see Runtime), and nothing is pushed to the fork.
9. **Model config.** Model and effort per agent and per level set in a repo variable or `.pr-agents/config.yml` on the default branch. Defaults ("balanced", Reviewer level `standard`):

   | Stage | Default model |
   | --- | --- |
   | Reviewer finders | `claude-sonnet-5-5` |
   | Reviewer verifier | `claude-opus-5-5` |
   | Reviewer rank and summary | `claude-haiku-5-5` |
   | Steward | `claude-sonnet-5-5` |
   | Approvals classifiers (unless `def.yml` names a model) | `claude-haiku-5-5` |
   | Resolution judge, rule miner (learned rules) | `claude-sonnet-5-5` |
   | Command suggestion (comment commands, layer 3) | `claude-haiku-5-5` |
10. **Cost control.** Dollar caps, with cost computed by OpenCode from the model prices (OpenCode orchestration spike):
   - **Per run:** Reviewer $3, Steward $6, Approvals classifiers $1. The orchestrator stops the run when it reaches the cap and posts what it found so far.
   - **Per repo:** $40 per calendar month for all agents together. Before a run starts, `route` sums the month's cost from the outcome store; at the cap it posts a "skipped for budget" check and does not run.
   - **No total cap** across repos.
   - Defaults live in the `pr-agents` config; a repo may set lower values in `.pr-agents/config.yml`.
11. **Observability.** Every run emits an OpenTelemetry trace (to Langfuse) with PR, agent, model, tokens, cost, findings and outcome.
12. **Opt-out.** A PR body marker `<!-- pr-agents-disable: reviewer|steward|approvals -->` keeps an agent off that PR. For Approvals, the check then says `action_required` and names the marker, so the marker cannot open the merge gate and the PR does not wait without a reason.

## Agent 1: Reviewer (Code Review)

Reviewer finds correctness bugs in a PR, verifies each one against the code, and posts only what survives. It writes no code: it never builds, runs or pushes code, and never approves or blocks by itself.

**Pipeline**

1. **Find.** Several sub-agents read the diff plus surrounding code in parallel, each with its own lens: logic and edge cases, security, concurrency and state, API and contract changes, `CLAUDE.md`/`AGENTS.md` rule violations, plus one per `REVIEW.md` "Always check" rule. Default focus is bugs that would break production.
2. **Verify.** A separate verifier sub-agent (fresh context) tries to disprove each candidate against the code and drops false positives. It records the reasoning and how the bug was confirmed.
3. **Rank.** Merge duplicates, assign severity, apply `REVIEW.md` caps and exclusions.
4. **Post.** Inline comments on the affected lines, a summary in the review body, and a check run.

**Output**

5. **Severity.** Three levels: 🔴 Important (fix before merge), 🟡 Nit (minor), 🟣 Pre-existing (bug already in the codebase).
6. **Finding body.** Short title, explanation, optional suggested fix, and a collapsed "Why this was flagged" block with the verifier's reasoning.
7. **Check run** `PR Agents Review`: a table of all findings sorted by severity (severity, `file:line`, issue), including ones GitHub rejected as inline comments; those also become line annotations. Title says "found no issues" when empty.
8. **Check conclusion** is `in_progress` while the review runs and `neutral` for a finished review, so a finished review never blocks by itself. A failed or unfinished review gets `action_required`, because GitHub accepts `neutral` as passed. So a repo that requires the check cannot merge a PR before its review ends. Gating on findings is done by Approvals or a user's own CI.
9. **Machine-readable result.** Last line of the check text: `<!-- pr-agents-severity: {"important":N,"nit":N,"pre_existing":N} -->`.

**Triggers**

10. **Repo mode** (in config): `once` (open, reopen, ready for review), `every_push`, or `manual`. Default `every_push`.
11. **Commands:** `@pr-agents review` (one full review; synonyms in the comment commands), `@pr-agents review always` (subscribe to push reviews), `@pr-agents review once`, `@pr-agents review stop` (unsubscribe, reply with a comment, no check).
12. **Retry and re-run.** An interrupted run retries once; a failed check can be re-run from GitHub.
13. **Tip comments** (optional) explain why no review started: manual mode, fork, no permission.

**Re-review behavior**

14. **Incremental scope.** A push-triggered review focuses on changes since the last reviewed SHA and suppresses most nits and pre-existing findings; the body states how many were found but not posted. `@pr-agents review` always covers the whole PR.
15. **Auto-resolve.** A later review resolves its own earlier thread when it judges the issue fixed.
16. **Replies.** A later review reads replies on its earlier findings and either resolves the thread or posts one follow-up reply.
17. **Keep earlier result.** If the diff's added and removed lines are unchanged (empty commit, clean rebase or merge), skip the run: "skipped, no new changes" when no Important finding is open, or "not repeated, earlier findings still open" when one is.

**Customization**

18. **`CLAUDE.md`/`AGENTS.md`** at the root and in the parent folders of each changed file are read as project context.
19. **`REVIEW.md`** at the root holds review-only rules: what counts as Important, a nit cap, paths and categories to skip, always-check rules, evidence requirements. Subfolder `REVIEW.md` files add rules for their subtree, except under test, example, generated and vendor folders.
20. **Includes.** A line holding only `@file.md` in the root `REVIEW.md` inlines that root-level file; also `@.claude/skills/<name>/SKILL.md`. One level only, at most 8 files and 150 KB in total.
21. **Protected rules.** Rules that lower severity, exclude paths or cap nits apply only when `REVIEW.md` comes from a protected branch.

**Levels**

22. **Review level** per repo: `quick` (1–2 finders; finders Haiku 5.5, verifier Sonnet 5.5), `standard` (default; models as in the model config), `deep` (more finders, larger context of surrounding code; finders Opus 5.5, verifier Fable 5.2, rank Sonnet 5.5).
23. **Local mode.** The same pipeline runs as an OpenCode command `/review` on a local branch, posting to the terminal instead of GitHub.

## Agent 2: Steward (PR Steward)

Steward keeps an open PR passing by pushing fixes for failing checks, merge conflicts and review feedback, and reports every push with an undo path. It never approves, merges, force-pushes to protected branches or changes branch rules.

**Start and stop**

1. **Auto-start** on PR open, reopen, ready for review, or the first push to an open PR it has not watched. Skips drafts (automatic runs on drafts are part of epic Steward complete), forks, bot-authored PRs and authors without write access. A person with write access can start it on a draft or a bot PR with a command.
2. **Repo mode:** `auto`, `manual` (start only on command or label) or `off`; the option to include drafts is part of epic Steward complete.
3. **Labels:** `pr-agents-steward-watching` while watching, `pr-agents-steward-working` while a job runs. Adding the watching label (write access) starts it; removing it (anyone allowed) stops it.
4. **Commands:** `@pr-agents fix` starts (synonyms `steward`, `watch`); `@pr-agents stop` stops. On stop, remove labels and confirm in a comment. Stopped stays stopped until restarted.
5. **Opt-out marker** `<!-- pr-agents-disable: steward -->` in the PR body, the same form as for the other agents. The marker also stops a watch that runs.

**What it fixes**

6. **Failing check:** read the job logs; fix and push only when the cause is in code the PR touches. Otherwise explain in a comment.
7. **Flaky check:** re-run a failed job once when it failed before any test ran or passed earlier on the same commit.
8. **Merge conflict:** merge the base branch in (never rebase or force-push) and resolve conflicts. Branch-update mode (`when_behind`, `only_on_conflicts` or `never`) is part of epic Steward complete; until then the Steward merges only when there is a conflict. A push to any branch makes the Steward look for PRs that have a conflict.
9. **Lockfiles and generated files:** regenerate with the project's tool, never hand-edit.
10. **Human review comment:** small, specific requests (rename, add a test) → push, reply, resolve the thread. Large or design-level requests → reply only, no push, unless the reviewer names the exact change. Built in epic Steward complete: the session answers `fixed`, `too_large`, `no_change` or `cannot_fix`. `too_large` and `no_change` remove all changes and only reply, and the thread stays open. A fix changes at most 10 files and 300 lines (added plus deleted); a bigger change becomes `too_large`. Only the comments of people with write access count, and the first comment of a thread decides. The config key `steward.comments` (default `true`) turns it off.
11. **Reviewer findings:** push fixes for Important findings only. Nits are ignored, and the Steward writes no reply in a review thread, because a reply keeps a fixed thread open and a thread that another account resolved makes the Reviewer silent. A finding whose thread has a reply from a person with write access is left alone. For other bots, handle lint findings and bugs only.
12. **Approvals check:** if it waits on something a commit can fix (open Important findings), fix that; if it waits on human approvals, leave it.
13. **Approach:** picks an approach itself and does not ask the author which to take.

**Reporting**

14. **First comment** headed "PR Steward" when it starts: what it will do, how to stop it, which instruction file it follows. It is 1 status comment for each PR, and the Steward edits it later. It has no hidden marker.
15. **Progress comments:** the status comment is edited before and after each piece of work, and waits (for example, for other checks) are announced there. Each push gets 1 new comment: the commit SHAs, what changed, and "revert \<sha> to undo".
16. **Commits** are ordinary commits on the PR branch with the bot author, one logical fix per commit, Conventional Commit messages.

**Instructions and steering**

17. **Comment steering:** a top-level comment `@pr-agents fix <instruction>` from a user with write access (the PR author needs it too) steers this PR (for example, `@pr-agents fix only lint`). Steering needs the word `fix`: other text never reaches Steward as an instruction. Built in epic Steward complete: the command starts or restarts the Steward like `fix`, and only the first line counts. The text is cut to 1000 characters. The watch keeps it until a new `fix <instruction>` replaces it or `fix` without a text clears it. The instruction is the first problem of the plan, and a conflict stays the only problem of its run, so the instruction waits. The session answers `fixed`, `too_large`, `no_change`, `cannot_fix` or `steering`. After a change answer the instruction ends, and a fix has the limit of a review comment fix (10 files and 300 lines). `steering` makes no change: the instruction only limits the work, and it stays for the watch. Each later session of the PR gets its text, and a session whose problem is outside it answers `skipped`. A `skipped` answer is no attempt and posts no comment, and the next plan leaves the problem out. A new `fix` ends the steering. Each answer to an instruction is 1 new PR comment that starts with `**Your instruction:**` and the instruction text.
18. **Repo instructions:** `.pr-agents/steward.md` on the default branch (never the PR version; cut at 20 KB); also reads the project context files `CLAUDE.md`, `AGENTS.md` and `.claude/rules/`. Built in epic Steward complete for `.pr-agents/steward.md`, `CLAUDE.md` and `AGENTS.md`. The status comment names the files that the Steward follows.
19. **Priority:** start/stop settings first; then repo file over defaults; PR comments over repo file for scope; any stop or hold-off comment always wins. Built in epic Steward complete, in the prompt and strongest first: the rules of the Steward prompt, the instruction of the PR, `.pr-agents/steward.md`, `CLAUDE.md` and `AGENTS.md`, and the defaults of the prompt. The start and stop settings and the toggles are code and never reach the model. A review comment cannot change this order.
20. **Toggles** in config: CI and conflicts, review-bot findings, human reviewer comments (reply and resolve on/off), drafts. Built in epic Steward complete: `steward.checks` (failing checks and merge conflicts), `steward.findings` (Important findings) and `steward.comments`, all default `true`. A problem whose toggle is off never reaches the plan. An instruction works with all toggles off. With `steward.checks: false`, a push starts no conflict run. Also built: `steward.drafts` (default `false`: with `true` the Steward starts on drafts), `steward.update` (`only_on_conflicts`, `when_behind` or `never`) and `steward.workflows` (default `false`).

**Safety**

21. **Push scope:** push only to the PR's head branch in the same repo. Refuse approve, merge, auto-merge, force-push, branch deletion, tag push, branch-protection or ruleset changes, writing other agents' check runs.
22. **Sandbox:** Steward runs in the `agent` job of the runtime, with no GitHub token. It only makes local commits; the `publish` job enforces the push scope, the loop guard and the workflow-files rule in code before it pushes. The OpenCode permission config also denies those commands, as a second layer only.
23. **Comment intake:** only comments from the author, write-access users and allow-listed bots reach the model; all others are ignored.
24. **Loop guard:** 3 attempts for each problem, 5 pushes in a row without a person, 5 pushes in 1 hour, and a problem whose fix a person reverted stays untouched until `@pr-agents fix`.
25. **Workflow files:** changes under `.github/workflows/` need an explicit opt-in. Built in epic Steward complete: `steward.workflows` (default `false`). It never allows the protected paths (`.github/workflows/pr-agents.yml` or `.yaml`, `.github`, `.github/workflows`), and the Steward App needs the permission `workflows: write`.
26. **Local mode:** an OpenCode `/steward` command makes 1 pass over 1 PR from the machine of a developer. It makes local commits as that developer. It pushes and posts nothing.

## Agent 3: Approvals (Claude Approvals)

Approvals reads a policy file, decides how many people must approve each PR, reports it as a check, and posts an approving review only where every applying rule allows the bot to approve. It works like a smarter CODEOWNERS file.

**Evaluation**

1. **Policy file** `.pr-agents/approvals.yml`, read from the default branch. Changes in an open PR are only validated, never applied. In epic Approvals MVP only the root file counts. In epic Approvals complete, policy files in subdirectories count too, with `nested`.
2. **Rules** each have `purpose`, `paths` (globs, `"!"` excludes), and at least one of `verdict`, `advisory`, `findings`. Optional `if`, `override`, `reuse`, `use`, `mode`, `run`, and `nested` (epic Approvals complete).
3. **Verdict:** `bot: approves | comments | blocks`, `seats: 0–16` or a list of up to 8 sets `{count, from}`, optional `max_age`.
4. **Conditions (`if`)** over facts: `pr/files_changed`, `pr/files_added`, `pr/files_removed`, `pr/diff_lines`, `rule/files_changed`, `pr/authors`, `pr/opened_by`, `pr/approved_by`, `pr/base`, `settings/repo_visibility`; operators `= != < <= > >=`, `AND`/`OR`, `ANY`/`ALL` for lists. Conditions cannot read CI results.
5. **Combining:** for each changed file collect the applying rules of the root policy file (epic Approvals complete: the nearest enforcing policy file, `nested: inherit` rules above, and `nested: bypass` overrides below); take each rule's verdict or first true override; the PR verdict is the strictest (`blocks` > `comments` > `approves`), all seats must be filled, shortest `max_age` wins.
6. **Edge cases:** no rule covers any file → neutral "nothing ran"; rules cover a file but none applies → fail "No rule applies to…"; PR over 2,000 files → "Change too large to evaluate".
7. **People lists:** `humans`, `bots`, `everyone`, `nobody`, a login, `bot:<name>`, `pr/authors`, `pr/opened_by`, and `"!…"` exclusions. Only write-access accounts count.
8. **Author seat:** on a PR opened by a write-access person, the author fills one seat without approving (so `seats: 1` can be self-met); exclude with `"!pr/authors"`. Steward commits add `bot:steward` to `pr/authors`, but a bot never fills a seat; a policy can test it, for example to ask for a human when Steward changed code.
9. **Approval counting:** GitHub approving reviews or an `@pr-agents approve` comment (exact word, layer 1), on the latest commit or an earlier one that still counts. A request for changes from a person with write access blocks the check (`failure`, for example "Changes requested by octocat") until that person approves or dismisses it.
10. **After a push:** identical diff text keeps approvals; changed diff drops them unless `reuse` keeps them. The bot dismisses its own approval and re-approves only if the check passes again.

**Bot PRs**

Decided on 14 Dec 2026. These rules apply to a PR that a bot opened from a branch of the same repo, for example Dependabot, Renovate or the Steward App.

- **Automatic run.** Approvals runs on the same events as for a PR by a person, so the required check always arrives. A review by a person also starts a run. Reviewer and Steward still skip bot PRs.
- **Same policy.** The policy file decides, with no special result for bots. There is no author seat, because a bot never fills a seat. So `seats: 1` needs 1 person.
- **Merge without a person.** Only a policy rule with `seats: 0` allows it. The rule must name the bot and the paths.
- **Safe condition.** Use `ALL pr/authors = bot:dependabot` in such a rule, not `pr/opened_by` alone. A person can push commits to a branch that a bot opened, and `pr/opened_by` does not show this.
- **Pushers.** Anyone can write the name of a bot as the author of a Git commit, and a person with write access can make such a commit through the API, which GitHub signs as verified. So `pr/authors` also holds each account that pushed to the PR branch. Approvals keeps a push record in the state marker: the `sender` of each push event. A person who pushes to a bot branch adds their own login, so `ALL pr/authors = bot:dependabot` is false and a person is needed. A gap in the record (a push that Approvals did not see) adds `unknown` for the life of the PR. `unknown` matches `humans` and `everyone`, and no login and no bot name. A Steward commit adds `bot:steward`, so `ANY pr/authors = bot:steward` stays true, although Steward commits are not signed.
- **Names in conditions.** `bot:<name>` in a condition matches a bot without write access, because GitHub reports the permission `none` for App bots. The write-access rule of the people lists applies to seats only.
- **CI.** Conditions cannot read CI results. A repo that uses `seats: 0` must also require its CI checks in the ruleset.
- **Dependabot secrets.** GitHub gives a run that Dependabot starts only the [Dependabot secrets](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-on-actions) of the repo, not the Actions secrets. So each repo that uses Dependabot stores the secrets of the Approvals job a second time, as Dependabot secrets with the same names. Change both copies when you rotate a key. Without them the run fails and the PR stays blocked, but a command by a person still works. Other bots get the Actions secrets.

Rejected: a passing check for each bot PR (a bad dependency update can merge without a review), a fixed minimum of 1 person (the policy can already ask for it), a command on each bot PR (a person must repeat it after each push), and `pull_request_target` (fork PRs then also get secrets).

**Classifiers**

11. **Built-in `reviewer/code_review`:** `pass` when the latest Reviewer run has no open Important finding, else `fail`; `.severity` = `none | minimal | high`. Reads Reviewer's check output.
12. **Built-in `reviewer/diff`:** `trivial | same_intent | different` since the last approval; used under `reuse`.
13. **Custom classifiers** in `.pr-agents/classifiers/<name>/def.yml` (`version`, `description`, `model`, `prompt` or `prompt.md`, `outputs` typed `criteria | ordinal | numeric`, optional `inputs`, `tools`, `budget`). Referenced as `repo/<name>`, with `.output`, `.severity`, `(input=value)`, `= error`, `= incomplete`.
14. **Classifier tools:** `findings`, `comment`, `code` (read-only), `labels`, `reviewers`, with hard limits; in observe mode only `findings` and `code`.
15. **Missing answer:** an override that needs it falls back to the rule's own verdict; a rule `if` that needs it fails the check.
16. **Budget:** per-run `time` (default 600 s, max 3,600 s) and `cost` cap; a stopped run reads `incomplete`.

**Findings, output and commands**

17. **`findings.resolution`** says who may close a classifier's finding (people list, map per classifier, or `{if, from}` sets on `finding/severity`). Until listed, a human resolve does not lower severity.
18. **Check** `PR Agents Approvals` with a title naming what is still needed, for example "Waiting on human review from any person (1/2)". The conclusion is `in_progress` while a rule waits for the Reviewer, `failure` when a rule blocks, when a person asked for changes, when seats are missing or when no rule applies to a covered file, `success` when all seats are filled, and `neutral` when no rule covers any file or there is no policy file; in observe mode the title starts "(observe mode)" and it never fails.
19. **Comment** with the reasons, the matching rules and "Classifier results".
20. **Approving review** from the bot only when the check passes and every applying rule says `approves`. The spike showed that GitHub does not count an App's approval toward required reviews, so this review is information only; the merge gate is the required `PR Agents Approvals` check (see Approvals: modes).
21. **Commands:** `@pr-agents approve` (counts as the commenter's approval; exact word only), `@pr-agents rerun approvals`, `@pr-agents resolve` (close a finding, if allowed).
22. **Modes:** `observe` (shows the decision, enforces nothing) and `enforce`. Rollout: observe first, then require the check in a ruleset.
23. **Recommended ruleset** on the default branch of each repo: require a pull request with **0** required approvals (seats are counted by the policy, because GitHub does not count App approvals); require the status check `PR Agents Approvals` pinned to the `pr-agents-approvals` App as its source, so no other App or workflow can post a passing check with that name; block force pushes; restrict deletions; no bypass actors. Observe-mode checks are neutral and GitHub treats neutral as passing, so require the check only after the switch to `enforce`.

**Protection and scale**

23. **Protected files** always need at least one human with write access, who can be the author: every policy file, everything under `.pr-agents/`, root `REVIEW.md`, `.gitmodules`, `.gitattributes`, symlinks, submodule pointers, `CODEOWNERS`. The bot never approves changes to `.gitattributes`, symlinks or submodules.
24. **Account policy:** the file `account/approvals.yml` in the public repo `koval-yurko/pr-agents`, turned on in a target repo by the config key `approvals.account` (decided on 19 Dec 2026; it is not a `pr-agents-config` repo). Its policy uses `org:<repo-glob>/<path>` patterns. It is the parent of each repo's root policy (`nested` semantics apply). Its locals are visible in each policy file of the repo. Shared classifiers are referenced as `org/<name>`.
25. **`locals` and `use`** for reusable values and verdict blocks.
26. **Validation:** refuse unknown keys, unquoted globs or `!` items, multi-document YAML; enforce size limits (for example 512 rules, 16 overrides per rule); post errors on the PR that changes the policy.

**Minimal example**

```yaml
# .pr-agents/approvals.yml
version: 1
mode: observe
rules:
  - purpose: "Two people, or one when the review passes."
    paths: ["**"]
    verdict: { bot: comments, seats: 2 }
    override:
      - { if: "reviewer/code_review = pass", verdict: { bot: approves, seats: 1 } }
  - purpose: "Review rules always take two people."
    paths: [".pr-agents/**", "REVIEW.md"]
    verdict: { bot: comments, seats: 2 }
```

## How the agents work together

Reviewer is the hub: its findings are what Steward fixes and what Approvals reads.

```mermaid
flowchart LR
  E["PR opened or pushed<br/>or a comment command"] --> R["Reviewer<br/>find, verify, rank<br/>inline findings + check"]
  R -- result --> A["Approvals<br/>policy + review result<br/>check, may approve"]
  R -- Important findings --> S["Steward<br/>fixes findings, CI failures, conflicts"]
  S -- push, re-review --> R
  E -- CI fails, conflicts --> S
  A -- verdict --> M["Merge<br/>human seats per policy<br/>+ branch protection"]
```

1. Steward treats Reviewer's open Important findings as work items, and its push triggers a re-review that auto-resolves fixed threads (Reviewer: auto-resolve).
2. Approvals reads Reviewer's result as `reviewer/code_review`; listing it under `advisory` or in an `if` keeps automatic reviews running on those paths, even when the repo's Reviewer mode is `manual`. While Reviewer has not finished on the head SHA, the Approvals check stays `in_progress` and Reviewer's completed check run starts a new evaluation. If Reviewer is cancelled, skipped for budget or turned off by the opt-out marker, `reviewer/code_review` reads `incomplete` and the Approvals missing-answer rule applies.
3. A Steward push changes the diff, so Approvals re-evaluates; earlier human approvals count only if `reuse` keeps them.
4. Steward never approves; Approvals never pushes; Reviewer never does either. Each agent writes only its own check run.
5. All commands share the prefix `@pr-agents`; the router picks the agent by the 3 layers of the comment commands. Reviewer: `review …`; Steward: `fix …`, `stop`; Approvals: `approve`, `rerun approvals`, `resolve`. Text that matches nothing gets a suggestion (layer 3) or the list of commands, and no agent runs.

## Feedback and evals

Goal: know when each agent was wrong, and turn each failed case into an improvement. The design follows tools that do this today: Cursor Bugbot (resolution rate, learned rules), Greptile (addressed rate) and Claude Code Review (reactions collected after merge). Reactions are a weak signal, so outcomes in the code come first.

**Record**

1. **Outcome store.** A small Postgres database on Supabase keeps 1 record for each Reviewer finding, Steward push and Approvals decision: PR, SHA, agent, Langfuse trace ID and the outcome fields below. The PR markers of the Reviewer and Approvals (state store) stay the source of their per-PR run state. The store holds history for metrics and evals.
2. **Run version.** Each run records the agent version (commit SHA of the agent code), model, level and a hash of the `REVIEW.md` content it used, so each metric change can be traced to its cause.

**Signals**

3. **Resolution judge (primary Reviewer metric).** When a PR is merged or closed, an LLM judge compares each finding with the final code and marks it `fixed`, `not_fixed` or `unclear`. Thread resolution on GitHub does not count.
4. **Explicit feedback (secondary).** 👍/👎 reactions on each finding, replies to a finding, and `@pr-agents feedback <text>` on the PR, which records feedback for the PR's latest runs; the review queue of the failed-case dataset assigns it to an agent. Collected when the PR is merged or closed. Feedback never changes the PR.
5. **Missed bugs.** 2 sources become missed-bug candidates: (a) a human review comment that names a bug in the PR that Reviewer did not flag (an LLM classifies the comment); (b) a revert or fix PR, merged within 30 days, that changes lines a reviewed PR added.
6. **Steward signals.** A human reverts a Steward commit; the same check still fails after a Steward push; a human rewrites lines that Steward changed, within 24 hours.
7. **Approvals signals.** A PR that the bot approved, or that passed the Approvals check, is reverted after merge; a human dismisses the bot's approval.

**Metrics**

8. **Dashboard.** For each agent, repo, model and week: Reviewer resolution rate, 👎 rate, missed bugs per 100 PRs, findings per PR and cost per PR; Steward green-after-push rate and revert rate; Approvals reverts after a bot approval.

**Improvement loop**

9. **Failed-case dataset.** Each `not_fixed` finding with a 👎 or a reply that disputes it, each missed bug and each bad Steward fix goes to a review queue in Langfuse. A human confirms the case before it enters the eval dataset (PR, base SHA, head SHA, expected result).
10. **Offline replay.** A change to a prompt, model or pipeline runs on the eval dataset and reports precision (matched findings / (matched findings + false positives)), recall on known bugs and cost. The gate fails a change when it finds 1 or more fewer known bugs than the last `master` run on the same cases, or when its precision is lower by more than 0.1. A failed change runs its worse cases once more. The baseline is the newest complete row of the Supabase table `eval_runs` from `master`; without one, the gate passes. The replay is a workflow `eval.yml` in `pr-agents` on Langfuse Cloud: the eval dataset is the Langfuse dataset `pr-agents-reviewer`, each replay is a Langfuse experiment run named after the commit, and its task calls the Reviewer orchestrator in local mode (Reviewer local mode) on the case's base and head SHA. A PR or a push to `master` that changes a prompt, a model profile or the orchestrator starts it; it can also start by hand.
11. **Learned rules.** Replies that explain why a finding was wrong, and human comments that name missed bugs, become candidate rules in the store. A candidate with support from at least 3 different PRs becomes a bot PR to `REVIEW.md`, with links to the supporting cases. The rule is active only after a human merges that PR (trust boundary; Approvals: protected files). The same process proposes removal of a rule that matched no finding in 90 days.
12. **Feedback trust.** Feedback from users without write access and from bots is stored, but it never feeds learned rules or the eval dataset.

**Failed-case loop (built).** Each candidate is a row in the Supabase table `failed_cases`, with a Langfuse queue item in `pr-agents-failed-cases`. A person sets the score `failed_case` to `confirmed` or `rejected`; the latest score decides. A confirmed Reviewer case is a row in `eval_cases` and an item in the dataset `pr-agents-reviewer`, so the next replay runs it. A later `rejected` removes it. The rules and limits are in the README section "The failed-case loop". Calls that change the plan:
- The nightly sync is its own workflow `failed-cases.yml` (03:17 UTC), so the required check `eval` keeps its triggers.
- Until the nightly judge of phase 3 (reliable runs) exists, the sync reads fix PRs from `pr-agents`, for each repo with a Reviewer run in the last 30 days.
- Fix PRs and the replay of a real case work for public repos only.
- Missed bugs from comments use only the line comments of a PR review, at most 30, from writers.

## Delivery phases

The delivery phases are the epics in [epics.md](epics.md), from epic Platform to epic Approvals complete.

## Spike results (13 Dec 2026)

A throwaway spike ran on the public test repo [`koval-yurko/pr-agents-sandbox`](https://github.com/koval-yurko/pr-agents-sandbox) with the 3 real Apps (`pr-agents-reviewer` 6188455, `pr-agents-steward` 6188458, `pr-agents-approvals` 6188463), each installed on that repo only. App keys are kept outside the repo in `~/.config/pr-agents/`. The sandbox is the test repo for every phase.

**Merge-gate test (merge-gate spike).** On a test repo with a ruleset that requires 1 approval and "Require approval of the most recent reviewable push", check: (a) does an approving review from a GitHub App count toward the required approvals; (b) is it ignored when the same App pushed the last commit; (c) is it kept when a different App pushed. The result decides the merge gate: the required `PR Agents Approvals` check alone, or the check plus GitHub's approval count.

**Result (13 Dec 2026, personal-account repo):** all 3 cases were blocked. GitHub said "At least 1 approving review is required by reviewers with write access", also with the last-push rule off; App reviews have `author_association: NONE`. Decision: the merge gate is the required `PR Agents Approvals` check only. If GitHub's approval count is also on, a human approval is always needed.

| Spike | Question | Result |
| --- | --- | --- |
| Merge-gate spike | Does an App approval count toward GitHub's required approvals? | No, see the merge-gate result above this table. The merge gate is the required `PR Agents Approvals` check (Approvals: recommended ruleset). |
| Trust-split spike (runtime) | Can OpenCode run in a job with no GitHub write access, and can a second job post as the App? | Yes. The `agent` job's token got HTTP 403 on a comment attempt; `publish` posted as `pr-agents-reviewer[bot]`. A single-prompt review found both planted bugs in PR #4. |
| CI-event spike (event router) | Does `workflow_run` see a failed Actions CI run on a PR? | Yes. It fired with the PR number and head SHA, and `pr-agents-steward[bot]` commented. |
| OpenCode orchestration spike | Can code drive parallel OpenCode sessions, and where are tokens and cost? | Yes, in 2 ways. 3 parallel `opencode run --format json` finders: 14 s wall; `opencode serve` + `@opencode/client` with 3 parallel sessions: 11.5 s wall, server ready in 0.6 s. Tokens were 0 at first because the provider returned no usage; after OCP v3.45.0 (13 Dec 2026) the provider returns usage in normal and streaming mode, and OpenCode reports input, output and cache-read tokens per step. With Claude list prices in `opencode.jsonc`, OpenCode computes the cost of each session correctly (checked by hand for 8 sessions). Parallel `opencode run --standalone` processes failed once with "Standalone server exited before reporting readiness"; one `opencode serve` with parallel sessions did not fail. |
| Job start-up spike | How long does the 4-job run model take without model calls? | 4 jobs: 47 to 64 s (3 runs). 3 jobs (`route` merged into `prepare`): 37 to 39 s. Queue wait per job: 1 to 3 s. The `agent` job (checkout + OpenCode install): 15 to 20 s. |
| Eval spike (offline replay) | How does a prompt change start an eval, and where are the results? | A push to `main` on the prompt or config paths starts the `Spike S7 eval` workflow. It upserts 3 planted cases from `cases.json` into the Langfuse dataset `pr-agents-reviewer-planted`, then runs `dataset.runExperiment`. The task checks out each case's head in a git worktree, runs 2 Sonnet 5.5 finders and an Opus 5.5 verifier through `opencode serve`, and returns the findings. Item scores (precision, recall, false positives, cost) and run scores (average precision, average recall, total cost) go to Langfuse Cloud with traces, and the run name is `<commit SHA> <event>`. Result: precision 1.0, recall 1.0 on all 3 cases (2 planted bugs found, the clean refactor gave no findings), $0.089 for the run, about 3 min per workflow. `message.list` returns the newest message first. |

**Facts for the build:**
- OpenCode v2: install with `npm install --global @opencode/cli`; run with `opencode run --standalone --model <provider>/<model>`; plain stdout is the final answer.
- Model provider: an OpenAI-compatible endpoint at `https://ocp.kovalchuk.win/v1` with a Bearer key, set in `opencode.jsonc` as a custom provider (`@opencode/ai/providers/openai-compatible`). It lists Claude models from `claude-haiku-5-5` to `claude-fable-5-2`. GitHub-hosted runners reach it.
- OpenCode permissions: `{ "action": "shell", "resource": "*", "effect": "deny" }` gives Reviewer no shell.
- Model prices: each model in `opencode.jsonc` has `"cost": { "input": 2, "output": 10, "cache": { "read": 0.1, "write": 2.5 } }` (USD per 1M tokens; this is Sonnet 5.5). The Console API shape `cost.text.input.price` is not valid in the config: it makes the model unavailable. Claude list prices used: Fable 5.2 8/40 (cache read 0.20), Opus 5.5 4/20 (0.20), Sonnet 5.5 2/10 (0.10), Haiku 5.5 0.10/0.50 (0.01; 0.50/2.50 over 100K tokens); cache write = 1.25x input.
- Usage per session: in serve mode, read tokens and cost from `session.get`; `session.stats` adds up all sessions on the server.
- `actions/checkout` with `persist-credentials: false` works in a `permissions: {}` job on a public repo.
- App tokens in workflows: `actions/create-github-app-token@v2` with the App ID in a repo variable (`<AGENT>_APP_ID`) and the key in a secret (`<AGENT>_APP_KEY`); the model key is the secret `MODEL_API_KEY`.
- OpenCode server API (OpenCode orchestration spike): `OPENCODE_PASSWORD=<secret> opencode serve --hostname 127.0.0.1 --port 4096`; client `OpenCode.make({ baseUrl, headers: { authorization: "Basic " + base64("opencode:<secret>") } })`. `session.create({ location: { directory } })`; `session.prompt({ sessionID, text })` returns the user message at once and the work continues; `session.wait({ sessionID })` waits for the end; `message.list({ sessionID })` returns `data[]` with `type: "assistant"` items and `content[]` text parts; `session.stats` returns steps, tool calls, tokens and cost.
- `opencode run --format json` events: `step_start`, `tool_use`, `text`, `step_finish` (tokens and cost are on `step_finish`).
- Not tested: the full find/verify/rank pipeline on large PRs, fork PRs, the recommended ruleset of Approvals.

## Open questions

- [x] Where does it run: in GitHub Actions, with no hosted service in v1 (runtime, event router). Self-hosted runners are allowed only if ephemeral.
- [x] Models per stage: the "balanced" defaults in the model config; levels in Reviewer: review level. Provider: the OCP endpoint from the spike.
- [x] Bot names: `pr-agents-reviewer`, `pr-agents-steward`, `pr-agents-approvals` (no public App or account had these names on 13 Dec 2026). A public App named `pr-agents` already exists.
- [x] Comment prefix: `@pr-agents` with free text routed in 3 layers (comment commands). Rejected: `@pr` (a real GitHub user), per-agent slash commands (too long without autocomplete; GitHub does not autocomplete bot names or custom commands).
- [x] Merge gate: the required `PR Agents Approvals` check (merge-gate test result).
- [x] Repo visibility: all public, GitHub Free plan. The `pr-agents` repo with the reusable workflows must be public too, so public repos can call its workflows.
- [x] Config file names: `.pr-agents/` only (`approvals.yml`, `steward.md`, `classifiers/`, `config.yml`). `.claude/` names were rejected: no Claude Ship repo to migrate, and Claude Code would load `.claude/skills/steward/SKILL.md` as a skill. `REVIEW.md`, `CLAUDE.md`, `AGENTS.md` and `.claude/rules/` are still read as shared project files.
- [x] Outcome store database: Supabase.
- [x] Repository layout: one monorepo `koval-yurko/pr-agents`, TypeScript on Node 24 (system design, section 3.1).
- [x] Eval seed and replay: the first cases are planted-bug PRs in the sandbox (about 10, at the start of epic Reviewer MVP); the offline replay is a new pipeline on Langfuse Cloud, tested in the eval spike. Later cases come from the review queue of the failed-case dataset.
- [x] Budget: per run Reviewer $3, Steward $6, Approvals classifiers $1; $40 per repo per month; no total cap (cost control).

## Sources

All pages were read on 12 Dec 2026.

- [Introducing Claude Ship](https://claude.com/resources/articles/introducing-claude-ship) (launch article, from the AlphaSignal issue of 24 Nov 2026)
- [Code Review](https://code.claude.com/docs/en/code-review.md)
- [Set up Code Review](https://code.claude.com/docs/en/code-review-setup.md)
- [Read and request reviews on a pull request](https://code.claude.com/docs/en/code-review-pull-requests.md)
- [Customize Code Review](https://code.claude.com/docs/en/code-review-customize.md)
- [PR Steward](https://code.claude.com/docs/en/pr-steward.md)
- [Work with PR Steward on a pull request](https://code.claude.com/docs/en/pr-steward-pull-requests.md)
- [What PR Steward can access](https://code.claude.com/docs/en/pr-steward-security.md)
- [Claude Approvals](https://code.claude.com/docs/en/approvals.md)
- [Claude Approvals policy file reference](https://code.claude.com/docs/en/approvals-policy.md)
- [Claude Approvals classifiers](https://code.claude.com/docs/en/approvals-classifiers.md)
- [Building Bugbot](https://cursor.com/blog/building-bugbot) and [Bugbot learning](https://cursor.com/blog/bugbot-learning) (resolution rate, learned rules)
- [Greptile: training the learning system](https://greptile.com/docs/code-review/training-the-learning-system) (addressed rate)
- [Why emojis suck for reinforcement learning](https://dev.to/coderabbitai/why-emojis-suck-for-reinforcement-learning-clc) (limits of reaction feedback)
