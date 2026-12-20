# Reviewer

The Reviewer looks for bugs in a PR, not for style. It writes no code. It posts each finding as a comment on its line. The check `PR Agents Review` lists all open findings. The check is always neutral, so it never blocks a merge.

The code is in `packages/reviewer/src/`. The shared parts are in `packages/core/src/`, and the score gate is in `evals/`.

## Components

The `collect` job reads the PR state and the rule files. The `agent` job runs the review steps in `handler.ts`. The `publish` job posts the result to GitHub.

![Components of packages/reviewer: collect job, the steps scope, find, group, verify, rank, recheck and missed, the shared helpers, the publish job and the model provider](diagrams/reviewer-components.drawio.svg)

| Component | File | Job |
|---|---|---|
| collect | `collect.ts`, `rules.ts` | Reads the state, the known findings with their threads, the rule files and, at close, the review comments. Runs in the trusted `collect` job. |
| scope | `scope.ts` | Skips binary, lock and generated files. Takes the smallest files first, up to 200 KB of diff. |
| find | `find.ts` | Runs 1 session for each lens. Each lens returns at most 10 candidates. |
| group | `group.ts` | Joins candidates that name the same bug. Matches each group with a known finding. |
| verify | `verify.ts` | Tries to disprove each candidate in a new session, at most 20. Sets the severity. |
| rank | `rank.ts` | Applies the skips and the nit limit of `REVIEW.md`, and writes the summary. |
| recheck | `recheck.ts` | Checks each open finding again, at most 30 in a review. At close, it judges all findings. |
| missed | `missed.ts` | At close: finds review comments of writers that name a bug that no finding covers. |
| Shared helpers | `ask.ts`, `prompt.ts`, `diff.ts` | Read the git diff, run sessions 4 at a time, retry a bad answer 1 time, and put untrusted text in blocks. |
| local mode | `local.ts` | Runs the same steps on a developer machine and in the score gate replay. |

## The review pipeline

A review run starts on a new PR, a push, `@pr-agents review` or a retry. `recheck` runs at the same time as `find` and `group`. A close run only judges the findings and looks for missed bugs.

```mermaid
flowchart TD
    start(["Review run: PR opened, push, @pr-agents review or retry"]) --> same{"Same diff as the last review?<br/>Not for a command or a retry"}
    same -- "Yes, and no Important finding was fixed" --> kept["Keep the last result, use no model"]
    same -- "No" --> scope["scope: changed files, smallest first, at most 200 KB"]
    scope --> find["find: 1 session for each lens"]
    find --> group["group: join duplicates, match known findings"]
    group --> verify["verify: try to disprove each candidate, at most 20"]
    verify --> rank["rank: REVIEW.md skips, nit limit, summary"]
    start --> recheck["recheck: check open findings again, at most 30"]
    rank --> publish["publish job: comments, replies, resolved threads, check PR Agents Review"]
    recheck --> publish
    closed(["PR closed"]) --> judge["recheck: judge all findings"]
    judge --> missed["missed: writer comments that name a bug that no finding covers"]
    missed --> publish
```

**Same diff.** When the diff has not changed since the last review, the Reviewer keeps the last result and uses no model. The exception: an Important finding was resolved since then. Then it does 1 full review.

**Incremental review.** Only a push gets an incremental review. Then the finders look at the new changes first, and `rank` posts only Important findings. A new, reopened or ready PR gets a full review.

**Lenses.** The 4 base lenses are `logic`, `security`, `concurrency` and `api`. The `rules` lens checks the rules of `CLAUDE.md` and `AGENTS.md`. Each list item under an "Always check" heading in `REVIEW.md` gets its own lens, up to the limit of the level.

**Limits.** A review run has 20 minutes and the cost cap of the Reviewer. `find`, `group` and `recheck` can use 60% of the cap. So `verify` and `rank` always have money left. `rank` posts at most 30 findings and, by default, at most 5 nits.

**A bug that is back.** When `group` matches a candidate with a fixed finding, the Reviewer posts it again as a new finding. When `group` finds an open finding again, `recheck` cannot close it as fixed.

## The life of a finding

A finding is open until a check or a person closes its thread. At close, each finding gets 1 outcome, also a finding with a resolved thread.

```mermaid
stateDiagram-v2
    [*] --> Open: a review posts the finding
    Open --> Replied: a person with write access replies
    Replied --> Open: the bug is still there, the Reviewer answers 1 time
    Open --> Resolved: recheck says fixed
    Replied --> Resolved: recheck says fixed or withdrawn
    Open --> Resolved: a person resolves the thread
    Open --> Judged: PR closed
    Replied --> Judged: PR closed
    Resolved --> Judged: PR closed
    Judged --> [*]
    note right of Judged
        Outcome fixed, not_fixed or unclear.
        Also disputed when a person with write access said it is not a bug.
    end note
```

| Status | Meaning |
|---|---|
| `open` | Posted and not solved. |
| `fixed` | `recheck` found that the code no longer has the bug. The Reviewer resolves the thread. |
| `withdrawn` | A person with write access showed in the thread that it is not a bug. The Reviewer resolves the thread. |
| `resolved_by_person` | A person resolved the thread. |

**Replies.** Only replies of people with write access count. When such a person wrote last and the bug is still there, the Reviewer answers 1 time on the next push or review. Replies from bots and other people only help the check to look in the right place.

**Final judgement.** When the PR closes, `recheck` judges each finding again from the last commit. A resolved thread is no proof. The outcome is `fixed`, `not_fixed` or `unclear`. The flag `disputed` is true when a writer said that the finding is not a bug. The `publish` job saves the outcomes to Supabase.

**No inline comment.** GitHub does not accept a comment on each line. Such a finding is only in the list of the check.

## Rules and levels

**Rule files.** The Reviewer reads `CLAUDE.md`, `AGENTS.md` and `REVIEW.md` from the default branch. It reads them in the root and in the folders of the changed files. It skips a `REVIEW.md` in folders such as `test`, `examples`, `vendor` and `node_modules`. A PR cannot change the rules of its own review. The rule files together hold at most 100 KB.

**Include line.** A line of the root `REVIEW.md` that holds only `@<path>` inlines that file. `<path>` is a root-level file or `.claude/skills/<name>/SKILL.md`. The included files count to a limit of 8 files and 150 KB.

**Protected rules.** Rules that skip findings or limit nits apply only when the default branch is protected. On an unprotected branch, the check says so. The "Always check" rules still apply.

**Levels.** The key `reviewer.level` sets how much work a review does. The default is `standard`.

| Level | Lenses | `reviewer.find` | `reviewer.verify` | `reviewer.rank` | Diff context |
|---|---|---|---|---|---|
| `quick` | `logic` and `security` only | `claude-haiku-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` | `-U3` |
| `standard` | all, at most 5 "Always check" lenses | the models of the config | the models of the config | the models of the config | `-U3` |
| `deep` | all, at most 8 "Always check" lenses | `claude-opus-5-5` | `claude-fable-5-2` | `claude-sonnet-5-5` | `-U6` |

A model that you set for a stage in `models` wins over the level. `group` uses the `reviewer.rank` model. `recheck` and `missed` use the `judge` model.

**Learned rules.** The nightly sync of the failed cases writes candidate rules. A rule with support from 3 different PRs becomes a PR to the root `REVIEW.md`. A person decides if it merges.

## Score gate

The workflow `.github/workflows/eval.yml` replays the eval cases when a change can alter the Reviewer. The cases are the 10 planted-bug cases of `evals/cases.json` and the confirmed cases of the table `eval_cases`. The ruleset "Score gate" requires the check `eval` on `master`.

```mermaid
flowchart TD
    start(["eval job: PR to master, push to master or workflow_dispatch"]) --> paths{"A changed path on EVAL_PATHS?<br/>A push or workflow_dispatch always runs"}
    paths -- "No" --> skip["Success: No prompt, model or orchestrator change"]
    paths -- "Yes" --> cases["Cases: planted cases and confirmed eval_cases"]
    cases --> replay["Review: replay each case at level standard"]
    replay --> push{"Push to master?"}
    push -- "Yes" --> pushError{"An error case?"}
    pushError -- "Yes" --> notBaseline["Fail: the row is not a baseline"]
    pushError -- "No" --> baseline["Pass: the row is the new baseline in eval_runs"]
    push -- "No" --> errors{"An error case?"}
    errors -- "No" --> hasMaster{"Has master a complete row?"}
    hasMaster -- "No" --> pass["Pass: write the row to eval_runs"]
    hasMaster -- "Yes" --> worse{"1 or more fewer known bugs,<br/>or precision lower by more than 0.1?"}
    worse -- "No" --> pass
    errors -- "Yes" --> again{"First try?"}
    worse -- "Yes" --> again
    again -- "Yes" --> rerun["Run only the worse cases once more"]
    rerun --> errors
    again -- "No" --> fail["Fail: write the row to eval_runs"]
```

**The paths.** `packages/reviewer/**`, `packages/core/src/opencode.ts`, `packages/core/src/config.ts`, `package-lock.json`, `opencode/**` and `evals/**`. The list is `EVAL_PATHS` in `eval.yml`.

**The rule.** On a PR, the gate compares the totals with the newest complete row of `master` in `eval_runs`. It uses only the cases that both runs have. A worse case finds fewer bugs or has more false positives than on `master`.

**The result.** The job summary shows the totals of the PR and of `master` and the cases that changed. It links to the experiment run in Langfuse, dataset `pr-agents-reviewer`.

**Isolation.** The replay runs as the user `pr-agent` and sees only `MODEL_API_KEY`. A later step with the other keys writes the scores.

The same job also has a Steward replay and an Approvals replay. Each one has its own list of paths.

## The failed-case loop

A failed case is a mistake of an agent that a person confirms. A confirmed Reviewer case becomes an eval case, so the next replay runs it.

| Source | When |
|---|---|
| Wrong finding | A finding is not fixed at close, and a writer gave it a 👎 or a reply that disputes it. |
| Missed bug from a comment | A writer names a bug in a review comment on a line, and no finding covers it. The `collect` job reads at most 30 such comments. |
| Missed bug from a fix PR | A fix PR changes lines that a reviewed PR added at most 30 days before. |

Each candidate goes to the Langfuse review queue `pr-agents-failed-cases`. A person sets the score `failed_case` to `confirmed` or `rejected`. The nightly workflow `.github/workflows/failed-cases.yml` applies the scores. A confirmed case goes to `eval_cases` and to the dataset `pr-agents-reviewer`.

## Local mode

Local mode runs the Reviewer on your machine, with no GitHub:

```
MODEL_API_KEY=... node packages/reviewer/src/local.ts [--base <ref>] [--head <ref>] [--level quick|standard|deep] [--json]
```

- `--base` defaults to the merge base of `HEAD` with `origin/HEAD`. `--head` defaults to `HEAD`.
- It reads the rule files from the base commit, as in a PR.
- It works in a temporary git worktree, so it reviews commits, not uncommitted changes.
- It prints the findings, or the result as JSON with `--json`.

**The command `/review`.** The file `opencode/command/review.md` runs local mode inside OpenCode. Copy it into `~/.config/opencode/commands/` or `.opencode/commands/`. Then replace the path `/path/to/pr-agents` with the path of your checkout.
