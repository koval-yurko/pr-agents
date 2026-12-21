# Development

This page is for a developer who changes this repo. It shows how to install it, test a change and run an agent on your machine.

## How do I install it?

You need Node 24 or later. Node runs the TypeScript files directly, so there is no build step.

```bash
npm ci
npm run setup:opencode # only when npm does not run install scripts
```

## How do I test a change?

Run the same checks as CI. They need no model key:

```bash
npm run typecheck
node scripts/check-diagrams.ts
npm test
```

These checks cannot see that a prompt or a model gives worse answers. The check `eval` tests this on each PR that changes an agent. To run it on your machine, see [Evaluation](agents/evaluation.md#can-i-run-it-on-my-machine).

## Can I run an agent on my machine?

**Local mode** runs an agent on your machine and posts nothing to GitHub. It needs a model key in `MODEL_API_KEY`.

| Agent | Local mode | What it does |
|---|---|---|
| Reviewer | [Yes](agents/reviewer.md#can-i-run-it-on-my-machine) | It reviews your commits and prints the findings. |
| Steward | [Yes](agents/steward.md#can-i-run-it-on-my-machine) | It fixes a PR in local commits. You push them yourself. |
| Approvals | No | See the next section. |

- **Reviewer.** It does not see uncommitted changes. Commit first.
- **Steward.** Sign in to the `gh` CLI, go to the newest commit of the PR, and have no uncommitted changes.

Warning: run the Steward only on a PR whose code you trust. It runs the tests of the PR on your machine, and it is not a sandbox.

To use local mode in OpenCode, copy `opencode/command/review.md` or `opencode/command/steward.md` to `~/.config/opencode/commands/`. Then replace `/path/to/pr-agents` in the file with the path of your checkout.

### Why does Approvals have no local mode?

The Reviewer and the Steward work on code, and you have the code on your machine. Approvals works on the state of a PR on GitHub: who approved, who has write access, and what the Reviewer found. Before you open a PR, there is nothing to decide.

A local mode for an open PR is possible, but it is not built. Use these ways to test Approvals:

| You want to test | Do this |
|---|---|
| A policy file | Set `mode: observe`. The check then shows its decision on real PRs and blocks nothing. See [How do I turn it on?](agents/approvals.md#how-do-i-turn-it-on) |
| A change of the decision code | Run `npm test`. |
| A change of a question to the model | Run the [evaluation](agents/evaluation.md#can-i-run-it-on-my-machine) with `--agent approvals`. |

## Where do I change what?

- **An agent.** Each agent has its own folder in `packages/`. See [Folders of pr-agents](architecture/overview.md#folders-of-pr-agents).
- **A diagram.** Follow the steps in [Diagrams](index.md#diagrams).
