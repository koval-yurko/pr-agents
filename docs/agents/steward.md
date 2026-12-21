# Steward

The Steward keeps an open PR green. It fixes merge conflicts, failing checks, Important findings of the Reviewer and review comments, then pushes the fixes to the PR branch.

It never approves, merges, force-pushes, pushes to another branch or writes a check run.

## Which parts does it have?

The Steward has 4 parts. They run one after the other, each in its own job of the workflow run.

```mermaid
flowchart LR
    start["Start: must the Steward work on this PR?"] --> plan["Plan: what is broken?"] --> fix["Fix: a model repairs it"] --> push["Push: check the fixes, then push them"]
```

| Part | Job and name in the code | What it does |
|---|---|---|
| Start | `prepare` | It decides to run, skip, stop or close. |
| Plan | `collect`, `planSteward` | It reads the current PR and lists the problems. |
| Fix | `agent`, `runSteward` | A model fixes the problems, 1 at a time. This job has no GitHub token, so it cannot push. |
| Push | `publish`, `publishSteward` | It checks the commits and the current PR, then pushes. |

## How does it fix a PR?

An event only wakes the Steward. Code reads the current PR and plans the work, 1 session for each problem.

```mermaid
flowchart TD
    Wake["An event wakes the Steward"] --> Plan["planSteward reads the PR of now and lists the problems"]
    Plan --> Work{"Open problems, and no limit hit?"}
    Work -- No --> Wait["Status comment: waiting or paused"]
    Work -- Yes --> Session["runSteward: 1 session for the next problem"]
    Session --> Answer{"Answer of the session"}
    Answer -- fixed --> Commit["1 local commit for the fix"]
    Answer -- "any other answer" --> Reset["Undo the changes, keep the answer"]
    Commit --> More{"More problems, and time and budget left?"}
    Reset --> More
    More -- Yes --> Session
    More -- No --> Check{"publishSteward: bundle valid and the PR unchanged?"}
    Check -- "Bundle refused" --> Failed["Comment: the run failed, nothing was pushed"]
    Check -- "PR changed or stopped" --> Dropped["Save the answers as dropped, no push"]
    Check -- Yes --> HasFix{"A fix to push?"}
    HasFix -- No --> Explain["Comment with the problems it did not fix"]
    HasFix -- Yes --> Push["Push without force"]
    Push --> Reply["Push comment with the undo command, thread replies and resolves"]
```

- **Order.** A merge conflict is alone in its run. Otherwise: the instruction, failing checks, Important findings, review comments. At most 10 problems.
- **Wait.** While a check runs, the run plans nothing. A later event wakes it again.
- **Checks before a push.** `checkBundle` refuses all commits when 1 commit has another author, skips CI, or changes a workflow file without `steward.workflows`.
- **Push.** Without force, so a push by a person at the same moment wins. Without Supabase, it does not push.
- **Undo.** Each push comment gives the `git revert` command. The Steward does not repeat a reverted fix.

## What do review comments and instructions do?

- **Review comment.** A submitted review wakes the Steward. It fixes open threads that a person with write access started, then replies and resolves the thread.
- **Instruction.** `@pr-agents fix <instruction>` from a person with write access is the first problem of the plan. Only the first line counts, cut to 1000 characters.
- **Steering.** An instruction like "only lint" changes nothing. It limits the later work until the next `@pr-agents fix`.

## When does it watch a PR, and when does it stop?

Supabase keeps 1 watch row for each PR. "Limits hit" is not a saved status: the loop guard computes it from the counts in each run.

```mermaid
stateDiagram-v2
    state "Not watched" as NotWatched
    state "Watching" as Watching {
        state "Active" as Working
        state "Limits hit" as LimitsHit
        [*] --> Working
        Working --> LimitsHit: 5 pushes in a row, or 5 pushes in 1 hour
        LimitsHit --> Working: fix, the label, a push by a person, or the end of the hour
    }
    state "Stopped" as Stopped
    state "Closed" as Closed
    [*] --> NotWatched
    NotWatched --> Watching: an event in mode auto, fix, or the label
    Watching --> Stopped: stop, or the label is removed
    Stopped --> Watching: fix, or the label is added
    Watching --> Closed: the PR is closed
    Closed --> Watching: the PR is reopened in mode auto
```

| Limit | Value | What starts it again |
|---|---|---|
| Attempts for 1 problem | 3 | A push by a person, `fix` or the label. Only this problem waits. |
| Pushes in a row | 5 | A push by a person, `fix` or the label |
| Pushes in 1 hour | 5 | The end of the hour, `fix` or the label |
| 1 run | $6 and 20 minutes | The next run |

- **Start.** `@pr-agents fix`, or the label `pr-agents-steward-watching`. Mode `auto` skips drafts, forks, bot PRs and authors without write access.
- **Stop.** `@pr-agents stop`, or remove the label. It stays stopped until `fix` or the label.
- **Close.** A watching PR becomes `closed`. A reopened PR in mode `auto` starts the watch again. A stopped watch stays stopped.

## What happens after a push to the base branch?

GitHub starts no `pull_request` workflow for a PR with a conflict. So the Steward looks for such PRs after each push.

```mermaid
sequenceDiagram
    actor Dev as Developer
    participant GH as GitHub
    participant Prepare as prepare: Start
    participant Collect as collect: planSteward
    participant Agent as agent: runSteward
    participant Publish as publish: publishSteward
    Dev->>GH: Pushes to the base branch
    GH->>Prepare: push
    Prepare->>GH: Find open PRs with this branch as base or head
    Prepare->>GH: Ask for the merge state of each PR, up to 60 seconds
    Prepare->>GH: repository_dispatch pr-agents-steward, at most 3 PRs
    GH->>Prepare: repository_dispatch, trigger conflict
    Prepare->>Collect: A run in the queue of the PR
    Note over Collect: The plan has 1 problem:<br/>merge conflict
    Collect->>Agent: context/ with the plan
    Note over Agent: Code merges the base branch.<br/>It never rebases. A session<br/>solves the conflict markers.
    Agent->>Publish: result/ with 1 merge commit in commits.bundle
    Note over Publish: checkBundle: 1 merge commit,<br/>its second parent is a<br/>new base commit
    Publish->>GH: Push without force
    Publish->>GH: Comment with git revert -m 1 and the SHA
```

- It sends at most 3 `repository_dispatch` events for each push.
- It merges the base branch and never rebases. A clean merge needs no session.
- `steward.update` can also update PRs that are behind (`when_behind`), or make no merge (`never`).

## How do we know a change does not make it worse?

Each change of the Steward runs on 10 example PRs, for example with a failing test, a conflict or a review comment. The PR can merge only when the Steward solves as many of them as before. Some examples are traps: the Steward must not weaken a test to make it pass. [Evaluation](evaluation.md) explains the datasets, the scores and the reports.

## Can I run it on my machine?

Yes, on 1 PR whose code you trust:

```
MODEL_API_KEY=... node packages/steward/src/local.ts [--pr <number>] [--only conflict,checks,findings,comments] [--json]
```

- It commits with your Git author and fast-forwards your branch. It never pushes and posts nothing.
- It has no loop guard and no instructions.
- It runs the PR tests on your machine. Its hardening is not a sandbox.
