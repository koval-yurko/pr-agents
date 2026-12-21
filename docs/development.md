# Development

This page shows how to install, test and run this repo on your machine.

## Install

You need Node 24 or later. Node runs the TypeScript files directly, so there is no build step.

```bash
npm ci
npm run setup:opencode # only when npm does not run install scripts
```

## Test

Run the same checks as CI (`.github/workflows/ci.yml`):

```bash
npm run typecheck
node scripts/check-diagrams.ts
npm test
```

`npm test` runs the tests in `packages/*/test/`, `evals/` and `scripts/`.

## Test a change of an agent

Unit tests cannot see that a prompt or a model gives worse answers. The check `eval` tests this on each PR that changes an agent. To run the same cases on your machine, see [Evaluation](agents/evaluation.md#can-i-run-it-on-my-machine).

## Run local mode

Local mode runs an agent on your machine. It needs a model key in `MODEL_API_KEY`.

| Agent | Command | What it does |
|---|---|---|
| Reviewer | `node packages/reviewer/src/local.ts [--base <ref>] [--head <ref>] [--level quick\|standard\|deep] [--json]` | It reviews the commits between `--base` and `--head`, and prints the findings. |
| Steward | `node packages/steward/src/local.ts [--pr <number>] [--only conflict,checks,findings,comments] [--json]` | It fixes the PR in local commits. You push them yourself. |

- The Reviewer reviews commits, not uncommitted changes. Commit first.
- The Steward needs the `gh` CLI signed in, a clean working tree, and `HEAD` at the head commit of the PR.

Warning: run the Steward only on a PR whose code you trust. It runs the tests of the PR on your machine, and it is not a sandbox.

To run local mode inside OpenCode, copy `opencode/command/review.md` or `opencode/command/steward.md` to `~/.config/opencode/commands/`. Then replace `/path/to/pr-agents` in the file with the path of your checkout.

## Add agent logic

An agent adds its logic as a handler in `packages/core/src/handlers.ts`. The folders are in [Architecture overview](architecture/overview.md#folders-of-pr-agents).

## Change a diagram

Follow the steps in [Diagrams](index.md#diagrams).
