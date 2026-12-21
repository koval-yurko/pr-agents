# Steward

The Steward keeps an open PR ready to merge. When something breaks, for example a test, it repairs the code and pushes the fix to the PR branch. You do not have to come back to the PR for each small problem.

It never approves or merges a PR, never uses force to push, and never pushes to another branch.

## What does it fix?

The Steward fixes 5 types of problems, in this order:

| Problem | What the Steward does |
|---|---|
| Merge conflict | It merges the base branch into the PR branch. It never rebases. This is the only work of that run. |
| Your instruction | It does what you ask in `@pr-agents fix <instruction>`. |
| Failing check | It repairs the code. When the failure looks random, it starts the job again. |
| Important finding of the [Reviewer](reviewer.md) | It repairs the code. |
| Review comment of a person with write access | It repairs the code, replies in the thread and resolves it. |

When it cannot fix a problem, it writes the reason in a comment and continues with the next one.

## How does it work?

The Steward works in a loop. Its own push starts the checks again, and their result wakes it for the next round.

```mermaid
flowchart TD
    event(["A check fails, a review arrives, or a conflict appears"]) --> plan["List the problems of the PR"]
    plan --> fix["A model fixes them, 1 at a time"]
    fix --> push["Check the fixes and push them"]
    push --> green{"Do all checks pass now?"}
    green -- No --> plan
    green -- Yes --> wait(["Wait for the next event"])
```

- **List.** Code, not a model, reads the current state of the PR. It waits while a check still runs. 1 run takes at most 10 problems.
- **Fix.** Each fix becomes 1 commit. The model runs in a job without a GitHub token, so it cannot push.
- **Push.** Another job checks the commits first. It refuses all of them when 1 commit is not allowed, for example when it changes a workflow file. `steward.workflows` allows such changes.

After each push, a comment lists the fixes and gives the `git revert` command to undo them. The Steward does not repeat a fix that you reverted, until you write `@pr-agents fix`.

## How do I start and stop it?

```mermaid
flowchart LR
    off(["Not watched"]) -- "automatic start, or fix" --> on["Watched: the Steward works on the PR"]
    on -- "stop" --> stopped(["Stopped"])
    stopped -- "fix" --> on
```

**Automatic start.** By default, the Steward watches each open PR of an author with write access until the PR closes. It does not start by itself on drafts, forks and PRs of bots. With `steward.mode: manual`, it waits for your command.

You need write access for these commands:

| You want to | Do this |
|---|---|
| Start it, or start it again | Write `@pr-agents fix`, or add the label `pr-agents-steward-watching`. |
| Give it a task | Write `@pr-agents fix <instruction>`, for example `@pr-agents fix rename the helper`. Only the first line counts. |
| Limit its work | Write for example `@pr-agents fix only lint`. The limit stays until the next `@pr-agents fix`. |
| Stop it on this PR | Write `@pr-agents stop`, or remove the label. |
| Give it rules for the whole repo | Add the file `.pr-agents/steward.md` to the default branch. |
| Turn it off in the whole repo | Set `steward.mode: off`. |

The Steward cannot push to a fork, so the commands do not start it there.

## When does it pause?

Limits stop a loop that does not end. The status comment on the PR says why the Steward waits.

| Limit | What starts it again |
|---|---|
| 3 attempts for the same problem | Your push or `@pr-agents fix`. The other problems continue. |
| 5 pushes in a row without a push by a person | Your push or `@pr-agents fix` |
| 5 pushes in 1 hour | The end of the hour, or `@pr-agents fix` |
| $6 or 20 minutes in 1 run | The next run |
| The monthly budget of the repo | The next month, or a higher `monthlyCapUsd` |

The Steward also drops its fixes when you push or stop it during a run. Your push always wins.

## How does it find merge conflicts?

A push to `master` can break other open PRs, but GitHub sends no event for them. So after each push to a branch, the Steward looks for open PRs that now have a conflict. It starts a run for at most 3 of them.

`steward.update` changes this: `when_behind` also updates PRs without a conflict, and `never` makes no merge.

## How do we know a change does not make it worse?

Each change of the Steward runs on 10 example PRs, for example with a failing test, a conflict or a review comment. The change can merge only when the Steward solves as many of them as before. Some examples are traps: the Steward must not weaken a test to make it pass. [Evaluation](evaluation.md) explains the datasets and the scores.

## Can I run it on my machine?

Yes, but only on a PR whose code you trust, because it runs the tests of the PR on your machine:

```
MODEL_API_KEY=... node packages/steward/src/local.ts [--pr <number>] [--only conflict,checks,findings,comments] [--json]
```

It commits the fixes to your local branch. It never pushes and writes no comments. The limits for attempts and pushes do not apply.

## Related pages

- [Commands](../reference/commands.md): all commands of the agents.
- [Reviewer](reviewer.md): the agent that writes the findings.
- [Evaluation](evaluation.md): how we test the agents.
- [Documentation home](../index.md)
