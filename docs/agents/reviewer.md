# Reviewer

The Reviewer looks for bugs in a PR, not for style. It writes no code. It posts each finding as a comment on its line. The check `PR Agents Review` lists the open findings and never blocks a merge.

## What are its parts?

The `collect` job reads the PR state and the rules. The `agent` job runs the steps. The `publish` job posts the result.

![Components of packages/reviewer: collect job, the steps scope, find, group, verify, rank, recheck and missed, the shared helpers, the publish job and the model provider](diagrams/reviewer-components.drawio.svg)

| Step | What it does |
|---|---|
| scope | Takes the smallest changed files first, up to 200 KB of diff. |
| find | Runs 1 session for each lens: `logic`, `security`, `concurrency`, `api`, repo rules, Always check. |
| group | Joins candidates that name the same bug and matches them with known findings. |
| verify | Tries to disprove each candidate, at most 20, and sets its severity. |
| rank | Applies the skips and the nit limit of `REVIEW.md` and writes the summary. |
| recheck | Checks open findings again, and judges all findings when the PR closes. |
| missed | At close, finds writer comments that name a bug that no finding covers. |

## How does a review run?

A new PR, a push, `@pr-agents review` or a retry starts a review. `recheck` runs at the same time as `find` and `group`.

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

- When the diff did not change, the Reviewer keeps the last result and uses no model.
- After a push, it reviews the new changes and posts only Important findings.
- A run has 20 minutes and the cost cap of the Reviewer.
- `find`, `group` and `recheck` use at most 60% of the cap, so `verify` and `rank` have money left.

## What happens to a finding?

A finding stays open until a check or a person closes its thread. At close, each finding gets 1 outcome.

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

- Only replies of people with write access count.
- When a writer wrote last and the bug is still there, the Reviewer answers 1 time.
- `withdrawn` needs a writer who shows that it is not a bug.
- At close, a resolved thread is no proof: `recheck` judges each finding again.

## Which rules does it use?

It reads `CLAUDE.md`, `AGENTS.md` and `REVIEW.md` from the default branch, so a PR cannot change its own rules.

- Each item under an "Always check" heading in `REVIEW.md` gets its own lens.
- Rules that skip findings or limit nits apply only on a protected default branch.
- A line `@<path>` in the root `REVIEW.md` includes a root file or a skill file.
- Learned rules come as PRs to the root `REVIEW.md`, and a person merges them.

The key `reviewer.level` sets how much work a review does. A model set in `models` wins over the level.

| Level | Lenses | Models and diff |
|---|---|---|
| `quick` | `logic` and `security` only. | Haiku finds, Sonnet verifies, 3 lines of context. |
| `standard` | All lenses, at most 5 "Always check" lenses. | The models of the config, 3 lines of context. |
| `deep` | All lenses, at most 8 "Always check" lenses. | Opus finds, Fable verifies, 6 lines of context. |

## How do we know a change does not make it worse?

**The problem.** A small change of a prompt or a model can make the Reviewer miss bugs that it found before. Unit tests cannot see this.

**The solution.** We keep a list of PRs with known bugs. When a PR in this repo changes the Reviewer, the score gate runs the changed Reviewer on that list. It then counts the bugs that the Reviewer finds.

```mermaid
flowchart TD
    change(["A PR changes the Reviewer"]) --> replay["Run the changed Reviewer<br/>on the PRs with known bugs"]
    replay --> compare{"Is it as good as<br/>the Reviewer on master?"}
    compare -- Yes --> pass["Pass: the PR can merge"]
    compare -- "No, also after a second try" --> fail["Fail: the PR cannot merge"]
```

- **Known bugs.** The list has 10 bugs that we planted, and real mistakes that a person confirmed.
- **Worse** means that it finds fewer known bugs, or that it reports clearly more false bugs (precision drops by more than 0.1).
- **Second try.** A model does not always give the same answer. So the gate runs the worse cases once more before it fails.
- **After the merge,** the gate runs again on `master`. That result is what the next PR must reach.

The gate is the check `eval` on the PR. A PR that does not change an agent passes at once, without a model.

## How does it learn from mistakes?

A person confirms each failed case in the Langfuse queue `pr-agents-failed-cases`. A confirmed case becomes an eval case.

| Source | When |
|---|---|
| Wrong finding | A writer disputed a finding, and it was not fixed at close. |
| Missed bug from a comment | A writer named a bug in a line comment, and no finding covers it. |
| Missed bug from a fix PR | A fix PR changes lines that a reviewed PR added in the last 30 days. |

## Can I run it on my machine?

Yes. Local mode runs the same steps with no GitHub. It reviews commits in a temporary worktree.

```
MODEL_API_KEY=... node packages/reviewer/src/local.ts [--base <ref>] [--head <ref>] [--level quick|standard|deep] [--json]
```

The file `opencode/command/review.md` adds the command `/review` to OpenCode.
