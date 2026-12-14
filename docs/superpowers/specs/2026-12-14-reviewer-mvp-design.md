# Reviewer MVP: design

Dec 14, 2026 · Status: approved by the owner on 14 Dec 2026

Sources: [PRD](../../PRD-opencode-pr-agents.md), [system design](../../system-design.md), [epics](../../epics.md). Where this document differs from them, this document is newer. The section "Changes to other documents" lists the differences.

## Intent

The Reviewer reads a pull request (PR), finds bugs, verifies each one, and posts only the confirmed ones. When the PR closes, a judge records if each finding was fixed. The owner wants a review tool that they own and can change, and numbers that show if its findings are correct. Steward and Approvals will later use its output.

**Success:**
- The Reviewer finds the planted bugs on sandbox PRs and posts no findings on clean PRs.
- Each closed PR gets a judged outcome for each finding. PRs from forks and from bots are the exception, see "When a PR closes".
- The owner can read the resolution rate, the 👎 rate, the findings for each PR and the cost for each PR in 1 Langfuse dashboard.

**Failure, even if it works technically:**
- It posts the same finding again after a push.
- It resolves the thread of a bug that is still there.
- It says "no issues" when the review did not finish.

**Not in this epic:** review levels, local mode, the offline replay, missed bugs, learned rules, tip comments, retry of an interrupted run, `@file.md` includes, protected rules, the subscriptions `review always`, `review once` and `review stop`, and an `in_progress` check while the review runs.

## Decisions by the owner

1. On a new push, the Reviewer does the same as Claude Code Review.
2. The re-review uses a separate recheck step (see "Approaches").
3. The Reviewer App gets `contents: write`, only to resolve threads.
4. A re-review also posts a new Important bug on lines that did not change since the last review. This is the 1 difference from Claude, which only counts it.

## Approaches

| Approach | For | Against |
| --- | --- | --- |
| **Separate recheck step (chosen).** Finders read the new changes. 1 new session for each open finding decides if it is fixed. | It looks at each finding on purpose. The same step is the judge when the PR closes, so it is built and measured once. | The cost grows with the number of open findings. |
| **Compare the lists.** Each push reviews the whole PR. A finding that is missing from the new list is fixed. | Less code. | Full cost on each push. When the model misses a real bug once, its thread closes. |
| 1 prompt that does everything | Cheapest. | Rejected before: the pipeline order is code, not prompts. |

To resolve a thread, 3 ways were compared: `contents: write` for the Reviewer App (chosen), the key of the Steward App in the Reviewer `publish` job, or an edited comment without a resolved thread.

## Facts from the sandbox

Tested on 14 Dec 2026 in `koval-yurko/pr-agents-sandbox`:

| Fact | Run |
| --- | --- |
| `resolveReviewThread` with `pull-requests: write` and `contents: read` fails with `FORBIDDEN` | 49249514924 |
| A token of the Steward App with only `contents: write` resolves a thread of the Reviewer App | 49249671792 |
| The workflow token with `pull-requests: write` cannot resolve it | 49249671792 |
| After the App change, the installation must also accept the new permission. Until then, a token request with `contents: write` fails | 49254649480 |
| The App has `contents: write`, but the sandbox installation still has `contents: read` | 49274023451 |
| 1 wrong inline comment makes GitHub refuse the whole review with HTTP 422 | 49274023451 |

## What starts a run

| Event | What the Reviewer does |
| --- | --- |
| PR opened, reopened or ready for review | Full review |
| Push | Re-review, see "Re-review after a push" |
| `@pr-agents review` | Full review. It never keeps the earlier result |
| PR closed or merged | Final judgement and feedback, see "When a PR closes" |
| `@pr-agents feedback <text>` | Saves the text of the first line and replies "Saved" or "Not saved" |

- **Repo mode.** A new config key `reviewer.mode` has the values `every_push` (default), `once` and `manual`. `once` ignores pushes. `manual` ignores pushes and opened PRs. The final judgement runs in all modes.
- The run rules of the Platform stay: no automatic run for drafts, forks, bot PRs, authors without write access, the opt-out marker or a used budget.
- `@pr-agents review` on a closed PR gets the reply "the PR is closed".
- A new push cancels the running review. A closed PR cancels it too. This is the rule that the Platform has now.

## The parts

```
packages/core       contract between the jobs, GitHub calls, checks of the result, rendering, Supabase
packages/reviewer   the pipeline: scope, find, group, verify, rank, recheck, and the prompts
evals/cases.json    the planted cases
```

`handlers.ts` in core registers the Reviewer handlers. A handler gets a second, optional function that runs in a trusted job and collects its input. Other handlers do not change.

| Job | New work in this epic |
| --- | --- |
| `prepare` (trusted) | No new work. It decides if the Reviewer runs, as now |
| `collect` (trusted, new, Reviewer only) | Collects the review state, the repo rules, the known findings with their threads, replies and reactions, and the permission of each person who replied or reacted |
| `agent` (untrusted) | Makes the diffs with `git`, runs the model sessions, returns a structured result. It returns no Markdown for the check and no thread IDs |
| `publish` (trusted) | Checks the result, renders all texts, posts, resolves threads, writes to Supabase and Langfuse |

**Why `collect` is a separate job.** `prepare` runs before the concurrency group, and a cancelled run still finishes its `publish` job. If `prepare` read the threads, a second push could miss findings that the first run posts at that moment, and then post them again. `collect` is the first job inside the group, so it starts only after the earlier run has ended. It adds about 15 to 20 seconds to a review. It has a read token and runs no PR code.

**The diff comes from `git` in the `agent` job.** The checkout in `agent` gets the full history (`fetch-depth: 0`). The GitHub API refuses diffs of large PRs, and `git` also gives the changes since the last review. The PR diff is from the merge base of the base branch to the head commit.

**Replies have a limit.** On a public repo anybody can reply. `collect` cuts each reply to 4,000 characters. All replies from bots and from people without write access share 50,000 characters for each PR. After that, only their IDs and authors are kept. So a stranger cannot make `context.json` too large or use the budget with long texts. The saved feedback has the same cut texts.

**Only Reviewer threads count.** A thread is ours only when its first comment is from the Reviewer App. GitHub gives the author of the comment; the text of a comment never proves it.

## Where the known findings live

GitHub is the source, because the agents must also work when Supabase is down.

- **Inline finding:** its thread. `publish` adds a hidden marker to the comment with the finding ID, the severity and the run ID. The thread gives the path, the text, the replies and if it is resolved.
- **Closed finding:** when the Reviewer resolves a thread, it writes the reason (`fixed` or `withdrawn`) into the hidden marker of its comment. GitHub also says who resolved a thread.
- **Finding without a thread:** the state marker in the check run. It has the ID, severity, path, line, title, at most 500 characters of explanation, and if the finding is open, `fixed` or `withdrawn`. The marker holds at most 30 of them.
- **Review state:** the state marker also has the last reviewed commit, the base branch, a fingerprint of the PR diff and the number of incomplete reviews in a row.

**After a rebase or a force push** the old commits are not in the PR any more. The search for the state then also looks at the earlier head commits that GitHub keeps in the timeline of the PR, newest first, at most 50 commits. The state of a run that ended without a state is skipped, as now.

A run that stops after its comments but before its check leaves no state. The next run still knows the findings from the threads, so it does not post them twice.

**Finding ID.** The hash of the path, the normalized text of the code line and the category, as in the system design. A finding keeps its first ID. A collision gets a suffix.

## The review pipeline

1. **Scope.** Code makes the diff and removes lock files, generated, vendored, minified and binary files. The prompt gets at most 200 KB of diff, smallest files first. The check names each file that was left out for size, and gives the number of the other files that were removed.
2. **Find.** Parallel sessions with the model `reviewer.find`, 1 for each lens:
   - logic and edge cases
   - security
   - concurrency and state
   - API and contract changes
   - repo rules, only when the repo has `CLAUDE.md` or `AGENTS.md`
   - 1 for each "Always check" rule, at most 5. More rules share the fifth session.

   Each finder returns at most 10 candidates: path, line in the new code, severity, category, title, explanation, evidence and an optional fix.
3. **Group.** Code drops a candidate when its file is not in the diff. Then 1 cheap session (`reviewer.rank`) joins candidates that name the same bug, and matches them with the known findings. A match needs the same file, so a renamed file can get its findings again. When the model is not sure, there is no match. An answer with an unknown finding ID is a wrong answer. Code also corrects a missed match: a candidate belongs to a known finding that is not `fixed` when both have the same ID without its suffix and the lines are at most 3 apart. Code does not do this when another group of the answer already has this known finding: then it is another bug. Such a finding also wins over a `fixed` one. What happens with a match:

   | The known finding is | Result |
   | --- | --- |
   | open | Not posted again |
   | resolved by a person, or `withdrawn` | Not posted again |
   | resolved by the Reviewer as `fixed` | The bug is back. It is verified and posted as a new finding with a new ID |

4. **Verify.** 1 new session with `reviewer.verify` for each group, at most 4 at the same time and at most 20 in total, Important first. It tries to disprove the bug. It returns confirmed or refuted, the severity, the reasoning and how it confirmed the bug. Refuted candidates are not posted; they stay in the trace. When there are more than 20 groups, the review still counts as complete, so the next push does not pay for it again. But the check names the number of groups that were not checked, says that a part was not reviewed and has no severity line, until a full review checks all groups. With no open finding its title is "No confirmed issues, but not all possible issues were checked".
5. **Rank.** 1 session with `reviewer.rank` applies the rules of `REVIEW.md` (nit limit, skipped paths and categories) and writes a summary of at most 3 sentences. Code sorts by severity and applies the limits: 5 nits, or the limit in `REVIEW.md`, and 30 findings in total.

All prompts mark the PR text, the code and the comments as data, not instructions. Answers are JSON that code checks with a schema. A session with a wrong answer runs 1 more time.

**When a step fails:**

| Failure | Result |
| --- | --- |
| A finder or a verifier fails 2 times | The review continues and counts as not complete |
| All finders fail | The run fails |
| Group fails | Code joins candidates in the same file within 3 lines. It matches them with known findings in the same way, so that a posted finding is not posted again |
| Rank fails | Code sorts and uses the default limits, without a summary. The check says that the limits of `REVIEW.md` were not applied |
| The cost cap, or 20 minutes of work | No new sessions start. Verified findings are posted. The review counts as not complete |

A review that is not complete says so in the title of the check. It does not move the last reviewed commit or its fingerprint, so the next push covers the same changes again. After 2 incomplete reviews in a row because of the cost cap or the time, the last reviewed commit moves. Then the next push covers only its own changes, and the check says that a part of the PR was not reviewed. So 1 large PR cannot use the monthly budget with each push. Until a full review is complete, each check repeats that a part was not reviewed, and it has no severity line. When all files are too large, nothing was reviewed, so the review counts as not complete.

**The cost cap is shared.** Find, group and recheck start no new session after 60% of the cap. The rest is for verify and rank, so candidates that were found can also be checked.

## Re-review after a push

**Keep the earlier result.** The fingerprint is a hash of the added and removed lines of the PR diff with their file names, without line numbers. Whitespace counts. When the fingerprint is the same and each Important finding of that review is still open or `withdrawn`, no model session runs. The new check on the head commit says:
- "Review skipped: no new changes" when no Important finding is open
- "Review not repeated: earlier findings are still open" when one is open

The last reviewed commit then moves to the head commit, because the content is the same. This rule comes first. It also applies after a clean rebase, where the rule for a force push would ask for a full review.

When one of these Important findings was resolved by a person or as `fixed`, or its comment is gone, the result is not kept and the whole PR is reviewed. Without this, a force push back to a commit with a bug would hide the bug, because its thread is resolved. After this full review, the next push without changes is kept again.

**Full review instead.** The Reviewer reviews the whole PR when there is no state, when the last reviewed commit is not an ancestor of the head commit (force push), or when the base branch of the PR changed. It also does this when an Important finding that was open at the last reviewed commit is now `fixed`: after a force push or an incomplete review, the bug can be back in lines that do not count as new.

**Otherwise, 2 things run at the same time:**

1. **Review of the new changes.** The finders get the PR diff and the list of lines that changed since the last review. A merge of the base branch does not count as a new change. Each new Important finding is posted, also when its line did not change since the last review. Nits and pre-existing findings are counted, not posted. The text says, for example: "2 nits and 1 pre-existing finding found and not posted."
2. **Recheck of each open finding.** At most 30, Important first. Findings above that limit stay open.

**The recheck step.** 1 new session with the model `judge` gets the finding, the replies, the changes since the last review and read access to the code. It judges the problem in the title and its result: another way to fix it is also a fix, and a side remark about a different and smaller result does not keep the finding open. Another input that still gives the wrong result of the title does. It returns 1 of 4 verdicts:

| Verdict | What `publish` does |
| --- | --- |
| `fixed` | Resolves the thread |
| `withdrawn`: a person with write access showed in a reply that this is not a bug | Resolves the thread |
| `not_fixed` | Keeps the thread open |
| `unclear`, or the session failed | Keeps the thread open |

- When the thread stays open and its last comment is from a person with write access, the Reviewer posts 1 reply. So it never answers itself, and 1 reply gets at most 1 answer. A reply alone starts no run.
- Replies from other people are shown to the model as data without weight. Code refuses `withdrawn` when no person with write access replied.
- A full review by command also rechecks all open findings.
- A finding without a thread stays in the state marker when it is `fixed` or `withdrawn`, but it leaves the table. The final judgement needs it.

## What the Reviewer posts

**Inline comment** (example):

```
🔴 **`lastItems` returns one item too many**

`items.length - n - 1` starts 1 item too early, so `lastItems([1,2,3], 1)` gives `[2,3]`.

**Suggested fix:** use `items.slice(items.length - n)`.

▸ Why this was flagged        (collapsed)
  The verifier followed the call with n = 1 and found no caller that corrects it.
```

**PR review.** 1 review with the event `COMMENT` holds all new inline comments. Its body has the summary and the counts of findings that were not posted. With no new finding there is no review, so a clean PR gets only a check.

**Check run `PR Agents Review`** (example):

```
Title: 1 important, 1 nit

| Severity     | Location       | Issue                                |
| 🔴 Important | src/cart.js:13 | lastItems returns one item too many  |
| 🟡 Nit       | src/cart.js:20 | ...                                  |

Resolved in this review: 1 · Not posted: 2 nits
<!-- pr-agents-severity: {"important":1,"nit":1,"pre_existing":0} -->
```

- The table and the counts have all open findings, also those from earlier reviews. Steward and Approvals read them.
- The conclusion is always `neutral`. Titles for other cases: "Found no issues", "Review did not finish: …".
- The severity line is the last line of the check text. The state marker stands before it. A failed or incomplete review has no severity line, so Approvals later reads it as `incomplete`.
- A finding on a line that GitHub does not accept becomes a line annotation and stays in the table.
- A failed Reviewer run also writes this check, not a comment. A missing check would block Approvals for ever.

**Order in `publish`:** PR review, replies, resolved threads, check run, Supabase, Langfuse. The check is last on GitHub, because its completion will start Steward and Approvals. If GitHub refuses the review because of 1 comment, `publish` posts the comments 1 by 1 and moves the refused ones to the table.

**Checks in `publish`.** The result is untrusted. `publish` checks the schema, the text lengths, the paths and that each finding to resolve is in the context from `collect`. It looks up the thread itself. It removes hidden markers from model texts, and it changes `@name` so that nobody is notified.

## Repo rules

All rules come from the default branch, never from the PR.

| File | Who reads it |
| --- | --- |
| `CLAUDE.md` and `AGENTS.md` in the root and in the parent folders of each changed file | Finders and verifier, as project context |
| `REVIEW.md` in the root | Finders, verifier and rank |
| `REVIEW.md` in the parent folders of changed files, not in test, example, generated or vendor folders | The same, for files in that folder |

- "Always check" rules are the list items under a heading with the text "Always check".
- The limit is 100 KB in total, root files first. The check names files that were left out.
- The hash of the used `REVIEW.md` files goes into `runs.review_md_hash`.

## When a PR closes

1. The close event always starts a run, and it cancels a review that still works. `collect` then starts after the cancelled run has ended, so it sees all findings, also when a person merges quickly. It collects all findings of the PR, also resolved ones, with the 👍 and 👎 reactions, the replies and the permission of each author. When the PR was never reviewed, the run ends without outcomes and scores.
2. `agent` runs the recheck step for each finding against the last commit of the PR. The outcome is `fixed`, `not_fixed` or `unclear`. `withdrawn` becomes `not_fixed`. An earlier resolved thread does not count as proof. The limit is the cost cap; findings without a judgement become `unclear`.
3. `publish` saves the outcomes and the feedback. It posts nothing on the PR.

A reviewed PR without findings also gets this run, without model sessions, so the numbers include clean PRs. A PR that closes again replaces its earlier outcomes.

**Which closed PRs are judged.** Closed drafts are judged; the Platform skips them now. PRs from forks and bots are not judged, because GitHub gives no secrets to those close events. A PR over the monthly budget is not judged either. GitHub also starts no workflow when a PR with a merge conflict, or without a known merge state, is closed (proven on PR 18, run 49307744571). These findings stay in the store without an outcome. A nightly run can judge them later, in epic Reviewer complete.

## Data

New Supabase tables. Only trusted jobs write, with the same access rules as `runs`.

| Table | 1 row for | Main columns |
| --- | --- | --- |
| `findings` | each posted finding | repo, PR, finding ID, run, severity, category, path, line, title, body, reasoning, inline or not. Unique by repo, PR and finding ID |
| `finding_outcomes` | each finding of a closed PR | finding, run, outcome, reason, merged or not |
| `feedback_events` | each reaction, reply and `feedback` command | repo, PR, finding (empty for a command), kind, value, text, author, permission, trusted or not, GitHub ID (unique) |

- Feedback from bots and from users without write access is saved as not trusted.
- When Supabase was down during the review, the close run adds the missing `findings` rows from the threads.
- Verdicts during the life of a PR stay in the Langfuse trace. They are not outcomes.

**Dashboard.** It is in Langfuse, as the system design says. The close run sends these scores, with the repo and the model as metadata:

| Score | On which trace | The average shows |
| --- | --- | --- |
| `finding_fixed`, 1 or 0, not for `unclear` | the review that found it | Resolution rate |
| `finding_thumbs_down`, 1 or 0, trusted feedback only | the review that found it | 👎 rate for all posted findings. A finding without a reaction counts as 0 |
| `pr_findings` | the close run | Findings for each PR |
| `pr_cost_usd`, the cost of all Reviewer runs on the PR | the close run | Cost for each PR |

The trace ID comes from the run ID, so the marker in the comment is enough to find the trace. Supabase keeps the exact data for later metrics. The dashboard has 1 chart for each score, by week. The time of a score is the time when the PR was opened, so the week is the week of the opening. Langfuse replaces a score only when its ID, name and day are the same, and this time stays the same when a PR closes again.

**Before the owner trusts the dashboard,** they check the judge by hand on 20 closed PRs, as the system design says. That is after this epic.

## Permissions

- The `publish` job of the Reviewer makes a second token with only `contents: write`. Only the calls that resolve threads use it. `prepare`, `collect` and the first token have no `contents: write`. `agent` still has no GitHub token.
- When this token is not available, the review still works. The threads stay open and the log has a warning.
- **Risk:** a person who steals the Reviewer App key can now push code to the repos where the App is installed. The owner accepted this.

## Planted cases

10 cases: the 3 cases from the eval spike and 7 new ones. 7 have a bug and 3 are clean. The new cases cover security, concurrency, an API change that breaks a caller in another file, a broken `CLAUDE.md` rule, an "Always check" rule, and 2 clean changes that look like bugs. The sandbox gets some small modules on `main` for this. Code and PR texts do not name the bug.

`evals/cases.json` keeps for each case the base, the head, the title and the expected bugs. A small script compares the posted findings of a PR with the expected bugs: same file, within 3 lines. The offline replay of epic Reviewer complete will use the same file.

## How we prove it

**Automatic tests** use fake GitHub, OpenCode and Supabase clients, as the Platform does. They cover the scope and the fingerprint on real temporary git repos, each failure in the table "When a step fails", the verdict table, the texts, and hostile results (wrong IDs, markers, long texts).

**Live on the sandbox:**
1. All 10 cases run as PRs. Each planted bug is found. The clean PRs get no finding. When a prompt changes, all 10 run again.
2. A push that fixes a bug resolves its thread. Other findings are not posted again. A later push that brings the bug back gets a new comment.
3. An empty commit and a clean rebase keep the earlier result.
4. 2 pushes in a short time do not give a double comment.
5. A reply that explains why a finding is wrong gets a resolved thread or 1 answer.
6. A very low cost cap gives the title "Review did not finish".
7. The closed PRs have an outcome for each finding in Supabase, and the 4 charts show data.

## Changes to other documents

The first task of the plan changes these documents:
- **Epics:** incremental scope, auto-resolve, replies and "keep earlier result" move from Reviewer complete to Reviewer MVP. The subscriptions (`review always`, `review once`, `review stop`) and the nightly judge go to Reviewer complete. The second "Done when" item gets the exception for forks, bots and the budget.
- **System design:** the run model gets the job `collect`, which only the Reviewer uses.
- **PRD, system design and README:** the Reviewer App has `contents` read and write, with the new risk in the security table.
- **README:** the key `reviewer.mode`, the rule files, and the step to accept a new App permission.

## Left to the builder

The prompt texts, the exact schemas and function names, the file layout in `packages/reviewer`, the way to send scores (REST or SDK), and the number of tests.
