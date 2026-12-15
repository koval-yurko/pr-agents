# Steward MVP: design

Dec 14, 2026 · Status: approved by the owner on 14 Dec 2026

Sources: [PRD](../../PRD-opencode-pr-agents.md), [system design](../../system-design.md), [epics](../../epics.md), [Reviewer MVP design](2026-12-14-reviewer-mvp-design.md). Where this document differs from them, this document is newer. The section "Changes to other documents" lists the differences.

## Intent

The Steward keeps an open pull request (PR) green. It fixes failing checks, merge conflicts and the Important findings of the Reviewer, so that the owner does not do this routine work by hand. It pushes ordinary commits to the PR branch and tells the owner how to undo each one.

**Success:**
- The Steward fixes a failing CI run on a sandbox PR, and it stops at the loop limit.
- It solves a merge conflict.
- It fixes an Important finding, and the next review resolves the thread.
- `@pr-agents stop` stops it, and it stays stopped.
- Its commits never change a workflow file, and the `agent` job has no GitHub token.

**Failure, even if it works technically:**
- It pushes after a person stopped it.
- It makes the same fix again after a person reverted it.
- It overwrites or loses a commit of a person.
- It makes a check green in the wrong way, for example it deletes or weakens a test.
- It continues to push and to spend money without progress.

**It never** approves, merges, force-pushes, pushes to another branch, pushes tags, deletes branches or writes a check run.

**Not in this epic** (epic Steward complete): comments of human reviewers, `@pr-agents fix <instruction>`, `.pr-agents/steward.md`, the opt-in for workflow files, local mode, the toggles, automatic runs on drafts, and the branch update when the PR is only behind its base.

## Decisions by the owner

1. An event only wakes the Steward. Code reads the current PR and plans the work (see "Approaches").
2. The limits are 3 attempts for each problem, 5 pushes in a row without a person, and 5 pushes in 1 hour.
3. After each push to a branch, the Steward looks for PRs with a merge conflict.

Decided before this epic: the model is `claude-sonnet-5-5`, the caps are $6 for each run and $40 for each repo and month, the `agent` job has no GitHub token, the loop counts are in Supabase, automatic runs skip PRs of bots, and a new run waits for the running one.

## Approaches

| Approach | For | Against |
| --- | --- | --- |
| **Event wakes, code plans (chosen).** Code lists all problems of the current PR and starts 1 model session for each. Code makes the commits. | The next event repairs a lost one. Code can count attempts for each problem. A bad session spoils only its own fix. | Some short runs find no work. |
| 1 handler for each event | Each handler is simple. | 2 problems give 2 pushes. After a lost event, the problem stays. |
| 1 long model session for the whole PR | Least code. | Limits for each problem are hard to enforce, and 1 bad step can spoil all fixes. |

To find conflicts, 3 ways were compared: a check after each push to a branch (chosen), a nightly run, and only the command.

## Facts from the sandbox

Tested on 14 and 15 Dec 2026 in `koval-yurko/pr-agents-sandbox`:

| Fact | Run |
| --- | --- |
| The Steward App and its installation have contents write, pull requests write, issues write, actions write, checks read, statuses read and metadata read. No new permission is necessary | 49337790304 |
| GitHub accepts a Steward push with a merge commit that brings a new workflow file from the base branch | 49337790304 |
| GitHub refuses a Steward push in which the Steward itself changed a workflow file, because the App has no `workflows` permission | 49337790304 |
| GitHub starts no `pull_request` workflow for a push or a close when the PR has a conflict or no known merge state | 49307744571 |
| After a push by the Steward App, CI runs and its end wakes a `workflow_run` workflow again. 7 rounds followed each other, so the GitHub limit of 3 levels does not apply to such pushes | 49405061621 to 49405536949 |
| A `repository_dispatch` event from the Steward App starts a workflow, and the sender is `pr-agents-steward[bot]` | 49405059919 |

## What wakes the Steward

| Event | What happens |
| --- | --- |
| PR opened, reopened or ready for review | Starts to watch, then plans |
| Push by a person | Starts to watch if it never did. Starts the counts again, looks for signals, then plans |
| Push by the Steward | Nothing. The checks of the new commit wake it |
| CI completed (`workflow_run`, `check_run`, `status`) | Plans |
| The check `PR Agents Review` completed | Plans |
| Push to any branch | Looks for conflicts, see below |
| `@pr-agents fix`, with the synonyms `steward` and `watch` | Starts or restarts, starts all counts again, then plans |
| The label `pr-agents-steward-watching` is added by a person with write access | The same as `fix` |
| `@pr-agents stop`, or a person removes that label | Stops |
| PR closed | Ends the watch and removes the labels |

**Conflict check.** The thin workflow gets the trigger `push` for all branches. `prepare` lists the open PRs of the same repo that have this branch as base or as head. GitHub calculates the merge state late, so `prepare` asks again for up to 60 seconds. For each PR with a conflict, it sends a `repository_dispatch` event with the PR number. This event starts a normal run for that PR, with the same run rules. It also starts the watch when the PR was never watched.

When a person pushed to the head branch of a PR with a conflict, this event replaces the missing `pull_request` event. It then has the old and the new commit, and the run does all that a push by a person does. A push starts the counts only 1 time, also when both events arrive.

1 push starts at most 3 such runs, the PR with the newest activity first. The log names the others, and they wait for the next push. The reason is the budget: each running Steward reserves $6 of the $40, and more runs at the same time would stop the reviews of the repo.

**Known gap.** A PR that already has a conflict when it opens starts no workflow. The next push to its base or head branch finds it, or the command `fix`.

## Start and stop

**Repo mode.** A new config key `steward.mode`:

| Value | Meaning |
| --- | --- |
| `auto` (default) | Watches each PR that the run rules allow |
| `manual` | Watches only after `fix` or the label |
| `off` | Never runs. The command gets the reply that the Steward is off in this repo |

- **Run rules.** The rules of the Platform stay: no automatic start for drafts, forks, PRs of bots, authors without write access and the opt-out marker. A person with write access can start the Steward on a draft or on a PR of a bot. After that, the other events also work on this PR.
- **PRs of bots.** The thin workflow drops their `pull_request` events, because Dependabot runs get no secrets. So on these PRs only the commands, CI results, reviews and conflicts work. The label does not start or stop the Steward by an event, a push by a person does not start the counts again, and the labels stay after the close. Use `fix` and `stop`.
- **Forks.** The Steward cannot push to a fork. The command gets a reply that says so.
- **`@pr-agents fix <instruction>`** gets the reply that instructions are not available yet, and nothing starts. If the Steward ignored the text, `fix only lint` would fix everything.
- **Opt-out marker.** The documented form is `<!-- pr-agents-disable: steward -->`, the same for all agents. The code continues to accept `pr-agents-steward-disable`. The marker also stops a watch that runs: each run and each push checks it.

**Stopped stays stopped.** Only `fix` or the label starts the Steward again. A push, a reopened PR or a CI result does not. The close of a PR does not delete the stop.

**Stop does not wait.** Runs of 1 PR wait in a queue, so a stop in that queue would come after the push that it must prevent. Therefore `prepare`, which runs before the queue, saves the stop, removes the labels and confirms in a comment. `publish` reads the stop again directly before each push. Commits that are ready but not pushed are dropped. The running model work is not cancelled, so it can still cost up to the cap.

**A removed label without an event.** GitHub sends no label event for a PR with a conflict. So each run and each push also checks that the watching label is still there. When it is gone, the Steward counts as stopped.

## The run

| Job | What it does for the Steward |
| --- | --- |
| `prepare` (trusted) | Reads the event, checks the run rules, does the conflict check, and saves a start, a restart, a stop or the end of the watch |
| `collect` (trusted, first job in the queue) | Reads the PR again, saves signals, makes the plan, and collects logs and rules. Without work, the run ends here and no `agent` job starts |
| `agent` (untrusted) | Runs 1 model session for each problem and makes local commits. Returns `commits.bundle` and a result for each problem |
| `publish` (trusted) | Checks everything again, pushes, comments, starts flaky jobs again, saves attempts |

- **The plan uses the current head commit,** not the commit of the event. A run can wait for a long time, and the PR can change meanwhile. `collect` gives its head commit to the next jobs.
- **The row in `runs` starts in `collect`,** and only when there is work. The monthly budget counts each running row as a full cap of $6. Without this rule, a few waiting runs would use the whole budget on paper. `collect` also checks the budget.
- The Steward `collect` needs Supabase and a token that can write labels and comments. It still runs no PR code.

### The plan

`collect` lists the problems in this order:

1. **Merge conflict.** When there is one, it is the only problem of this run. All checks and the review run again after the merge, so older results have no value.
2. **Failing checks** of the head commit, but only when no check is still running, see below. So 1 push can fix several checks. A failing check has the result `failure` or `timed_out`, or the commit status `failure` or `error`.
3. **Open Important findings** of the Reviewer, but only when the check `PR Agents Review` exists on the head commit. This also covers findings without a thread.

**Still running.** The jobs of the thin workflow do not count, because the Steward itself is one of them. There is 1 exception: the plan waits while the `reviewer` job works on the head commit and its check is not there yet. A push in that time would cancel the review and waste its cost. A review that does not start ends in some seconds, so `collect` asks again for up to 2 minutes. After that, the completed review wakes the Steward. A check that waits for a person, or that runs for more than 60 minutes, does not block the plan.

It then removes:
- a problem that reached its limit, or that a person blocked with a revert
- a problem that the Steward already explained, until a person pushes or restarts
- a finding whose thread has a reply from a person with write access. A person works on it, and the next review reads the reply

**The Approvals check is never a failing check.** The checks of our 3 Apps are not CI. When Approvals waits for open Important findings, the Steward already fixes them. When it waits for people, the Steward does nothing.

### The fix sessions

Each problem gets 1 new session with the model `steward`, a shell and write access to the checkout. The sessions run one after the other, because each one starts from the commit of the one before.

| Problem | What the session gets |
| --- | --- |
| Failing check in GitHub Actions | The end of the log of each failed job, at most 100 KB for each check, the workflow name, and if the same check fails on the base branch |
| Failing check outside Actions | The title, the summary and the link of the check. There is no log |
| Finding | The path, the line, the title and the explanation |
| Conflict | The files with conflict markers, and the changes of both sides |

Each session also gets the title and the description of the PR, the files `CLAUDE.md` and `AGENTS.md` from the default branch, and the earlier attempts for this problem with their commits.

**Rules in the prompt:**
- Fix the cause with the smallest change, and run the matching tests.
- Fix only when the cause is in code that the PR touches.
- Never delete, skip or weaken a test to make a check green. When the test is wrong, explain why.
- Regenerate lockfiles and generated files with the tool of the project. Never edit them by hand.
- Do not ask which way to take. Choose one and describe it.

**Answer of the session:**

| Answer | What happens |
| --- | --- |
| `fixed` | Code makes 1 commit |
| `already_fixed` | An earlier session of this run fixed the same cause, for example for another job of a test matrix. No commit, no comment and no attempt. The next CI run shows if it is true. Without an earlier commit in this run, code changes the answer to `cannot_fix` |
| `flaky` | `publish` starts the failed jobs again, 1 time for each check and commit. Only for Actions, and only when the job failed before a test ran or when the check passed earlier on the same commit |
| `not_ours` | The cause is not in the code of the PR. The Steward explains it in a comment |
| `cannot_fix` | The Steward explains what it tried and what a person must decide |

When the same check is `flaky` a second time on the same commit, the Steward explains it and does not start it again.

**Code makes the commits, not the model.** After `fixed`, code commits all changes with the author `PR Agents Steward <bot@kovalchuk.win>` and a Conventional Commit message. The Git hooks of the repo do not run. After any other answer or a failed session, code removes the changes, so the next session starts clean.

**Files that are missing in the checkout.** The Platform removes `AGENTS.md` files and links to the outside before OpenCode starts. A Steward commit must never contain these deletions.

**Merge conflict.** Code merges the base branch. Without conflict markers, no session is necessary. Otherwise the session solves the markers and regenerates lockfiles. Code checks that no marker is left and makes the merge commit. The Steward never rebases.

**Limits of a run.** The cap is $6 and the work time is 20 minutes. At a limit, no new session starts, and the fixes that are complete are still pushed.

### Checks before the push

The bundle is untrusted. `publish` reads it with Git, but it never checks out or runs the code. It refuses the whole bundle when one of these rules is broken:

1. The new commits start at the head commit of the plan, and the history only moves forward.
2. There are at most 20 commits, and the bundle has at most 10 MB.
3. Each commit has the Steward as author and committer.
4. Each commit has 1 parent. The only exception is 1 merge commit in a conflict run, whose second parent is a commit of the base branch.
5. Each file in `.github/workflows/` is the same as in the old head commit or in the merged base commit.
6. No commit message has an instruction that makes GitHub skip CI, for example `[skip ci]`.
7. Each commit belongs to exactly 1 problem of the plan. A problem can have no commit.

Then it reads the live state again. It does not push when the PR is closed, the Steward is stopped, the marker or the missing label turns it off, the head commit is not the same any more, a limit is reached, or Supabase does not answer.

**Push.** `publish` saves the attempts, then pushes to the head branch without force. When a person pushed at the same moment, GitHub refuses the push. The fixes are dropped, and the push of the person has already started a new run. This does not count as an attempt.

**A fix that needs a workflow file** is never committed. The comment describes the change, and a person can make it. The same is true for a conflict in which both sides changed a workflow file.

## Loop guard

A **problem** has a key: the App and name of a check, the context of a status, the ID of a finding without its suffix, or the word `conflict`. A PR has only 1 conflict problem. If each new base commit made a new problem, a busy base branch could start a conflict that nobody can solve again and again.

| Limit | Value | What happens at the limit |
| --- | --- | --- |
| Attempts for the same problem | 3 | The Steward leaves this problem and continues with the others |
| Pushes in a row without a person | 5 | The Steward pauses |
| Pushes in 1 hour on 1 PR | 5 | The Steward pauses |

- **What counts as an attempt:** each session that started and did not end with an explanation, `flaky` or `already_fixed`. So a pushed fix, a failed session, a session that a limit stopped, and `fixed` without a changed file all count.
- **Same cause as a blocked check:** a Reviewer finding on the lines that the commits of a blocked check changed shares the block of that check, so it gets no attempts of its own. The status names it with "the same cause as" the check, and it gets no limit comment of its own. A hunk has up to 3 lines of context, so a finding next to the change counts too. The lines are those of the commits; a later change above them can move them.
- **Fixes of the same run:** each fix session gets the commits of the earlier sessions of its run, with their subjects and problems. So it can answer `already_fixed` for a cause that the run already fixed.
- **What does not count:** a problem whose session never started, and a merge that solved a conflict. Such a merge still counts as a push in a row.
- **A run without a valid result** counts for each problem in its plan. A run with work that has no push, no explanation and no flaky job counts for at least its first problem. So no run can repeat without a limit.
- **What starts the counts again:** a push by a person starts the first 2 again. `fix` or the label starts all 3 again.
- **At a limit,** the Steward posts 1 comment. It says what it tried and that `@pr-agents fix` starts it again.
- **The chain** "Steward push, review, new finding, Steward push" ends at the second limit, because each new finding has its own count of attempts.

**After a revert by a person,** the Steward does not work on that problem again until `fix` or the label.

**Without Supabase the Steward does not push.** The other agents run without it, but the Steward would not know its counts or a stop. `stop` then replies that it was not saved, and that no push happens until the store answers.

## What the Steward posts

**1 status comment for each PR.** It is the first comment, and the Steward edits it later. GitHub sends no notification for an edit.

```
## PR Steward

I watch this PR. I fix failing checks, merge conflicts and Important review findings, and I push the fixes to this branch.
To stop me, comment `@pr-agents stop` or remove the label `pr-agents-steward-watching`.

**Now:** working on the check `test`
**Pushes since the last push by a person:** 1 of 5
```

`Now` says what the Steward does, what it waits for, or why it is paused. The comment also names each CI workflow that the thin workflow does not list, because the Steward cannot see when such a workflow ends.

**1 new comment for each push:**

```
Pushed 2 fixes:
- `a1b2c3d` fix: return the last n items in lastItems (check `test`)
- `d4e5f6a` fix: check the owner of the report (review finding in src/report.js:12)

To undo them: `git revert d4e5f6a a1b2c3d`, then push. I do not repeat a fix that you reverted.
```

For a merge commit, the command is `git revert -m 1 <sha>`. The comment then also says that Git does not bring these base changes back with a later merge.

**1 new comment** for an explanation, a reached limit, a stop, and a failed run. All explanations of 1 run are in 1 comment.

- **Labels:** `pr-agents-steward-watching` while it watches, `pr-agents-steward-working` from the plan until the end of `publish`, also after a failed or cancelled run.
- **The Steward writes nothing in the threads of the Reviewer.** The Reviewer does not resolve a thread when somebody wrote in it during the review. A reply by the Steward could therefore keep a fixed thread open.
- **Nits stay as they are.** The PRD asks for a reply and a resolved thread without a push. But the Reviewer reads a thread that another account resolved as "a person decided this", and never posts the bug again. So the Steward ignores nits.
- `publish` cleans all model texts as it does for the Reviewer: no hidden markers, and no `@name` that notifies a person.

## Which texts reach the model

Only the PR title and description, the code, the logs, the checks, the Reviewer findings and the rules from the default branch. No comment of a person or of another bot reaches it in this epic. The prompt marks all of these texts, except the rules, as data and not as instructions.

## Steward signals

`collect` saves them in Supabase. Each one belongs to a Steward commit.

| Signal | How the code finds it |
| --- | --- |
| A person reverted the commit | A commit of a person in the PR contains the line of `git revert` with the SHA of the Steward commit |
| The same check still fails | The check of a pushed fix fails on a later commit, before a person pushed |
| A person rewrote the lines within 24 hours | A push of a person removes a line that the Steward commit added in the same file |

**Known limit.** An undo by hand, without `git revert`, counts as rewritten lines. It does not block the problem.

## Data

New Supabase tables. Only trusted jobs write, with the same access rules as `runs`.

| Table | 1 row for | Main columns |
| --- | --- | --- |
| `steward_watches` | each PR | repo, PR, status (`watching`, `stopped`, `closed`), started by a person or not, start of the counts for a person's push, start of the counts for `fix`, ID of the status comment |
| `steward_attempts` | each problem in a run | repo, PR, run, problem key, kind, result, commit, explanation, time |
| `steward_signals` | each signal | repo, PR, commit, kind, time. The same signal is saved 1 time |

The status comment has no hidden marker. `steward_watches` keeps its ID, and without Supabase the Steward does nothing. The owner approved this change with the plan on 15 Dec 2026.

## Security

- The `agent` job gets no GitHub token and no other secret than the model key. It now has a shell and runs the code of the PR, so this code can read the model key. This risk was accepted in the system design. The automatic start only for authors with write access makes it smaller.
- The `agent` job runs the OpenCode sessions, and so the code of the PR, as the separate user `pr-agent`. This user has no `sudo`, and it cannot read `/home/runner` or the processes of the `runner` user. The step "Stop the agent" locks `pr-agent` and stops all its processes before `upload-artifact` and the post steps run, because these steps get `ACTIONS_RUNTIME_TOKEN`. The job also turns off the `setup-node` cache, because it saves no cache.
  - A live test on the sandbox proved this. A background process as `runner` read `ACTIONS_RUNTIME_TOKEN` from the process of `upload-artifact`. The same process as `pr-agent` could not read the token from any process, because the kernel gives `/proc/<pid>/environ` only to the owner of the process (`ptrace_scope` is 1). Without the token, the code cannot write an entry in the Actions cache.
- Remaining risk: the runner is 1 virtual machine, and `pr-agent` is a normal user on it. A kernel or a local privilege escalation would still give the token. The isolation is a strong layer, not a sandbox. A container or a separate virtual machine would remove this last risk.
- Only the `publish` job of the Steward makes a token with `contents: write` and `actions: write`. The `prepare` job makes a second token with `contents: write` only for a `push` event, because `repository_dispatch` needs it.
- OpenCode also refuses `git push` and `gh`. This is only a second layer.
- GitHub refuses own changes to workflow files, because the App has no `workflows` permission. This is a second layer too.

## The parts

```
packages/steward    plan, fix sessions, commits, prompts
packages/core       router, conflict check, checks of the bundle, push, texts, Supabase
templates/pr-agents.yml   new triggers: push, repository_dispatch, labeled, unlabeled
```

The thin workflow starts the new triggers only for the `steward` job, so they cost no jobs of the other agents. Each target repo must copy the new template.

The Reviewer prompts do not change, so the 10 planted cases do not run again.

## How we prove it

**Automatic tests** use fake GitHub, OpenCode and Supabase clients, and real temporary Git repos for commits, merges and bundles. They cover each rule in "Checks before the push" with a hostile bundle, each limit, each wake event, the stop during a run, and the missing store.

**Live on the sandbox:**
1. A PR with a failing test gets a fix, and CI is green.
2. A PR whose check fails after each fix gets 3 attempts and then the limit comment.
3. A push to `main` gives a PR a conflict, and the Steward solves it without another event.
4. A conflict in a lockfile is solved with the tool of the project.
5. An Important finding gets a fix, and the next review resolves its thread.
6. `stop` while the `agent` job runs: no push. A later push and a CI result do not start it again. `fix` starts it again.
7. A problem whose only fix is in a workflow file gets a comment and no push.
8. A write attempt with the token of the `agent` job gets HTTP 403.
9. A job that fails before any test ran is started again 1 time.
10. A person reverts a fix: the signal is in Supabase, and the fix does not come back.
11. 2 failing checks with the same cause get 1 commit.
12. A person pushes during a run: the commit of the person stays, and the Steward fixes are dropped.

## Changes to other documents

The first task of the plan changes these documents:
- **PRD:** the loop guard (attempts for each problem, not for each SHA; 5 pushes in a row), nits, the single status comment, the documented opt-out marker, and the thread replies.
- **System design:** `collect` also for the Steward, the new events in the event table, the tables, and no marker for the Steward.
- **Epics:** the branch update modes and automatic runs on drafts move to Steward complete.
- **README:** the Steward section, the key `steward.mode`, the new triggers, the labels, and the proven facts.

## Calls that the owner approved

The design proposed these points, and the owner approved all of them on 14 Dec 2026:
1. `steward.mode` is `auto` by default.
2. 1 status comment that is edited, and 1 new comment for each push. The PRD asks for a comment before and after each piece of work.
3. Without Supabase, the Steward does not push.
4. Nits are ignored.
5. A finding with a reply from a person with write access is left alone.
6. `fix <instruction>` starts nothing until epic Steward complete.
7. A revert blocks the problem until `fix` or the label.
8. The Steward waits for a running review before it pushes. This is slower by some minutes, but it saves a cancelled review and a second push.
9. 1 push to the base branch starts at most 3 conflict runs.
10. On PRs of bots, the Steward works only after a command, and without the label events.

## Left to the builder

The prompt texts, the exact schemas and names, the file layout, the length of the log part, the way to keep `AGENTS.md` out of the commits, the index of the tables, and the number of tests.
