# Event routing

A GitHub event does not start an agent directly. It goes through 4 phases first, and each phase can stop it. This page explains the phases, and which event wakes which agent.

## The phases

The thin workflow in the target repo has 1 job for each agent. So each agent does these phases on its own, for the same event.

```mermaid
flowchart TD
    event(["GitHub event"]) --> filter
    filter["<b>1. Workflow filter</b><br/>Can this event matter to this agent?"]
    filter -- No --> noRunner["Stop: no runner starts"]
    filter -- Yes --> classify
    filter -- "Push or nightly run" --> ownWork["prepare does the work itself,<br/>without an agent run"]
    classify["<b>2. classify</b> (route)<br/>What happened, and is it for this agent?"]
    classify -- No --> dropped["Stop: a line in the log"]
    classify -- "Yes: a trigger" --> decide
    decide["<b>3. decide</b> (route)<br/>May the agent run on this PR now?"]
    decide -- No --> skipped["Stop: a reason in the log,<br/>sometimes a notice on the PR"]
    decide -- Yes --> group
    group["<b>4. Concurrency group</b><br/>Wait for the older run, or cancel it"]
    group --> run(["The agent runs:<br/>collect, agent, publish"])
    classDef phase fill:#cfe3f8,stroke:#2b6cb0,color:#111
    class filter,classify,decide,group phase
```

| Phase | What it looks at | What it gives |
|---|---|---|
| **Workflow filter** | The event only, in the `if:` of the job | Start a runner, or not |
| **`classify`** | The event only, in code | A **trigger**: 1 word for what happened, for example `pr_opened` |
| **`decide`** | The trigger, the PR, the permissions, the config and the budget | Run, or skip with a reason |
| **Concurrency group** | Other runs of the same agent on the same PR | Start now, wait, or cancel the older run |

`route` is the name for `classify` and `decide` together. The next diagram shows it as 1 box.

### Example: a developer comments `@pr-agents review`

1. **Workflow filter.** The comment starts with `@pr-agents`, so the jobs of all 3 agents start.
2. **`classify`.** `review` is a command for the Reviewer. The Reviewer gets the trigger `command`. The Steward and Approvals stop here.
3. **`decide`.** The developer has write access, the PR is open and the budget is not used. The Reviewer may run.
4. **Concurrency group.** If an older review of this PR still runs, the new review cancels it.

## The checks of the agents

A check is a line with a status at the bottom of a PR, next to the CI results. It is not a phase. 2 agents post their result as a check:

| Check on the PR | Posted by | What it tells you |
|---|---|---|
| `PR Agents Review` | Reviewer | The review is done, with the list of open findings. The findings never block the merge. While the review runs the check is `in_progress`. A failed or unfinished review gets `action_required`, so a repo can require this check to wait for the review. |
| `PR Agents Approvals` | Approvals | If the PR has the approvals that it needs. A repo can require this check before a merge. |

The first part of the name, `PR Agents`, is the name of this project, so you can tell these checks from your CI checks. The second part is the result: the review or the approvals. The Steward has no check. It writes a status comment.

The checks also connect the agents. When the Reviewer completes its check, GitHub sends an event, and that event wakes the Steward and Approvals.

## `classify`: which event wakes which agent

This diagram shows the result of `classify`. Each agent box lists the events that wake the agent.

![GitHub events to the 3 agents: 6 event groups go to route, and route starts the Reviewer, the Steward or Approvals, or skips with a reason](diagrams/event-routing.drawio.svg)

| What happens on GitHub | Trigger | Agents |
|---|---|---|
| A PR opens, opens again, or leaves draft | `pr_opened` | All 3 |
| A push to the PR | `pr_pushed` | All 3; the Steward ignores a push by a bot |
| An edit of the PR title, text or base | `pr_edited` | Approvals |
| The PR closes | `pr_closed` | All 3 |
| A person adds or removes the label `pr-agents-steward-watching` | `label_added`, `label_removed` | Steward |
| A person reviews the PR | `review` | Steward, Approvals |
| A known `@pr-agents` command | `command` | The agent of the command |
| An unknown `@pr-agents` command | `suggest` | Reviewer |
| A CI check gives a result | `ci_completed` | Steward |
| The Reviewer finishes and completes its check `PR Agents Review` | `reviewer_result` | Steward, Approvals |
| The conflict check finds a merge conflict | `conflict` | Steward |
| A failed review starts again | `retry` | Reviewer |

A reply in a review thread does not start the Reviewer. It reads the reply at the next push or review.

[Commands](../reference/commands.md) lists the commands and explains how `classify` reads a comment.

## `decide`: may the agent run now?

`decide` stops the run in these cases:

| Check | The run stops when |
|---|---|
| **Commenter** | A person without write access writes a command. Nobody gets a reply. |
| **PR state** | The PR is closed, a draft, or from a fork. |
| **PR author** | The author is a bot or has no write access. Approvals does judge bot PRs. |
| **Reviewer mode** | `reviewer.mode` or `@pr-agents review stop` turns off the automatic review. |
| **Opt-out** | The PR description has `<!-- pr-agents-disable: <agent> -->`. |
| **Budget** | The cost of the month reached `monthlyCapUsd`. |

- **Commands skip some checks.** A person with write access can start the Reviewer on a draft, a fork or a bot PR.
- **A closed PR still gets its close run.** The Reviewer then judges its findings.
- **The Steward has its own version, `decideSteward`.** It also checks `steward.mode` and if the Steward watches the PR. It never runs on a fork, because it cannot push there. It checks the budget later, in `collect`.

## Example: a new PR

A new PR wakes all 3 agents. When the Reviewer finishes, its check wakes the Steward and Approvals again.

```mermaid
sequenceDiagram
    actor developer as Developer
    participant github as GitHub
    participant reviewer as Reviewer
    participant steward as Steward
    participant approvals as Approvals
    developer->>github: Opens a PR
    par All 3 agents get the trigger pr_opened
        github->>reviewer: pr_opened
    and
        github->>steward: pr_opened
    and
        github->>approvals: pr_opened
    end
    steward->>github: Starts to watch the PR (steward.mode auto)
    approvals->>github: Posts its first result (check PR Agents Approvals)
    reviewer->>github: Posts the review (check PR Agents Review)
    github->>steward: reviewer_result
    github->>approvals: reviewer_result
    steward->>github: Pushes fixes for Important findings
    approvals->>github: Updates its check with the new result
```

## Runs that start without a person

- **Conflict check.** After a `push`, the Steward looks for open PRs with a merge conflict. Each one gets an event with the trigger `conflict`.
- **Nightly judge.** Sometimes GitHub sends no close event. Each night, the Reviewer finds at most 5 such PRs and starts their close runs.
- **Learned rules.** In the same nightly run, the Steward opens and follows its learned-rule PRs. [Nightly runs](nightly-runs.md) explains all runs of the night.
- **Retry.** A failed review or close run starts again 1 time. If it fails again, the check asks you to comment `@pr-agents review`.

## Related pages

- [Commands](../reference/commands.md): all `@pr-agents` commands.
- [Documentation home](../index.md).
