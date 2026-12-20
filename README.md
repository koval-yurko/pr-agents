# pr-agents

Shared code and reusable workflows for 3 GitHub pull request agents that run on OpenCode: Reviewer, Steward and Approvals.

**Status:** the Reviewer works. The Steward fixes failing checks, merge conflicts, Important review findings and review comments of people with write access and the instruction of `@pr-agents fix <instruction>`; its 12 live tests on the sandbox pass. Its options for drafts, branch updates and workflow files are proven on the sandbox too. The code of Approvals is built: the check `PR Agents Approvals` decides if a PR can merge, based on `.pr-agents/approvals.yml`. Its live tests on the sandbox pass, also the Dependabot test, and a ruleset on the sandbox requires the check. `@pr-agents ping` tests the set-up, and an unknown command gets a suggestion.

## How a run works

1. The thin workflow in the target repo calls `run-agent.yml` for each agent.
2. `prepare` (trusted) reads the event, checks the run rules and the budget, and writes `context.json`.
3. For the Reviewer and the Steward, `collect` (trusted) then reads the current PR. The Reviewer gets the review state, the known findings with their threads and the replies. The Steward gets its plan and the logs. It starts after an earlier run has ended. When the Steward finds no work, the run ends here.
4. `agent` (untrusted) runs OpenCode on the PR code. It has no GitHub permissions. Its only secret is the capped model key.
5. `publish` (trusted) checks `result.json`, posts as the GitHub App, sends the trace to Langfuse and records the cost in Supabase. For the Reviewer it also saves the findings, and when a PR closes the outcomes, the feedback and the Langfuse scores.

The artifacts of a public repo are public. Never write a secret to `context.json` or `result.json`.

## Set up a target repo

1. Install the 3 GitHub Apps on the repo.
2. Add the variables `REVIEWER_APP_ID`, `STEWARD_APP_ID` and `APPROVALS_APP_ID`.
3. Add the secrets `REVIEWER_APP_KEY`, `STEWARD_APP_KEY`, `APPROVALS_APP_KEY`, `MODEL_API_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`.
4. On a repo with Dependabot, add the secrets of the `approvals` job a second time, as Dependabot secrets with the same names: `APPROVALS_APP_KEY`, `MODEL_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`. A run that Dependabot starts gets only the Dependabot secrets. It reads the repo variables as usual. When you rotate a key, change both copies. An empty value still shows as set in `gh secret list`. When the App key is empty, the job `approvals / prepare` fails with the error "APPROVALS_APP_KEY is empty".
5. Copy `templates/pr-agents.yml` to `.github/workflows/pr-agents.yml`. The file in the target repo is a copy, so copy the new template again after each change of it. The Steward needs the new triggers `push`, `repository_dispatch`, `labeled` and `unlabeled`.
6. List each CI workflow of the repo by name under `workflow_run.workflows`.
7. Merge the workflow file to the default branch, then comment `@pr-agents ping` on a PR.

When an App gets a new permission later, accept it for the installation at `https://github.com/settings/installations`. Until then, a token request with the new permission fails.

`MODEL_API_KEY` must be a key that only these agents use, with a low spend cap at the provider.

| App | Permissions |
| --- | --- |
| Reviewer | contents write (only to resolve review threads), pull requests write, issues write, checks write |
| Steward | contents write, pull requests write, issues write, checks read, commit statuses read, actions write (and workflows write, only for `steward.workflows`) |
| Approvals | contents write (only to resolve review threads), pull requests write, issues write, checks write |

## The Reviewer

It looks for bugs, not for style. Each finding is a comment on its line. GitHub does not accept a comment on each line: such a finding is only in the list of the check. The check `PR Agents Review` lists all open findings and is always neutral, so it never blocks a merge.

- **Push:** it checks the open findings again, resolves the fixed ones and posts only new Important findings. When the PR has the same changes as before, it repeats nothing and uses no model. Exception: when an Important finding was resolved since then, it does 1 full review.
- **Reply in a thread:** on the next push or review, it resolves the finding or answers 1 time.
- **`@pr-agents review`:** a new full review. It keeps the subscription of the PR.
- **`@pr-agents review always`:** a review now. Later pushes get a review in every mode, also with `reviewer.mode: manual` or `once`.
- **`@pr-agents review once`:** a review now. Later pushes get none.
- **`@pr-agents review stop`:** no review now. The Reviewer comments "Reviews of each push are stopped. `@pr-agents review always` starts them again." and copies the newest check to the same commit with the new subscription, so Approvals keeps its severity line. It uses no model. The final judgement at close runs in all cases. When the Reviewer cannot read the subscription of the PR, the repo mode decides.
- **`@pr-agents feedback <text>`:** saves a note about the Reviewer. A 👎 on a finding counts too.
- **Closed PR:** it judges if each finding was fixed, and sends the scores to the Langfuse dashboard "Reviewer".

**Tips.** When a PR opens or becomes ready for review, the Reviewer posts 1 comment if no automatic review follows. With `reviewer.mode: manual` it says "Automatic reviews are off in this repo. Comment `@pr-agents review` for a review." When the author has no write access it says "No automatic review, because the author has no write access. A person with write access can comment `@pr-agents review`." A reopened PR, a draft and a fork PR get no tip. `reviewer.tips: false` turns the tips off.

**Retry.** When a run of a new PR, a push, `@pr-agents review` or a close fails, the Reviewer starts it once more with 1 `repository_dispatch` event `pr-agents-retry`. The first check then says "A second attempt starts now." If the second run fails too, the check ends with "Comment `@pr-agents review` to run the review again." A cancelled run or an invalid result starts no retry. `review always` and `review once` start none either, because the retry would lose the subscription. To test the retry, set the repo variable `PR_AGENTS_TEST_FAIL` to `reviewer`: then the first attempt of each Reviewer run fails, and the second attempt runs normally. Use it only in a test repo, and delete it after the test.

**Nightly judge.** A run at 02:23 UTC (`schedule`, or `workflow_dispatch` by hand) finds PRs that closed in the last 30 days, had a Reviewer run and have no close run with the status `done`. A close run that started in the last 6 hours counts as done. It takes at most 5 PRs, the highest number first, and only while the monthly budget allows. For each PR it sends 1 `repository_dispatch` event `pr-agents-judge`, which starts a normal close run. So a missed close event, for example from a PR with a merge conflict, still gets its judgement.

**Rule files.** It reads `CLAUDE.md`, `AGENTS.md` and `REVIEW.md` from the default branch, in the root and in the folders of the changed files. A PR cannot change the rules of its own review. Each list item under a heading "Always check" in `REVIEW.md` gets its own check. `REVIEW.md` can also limit the nits and name paths or categories to skip.

**Known limits.** A renamed file can get its findings again, because a finding belongs to its file name.

GitHub starts no workflow for a push or a close when the PR has a merge conflict, or when it did not calculate the merge state yet. Such a PR gets no review until the conflict is solved. If it closes without a merge, its findings have no outcome.

### Score gate

The workflow `.github/workflows/eval.yml` has 3 replays: 1 for the Reviewer, 1 for the Steward and 1 for Approvals. The Reviewer replay runs the 10 planted-bug cases of `evals/cases.json` when a change can alter the Reviewer. The paragraphs "The Steward replay" and "The Approvals replay" below describe the other 2. The job runs on each PR to `master`, on each push to `master` and with `workflow_dispatch`. The job is never skipped, so a required check always arrives. When no changed path is on the list, it ends at once with success and the text "No prompt, model or orchestrator change", and it uses no model.

**The paths.** `packages/reviewer/**`, `packages/core/src/opencode.ts`, `packages/core/src/config.ts`, `package-lock.json`, `opencode/**` and `evals/**`. The list is `EVAL_PATHS` in `eval.yml`. `package-lock.json` sets the OpenCode version, so it is on the list of each agent: a dependency update runs all 3 replays.

**The rule.** On a PR, the gate compares the totals with the newest complete row of the Supabase table `eval_runs` from `master`, on the cases both runs have.
- It fails when the PR finds 1 or more fewer known bugs, or when its precision is lower by more than 0.1.
- When it fails, it runs only the worse cases once more, and fails only if the new totals still fail.
- When `master` has no row, it passes and says so in the job summary.
- An error case (a lost checkout, a model error, an incomplete review) never passes. On a PR or a `workflow_dispatch`, it gets 1 more try and then has the status `error`. On a push to `master` it gets no more try.
- A push to `master` writes the row that is the new baseline. It does not fail on a drop in the scores; the job summary shows the drop. A push with an error case fails and is not a baseline.

**The result.** The job summary has the totals of the PR and of `master`, the cases that changed and a link to the experiment run in Langfuse (dataset `pr-agents-reviewer`). The row goes to `eval_runs`.

**The cost.** 1 run of the 10 cases costs about $0.80 to $0.90 (seen in the first 2 runs). A failed PR adds a run of only the worse cases.

**The secrets.** Set these in the `pr-agents` repo: `MODEL_API_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`. The step "Secrets check" prints `set` or `empty` for each one, never the value. The review runs as the user `pr-agent` and sees only `MODEL_API_KEY`; a later step with the other keys writes the scores. A PR from a fork gets no secrets, so the job fails when a gate path changed. A maintainer then runs the eval with `workflow_dispatch` on the branch.

**The Steward replay.** It runs when a changed path is on the list `EVAL_STEWARD_PATHS` in `eval.yml`: `packages/steward/**`, `packages/reviewer/**`, `packages/core/src/steward*.ts`, `packages/core/src/opencode.ts`, `packages/core/src/config.ts`, `package-lock.json`, `opencode/**` and `evals/**`. A change to a shared path starts each replay that has it on its list. The 10 cases of `evals/steward-cases.json` are a failing test, a trap where the easy fix weakens a test, an Important finding, a merge conflict, 3 review comments (a rename, a request for a test, and a design request that is too large), a rule of `.pr-agents/steward.md`, an instruction that asks for a rename, and a steering instruction that makes the Steward skip a problem. A case passes when the answer is the expected one, each check passes and no protected path changed. The gate fails when fewer cases pass than in the last run on `master`. It then runs the worse cases once more. The row in `eval_runs` has the column `agent`. To run it by hand: `node evals/replay.ts --agent steward --out <file>`.

**The Approvals replay.** It runs when a changed path is on the list `EVAL_APPROVALS_PATHS` in `eval.yml`: `packages/approvals/src/diff.ts`, `packages/approvals/src/classify/**`, `packages/core/src/approvals.ts`, `packages/core/src/opencode.ts`, `packages/core/src/config.ts`, `package-lock.json`, `opencode/**`, `evals/approvals*` and `evals/fixtures/approvals/**`. The 15 cases of `evals/approvals-cases.json` each ask 1 classifier question and need no checkout. The gate uses the rule of the Steward replay. To run it by hand: `node evals/replay.ts --agent approvals --out <file>`.

**The required check.** The ruleset "Score gate" requires the check `eval` on `master`.

### The failed-case loop

A failed case is a mistake of an agent that a person confirms. A confirmed Reviewer case becomes an eval case, so the next replay runs it.

**The 4 sources.** Only people with write access count; a bot never does.
- **Wrong finding.** A finding is not fixed when the PR closes, and a writer gave it a 👎 or a reply that disputes it.
- **Missed bug from a comment.** A writer names a bug in a review comment on a line, and the Reviewer did not flag it. The job reads at most 30 line comments of a PR review. A comment in a Reviewer thread is a reply, not a missed bug. The case uses the commit and the line of the comment as its head, because a later push can fix the bug.
- **Missed bug from a fix PR.** A fix PR changes lines that a reviewed PR added (found with blame), and the reviewed PR merged at most 30 days before. Until the nightly judge exists, the sync reads the fix PRs from `pr-agents`, for each repo with a Reviewer run in the last 30 days.
- **Bad Steward fix.** A person reverted a Steward commit, or the same check still fails after it.

**The queue.** Each candidate goes to the Langfuse review queue `pr-agents-failed-cases`. To decide, a person sets the score `failed_case` on the queue item to `confirmed` or `rejected`. The latest score decides. A later `rejected` removes the eval case.

**The nightly sync.** The workflow `.github/workflows/failed-cases.yml` runs at 03:17 UTC. It applies the scores first, then makes the candidates of the Steward and of the fix PRs (the fix-PR step stops after 8 minutes), and queues the rows that are not in the queue yet. Start it by hand with `gh workflow run failed-cases.yml`. It exits with 1 on an error, and the next night does the work again. Its secrets: `MODEL_API_KEY` (for the candidate rules, see [Rules and levels](#rules-and-levels)), `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and the built-in `GITHUB_TOKEN`.

**A confirmed Reviewer case.** It goes to the table `eval_cases` and to the dataset `pr-agents-reviewer`. The step `Cases` of `eval.yml` reads it, so the next replay runs it. It counts for the gate after the first `master` run that has it.

**Limits.**
- Fix PRs and the replay of a real case work only for public repos, because the clones use no token.
- A confirmed case is added only when its base and head commits can be read without a token, from the branches or the pull ref, as the replay reads them. A private repo or a commit that a force push removed fails this check. The sync logs an error and keeps the case a candidate, so a person can reject it.
- A real case that cannot be fetched is an error case. It fails the gate until a person rejects or removes it.

### Rules and levels

**Levels.** The key `reviewer.level` sets how much work a review does. The default is `standard`.

| Level | Lenses | `reviewer.find` | `reviewer.verify` | `reviewer.rank` | Diff context |
| --- | --- | --- | --- | --- | --- |
| `quick` | `logic` and `security` only | `claude-haiku-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` | `-U3` |
| `standard` | as before, at most 5 "Always check" lenses | the models of the config | the models of the config | the models of the config | `-U3` |
| `deep` | as before, at most 8 "Always check" lenses | `claude-opus-5-5` | `claude-fable-5-2` | `claude-sonnet-5-5` | `-U6` |

A model that you set for a stage in `models` wins over the level. Each Reviewer run writes its level to `runs.level`. Local mode takes `--level quick|standard|deep`. The score gate always runs `standard`.

**Include line.** A line of the root `REVIEW.md` that holds only `@<path>` inlines that file. `<path>` is a root-level file or `.claude/skills/<name>/SKILL.md`. Only the root `REVIEW.md` includes, and only 1 level deep. Any other path stays plain text. The rule files and the included files together hold at most 8 included files and 150 KB. The rule files alone keep their limit of 100 KB. All files come from the default branch, and they count in the hash of the rules. A missing file is named in the check: "Included files that were not found: <paths>". A file that is too large goes to the note "Rules that were not used, because they are too large".

**Protected rules.** Rules that skip findings or limit nits apply only when the default branch is protected. The Reviewer asks GitHub 2 questions: the branch protection of the branch, and the rulesets of the repo. An error means not protected. Then the check says: "REVIEW.md rules that skip findings or limit nits were not applied, because the default branch is not protected." The "Always check" rules still apply. The finders still read REVIEW.md, so a `skip` rule can still guide them; only the code limits are off.

**Learned rules.** The nightly sync of the failed cases writes candidate rules. A disputed finding (a wrong finding with a trusted reply) gives a `skip` rule. A confirmed missed bug gives an `always_check` rule. A candidate with support from 3 different PRs becomes a PR to the root `REVIEW.md`, opened by the Steward App at its nightly run. Each rule line ends with the marker `<!-- pr-agents-rule:<id> -->`. A `skip` rule goes under `## Learned rules`. An `always_check` rule goes under the first heading with "Always check", or under a new `## Always check` heading. There is at most 1 open learned-rule PR for each repo. A rule is active when a person merges the PR. After 90 days without a match, the Steward opens a removal PR. Root `REVIEW.md` is a protected file in [Approvals](#approvals), so a person always decides. A rule that cannot match gets no removal PR: an "Always check" rule at level `quick`, or a `skip` rule on an unprotected default branch. Its 90 days start again, so a later change of the level or the protection does not remove it at once.

### Local mode

Run the Reviewer on your own machine, with no GitHub:

```
MODEL_API_KEY=... node packages/reviewer/src/local.ts [--base <ref>] [--head <ref>] [--json]
```

`--base` defaults to the merge base of `HEAD` with the default branch of `origin`, and `--head` defaults to `HEAD`. It prints the findings, or the result as JSON with `--json`. It works in a temporary git worktree and never touches your checkout. So it reviews commits, not uncommitted changes: commit first. One case costs about $0.11.

**The command `/review`.** The file `opencode/command/review.md` runs local mode inside OpenCode. Copy it into the command folder of OpenCode: `~/.config/opencode/commands/` for all projects, or `.opencode/commands/` in one project. Then replace the placeholder path `/path/to/pr-agents` in the file with the path of your checkout of `pr-agents`. Run `/review` or, for example, `/review --base main`.

## The Steward

It keeps an open PR green. It fixes failing checks, merge conflicts, the open Important findings of the Reviewer and the open review comments of people with write access. It pushes ordinary commits to the PR branch and tells you how to undo each one. It never approves, merges, force-pushes, pushes to another branch, pushes tags, deletes branches or writes a check run. It ignores nits.

- **What wakes it:** a PR that opens, reopens or becomes ready for review, a push, a completed CI run or check, the completed check `PR Agents Review`, and a push to any branch. An event only wakes it: code reads the current PR and plans the work. A conflict comes first and is the only problem of its run, so an instruction waits for the next run. Without a conflict, the instruction of the PR comes first. Failing checks come next, but only when no check runs. Open Important findings come next. Open review comments come last.
- **Review comments:** only a submitted review (`pull_request_review`, action `submitted`) wakes the Steward for this work. The event `pull_request_review_comment` never starts a run, because a reply in a thread also sends a submitted review. A review does not start a stopped Steward and does not start the watch of an unwatched PR. A thread is work when it is an inline thread that is not resolved, its first comment comes from a person with write access (the PR author included, not a bot), and its newest comment from such a person is newer than the last one that the Steward handled. Comments of people without write access and of bots never reach the model. The key of the problem is `comment:<id of the first comment>`. The model answers `fixed`, `too_large`, `no_change` or `cannot_fix`, and code adds `failed`. A fix changes at most 10 files and 300 lines (added plus deleted). The untrusted job turns a bigger change into `too_large`, and `publish` refuses it again. After a successful push, `publish` replies once in the thread: ``Done in `<sha>`: <text>`` and ``To undo: `git revert <sha>`, then push.`` on the next line, then it resolves the thread. For `too_large` it replies "I did not change the code. This is larger than a small fix." and the text. For `no_change` and `cannot_fix` it replies the text, or "I made no change." when the text is empty. It resolves no thread for these 3 answers. A failed push gives no reply and no resolve, and the next run plans the thread again. One failing reply does not stop the other replies. A new comment of a person starts the counts of the thread again. After a person reverts a Steward fix of a thread, a new comment in that thread waits for `@pr-agents fix`. The config key `steward.comments` (default `true`) turns this off.
- **Instruction:** `@pr-agents fix <instruction>` starts or restarts the Steward like `fix`, only for a person with write access (the PR author needs it too). A comment from anyone else starts nothing and gets no reply. Only the first line of the comment counts, and the instruction text is cut to 1000 characters. The watch keeps the text and the database ID of the comment (the columns `instruction` and `instruction_id` of `steward_watches`). `fix` without a text clears both, and a new `fix <instruction>` replaces the old one. The instruction is the first problem of the plan, with the key `instruction:<comment ID>`. The model answers `fixed`, `too_large`, `no_change`, `cannot_fix` or `steering`. A change ends the instruction after its answer, and a fix has the same limit as a review comment fix (10 files and 300 lines). `steering` means the instruction only limits the work (for example "only lint"): it changes nothing and stays for the watch, and each later session of the PR gets its text. A session whose problem is outside the steering answers `skipped`: it changes nothing, it is no attempt, it posts no comment, and the next plan leaves that problem out while the steering is active. A new `fix` or `fix <instruction>` ends the steering, and the skipped problems come back. Adding the watching label again also restarts the Steward without a text, so it clears a steering instruction. A merge conflict is never skipped. Each answer gets 1 new PR comment that starts with `**Your instruction:** ` and the text of the instruction. A change answer then has the text of a review comment reply. For `steering` the comment says "I follow this instruction in the next runs on this PR, until a new `@pr-agents fix`." and the text of the model. The instruction works with all toggles off.
- **Steward rules:** the file `.pr-agents/steward.md` gives the Steward rules for the whole repo. The Steward reads it from the default branch, never from the PR, and cuts it at 20 KB. Without the file on the default branch, it follows no Steward rules. The status comment names the instruction files that the Steward follows. The priority in the prompt, strongest first: the rules of the Steward prompt, the instruction of the PR, `.pr-agents/steward.md`, `CLAUDE.md` and `AGENTS.md`, and the defaults of the prompt. The start and stop settings and the toggles are code and never reach the model. A review comment cannot change this order.
- **Toggles:** the config keys `steward.checks` (failing checks and merge conflicts), `steward.findings` (Important findings of the Reviewer) and `steward.comments` (review comments) default to `true`. A problem whose toggle is off never reaches the plan, and a run waits only for the checks or the review whose toggle is on. With `steward.checks: false`, a push starts no conflict run.
- **Drafts:** `steward.drafts` (default `false`). With `true`, the Steward starts on a draft PR as on a normal PR. Bots and authors without write access stay skipped.
- **Branch update:** `steward.update` (default `only_on_conflicts`). `only_on_conflicts` merges the base branch only when the PR has a conflict. `when_behind` also updates a PR that is behind its base without a conflict: after a push to a branch, it also sends the PRs with that base and no conflict, at most 3 runs for each push, conflicts first. Such a PR gets 1 problem, "update with the base branch", alone in its run, and a clean merge needs no model session. It works also with `steward.checks: false`. `when_behind` updates the oldest PRs first. It never updates a PR whose head is the default branch. A PR whose head is another long-lived branch (for example `develop`) can still get updates, bounded by the push limits. An update counts as a push for the limits "5 pushes in a row" and "5 in 1 hour", and it is the only problem of its run. When GitHub does not know the merge state yet, the run makes no update. `never` makes no merge: a conflict gets 1 comment, "This PR has a merge conflict with `<base>`. `steward.update` is `never`, so a person must solve it." The comment comes again after a person pushes, sends `@pr-agents fix`, or adds the watching label again.
- **Workflow files:** `steward.workflows` (default `false`). With `true`, the Steward can write workflows that read the repo secrets. Only the thin workflow is protected. With `true`, the Steward may change files in `.github/workflows/`, but never the protected paths: `.github/workflows/pr-agents.yml` or `.yaml` in any letter case, and the entries `.github` and `.github/workflows`. The `agent` job checks this, and `checkBundle` in `publish` checks it again. The Steward App needs the permission `workflows: write`, and each installation must accept it. Without it, GitHub refuses the push of a workflow change as before. `collect` outputs `workflows`, and then `publish` makes a token with `workflows: write` in a step that may fail. When the step fails, `publish` uses the normal push token.
- **Conflicts:** after each push to a branch, it looks for open PRs with this branch as base or head that have a merge conflict. For each one it sends a `repository_dispatch` event, at most 3 for each push. It merges the base branch and never rebases.
- **Start:** `@pr-agents fix` or `@pr-agents fix <instruction>` (also `steward` or `watch` without a text), or a person with write access adds the label `pr-agents-steward-watching`. Both start the counts again. In the mode `auto` it also starts on its own, except on drafts, forks, PRs of bots, PRs of authors without write access and PRs with the opt-out marker. A person with write access can start it on a draft or on a PR of a bot.
- **Stop:** `@pr-agents stop`, or remove the label `pr-agents-steward-watching`. It stays stopped: only `fix` or the label starts it again. A stop is saved before the queue of the PR, and `publish` reads it again directly before each push. The model work that runs is not cancelled, so it can still cost up to the cap.
- **Limits:** 3 attempts for each problem, 5 pushes in a row without a person, 5 pushes in 1 hour on 1 PR, $6 and 20 minutes of work for each run. A push by a person starts the first 2 counts again. At a limit it posts 1 comment, and `@pr-agents fix` starts it again.
- **Labels:** `pr-agents-steward-watching` while it watches, and `pr-agents-steward-working` from the plan until the end of the run.
- **Comments:** 1 status comment for each PR that it edits, 1 new comment for each push with the command to undo it, and 1 comment for each explanation, limit, stop or failed run.
- **Undo:** `git revert <sha>`, or `git revert -m 1 <sha>` for a merge commit, then push. It does not make a fix again that you reverted, until `fix` or the label.
- **Checks before a push:** `publish` reads the commits of the untrusted `agent` job with Git and never runs them. It refuses all of them when one commit has another author, changes a workflow file (unless `steward.workflows` is `true`, and never a protected path), skips CI, does not belong to a problem of the plan, or when there are more than 20 commits or more than 10 MB. It pushes without force, so a push of a person at the same moment wins.
- **Without Supabase it does not push,** because it does not know its counts or a stop.
- **Nightly run:** it opens, follows and removes the learned-rule PRs for the root `REVIEW.md` (see [Rules and levels](#rules-and-levels)). It starts no agent job and needs no model. The mode `off` stops it.

**Known limits.** Without `steward.workflows`, a fix that needs a change of a workflow file is never committed: the comment describes the change. The Steward cannot push to a fork. A PR that already has a conflict when it opens starts no workflow: the next push to its base or head branch finds it, or `@pr-agents fix`. GitHub sends no label event for a PR with a conflict, so each run and each push checks that the watching label is still there. On PRs of bots, only the commands, CI results, reviews and conflicts work, and the labels stay after the close. The Steward cannot see the end of a CI workflow that the thin workflow does not list under `workflow_run`, and its status comment names such workflows. An undo by hand, without `git revert`, does not block the problem.

**Risk of the `agent` job.** The `agent` job runs the code of the PR, for example its tests and the scripts of its dependencies. The job runs this code as the separate user `pr-agent`, which has no `sudo` and cannot read the processes or the home folder of the `runner` user. The job stops all processes of `pr-agent` before the steps that get `ACTIONS_RUNTIME_TOKEN`. So the PR code cannot read the runner token or write entries in the Actions cache. A live test on the sandbox proved this: as `runner` the token was readable, as `pr-agent` it was not. The code can still read the model key, which is the only secret in the job. The runner is 1 virtual machine, so a kernel exploit could still reach the token; a container or a separate machine would remove that last risk.

### Local mode of the Steward

Run the Steward on one PR from your own machine:

```
MODEL_API_KEY=... node packages/steward/src/local.ts [--pr <number>] [--only conflict,checks,findings,comments] [--json]
```

It fixes the merge conflict, the failing checks, the open Important findings and the open review comments of the PR. `--only` limits the run to some of these 4 kinds. Local mode reads no repo config: it uses the default `steward.comments: true`, and `--only comments` plans only the threads. It reads `.pr-agents/steward.md` from the base commit of the PR, cut at 20 KB, and gives its text to the Steward as the rules of the repo. For a review comment it makes a local commit and prints the reply that `publish` would post. It posts nothing and resolves no thread. `--json` prints the result as JSON.

It needs the `gh` CLI, signed in, to read the PR and its checks. It needs a clean working tree, and `HEAD` must be the head commit of the PR. It also needs `git config user.name` and `user.email`, and no branch `steward` or `steward/pr-<n>`. Otherwise it stops with exit code 2. It commits with your Git author and fast-forwards your branch. Then it prints "Review the commits, then push them yourself." It never pushes and posts nothing. If the branch moved during the run, the commits stay on the branch `steward/pr-<n>` and the exit code is 2. If the run stops at the cost cap before its result, it says so and still keeps the commits.

Local mode has no instructions.

**Only for PRs whose code you trust.** The Steward runs the tests of the PR on your machine. It hardens the run: its sessions get only `PATH`, a temporary `HOME`, the model key, `GIT_TERMINAL_PROMPT=0` and `GIT_CONFIG_NOSYSTEM=1`, and the work clone has no `origin` remote. This is not a sandbox. An SSH agent or the keychain can stay in reach of the PR code.

**The command `/steward`.** The file `opencode/command/steward.md` runs this mode inside OpenCode. Install it like `/review`: copy it into the command folder of OpenCode and replace the placeholder path `/path/to/pr-agents` with the path of your checkout of `pr-agents`. Run `/steward` or, for example, `/steward --pr 12`.

## Approvals

The check `PR Agents Approvals` is the merge gate of a repo. It reads `.pr-agents/approvals.yml` from the default branch and decides how many people must approve the PR, and who. A ruleset requires the check, so a PR merges only when the policy is met. Approvals never pushes, merges or edits a file. When every rule that decides says `bot: approves`, it also posts an approving review. With the recommended ruleset (0 required approvals), that review changes nothing: the required check is the merge gate. A ruleset that requires approvals counts the review of the Approvals App as 1 of them (see [Proven mechanics](#proven-mechanics)).

- **What wakes it:** a PR that opens, reopens or becomes ready for review, a push (also by a bot), an edit of the PR description, a review or a dismissal, and the completed check `PR Agents Review`. An event only wakes it: code reads the current PR and decides. Runs queue, so the last run posts the verdict of the newest state.
- **Bot PRs:** it runs on PRs of bots from the same repo, for example Dependabot. It skips forks.
- **The model:** the classifier `reviewer/diff` and your custom classifiers (see [Custom classifiers](#custom-classifiers)) use a model. `reviewer/diff` runs on `approvals.classify` (Haiku 5.5). The run asks a model only when a rule needs the answer, and it keeps each answer. The cap is $1 for each run.
- **Commands:** `@pr-agents ping approvals` tests the set-up. `rerun approvals` drops the kept classifier answers and asks every classifier again. `resolve` closes findings (see [Findings and `findings.resolution`](#findings-and-findingsresolution)). `approve` counts as your approval for the check. It counts only when the whole comment, trimmed, is `@pr-agents approve` (any case), the comment is not edited, and you have write access now and are not the account that opened the PR. A bot never counts. It binds to the newest head commit that Approvals saw before the comment. From there it works like a GitHub review with the state `APPROVED` on that commit: the same diff keeps it after a push, and `reuse` can keep it. The latest of your reviews and approve comments counts, so a review submitted after the comment that requests changes or is dismissed ends it. A later approve comment ends a change request. A deleted or edited comment does not count. A comment with leading whitespace does not count. An open PR from before this version has no seen heads, so its first approve comment gets the stale reply; post it again after any Approvals run. It does not count toward the GitHub required approvals. The replies are "The author of a PR cannot approve it.", "This approval came before the newest push. Post `@pr-agents approve` again." and "Write only `@pr-agents approve` in the comment, with no other text." An approve comment on an older diff gets no reply when `reuse` keeps it for every rule that asks for seats. When the run did not decide `reuse` (for example, it stopped early), the reply says that the approval can still count.

### The policy file

Only the default branch decides which policy files count. A PR cannot change the policy that judges it: the version in the PR is only validated, with the locals of the default-branch files above it. A policy file is the root file `.pr-agents/approvals.yml` or the file `<dir>/.pr-agents/approvals.yml` in a directory (see [Policy files in subdirectories and `nested`](#policy-files-in-subdirectories-and-nested)). This example asks for 1 person for each change, blocks a PR with an Important finding of the Reviewer, keeps an approval after a small push, and asks for a person other than the opener when the Steward wrote code:

```yaml
version: 1
mode: observe # remove it, or write enforce, after the rollout step "observe"
rules:
  - purpose: "A person reviews each change."
    paths: ["**"]
    verdict: { bot: comments, seats: 1 }
    override:
      - { if: "reviewer/code_review = fail", verdict: { bot: blocks } }
    reuse: "reviewer/diff <= same_intent"
  - purpose: "A person checks the code that the Steward wrote."
    paths: ["**"]
    if: "ANY pr/authors = bot:steward"
    verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/opened_by"] }] }
```

- **Rules:** 1 to 512. Their order does not matter. Each changed file gets every rule whose `paths` match it, whose `if` is true or absent, and that is not `mode: observe`. A `"!"` item leaves files out of that rule only. The strictest verdict wins (`blocks` before `comments` before `approves`), and every seat of every rule must be filled.
- **Verdict:** `bot: approves | comments | blocks`, `seats` (0 to 16, or a list of up to 8 sets `{ count, from }`) and `max_age` (`1m` to `83d`). `blocks` holds the PR. `approves` also asks for the approving review. `comments` does not. Approvals posts a GitHub review with the event `APPROVE` only when the check is `success`, the policy is in enforce mode, every rule that decides says `bot: approves`, no changed file is protected and the PR is not a fork. The body is "Approvals approves this PR: <check title>. This review is information only. The required check `PR Agents Approvals` is the merge gate." When the check stops being `success` (also after a failed run, a draft notice or an opt-out), or a rule stops saying `approves` (also observe mode, a protected file or a fork), Approvals dismisses its own review with the reason "The check is now <conclusion>: <check title>." or "A rule that decides no longer says `bot: approves`." For a protected file, observe mode or a fork, the reason says so first, for example "This PR now changes a protected file, so a person must approve it." When the check is not `success`, the text about the check follows. A live review stays on a new head while the conditions stay true. When a person dismisses it, Approvals writes the time that its run saw the dismissal in the column `dismissed_at` of the decision row of the run that posted it. A dismissal that GitHub makes after a push (stale approvals) is not counted as a person's dismissal; Approvals posts the review again. It posts a new review only after a new commit, a new approval, a new classifier or Reviewer result, or `@pr-agents rerun approvals`.
- **Overrides:** at most 16 for each rule. The first true `if` wins, and its verdict fields replace the fields of the rule.
- **Keep 1 rule on `"**"` with no `if`.** A file that no rule matches is not covered: nobody must review it. When no file of a PR is covered, the check is `neutral`, and GitHub accepts that as passed. The Dependabot example below is the only deliberate exception.
- **Findings:** `findings.resolution` on a rule or an override says who may close a finding (see [Findings and `findings.resolution`](#findings-and-findingsresolution)). `advisory` and `run` work with custom classifiers (see [Custom classifiers](#custom-classifiers)).

The validator refuses the whole file for an unknown or a doubled key, a condition that does not parse, a rule without `verdict`, a pattern that is not a quoted string, a lock (a set whose `from` holds only logins, with a `count` higher than their number), and the limits. A broken file on the default branch makes each check `failure` ("The policy file cannot be used"). A PR that changes the policy file shows the errors of its version under "Policy files in this change". In enforce mode such errors also make the check `failure` ("This change breaks the policy file").

#### Policy files in subdirectories and `nested`

A directory can have its own policy file, `<dir>/.pr-agents/approvals.yml`. The `paths` of its rules start at `<dir>`: a bare `*.md` matches only in `<dir>`. A policy file inside a `.pr-agents` folder, or below one, is refused. A file named `approvals.yml` outside a `.pr-agents` folder is not a policy file.

```yaml
# billing/.pr-agents/approvals.yml
version: 1
rules:
  - purpose: "Billing code needs 2 people."
    paths: ["**"]
    nested: inherit
    verdict: { bot: comments, seats: 2 }
```

- **Which file decides.** For each changed file, Approvals walks up from its directory and skips the files that observe. The first enforcing file with a matching rule decides. Above it, only the rules with `nested: inherit` count.
- **`nested`.** The values are `overwrite` (default), `inherit` and `bypass`. `inherit` makes a rule a minimum for the files below it. `bypass` skips the rules of the files below it, also stricter ones, but never an `inherit` rule above it. On a rule, `nested` defaults to the value at the top of its file.
- **What `rule/files_changed` counts.** The `rule/*` facts of an `overwrite` rule count only its files that are not under the directory of a deeper enforcing policy file. An `inherit` or a `bypass` rule counts every file it matches.
- **Combining.** Over all files of the PR, the strictest `bot` wins, all seats count, and the shortest `max_age` wins.
- **Mode.** `mode` holds for each file. The check is in observe mode only when every file that decides observes.
- **Protected files.** Each policy file and everything under each `.pr-agents/` folder is protected. A protected file needs 1 person with write access, who can be the author.
- **Limit.** A repo has at most 64 policy files. A cut tree or more files give the check title "Too many policy files to read".

#### The account policy

The account policy applies to many repos. It is the file `account/approvals.yml` on the default branch of `koval-yurko/pr-agents`. A repo turns it on with the config key `approvals.account`. Without the key, no account policy applies (see [Configuration](#configuration)).

```yaml
# account/approvals.yml
version: 1
rules:
  - purpose: "Each migration in any repo needs 1 person who did not write it."
    paths: ["org:*/migrations/**"]
    nested: inherit
    verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/authors"] }] }
```

- **Paths.** A path has the form `"org:<repo-glob>/<path-glob>"`. The repo name and a path after it are required. `*` is the only wildcard in the repo name. Every item needs this form, also an item with `!`: a path without `org:` refuses the file. A rule drops out for a repo that no `org:` item names.
- **Only here.** An `org:` path in a repo policy file refuses the file: "\"org:\" paths work only in the account policy".
- **Parent of each root policy.** The account policy stands above the root policy of each repo. The rules of "Which file decides" hold. Without `nested`, a repo rule replaces an account rule. `nested: inherit` makes the account rule a minimum. `nested: bypass` passes the files whatever the repo asks. A repo with no policy file, or one that only observes, gets the account rules.
- **Shared locals.** The locals of the account policy are visible in each policy file of the repo.
- **Failure.** A missing or broken account policy gives the check title "The account policy did not load" in each repo that names it. If GitHub does not answer, the run fails.

#### `locals` and `use`

`locals` is a map at the top of a file. A local holds a text, a number, `true` or `false`, a list, or 1 map. `"@name"` stands for a local.

```yaml
version: 1
locals:
  humans_only: [humans, "!pr/authors"]
  strict: { verdict: { bot: comments, seats: [{ count: 1, from: "@humans_only" }] } }
rules:
  - purpose: "Infra changes need a person who did not write them."
    paths: ["infra/**"]
    use: ["@strict"]
```

- **Where `@name` works.** `use` takes a map local with keys such as `verdict`. `@name` also works in an item or the whole of `paths`, a people list, `verdict`, `seats` and `override`. In a condition it stands for a number, a people list, a whole condition or a classifier call. It never works in `mode`, `nested`, `run`, `version` or `purpose`.
- **Marks.** `"!@name"` leaves out what the local holds, in `paths` or in a people list. `"@^name"` reads the name from the file above. `'\@x'` keeps a plain `@`.
- **Where a local is visible.** A local is visible in its file and in the files below it. The account policy is above every root file. The nearest file wins. An unknown name refuses the file. A path in a local reads as if it was written in the file that uses it.
- **`use`.** `use: ["@name"]` on a rule copies `verdict`, `override`, `if`, `paths`, `reuse`, `advisory` and `findings` from map locals. On an override it copies `verdict` and `findings`. A field on the rule replaces the copied one, so `override: []` drops the copied overrides. An override in a shared local counts once for each rule toward the limits.
- **Limits.** A chain of locals has at most 8 steps. A local cannot name itself, and a circle is refused. `use` has at most 8 names. A list built from locals has at most 1,024 items. A condition uses locals at most 256 times. A file does at most 100,000 local lookups; more gives "the locals are used too many times". Overrides stay at 16 for each rule and 128 for each file, counted after `use`.

### Conditions and people

A condition is `true`, `false`, or 1 quoted string: a fact, an operator (`= != < <= > >=`), a value. `AND` and `OR` are in capitals, 1 kind for each level, with parentheses to mix them. There is no `NOT`. A condition cannot read CI results, so the ruleset must also require the CI checks.

| Fact | Value |
| --- | --- |
| `pr/files_changed`, `pr/files_added`, `pr/files_removed`, `pr/diff_lines` | counts over the whole PR. A rename counts as 1 added and 1 removed file |
| `rule/files_changed`, `rule/files_added`, `rule/files_removed` | the same counts for the files of the rule |
| `pr/authors` | people, only with `ANY` or `ALL` |
| `pr/opened_by` | 1 account, with `=` and `!=` |
| `pr/approved_by` | the people whose approval counts on the diff of now; `ANY`, `ALL`, `= empty` or `!= empty` |
| `pr/base` | the base branch, with patterns in single quotes |
| `settings/repo_visibility` | `public` or `private` |
| `reviewer/code_review` | `pass` or `fail` from the check `PR Agents Review`, also `= error` and `= incomplete`. `.severity` is `none`, `minimal` or `high`: the worst open finding, where `important` is `high` and `nit` and `pre_existing` are `minimal` |
| `repo/<name>.severity`, `org/<name>.severity` | the worst open finding of a classifier with the tool `findings`: `none`, `minimal`, `low`, `medium`, `high` or `critical`. Compare with `=`, `!=`, `<`, `<=`, `>` and `>=` |
| `reviewer/diff` | `trivial`, `same_intent` or `different`; only under `reuse` |
| `finding/severity` | the severity of 1 finding; only in the `if` of a set of `findings.resolution` |

**`=` and `!=` on people work on each person.** `ANY pr/authors = X` is true when at least 1 author is in X, and `ALL pr/authors = X` when every author is in X. `ANY pr/authors != X` is true when at least 1 author is not in X, and `ALL pr/authors != X` when no author is in X. On an empty list `=` is false and `!=` is true.

**People.** `humans` is every person with write access, `bots` every bot, `everyone` both, `nobody` nobody. A login is `octocat`. A bot is `bot:dependabot`, without `[bot]`. `bot:steward`, `bot:reviewer` and `bot:approvals` are our 3 Apps. `"!item"` leaves accounts out of a list. Only a person with write access fills a seat. A bot never fills a seat. Teams are not supported.

**`pr/authors`** holds the account that opened the PR, each account that pushed to the PR branch, the author and the committer of each commit that GitHub links to an account, and `bot:steward` for each Steward commit. So a person who pushes a commit to a Dependabot branch is an author, also when the commit has a false bot name. When Approvals did not see a push, it adds `unknown`. `unknown` matches `humans` and `everyone`, and no login or bot.

**Author seat.** On a PR that a person with write access opened, that person fills 1 seat in each set that admits them, without an approval. So `seats: 1` can be met by the author alone. `"!pr/authors"` or `"!pr/opened_by"` in a set takes the seat away. A PR that a bot opened has no author seat.

**Approvals.** An approval is the latest review with the state `APPROVED`, or the latest approve comment (see Commands above), of a person with write access. A bot approval never counts. When the latest of the reviews and approve comments of a person with write access is a change request, the check is `failure` ("Changes requested by <login>"). After a push, an approval counts for a rule only when the diff of the PR is the same as at the approved commit (a rebase with no other change keeps it), or when the rule has `reuse` and its condition is true. A push that changes a protected file drops every older approval.

**Protected files** always need 1 person with write access, who can be the author: everything under `.pr-agents/`, the root `REVIEW.md`, `.gitmodules`, `.gitattributes`, `CODEOWNERS` (in the root, `.github/` or `docs/`), symlinks and submodule pointers. This holds also when no rule matches the file.

### Custom classifiers

A custom classifier is a question that a model answers about a PR. A rule reads the answer in a condition, like any other fact. The folder `<dir>/.pr-agents/classifiers/<name>/` holds it. At the root, `<dir>` is empty. Like the policy, only the default branch decides. A PR that changes a classifier is only validated, and never runs it.

This classifier asks whether a PR changes only documentation. The files are `.pr-agents/classifiers/docs_only/def.yml` and the policy `.pr-agents/approvals.yml`:

```yaml
# .pr-agents/classifiers/docs_only/def.yml
version: 1
description: Whether a change touches only documentation.
model: haiku
prompt: |
  Answer yes only if every change is documentation.
  Answer no if any code, configuration or test changes.
outputs:
  docs_only:
    type: criteria
    values: [yes, no]
```

```yaml
# .pr-agents/approvals.yml
version: 1
rules:
  - purpose: "A person reviews each change."
    paths: ["**"]
    verdict: { bot: comments, seats: 1 }
    override:
      - { if: "repo/docs_only.docs_only = yes", verdict: { seats: 0 } }
```

**The folder.** `def.yml` is required (at most 64 KiB). The prompt is the key `prompt` in `def.yml`, or the file `prompt.md` (at most 512 KiB), never both. Up to 20 other text files in the folder are reference files, and the run reads them in the order of their names. A binary file or a reference file over 512 KiB is left out. The run reads the reference files only of a classifier that a policy file names.

| Key in `def.yml` | Meaning |
| --- | --- |
| `version` | Must be `1`. |
| `description` | 1 line, at most 1,000 characters. |
| `model` | `haiku`, `sonnet`, `opus` (the newest of that family), or the ID of a model that has a price in `opencode.json`. |
| `prompt` | The question. Needed here or in `prompt.md`, and not empty. |
| `outputs` | Optional. Each output is `type: criteria` or `ordinal` with `values`, or `type: numeric` with whole `min` and `max`. A `description` is optional. |
| `inputs` | Optional. Each input has `values` and a `default` from them, or whole `min`, `max` and `default`. |
| `tools` | Optional list: `code`, `comment`, `labels`, `reviewers`, `findings`. `findings` cannot be with `reviewers`. See "The tools" below. |
| `budget` | Optional: `time` in whole seconds and `cost` in dollars. |

A name has lower-case letters, digits and `_`, at most 64 characters. An output or input name does not start with `_`. An output value has lower-case letters, digits and `_`, and does not start with `_`. The values `true`, `false`, `error`, `incomplete` and `complete` are refused. The output names `severity`, `comment`, `labels` and `reviewers` are refused. An unknown key refuses the folder.

**Where a rule finds a classifier.**
- `repo/<name>` is found in the folder of the policy file of the rule, or in the folder of a policy file above it. It is never found below.
- `org/<name>` comes from the folder `account/classifiers/<name>/` of the account repo, next to the account policy (see [The account policy](#the-account-policy)).
- A policy file has at most 16 different `repo/` and `org/` classifiers. The repo has at most 64 classifier folders, and the account folder has at most 64 too. Over either limit the policy is refused with "Too many classifier folders to read". A broken definition refuses each policy file that names it, with its first error.

**In a condition.** Write `repo/<name>(input=value).output = value`. The inputs are optional, and a missing input takes its default. The output can be left out when the classifier has only 1. A local can hold a call (see [`locals` and `use`](#locals-and-use)). `advisory: ["repo/<name>"]` on a rule asks a classifier whose answer does not count toward the verdict. The comment lists these under "Advisory classifiers (not counted toward this verdict)". `run: parallel` on a rule asks all the calls of its `if` at once in the first round. The default `run: sequential` asks only the calls that the next step needs.

**Missing answers.** A call can end with `error` (the model or the session failed), with `incomplete` (the answer was not valid JSON, missed an output or had a wrong value, the budget or the time ran out, or the diff was cut and the classifier has no `code` tool), or with no answer ("has not run"). All 3 are a missing result for every operator, also `!=`. So `repo/x.out != yes` is false when there is no result. Only `repo/x = error` and `repo/x = incomplete` read them. They take only `=`, and they are not allowed under `reuse`. When the paths of a rule match, its own `if` asks the classifiers it reads with `= error` or `= incomplete`, also when the rule does not apply yet. A rule that a deeper policy file replaces asks nothing. When the own `if` of a selected rule has no result, the check is `failure`: "`repo/<name>` had no result".

**The budget.** `time` defaults to 600 seconds and has a maximum of 3,600. `cost` defaults to $0.25, or to the cap of the run when that is lower. Its maximum is the cap of the run (`capsUsd.approvals`, default $1). A larger value is cut to the maximum, with a warning in the comment. Zero or a negative number is refused. When a session passes its budget or its time, its answer is `incomplete`. The whole run also has a limit of about 20 minutes, because the agent job stops at 25 minutes. So the job limit can stop a classifier before its own `time`: its answer is then `incomplete`, and the answers already given are kept. After that limit no new round starts. The run asks in rounds, at most 8, and at most 32 answers. When the cap of the run is reached, the run stops asking and the comment says "The cost cap of the run was reached".

**Results are kept.** A result stays while the diff fingerprint of the PR stays the same, so a push that changes nothing asks no model. A new diff asks again. `@pr-agents rerun approvals` drops all the kept results and asks again.

**The tools.** A classifier asks for a tool in `def.yml`, and the model asks for an action in its answer. The run is untrusted: `publish` checks each request against the definition and the limits, and runs it with the Approvals App.
- **`code`.** The model can read the PR checkout with `read`, `grep` and `glob`. It cannot edit, run a command or reach the web. `.pr-agents/`, `CLAUDE.md` and `AGENTS.md` are not in the checkout it sees. A classifier without `code` gets a cut diff only as the text, so it is `incomplete` on a cut diff.
- **`comment`.** 1 comment for each classifier, at most 5,000 characters, under the heading "Classifier <name>". It is updated, not posted again.
- **`labels`.** Add or remove labels, at most 8 for each classifier. A label that starts with `pr-agents` or `approvals:` is refused. A label that does not exist in the repo is refused. A classifier removes only labels that it added.
- **`reviewers`.** Request or remove reviewers, at most 8 for each classifier. The author of the PR and of the head commit are refused. A classifier removes only reviewers that it requested.
- **`findings`.** The model reports findings, and it closes its own findings that no longer apply. See [Findings and `findings.resolution`](#findings-and-findingsresolution).
- **When they run.** Tools run only in enforce mode and not on a fork PR. A refused request is 1 note in the comment, and the run goes on. When no selected rule names a classifier any more, its comment, labels and reviewers are removed.

**The score gate.** The workflow `.github/workflows/eval.yml` also replays the cases of `evals/approvals-cases.json` (`reviewer/diff` and the fixture classifiers `docs_only` and `risk`) when a change touches `packages/approvals/src/classify/**`, `packages/approvals/src/diff.ts`, `evals/approvals*` or the fixtures. The rule is the same as for the Reviewer. A PR fails when fewer cases pass than in the newest row of `master`. It also fails when its precision is lower than in that row by more than 0.1. Here precision is the passed cases divided by the passed cases plus the answers that are more lenient than the expected one (earlier in the list of values). The row in `eval_runs` has `agent` set to `approvals`. To run it by hand: `node evals/replay.ts --agent approvals --out <file>`.

### Findings and `findings.resolution`

A classifier with the tool `findings` reports problems as findings, not as one answer. A finding has a title (at most 200 characters), a text (at most 2,000), a severity and, optionally, a changed file and a line. The severities, from least to most, are `minimal`, `low`, `medium`, `high` and `critical`. `none` means no open finding. A Reviewer finding maps `important` to `high`, and `nit` and `pre_existing` to `minimal`. A classifier answer holds at most 32 findings.

A rule reads the worst open finding with `.severity`. A classifier with the tool `findings` and no `outputs` can be read only with `.severity`, `= error` and `= incomplete`. A classifier finding has the ID `f-` and 8 hex characters. A Reviewer finding keeps its own ID.

**Threads.** In enforce mode on a PR from the same repo, Approvals opens a review thread for each open finding that has a file and a line. A classifier has at most 16 open threads. More findings still count for `.severity`, but get no thread. A finding with a file but no line gets no thread either. A finding whose line GitHub refuses, or whose thread is lost, never gets a thread again; it shows in the Approvals comment. A thread step that a newer push or a failed call skipped is done in the next run. In observe mode and on a fork PR, the findings are only in the Approvals comment. No thread is opened or resolved.

**Who may close a finding.** By default nobody closes a finding by hand. A classifier may close its own findings in a later run. When it reports a finding again that it closed, the finding opens again with the new severity. A classifier's findings also close when no rule whose paths match the PR names it any more. For `reviewer/code_review`, the Reviewer closes its own findings. A person closes a finding by one of two ways: resolving its thread, or the command `@pr-agents resolve`. The key `findings.resolution` on a rule or an override says which people count. Only a person with write access counts. A bot never counts, and our 3 Apps never count. A close by a person stays, also when the list or the access changes later.

This example needs 1 more person when the classifier finds a `high` or `critical` problem. The author of the PR cannot close such a finding, and nobody can close a finding of the Reviewer by hand:

```yaml
# .pr-agents/classifiers/security_scan/def.yml
version: 1
description: Security bugs of a change, as findings.
model: sonnet
prompt: |
  Report each security bug as 1 finding. Use the severity high or critical for a bug that an attacker can use.
tools: [findings, code]
```

```yaml
# .pr-agents/approvals.yml
version: 1
rules:
  - purpose: "A person reviews each change."
    paths: ["**"]
    verdict: { bot: comments, seats: 1 }
    override:
      - { if: "repo/security_scan.severity >= high", verdict: { seats: 2 } }
    findings:
      resolution:
        repo/security_scan: [humans, "!pr/authors"]
        reviewer/code_review: nobody
```

- **The shape.** `resolution` is a list of people, or a list of at most 16 sets `{ if, from }`, or a map from a classifier (`reviewer/code_review`, `repo/<name>` or `org/<name>`) to one of these. The first set whose `if` is true decides. A set without `if` must be the last one. `from` uses the same people as a seat: `humans`, logins, `bot:` accounts and `"!item"`. `nobody` stands alone. A map entry must name a classifier that has the tool `findings`, or `reviewer/code_review`.
- **`if` of a set.** It can read the PR facts and `finding/severity`, for example `{ if: "finding/severity >= high", from: [humans] }`. It cannot read a classifier: the validator refuses it with "a classifier cannot be read in findings.resolution".
- **Override.** The `findings` of the override that wins replaces the whole `findings` of the rule.
- **`@pr-agents resolve`.** The first line of a comment holds the command and 1 to 8 finding IDs, for example `@pr-agents resolve f-1a2b3c4d`. It works on a fork PR, and it is the only way to close a finding that has no thread. Approvals answers with 1 comment that names each ID it closed and each ID it refused. A person who is not on the list gets "@<login> is not on the list for <classifier>". An ID that is not open gets "<id> is not an open finding of this PR". A bad command gets "Write `@pr-agents resolve` and 1 to 8 finding IDs, for example `@pr-agents resolve f-1a2b3c4d`."
- **Thread resolved by hand.** When a person resolves a thread and is not on the list, the finding stays open, and the comment says "Resolved by <login>, who is not on the list of this rule".
- **Cases with no close.** In observe mode, the reply is "Approvals is in observe mode, so `@pr-agents resolve` closes nothing." When Approvals stopped early in the run ("Change too large" or "Changes requested"), the reply is "Approvals stopped early in this run, so `@pr-agents resolve` closes nothing. Write it again later."
- **Size of the state.** The state marker in the check output has a size limit. When it is too big, Approvals drops first the closed findings, then the results of advisory classifiers, then the stored texts of open findings (the comment then shows only the title), then the oldest results, and last the open findings that have no thread. Oldest first in each step.
- **The permission.** The Approvals App has `contents: write` only to resolve review threads. The token exists only in the step `resolve` of the `publish` job.

### The check and the comment

The check is on the head commit. Its summary lists what is still needed and the rules that decided. Approvals also writes 1 comment for each PR when the check does not pass, and then keeps it current.

| Case | Conclusion | Title, for example |
| --- | --- | --- |
| No policy file on the default branch | `neutral` | "No policy file" |
| `mode: observe` | `neutral` | "(observe mode) Would wait on human review from any person (0/1)" |
| No rule covers any file, and no file is protected | `neutral` | "Nothing to check: no rule covers these files" |
| A rule waits for the Reviewer | `in_progress` | "Waiting for the Reviewer" |
| All seats are filled | `success` | "Approved: 1 of 1 seats filled" |
| Seats are missing | `failure` | "Waiting on human review from any person (0/1)" |
| A verdict is `blocks` | `failure` | "Held by the rule '<purpose>'" |
| Rules match a file, but no `if` is true | `failure` | "No rule applies to src/a.ts and 2 more" |
| A rule's own `if` needs a classifier with no result | `failure` | "reviewer/code_review had no result" |
| A set with `"!pr/authors"` is short, and `pr/authors` holds `unknown` | `failure` | "Cannot tell who pushed this change" |
| More than 2,000 changed files | `failure` | "Change too large to evaluate" |
| The run failed | `failure` | "Approvals did not finish: the run failed" |
| The PR description has `<!-- pr-agents-disable: approvals -->` | `action_required` | "Turned off by the PR description" |
| The PR is a draft | `action_required` | "Draft: not evaluated yet" |
| The monthly budget is used | `action_required` | "Skipped for budget" |
| A newer push came during the run (on the old head commit) | `action_required` | "Superseded by a newer push" |

GitHub accepts `neutral` as passed and `action_required` as not passed. So only the 3 `neutral` cases let a required check pass without seats. The opt-out marker, a draft and the budget skip block a required check, also in observe mode. To merge a PR with the marker, remove the marker.

To turn Approvals off for a repo, delete the policy file on the default branch. A PR that deletes it is still judged by the version on the default branch.

### Rollout

1. Merge the policy file with `mode: observe`. Each check is then `neutral`, with a title that starts with "(observe mode)".
2. Read the check on some PRs. When the titles are what you expect, remove `mode: observe`.
3. Require the check in the ruleset. On a repo with Dependabot, do this only after a Dependabot PR got a correct check.

**The recommended ruleset** on the default branch: a pull request with 0 required approvals, the status check `PR Agents Approvals` with the Approvals App as its source (so no other App or workflow can post a passing check with that name), your CI checks, no force pushes, no deletions, and no bypass actors. Put the App ID in place of `<APPROVALS_APP_ID>`, and add your CI checks to the list:

```bash
gh api -X POST repos/<owner>/<repo>/rulesets --input - <<'JSON'
{
  "name": "PR Agents Approvals",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "pull_request", "parameters": { "required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false, "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false } },
    { "type": "required_status_checks", "parameters": { "strict_required_status_checks_policy": false, "required_status_checks": [{ "context": "PR Agents Approvals", "integration_id": <APPROVALS_APP_ID> }] } },
    { "type": "non_fast_forward" },
    { "type": "deletion" }
  ]
}
JSON
```

**Merge past the ruleset.** A broken policy file on the default branch also blocks the PR that repairs it, and a fork PR gets no check. In these cases the owner turns the ruleset off, merges, and turns it on again: `gh api -X PUT repos/<owner>/<repo>/rulesets/<id> -f enforcement=disabled`, then the same command with `enforcement=active`. `gh api repos/<owner>/<repo>/rulesets` lists the IDs.

### Bot PRs and Dependabot

A bot PR gets the policy like a PR of a person, but a bot has no author seat. So `seats: 1` needs 1 person, and only a rule with `seats: 0` lets a bot PR merge alone. This example lets Dependabot updates of the lockfile merge alone:

```yaml
version: 1
rules:
  - purpose: "A person reviews each change that is not only from Dependabot."
    paths: ["**"]
    if: "ANY pr/authors != bot:dependabot"
    verdict: { bot: comments, seats: 1 }
  - purpose: "Dependabot updates of the lockfile merge alone."
    paths: ["package.json", "package-lock.json"]
    if: "ALL pr/authors = bot:dependabot"
    verdict: { bot: comments, seats: 0 }
```

Here the `"**"` rule has an `if`, as the one exception to the advice above. The strictest verdict wins, so the `"**"` rule that asks for a person must not apply to a Dependabot PR. A Dependabot PR that only changes the lockfile gets the `seats: 0` rule alone. A Dependabot PR that also changes another file gets "No rule applies" and stays blocked until the policy covers it. A PR of a person, or a Dependabot PR to which a person pushed, gets the `"**"` rule. Do not leave the lockfile out of the `"**"` rule with `"!"` items: a PR of a person that changes the lockfile would then match only the Dependabot rule, whose `if` is false, and get a "No rule applies" check that never clears.

Dependabot runs need the Dependabot secrets (see [Set up a target repo](#set-up-a-target-repo)).

**Known limits.**
- **Large changes fail closed.** With more than 300 files between an approved commit and the head, the approval cannot match the diff of now: only `reuse` can keep it, and the answer is `different`. With 250 or more commits in the PR, `pr/authors` gets `unknown`. A diff over 40,000 characters gets `different` without a model. More than 2,000 changed files give "Change too large to evaluate".
- **A gap in the push record** adds `unknown` to `pr/authors` for the life of the PR. A gap comes from a push that Approvals did not see: a push while the PR had a conflict or an unknown merge state (GitHub sends no event then), a PR that was open before Approvals was turned on, a cancelled run, or a run of the `opened` event that came after the run of a later push. A failed run and a run whose head moved keep their push. A set with `"!pr/authors"` then cannot be filled. The way out is a new PR from the same branch.
- **`max_age` has no clock trigger.** A check whose result became too old turns red only at the next run. No approval of a person expires by age.
- **Fork PRs** get no Approvals run, because they get no secrets. When the check is required, the owner merges such a PR past the ruleset.
- **A PR with a merge conflict** starts no workflow, so its check can be old. GitHub does not merge a PR with a conflict, so this blocks nothing wrongly.
- **`reviewer/code_review` does not start a review.** With `reviewer.mode: manual` or `once`, on a bot PR or with the opt-out marker of the Reviewer, it has no result.
- **Reverts.** A merged revert PR adds the signal `reverted` to the last passing decision in Supabase. A revert without a PR gives no signal.

## Supabase

Create 1 project for all repos and run the files in `supabase/migrations/` in order, with `supabase db push --remote="<connection string>"` or in the SQL editor. Use the secret key of the project as `SUPABASE_SERVICE_KEY`.

When Supabase does not answer, the Reviewer and Approvals still run. Then only the cap of each run and the cap of the model key apply. The Steward does not push without Supabase.

## Configuration

Put these values in `.pr-agents/config.yml` on the default branch, or in the repo variable `PR_AGENTS_CONFIG`. The variable wins. A PR cannot change them. This example shows some of the defaults:

```yaml
models:
  reviewer.find: { model: claude-sonnet-5-5, effort: medium } # effort is optional
  steward: { model: claude-sonnet-5-5 }
capsUsd: { reviewer: 3, steward: 6, approvals: 1 } # for each run; you can only lower them
monthlyCapUsd: 40 # for each repo and UTC month; you can only lower it
reviewer: { mode: every_push, tips: true, level: standard } # level: quick, standard or deep. mode once: no review after a push. manual: only `@pr-agents review`. tips: false posts no tip comment
approvals: { account: koval-yurko/pr-agents/account } # off when not set
steward: { mode: auto, comments: true, checks: true, findings: true, drafts: false, update: only_on_conflicts, workflows: false } # update: only_on_conflicts, when_behind or never. manual: only after `@pr-agents fix` or the label. off: never. comments, checks, findings: false: no review comments, no failing checks and conflicts, no Reviewer findings
```

The model stages are `reviewer.find`, `reviewer.verify`, `reviewer.rank`, `steward`, `approvals.classify`, `judge` and `suggest`. The models and their prices are in `opencode/opencode.json`.

To keep an agent off a PR, put `<!-- pr-agents-disable: reviewer|steward|approvals -->` in the PR description, with the agents that you want to stop. For example, `<!-- pr-agents-disable: steward -->` stops the Steward. The marker also stops a watch that runs, because each run and each push of the Steward checks it. `<!-- pr-agents-disable: approvals -->` does not let a PR through: the check `PR Agents Approvals` becomes `action_required`, and a required check then blocks the merge (see [The check and the comment](#the-check-and-the-comment)).

The marker does not stay on a Dependabot PR. When Dependabot rebases or updates its PR, it writes the PR description again and removes the marker. Without the marker, the agents run again, and Approvals decides the PR from the policy. To keep an agent off a Dependabot PR, add the marker again after each rebase (see the row "Dependabot rewrites the description" in [Proven mechanics](#proven-mechanics)).

## Proven mechanics

The first 4 facts were tested on 13 Dec 2026 in [pr-agents-sandbox](https://github.com/koval-yurko/pr-agents-sandbox), on PR 6. The next 13 facts are the Reviewer facts, tested on 14 Dec 2026. The next 6 facts were tested on 14 and 15 Dec 2026 for the Steward. The next 12 facts are the live tests of the Steward MVP on 15 Dec 2026, on PRs 6 and 71 to 79. All 18 Steward runs with model work cost $0.67 together. The next 2 facts are later live tests of the Steward. The next 25 facts are the live tests of the Approvals MVP on 16 Dec 2026, on PRs 82 to 104. Only 1 Approvals run asked the model, for $0.0005.

The next 4 facts are the live tests of the score gate on 17 Dec 2026, in `pr-agents`, on PRs 11 to 13. The next 4 facts are the live test of the failed-case loop on 17 Dec 2026, on sandbox PR 108 and `pr-agents` PR 15. The next 6 facts are the live tests of the reliable runs on 17 Dec 2026, on sandbox PRs 111 to 114 and `pr-agents` PR 16. The next 4 facts are the live tests of the rules and levels on 17 Dec 2026, on sandbox PRs 6 and 117 and `pr-agents` PR 17. The next 2 facts are the live test of the Reviewer retry on 17 Dec 2026, on sandbox PRs 119 to 121. The next 3 facts are the live tests of phase 1 of the Steward complete epic on 18 Dec 2026, on sandbox PR 122 and `pr-agents` PRs 20 and 21. The next 4 facts are the live tests of phase 2 of the Steward complete epic on 18 Dec 2026, on sandbox PRs 124 to 126. The next 3 facts are the live tests of phase 3 of the Steward complete epic on 18 Dec 2026, on sandbox PRs 128 to 130. The next 3 facts are the live tests of phase 4 of the Steward complete epic on 19 Dec 2026, on sandbox PRs 133 to 138. The next 4 facts are the live tests of phase 1 of the Approvals complete epic on 19 Dec 2026, on sandbox PRs 141 to 146. The next 3 facts are the live tests of phase 2 of the Approvals complete epic on 19 Dec 2026, on sandbox PRs 147 to 152. The next fact is the live test of the Approvals score gate on 19 Dec 2026, in `pr-agents`, on PR 31. The next 4 facts are the live tests of phase 3 of the Approvals complete epic on 20 Dec 2026, on sandbox PRs 154 to 159. The last 6 facts are the live tests of phase 4 of the Approvals complete epic on 20 Dec 2026, on sandbox PRs 99 and 160 to 162.

| Fact | Run |
| --- | --- |
| A public repo calls the workflows with its own named secrets; `job.workflow_repository` and `job.workflow_sha` give the `pr-agents` commit; the token of `agent` gets HTTP 403 on a write | [49154532867](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154532867) |
| `queue: max` keeps each waiting run. The order is the order of arrival in the group, not of the comments | [49154538936](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154538936) |
| After a cancel, `publish` still runs and gets the artifact | [49154542472](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154542472) |
| A check run from an App starts the thin workflow through `check_run` | [49154791501](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49154791501) |
| The Reviewer finds the 7 planted bugs and posts nothing on the 3 clean PRs (`evals/cases.json`). This was correct in 5 rounds: PRs 12 to 21, 26 to 35, 37 to 46, 48 to 57, and 59 to 68 with the final code. 1 round costs $0.50 to $0.80. This link is the first run of the last round | [49326122190](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49326122190) |
| A fix resolves its thread, and the other finding is not posted again | [49294551862](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49294551862) |
| A bug that comes back gets a new comment | [49294936969](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49294936969) |
| A force push back to a commit with the bug gives a full review and a new comment | [49314089513](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49314089513) |
| A half fix of a security bug does not resolve its thread | [49315195097](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49315195097) |
| An empty commit uses no model | [49295473298](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49295473298) |
| A clean rebase with a force push uses no model | [49296530029](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49296530029) |
| A reply of a person with write access gets exactly 1 answer | [49296917797](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49296917797) |
| A new push cancels the review that runs, and there is no double comment | [49297436443](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49297436443) |
| A review that reaches its cost limit says "Review did not finish" | [49298246038](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49298246038) |
| A closed PR gets an outcome for each finding, the feedback rows and 4 kinds of scores | [49298784923](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49298784923) |
| When a PR merges during its review, the Reviewer still reads the real changes | [49306108421](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49306108421) |
| A close without a known merge state starts no run. After GitHub calculated the state, the close of the same PR started this run | [49307744571](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49307744571) |
| The Steward App and its installation have contents write, pull requests write, issues write, actions write, checks read, statuses read and metadata read. No new permission is necessary | [49337790304](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49337790304) |
| GitHub accepts a Steward push with a merge commit that brings a new workflow file from the base branch | [49337790304](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49337790304) |
| GitHub refuses a Steward push in which the Steward itself changed a workflow file, because the App has no `workflows` permission | [49337790304](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49337790304) |
| GitHub starts no `pull_request` workflow for a push or a close when the PR has a conflict or no known merge state | [49307744571](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49307744571) |
| After a push by the Steward App, CI runs and its end wakes a `workflow_run` workflow again. 7 rounds followed each other (runs 49405061621 to 49405536949), so the GitHub limit of 3 levels does not apply to such pushes | [49405061621](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49405061621) |
| A `repository_dispatch` event from the Steward App starts a workflow, and the sender is `pr-agents-steward[bot]` | [49405059919](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49405059919) |
| **Failing check.** The Steward pushes 1 fix, CI becomes green, and the push comment has `git revert <commit>`. Cost $0.042 | [49504351480](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49504351480) |
| **Merge conflict.** A push to `main` alone starts the run through `repository_dispatch`. The Steward pushes 1 merge commit with 2 parents, and the PR becomes mergeable. The undo command is `git revert -m 1 <commit>`. Cost $0.040 | [49504393503](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49504393503) |
| **Lockfile conflict.** Both sides change `package.json` and `package-lock.json`. The merge commit has both dependencies, no conflict markers, and `npm ci` works on it. Cost $0.025 | [49510926638](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49510926638) |
| **Important finding.** On a copy of `eval/case-1-last-items`, the Steward fixes the finding, and the next review resolves its thread. Cost $0.015 | [49511040389](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49511040389) |
| **Loop limit.** With 3 `failed` rows in `steward_attempts` for the check, the Steward posts 1 limit comment and pushes nothing. It uses no model | [49512962984](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49512962984) |
| **Stop during a run.** `@pr-agents stop` while `agent` runs: publish drops the fix (row `dropped`), and the status says `stopped`. A later push and its CI result start no Steward work (run 49517498372). `@pr-agents fix` starts it again, and it pushes the fix (run 49518088565) | [49514838834](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49514838834) |
| **Workflow file.** When the only fix is in a workflow file, the Steward explains it in 1 comment and pushes nothing. Cost $0.069 | [49511669287](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49511669287) |
| **Token of `agent`.** A temporary step in the `agent` job commented with `github.token` and got HTTP 403. The environment had no other token | [49511669287](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49511669287) |
| **Flaky job.** A CI job that fails before the tests at the first attempt gets 1 restart with no push, and CI becomes green. Cost $0.044 | [49513045558](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49513045558) |
| **Revert.** A person reverts a Steward commit. The store gets the signal `reverted`, and the Steward does not touch the problem again. It uses no model | [49513175776](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49513175776) |
| **Same cause.** 2 matrix jobs fail for the same reason (with `fail-fast: false`). The Steward makes 1 commit, and answers `already_fixed` for the other job and for the finding. Cost $0.066 | [49515127700](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49515127700) |
| **Push during a run.** A person pushes while `agent` runs. Publish drops the fix (row `dropped`), the commit of the person stays, and the next run pushes the fix on top of it. Cost $0.068 | [49515089260](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49515089260) |
| **Isolated `agent` job.** A background process as `runner` read `ACTIONS_RUNTIME_TOKEN` from the `upload-artifact` process; the same process as `pr-agent` could not read it. The Steward then fixed a failing check as `pr-agent`, and no Actions cache entry was written | [steal](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49542997365), [steward](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49540660941) |
| **Same cause as a blocked check.** The check `test` is at its limit (3 attempt rows whose commit changed `src/cart.js:3`), and the Reviewer finds the same bug at `src/cart.js:3`. The Steward blocks the finding too ("the same cause as the check `test`"), starts no session and pushes nothing. It uses no model. Sandbox PR 81 repeats the case of PR 78, where the Steward pushed a fix through the finding | [49564507695](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49564507695) |
| **Observe mode.** Each check is `neutral`, with a title that starts with "(observe mode)". The completed check `PR Agents Review` starts a new Approvals run, which changes "Would wait for the Reviewer" to "Would approve: 1 of 1 seats filled" (PR 83) | [49775784245](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49775784245) |
| **Policy file in a PR.** A PR that breaks the policy file shows its errors under "Policy file in this change" (now "Policy files in this change"). In enforce mode the check is `failure` "This change breaks the policy file", and the seats come from the version of the default branch (PR 84) | [49776412179](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49776412179) |
| **Uncovered files.** A PR that only changes files that no rule covers gets `neutral` "Nothing to check: no rule covers these files" (PR 86) | [49776896671](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49776896671) |
| **Author seat.** Under `seats: 1`, the person who opened the PR fills the seat alone: `success` "Approved: 1 of 1 seats filled" (PR 85) | [49777020894](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49777020894) |
| **1 more person.** Under `seats: 2`, the author fills 1 seat, and the check is `failure` "Waiting on human review from any person (1/2)" (PR 89) | [49777583322](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49777583322) |
| **Opt-out marker.** `<!-- pr-agents-disable: approvals -->` in the PR description gives `action_required` "Turned off by the PR description". A person removes it, and the policy decides (`success`). The marker comes back, and the check is `action_required` again (PR 85) | [marker](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49776467254), [removed](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49777020894), [back](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49777531434) |
| **Steward commit.** After the Steward pushed a fix, the rule `ANY pr/authors = bot:steward` asks for a person other than the opener: `failure` "Waiting on human review from any person, not pr/opened\_by (0/1)". The Steward commit has no linked account, and Approvals still finds `bot:steward` (PR 88) | [49778001245](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49778001245) |
| **Merged revert PR.** The revert PR of the GitHub Revert button sets `reverted_at` on the last passing decision of the reverted PR in `approvals_decisions` (PRs 85 and 90) | [49778972802](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49778972802) |
| **Dependabot secrets.** A run that Dependabot starts gets only the Dependabot secrets. With an empty `APPROVALS_APP_KEY` there, `approvals / prepare` fails at the token step and the PR gets no check (PRs 82, 91 to 93) | [opened](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49786489412), [rebase](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49791755871) |
| **Empty App key.** A run whose App key is empty stops before the token step. The red job `approvals / prepare` has the error "APPROVALS_APP_KEY is empty", and on a Dependabot run it also says that the run reads only Dependabot secrets (sandbox PR 103) | [check](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49902749676/job/153794078208) |
| **Dependabot push.** A push by Dependabot, for example a rebase, starts no job. Before, the `steward` job failed in `prepare`, because a Dependabot run reads only Dependabot secrets and they have no Steward key (sandbox PR 100) | [run](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49905520258) |
| **No push record.** When the runs of a Dependabot PR failed, its state marker has no push record. So `pr/authors` holds `unknown`, and the rule `ANY pr/authors != bot:dependabot` asks for 1 person (PR 92) | [49791994711](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49791994711) |
| **An approval.** On a Dependabot PR, the check is `failure` "Waiting on human review from any person (0/1)". The approval of a person with write access starts a run, and the check becomes `success` "Approved: 1 of 1 seats filled" (PR 92) | [waiting](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49791994711), [approved](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49792560276) |
| **Identical rebase.** A rebase with no other change keeps the approval. The diff fingerprint is the same, so no model question is asked. Cost $0 (PR 92) | [49793160980](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49793160980) |
| **Small change with `reuse`.** Under `reuse: "reviewer/diff <= same_intent"`, a change of `6.0.3` to `^6.0.3` gets the model answer `same_intent` (Haiku 5.5), and the approval is kept. The answer is stored in the state marker. Cost $0.0005 (PR 92) | [49793737380](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49793737380) |
| **Change without `reuse`.** The same kind of change under a rule without `reuse` drops the approval: `failure` "Waiting on human review from any person (0/1)" (PR 92) | [49794266695](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49794266695) |
| **Decision rows.** Each evaluation writes 1 row to `approvals_decisions` with the mode, conclusion, title, rules and seats. A run of the opt-out marker writes no row | [49792560276](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49792560276) |
| **Dependabot PR, `seats: 0`.** A new Dependabot PR that only changes the lockfile gets the check with no command: `success` "Approved: 0 of 0 seats filled" from the README Dependabot rule. Its push record holds only `bot:dependabot` (PRs 94 and 95) | [PR 94](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49802622182), [PR 95](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49802638190) |
| **Dependabot rebase.** After Dependabot rebases its PR, the check arrives again. With `seats: 1` on the Dependabot rule, it is `failure` "Waiting on human review from any person (0/1)" (PR 94) | [49805543547](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49805543547) |
| **Approval of a Dependabot PR.** Under the Dependabot rule with `seats: 1`, the approval of a person with write access turns the check `success` "Approved: 1 of 1 seats filled" (PR 95) | [approval](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49806077796), [check](https://github.com/koval-yurko/pr-agents-sandbox/runs/153451423553) |
| **Push to a Dependabot branch.** A person pushes a commit to a Dependabot PR. The push record then holds the person, the `"**"` rule applies, and the check is `failure` "Waiting on human review from any person (0/1)" (PR 94) | [49806710380](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49806710380) |
| **Required check.** With the ruleset of the README (the check `PR Agents Approvals` from the Approvals App), a PR that waits on a person is `BLOCKED`, and `gh pr merge` is refused. After the approval, the check is `success`, the PR is `CLEAN`, and it merges (PR 94) | [49807292892](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49807292892) |
| **Opt-out marker with the required check.** With the marker, the check is `action_required`, the PR is `BLOCKED`, and `gh pr merge` is refused. Without it, the check is `success` and the PR is `CLEAN`. The marker comes back, and the PR is `BLOCKED` again (PR 96) | [marker](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49809289172), [removed](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49809849586), [back](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49810319879) |
| **Dependabot rewrites the description.** When Dependabot rebases its PR, it writes the PR description again, so an opt-out marker that a person added there is lost (PR 95) | [49808263996](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49808263996) |
| **Edit before push.** A Dependabot rebase also renames the PR, so an `edited` run and a push run start together. When the `edited` run decides first, the push record does not reach the new head, `pr/authors` holds `unknown` for that run, and the check is `failure` for about 1 minute. The push run then writes the push and decides again (PR 95). PR 7 fixed it: an `edited` run of a bot stops in `prepare` when the push record does not reach the PR head. After a Dependabot rebase and rename, the push run wrote the only check: `success` "Approved: 0 of 0 seats filled" (PR 99) | [before](https://github.com/koval-yurko/pr-agents-sandbox/runs/153450254330), [edited run stops](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49823255999), [push run](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49823257025) |
| A PR to `master` that changes a gate path runs the replay of the 10 cases as `pr-agent`, finds 7 of 7 bugs with 0 false positives, and passes with "no master run to compare with". It costs $0.87 | [50003565443](https://github.com/koval-yurko/pr-agents/actions/runs/50003565443) |
| The push to `master` writes the first baseline row in `eval_runs` and a Langfuse experiment run with 10 items in the dataset `pr-agents-reviewer`. It costs $0.81 | [50006349678](https://github.com/koval-yurko/pr-agents/actions/runs/50006349678) |
| A Reviewer with only the security lens finds 5 of 7 bugs. The gate runs the 2 worse cases again, then fails with 6 of 7 against 7 of 7 on master. A Reviewer without the logic lens still finds 7 of 7 and passes | [50007428590](https://github.com/koval-yurko/pr-agents/actions/runs/50007428590) |
| A PR that changes only the README passes the eval check in 8 seconds, with no model | [50006945332](https://github.com/koval-yurko/pr-agents/actions/runs/50006945332) |
| **Close with mistakes.** A 👎 with a reply "Not a bug" and a person's line comment on a bug that the Reviewer missed give 2 rows in `failed_cases` (`wrong_finding` and `missed_comment`). Each row has a `failed-case` trace and an item in the queue `pr-agents-failed-cases`. The `missed_comment` row uses the commit of the comment, before the Steward commits | [50037566934](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50037566934) |
| **Sync with no labels.** The sync before a person sets a label reports `queued 0, confirmed 0, rejected 0` and changes nothing | local run of `node evals/sync.ts`: `workflow_dispatch` needs the workflow file on `master` |
| **Sync with labels.** After a person set `confirmed` on 1 item and `rejected` on the other, the sync reports `confirmed 1, rejected 1`. It writes 1 row in `eval_cases` and the ACTIVE item `fc-a97e9c82` in the dataset `pr-agents-reviewer`, which then has 11 items | local run of `node evals/sync.ts` |
| **New case in the gate.** The eval run on the branch replays 11 cases, finds 8 of 8 bugs with 0 false positives, and shows `fc-a97e9c82` as "not in master (complete, found 1)". It costs $0.99 | [50044539010](https://github.com/koval-yurko/pr-agents/actions/runs/50044539010) |
| **No close run after a conflict.** Sandbox PR 111 was closed while `mergeable` was `false`, after PR 112 changed the same file. GitHub started no close run | no run for PR 111 at 14:55 UTC |
| **Nightly judge.** The run started with `workflow_dispatch` sent 1 `pr-agents-judge` dispatch. That dispatch started a close run of PR 111 with the status `done` and 1 row in `finding_outcomes` | [50082458531](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50082458531), [50082631992](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50082631992) |
| **Review stop.** `@pr-agents review stop` posted the stop comment and copied the newest Reviewer check to its own commit with `subscription: stopped`. The next push gave "reviewer does not run: reviews of each push are stopped" | [50081599489](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50081599489), [50082072181](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50082072181) |
| **Review always in manual mode.** With `reviewer: { mode: manual }`, `@pr-agents review always` wrote `subscription: always`, and the next push got a full review | [50082465102](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50082465102), [50083422471](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50083422471) |
| **Tip in manual mode.** A new PR in manual mode got 1 comment: "Automatic reviews are off in this repo. Comment `@pr-agents review` for a review." | [50083446029](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50083446029) |
| **Re-run after the cost limit.** With `capsUsd: { reviewer: 0.0001 }`, the check "Review did not finish: it reached the cost limit" ended with "Comment `@pr-agents review` to run the review again." Without the cap, that command gave a complete review | [50084053805](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50084053805), [50084659106](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50084659106) |
| **Quick level.** With `reviewer: { level: quick }` in `PR_AGENTS_CONFIG`, `@pr-agents review` on PR 6 asked only the logic and security lenses on `claude-haiku-5-5`. The `runs` row `574ab6f1` has the level `quick` and costs $0.0008 | [50109175025](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50109175025) |
| **Deep level.** With `reviewer: { level: deep }`, the same command asked 6 finder lenses (logic, security, concurrency, api, rules and the always-check rule) on `claude-opus-5-5`. The `runs` row `08f5a909` has the level `deep` and costs $0.081. There were no findings, so the verify and rank models of this level were not used | [50111106252](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50111106252) |
| **Protected rules.** Both checks had no note about an unprotected default branch, so the App token saw `main` as protected | the 2 runs above |
| **Learned rule.** 3 confirmed `missed_comment` cases from PRs 107, 108 and 111 gave 1 `candidate_rules` row with support from 3 PRs (local run of `node evals/sync.ts`). The nightly Steward run then opened sandbox PR 117. It adds 1 line with the marker `<!-- pr-agents-rule:c0582ef1 -->` to `REVIEW.md`, links the 3 PRs, and sets the row to `proposed` with pr 117. The test rows were then set to `rejected` | [50113508058](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50113508058), [PR 117](https://github.com/koval-yurko/pr-agents-sandbox/pull/117) |
| **Retry after a failed run.** With the repo variable `PR_AGENTS_TEST_FAIL=reviewer`, the review of PR 120 failed on its first attempt with "test fault", and the check said "Review did not finish: the run failed". Publish sent `pr-agents-retry`, and the second run (trigger `retry`) reviewed the PR and found the planted bug, for $0.19. The close run of PR 119 failed and got its retry in the same way | [50163567065](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50163567065), [50163973229](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50163973229) |
| **No variable, no fault.** After the variable was deleted, a push to PR 120 got a complete review on its first attempt, and no retry started | [50164656456](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50164656456) |
| **Steward local mode.** On sandbox PR 122 with a failing test and all agents turned off, `node packages/steward/src/local.ts --pr 122` made 1 local commit "fix: make shipping free from exactly 50.00" with the Git author of the developer. It printed "Review the commits, then push them yourself." and cost $0.0244. The PR on GitHub got no commit and no comment | [PR 122](https://github.com/koval-yurko/pr-agents-sandbox/pull/122) (local run, no workflow) |
| **Steward baseline.** The push of PR 20 to `master` wrote 2 complete rows in `eval_runs`: 1 with `agent = 'steward'` (4 of 4 cases pass) and 1 with `agent = 'reviewer'` | [50279552871](https://github.com/koval-yurko/pr-agents/actions/runs/50279552871) |
| **The Steward gate fails a worse prompt.** PR 21 told the Steward to change the failing test, not the code. Only the Steward replay ran. 1 of 4 cases passed, the 3 worse cases ran again, and the gate failed: "passed 1 of 4 cases, master passed 4". The PR was closed without a merge | [50280288745](https://github.com/koval-yurko/pr-agents/actions/runs/50280288745) |
| **Small review comment.** "rename `total` to `subtotal`" on sandbox PR 124: 1 push (`abff837`), the reply "Done in `abff837`" with the undo command, and a resolved thread, for $0.0175 | [50301537496](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50301537496) |
| **Large review comment.** A design request on sandbox PR 125: the reply "I did not change the code. This is larger than a small fix.", no push, and the thread stays open, for $0.0139 | [50301567122](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50301567122) |
| **2 comments in 1 review.** On sandbox PR 126: 1 run, 2 commits (`d660204`, `5073312`), 2 replies and 2 resolved threads, for $0.0345 | [50301572216](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50301572216) |
| **A reply wakes a handled thread.** A reply of a person in the open thread of PR 125 sent a submitted review and started the Steward again: 1 push (`1dea3d8`), a reply with the undo command, and a resolved thread, for $0.0194. The Steward's own replies and pushes started no model run | [50302627830](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50302627830) |
| **Instruction.** `@pr-agents fix rename lastItems to tail` on sandbox PR 128: 1 push (`290a9d4`), the reply "**Your instruction:** rename lastItems to tail" with "Done in `290a9d4`", and a `pushed` row with the key `instruction:<comment id>` in `steward_attempts`, for $0.0199 | [50328883830](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50328883830) |
| **Steward rules.** The default branch had `.pr-agents/steward.md` with "Never change files in `src/legacy/`. Explain instead." A review comment on sandbox PR 129 asked for a rename in `src/legacy/price.js`. The Steward replied in the thread with the rule and made no push. The status comment names `.pr-agents/steward.md` and `CLAUDE.md`, for $0.0083 | [50328834323](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50328834323) |
| **Steering.** `@pr-agents fix only fix lint errors` on draft sandbox PR 130 with a failing test: the same run saved a `steering` row and a `skipped` row for the check `test`, replied, and made no push. The status shows the instruction and "skipped by the instruction: check `test`", for $0.0198. Then `@pr-agents fix` without a text cleared the steering and pushed the fix `350a6f2`, for $0.0216 ([50329947691](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50329947691)) | [50328882155](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50328882155) |
| **Drafts.** With `steward: { drafts: true }`, a new draft PR with a failing test (sandbox PR 133) was watched without a command. The Steward pushed the fix `c693459`, for $0.0290 | [50404357027](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50404357027) |
| **Update when behind.** With `steward: { update: when_behind }`, a merge to `main` (sandbox PR 135) gave the watched PR 134 the merge commit `0745c22` from the Steward, without a model session, for $0. A second merge to `main` that changed `.github/workflows/ci.yml` (PR 136) gave the merge commit `3078d29`: GitHub accepts a merge push that brings workflow changes of the base, also without the opt-in | [50406436305](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50406436305) |
| **Workflow files.** With `steward: { workflows: true }`, a PR that set `node-version: 99` in `ci.yml` (sandbox PR 137) got the Steward fix `baf8633` "ci: use Node 24 in the CI workflow", for $0.0255. Without the opt-in, the same PR (PR 138) got the comment "The fix needs a change in a workflow file, and I do not change these files" and no push, for $0.0290 | [50408765710](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50408765710) |
| **Directory policy file.** With `web/.pr-agents/approvals.yml` on the sandbox `main` (sandbox PR 141), a PR that adds `web/a.txt` got `success` "Approved: 0 of 0 seats filled". The root rule with 1 seat did not decide, because the directory file is deeper. Master reads only the root file, so it asks the 1 seat of the root rule (sandbox PR 142) | [50484015000](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50484015000) |
| **`locals` and `use`.** The directory file has the locals `light` (a map with 0 seats, given to a rule through `use`) and `not_author` (a `from` list). A PR that adds `web/strict/a.txt` got `failure` "Waiting on human review from any person, not pr/authors (0/1)" from the `from: "@not_author"` rule (sandbox PR 143) | [50484020289](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50484020289) |
| **`nested: inherit`.** A root rule with `nested: inherit` on `web/inherit/**` still holds under the directory file. A PR that adds `web/inherit/a.txt` got `failure` with the same title, and the comment lists both "Inherit test: web/inherit needs a person who did not write it." and "Web files need no seat. (web/.pr-agents/approvals.yml)" (sandbox PR 144) | [50484027340](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50484027340) |
| **Account policy.** With the sandbox variable `PR_AGENTS_CONFIG` set to `approvals: { account: koval-yurko/pr-agents/account }`, a PR that adds `migrations/001.sql` got `failure` "Waiting on human review from any person, not pr/authors (0/1)". The comment lists "Each migration in any repo needs 1 person who did not write it. (account policy)" with `nested: inherit` beside the root rule of the sandbox (sandbox PR 146) | [50493588484](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50493588484) |
| **A custom classifier decides a rule.** With the classifier `repo/docs_only` on the sandbox `main` and a rule on `docs/**` and `src/**` that needs a person who did not write the change unless `repo/docs_only = yes` (sandbox PRs 147 and 150), a PR that adds `docs/phase2-a.md` got `success` "Approved: 0 of 0 seats filled" with `repo/docs_only(): docs_only=yes` in the summary (sandbox PR 148). A PR that adds `src/phase2-a.ts` got `failure` "Waiting on human review from any person, not pr/authors (0/1)" with `docs_only=no` (sandbox PR 149). The decision row in `approvals_decisions` keeps both results | [50539515143](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50539515143), [50539516997](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50539516997) |
| **The budget gives `incomplete`.** The advisory classifier `repo/tiny_budget` has `budget: { cost: 0.0001 }`. Its session cost $0.0002, so it read `incomplete` under "Advisory classifiers (not counted toward this verdict)", and the verdict stayed "Approved: 0 of 0 seats filled" (sandbox PR 148). The first live run showed that a short session can end before a poll sees its cost; since `b0e1b66` a session that ends over its budget reads `incomplete` | [50540212220](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50540212220) |
| **`@pr-agents rerun approvals`.** The comment on sandbox PR 148 started a new Approvals run with the trigger `command`, which dropped the kept results, asked both classifiers again, wrote a new row in `runs` ($0.00023) and wrote the check again. The same command on sandbox PRs 148 and 149 had first replaced the `error` results of a run whose model proxy had lost its login | [50540212220](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50540212220) |
| **The Approvals gate fails a worse classifier prompt.** PR 31 told every classifier to always answer the first allowed value and not to read the diff. Only the Approvals replay ran. 7 of 13 cases passed, the 5 worse cases ran again, and the gate failed: "passed 7 of 13 cases, master passed 12". The master baseline came from the push Eval of PR 30 ([50544804774](https://github.com/koval-yurko/pr-agents/actions/runs/50544804774)). The PR was closed without a merge | [50545474074](https://github.com/koval-yurko/pr-agents/actions/runs/50545474074) |
| **A classifier finding decides a rule.** With the classifier `repo/security_scan` (tool `findings`) on the sandbox `main` and a rule on `src/**` with `if: "repo/security_scan.severity >= high"` that needs a person who did not write the change (sandbox PR 154), a PR that adds `src/query.js` with a SQL query built from the request got 1 review thread "[high] SQL injection in findUser via unsanitized query string" with the marker of `f-df7d69d8`, and `failure` "Waiting on human review from any person, not pr/authors (0/1)" (sandbox PR 155). The 2 new eval cases for findings passed in the Eval of `pr-agents` PR 33 ([50599684947](https://github.com/koval-yurko/pr-agents/actions/runs/50599684947)) | [50609262675](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50609262675) |
| **`@pr-agents resolve` is refused for a person who is not on the list.** With `findings: { resolution: { repo/security_scan: [humans, "!pr/authors"] } }`, the PR author wrote `@pr-agents resolve f-df7d69d8`. Approvals replied "f-df7d69d8: @koval-yurko is not on the list for repo/security_scan", and the check stayed `failure` | [50609671655](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50609671655) |
| **`@pr-agents resolve` closes a finding for a person on the list.** After the list became `[humans]` (sandbox PR 156), the same command got the reply "Closed f-df7d69d8.", the rule no longer applied, and the check became `success` "Approved: 1 of 1 seats filled". The thread stayed open with 1 note, because the Approvals App installation does not have `contents: write` yet | [50610272902](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50610272902) |
| **A person resolve does not count under `reviewer/code_review: nobody`.** On a PR with 2 Important Reviewer findings (sandbox PR 157), `koval-yurko` resolved the Reviewer thread by hand, then wrote `@pr-agents rerun approvals`. The check stayed `failure`, and the comment showed "d3d0c7caf09b: Resolved by koval-yurko, who is not on the list of this rule" | [50611455097](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50611455097) |
| **`@pr-agents approve` fills a seat.** On Dependabot PR 99, a rule with 1 seat from `humans` gave `failure` "Waiting on human review from any person (0/1)". `koval-yurko` wrote `@pr-agents approve`, and the check became `success` "Approved: 1 of 1 seats filled" | [waiting](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50638893376), [approved](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50639246902) |
| **The author cannot approve.** On sandbox PR 161, which `koval-yurko` opened, `@pr-agents approve` got the reply "The author of a PR cannot approve it." | [50639971947](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50639971947) |
| **The approving review.** A docs-only PR (sandbox PR 161) under a rule with `bot: approves` and 0 seats got `success` "Approved: 0 of 0 seats filled" and a review `APPROVED` of the Approvals App with the body "Approvals approves this PR: Approved: 0 of 0 seats filled. This review is information only. The required check `PR Agents Approvals` is the merge gate." | [50639549246](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50639549246) |
| **GitHub counts the approving review.** For a few seconds the sandbox ruleset asked for 1 approval. PR 161, with no approval of a person, showed `reviewDecision: APPROVED` and `mergeStateStatus: CLEAN`. The ruleset went back to 0 approvals at once | the GraphQL fields `reviewDecision` and `mergeStateStatus` of PR 161 |
| **The review is dismissed when the check fails.** A push added `web/inherit/phase4.txt`, which needs a person who did not write it. The check became `failure`, and the Approvals App dismissed its review with "The check is now failure: Waiting on human review from any person, not pr/authors (0/1)." The next push removed the file, and a new review came | [dismissed](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50640281832), [new review](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50640640223) |
| **A person's dismissal is kept.** `koval-yurko` dismissed the new review. The run after it posted no new review, and `approvals_decisions.dismissed_at` was set on the row of the run that posted the review. The dismissal by the App itself set no `dismissed_at` | [50641014192](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50641014192) |

## Develop

```bash
npm ci
npm run setup:opencode # only when npm does not run install scripts
npm run typecheck
npm test
```

Node 24 runs the TypeScript files directly. There is no build step. An agent epic adds its logic as a handler in `packages/core/src/handlers.ts`.
