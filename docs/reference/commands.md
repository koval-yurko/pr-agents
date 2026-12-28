# Commands

You control the agents with `@pr-agents` commands in PR comments.

## How to write a command

- Write a new comment on the PR, not a reply in a review thread.
- Start the first line with `@pr-agents`, then the command. Only the first line counts, and case does not matter.
- You need write access to the repo. A comment from anyone else starts nothing and gets no reply.

## All commands

| Command | Agent | What it does |
|---|---|---|
| `@pr-agents review` | Reviewer | Starts a new full review. |
| `@pr-agents review always` | Reviewer | Starts a review now and after each later push. |
| `@pr-agents review once` | Reviewer | Starts a review now. Later pushes get no review. |
| `@pr-agents review stop` | Reviewer | Stops the reviews of later pushes. |
| `@pr-agents feedback <text>` | Reviewer | Saves a note about the agents. The note of a writer goes to the Langfuse queue `pr-agents-failed-cases`. |
| `@pr-agents fix` | Steward | Starts the Steward on the PR and clears an old instruction. |
| `@pr-agents fix <instruction>` | Steward | Starts the Steward with an instruction of at most 1000 characters. |
| `@pr-agents stop` | Steward | Stops the Steward on the PR. |
| `@pr-agents approve` | Approvals | Counts as your approval for the [check `PR Agents Approvals`](../architecture/event-routing.md#the-checks-of-the-agents). |
| `@pr-agents rerun approvals` | Approvals | Checks the approval policy again from the start. |
| `@pr-agents resolve <IDs>` | Approvals | Closes 1 to 8 open findings, for example `@pr-agents resolve f-1a2b3c4d`. |
| `@pr-agents ping [agent]` | The named agent, or the Reviewer | Tests the set-up. The agent answers "Pong". |

- **`approve`** counts only when it is the whole comment and nobody edited the comment. The PR author cannot use it. It does not count toward the GitHub required approvals.
- **`resolve`** works only for people on the list `findings.resolution` in the policy file.

## How a comment becomes a command

`classify` reads the comment (see [Event routing](../architecture/event-routing.md)). It accepts exact words first, then synonyms. No model ever starts a command.

```mermaid
flowchart TD
    comment(["New comment on a PR, from a person"]) --> prefix{"Does the first line start with @pr-agents?"}
    prefix -- No --> ignored["Nothing happens"]
    prefix -- Yes --> exact{"Is it an exact word?<br/>approve, stop, fix, feedback, resolve, ping"}
    exact -- Yes --> known["The command goes to its agent"]
    exact -- No --> synonym{"Is it in the synonym table?"}
    synonym -- Yes --> known
    synonym -- No --> suggest["A small model suggests a command.<br/>Nothing runs."]
    suggest --> reply["Reply: Did you mean ...?<br/>or the list of all commands"]
```

| You write | It runs |
|---|---|
| `re-review`, `rereview`, `check`, `look` | `review` |
| `steward`, `watch` | `fix` |

The words `do`, `make`, `please`, `a` and `the` do not count. So `@pr-agents please do a review` also runs `review`.

## Related pages

- [Event routing](../architecture/event-routing.md): which event wakes which agent.
- [Documentation home](../index.md).
