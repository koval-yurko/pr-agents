# Commands

You control the agents with `@pr-agents` commands in PR comments. This page lists all commands and explains how `route` reads them. How events reach the agents is in [Event routing](../architecture/event-routing.md).

## How to write a command

- Write a new comment on the PR, not a reply in a review thread.
- Start the first line with `@pr-agents`, then the command. Only the first line counts.
- Case does not matter. `@PR-Agents Review` works.
- You need write access to the repo. A comment from anyone else starts nothing and gets no reply.
- Comments of bots never start a command.

## All commands

The list comes from `COMMAND_NAMES` and `COMMAND_LIST` in `packages/core/src/commands.ts`.

| Command | Agent | What it does | Who may use it |
|---|---|---|---|
| `@pr-agents review` | Reviewer | A new full review. It keeps the subscription of the PR. | Write access |
| `@pr-agents review always` | Reviewer | A review now. Later pushes get a review in every `reviewer.mode`. | Write access |
| `@pr-agents review once` | Reviewer | A review now. Later pushes get no review. | Write access |
| `@pr-agents review stop` | Reviewer | No review now. Later pushes get no review. It uses no model and needs no budget. | Write access |
| `@pr-agents feedback <text>` | Reviewer | Saves a note about the agents. | Write access |
| `@pr-agents fix` | Steward | Starts or restarts the Steward on the PR. Without a text, it clears an old instruction. | Write access |
| `@pr-agents fix <instruction>` | Steward | Starts the Steward with an instruction. The text is cut to 1000 characters. | Write access |
| `@pr-agents stop` | Steward | Stops the Steward on the PR. Only `fix` or the label `pr-agents-steward-watching` starts it again. | Write access |
| `@pr-agents approve` | Approvals | Counts as your approval for the check `PR Agents Approvals`. | Write access, and not the PR author. A bot never counts. |
| `@pr-agents rerun approvals` | Approvals | Drops the kept classifier answers and checks the approval policy again. | Write access |
| `@pr-agents resolve <IDs>` | Approvals | Closes 1 to 8 open findings, for example `@pr-agents resolve f-1a2b3c4d`. | Write access, and on the list of `findings.resolution` |
| `@pr-agents ping [agent]` | The named agent, by default the Reviewer | Tests the set-up. The agent answers "Pong" with the model and the cost. | Write access |

Notes:

- **`approve`.** It counts only when the whole comment is `@pr-agents approve` and the comment is not edited. It does not count toward the GitHub required approvals.
- **Closed PR.** A review command on a closed PR gets the reply "Reviewer did not run: the PR is closed."
- **Agent names for `ping`.** `reviewer`, `steward` or `approvals`, for example `@pr-agents ping approvals`.

## How `route` parses a command

`parseComment` in `packages/core/src/commands.ts` reads the comment in 3 layers:

1. **Exact words.** `approve`, `stop`, `fix`, `feedback`, `resolve` and `ping`. No synonym and no model decides these.
2. **The synonym table.** First it removes the filler words `do`, `make`, `please`, `a` and `the`. Then it looks up the rest in the table.
3. **A suggestion.** Any other text is an unknown command. The Reviewer asks a small model which command you meant. Nothing runs.

```mermaid
flowchart TD
    A["New comment on a PR, not from a bot"] --> B{"First line starts with @pr-agents?"}
    B -- No --> N["Not for us: no run, no reply"]
    B -- Yes --> C{"Exact words: approve, stop, fix, feedback, resolve, ping?"}
    C -- Yes --> R["Command for its agent"]
    C -- No --> D["Remove the filler words do, make, please, a, the"]
    D --> E{"In the synonym table?"}
    E -- Yes --> R
    E -- No --> U["Unknown command: the Reviewer asks the suggest model"]
    U --> V{"Is the answer a known command?"}
    V -- Yes --> W["Reply: Did you mean @pr-agents name?"]
    V -- No --> X["Reply: the list of all commands"]
```

After the parse, `decide` checks the write access of the commenter. Without write access, nothing runs and nobody gets a reply.

### The synonym table

| You write | It runs |
|---|---|
| `review`, `re-review`, `rereview`, `check`, `look` | `review` |
| `review always` | `review always` |
| `review once` | `review once` |
| `review stop` | `review stop` |
| `rerun approvals` | `rerun approvals` |
| `steward`, `watch` | `fix` |

With the filler words, `@pr-agents please do a review` also runs `review`.

### The suggestion

The model of the stage `suggest` answers. The default is `claude-haiku-5-5`. The prompt treats your text as data, not as an instruction.

- When the answer is a known command, the reply is "Did you mean `@pr-agents <name>`? Reply with it to run it."
- Otherwise the reply is "I do not know this command." and the list of all commands.

The reply holds only text from the command list, so your text cannot steer it.

## Related pages

- [Event routing](../architecture/event-routing.md): which event wakes which agent.
- [Documentation home](../index.md).
