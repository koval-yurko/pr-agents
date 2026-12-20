# Event routing

GitHub events start the 3 agents. This page explains which event wakes which agent, and how `route` decides if an agent runs. The `@pr-agents` commands are in [Commands](../reference/commands.md).

## The path of an event

A target repo has 1 thin workflow, `.github/workflows/pr-agents.yml`. It is a copy of `templates/pr-agents.yml`. Its `on:` block lists the GitHub events. It has 1 job for each agent, and each job calls the reusable workflow `run-agent.yml`.

An event passes 2 filters:

1. **The `if:` of each job in the thin workflow.** It drops ordinary comments, comments of bots, and events that the agent never needs. So these events start no runner.
2. **`route` in the `prepare` job.** It is code in `packages/core/src/route.ts`. `classify` turns the event into a trigger for 1 agent, or drops it. `decide` then checks the PR and the budget.

All events go through `route`. Each agent box lists the events that wake it.

![GitHub events to the 3 agents: 6 event groups go to route, and route starts the Reviewer, the Steward or Approvals, or skips with a reason](diagrams/event-routing.drawio.svg)

## A PR is opened

A new PR wakes all 3 agents at the same time. Each agent runs its own jobs. The check of the Reviewer then wakes the Steward and Approvals again.

```mermaid
sequenceDiagram
    actor Dev as Developer
    participant GH as GitHub
    participant R as Reviewer
    participant S as Steward
    participant A as Approvals
    Dev->>GH: Opens a PR
    par The thin workflow starts 3 jobs
        GH->>R: pull_request opened
    and
        GH->>S: pull_request opened
    and
        GH->>A: pull_request opened
    end
    Note over R,A: Each job runs route in prepare. The trigger is pr_opened.
    R->>GH: Review comments and the check PR Agents Review
    S->>GH: Starts a watch (steward.mode auto)
    A->>GH: The check PR Agents Approvals
    GH->>S: check_run PR Agents Review (trigger reviewer_result)
    GH->>A: check_run PR Agents Review (trigger reviewer_result)
    S->>GH: Fixes Important findings on a watched PR
    A->>GH: The check PR Agents Approvals with the Reviewer result
```

## The routing table

`classify` in `packages/core/src/route.ts` gives each event a trigger. The trigger names come from `TRIGGERS` in `packages/core/src/artifacts.ts`. An empty cell means that the agent ignores the event.

| GitHub event | Action or condition | Trigger | Reviewer | Steward | Approvals |
|---|---|---|---|---|---|
| `pull_request` | `opened`, `reopened`, `ready_for_review` | `pr_opened` | yes | yes | yes |
| `pull_request` | `synchronize` | `pr_pushed` | yes | yes, not for a push by a bot | yes |
| `pull_request` | `edited` | `pr_edited` | | | yes |
| `pull_request` | `closed` | `pr_closed` | yes | yes | yes |
| `pull_request` | `labeled`, `unlabeled` of `pr-agents-steward-watching`, by a person | `label_added`, `label_removed` | | yes | |
| `pull_request_review` | not from a bot | `review` | yes | yes, only `submitted` | yes |
| `pull_request_review_comment` | not from a bot | `review_comment` | yes | | |
| `issue_comment` | `created` on a PR, not from a bot, a known command | `command` | the agent of the command | the agent of the command | the agent of the command |
| `issue_comment` | `created` on a PR, not from a bot, an unknown command | `suggest` | yes | | |
| `check_run` | from another app, for example CI | `ci_completed` | | yes | |
| `check_run` | `PR Agents Review` from 1 of the 3 Apps | `reviewer_result` | | yes | yes |
| `workflow_run` | `completed`, not the workflow `PR Agents` | `ci_completed` | | yes | |
| `status` | not `pending` | `ci_completed` | | yes | |
| `repository_dispatch` | `pr-agents-judge` | `pr_closed` | yes | | |
| `repository_dispatch` | `pr-agents-retry` | `retry`, or `pr_closed` for a close run | yes | | |
| `repository_dispatch` | `pr-agents-steward` | `conflict` | | yes | |
| `schedule`, `workflow_dispatch` | the nightly run | `nightly` | the nightly judge | learned-rule PRs | |
| `push` | any branch | none | | the conflict check | |

Some events have no PR number: `check_run`, `workflow_run` and `status`. Then `prepare` finds the open PR whose head is the commit of the event.

A `push` and the nightly run start no agent job. `prepare` does their work itself:

- **Push.** The Steward looks for open PRs with a merge conflict that have this branch as base or head. It sends 1 `repository_dispatch` event `pr-agents-steward` for each, at most 3 for each push.
- **Nightly run.** The Reviewer runs the nightly judge. The Steward opens, follows and removes learned-rule PRs, unless `steward.mode` is `off`.

## What `decide` checks

After `classify`, `decide` checks the PR for the Reviewer and Approvals. A run that does not pass gets a skip with a reason in the log.

| Check | Rule |
|---|---|
| **Commenter.** | A command or an unknown command needs a commenter with write access. Without it, nothing runs and nobody gets a reply. |
| **Closed PR.** | A closed PR gets only its close run. A review command on a closed PR gets a reply. |
| **Draft.** | A draft gets no automatic run. The close run of the Reviewer is the exception. Approvals posts a draft notice. |
| **Fork.** | A PR from a fork gets no automatic run. Commands still work. |
| **Bot PR.** | A PR of a bot gets no automatic run. Approvals is the exception: it judges bot PRs, for example from Dependabot. |
| **Author.** | The PR author needs write access for an automatic run. |
| **Reviewer mode.** | `reviewer.mode` and the subscription of the PR decide if a push or a new PR gets a review. |
| **Opt-out.** | The marker `<!-- pr-agents-disable: <agent> -->` in the PR description turns the agent off. |
| **Budget.** | When the cost of the month reaches `monthlyCapUsd`, the run stops. An open PR gets a notice. |

A run that passes gets a concurrency group, `agent-<agent>-pr-<number>`. For the Reviewer, a new review or a close run cancels the running review. Other Reviewer runs, for example an unknown command, use a group with the end `-info`. Approvals waits in a queue, and only `ping` uses the `-info` group.

The Steward uses `decideSteward` in `packages/core/src/steward-route.ts`, except for `ping`. It checks write access for `fix`, `stop` and the label, `steward.mode`, a closed PR, a fork and the opt-out marker. It also reads `<!-- pr-agents-steward-disable -->`. On a fork, a command gets the reply "The Steward cannot push to a fork." All Steward runs of 1 PR share 1 group and wait in a queue.

## The nightly judge

The close run of the Reviewer judges each finding of a closed PR. Sometimes GitHub sends no close event, for example for a PR with a merge conflict. The nightly judge finds these PRs. Its code is `judgeClosed` in `packages/core/src/nightly.ts`.

1. The thin workflow runs at 02:23 UTC (`schedule`). `workflow_dispatch` starts the same run by hand.
2. `prepare` of the Reviewer stops when the cost of the month reached `monthlyCapUsd`.
3. It reads from Supabase the PRs with a Reviewer run and no close run with the status `done`. A close run that started in the last 6 hours counts as done.
4. It keeps the PRs that closed in the last 30 days. It takes at most 5, the highest number first.
5. For each PR it sends 1 `repository_dispatch` event `pr-agents-judge`. Each event starts a normal close run.

When Supabase does not answer, the nightly judge does not run. The log shows a warning.

## The retry

A failed Reviewer run gets 1 more attempt. The code is in `packages/core/src/jobs/publish.ts`.

- **Which runs.** A run of a new PR (`pr_opened`), a push (`pr_pushed`), `@pr-agents review` or a close run (`pr_closed`).
- **How.** `publish` sends 1 `repository_dispatch` event `pr-agents-retry` with the PR number, the trigger and `attempt: 2`. The check then says "A second attempt starts now."
- **The second run.** `route` gives it the trigger `retry`, or `pr_closed` for a close run. It skips most checks of `decide`, because the first run passed them. A closed PR, the opt-out marker and the budget still stop it.
- **No retry.** A cancelled run, an invalid result and a second attempt get no retry. `review always` and `review once` get none either, because the retry has no command and would lose the subscription.

If the second run fails too, the check ends with "Comment `@pr-agents review` to run the review again."

Both the judge and the retry use the Reviewer App token. The `steward` job accepts only the dispatch `pr-agents-steward`. The `approvals` job accepts no dispatch.

## Related pages

- [Commands](../reference/commands.md): all `@pr-agents` commands.
- [System design](../system-design.md): the section "Event routing".
- [Documentation home](../index.md).
