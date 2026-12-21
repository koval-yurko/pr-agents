# pr-agents documentation

pr-agents has 3 GitHub pull request agents that run on OpenCode. A target repo calls the reusable workflow `run-agent.yml`, and each agent posts to the PR as its own GitHub App.

- **Reviewer.** It looks for bugs in a PR and posts each finding as a comment on its line.
- **Steward.** It fixes failing checks, merge conflicts, Important review findings and review comments, and pushes the fix to the PR branch.
- **Approvals.** It decides if a PR can merge, based on the policy file `.pr-agents/approvals.yml`.

## System context

The diagram shows the people and the external systems around pr-agents.

![System context: people and external systems around pr-agents](architecture/diagrams/system-context.drawio.svg)

## Pages

### Architecture

| Page | What it explains |
|---|---|
| [Architecture overview](architecture/overview.md) | The repositories, the packages, the containers of 1 agent run and the deployment |
| [Run model and trust boundary](architecture/run-model.md) | The jobs `prepare`, `collect`, `agent` and `publish`, what each job can read and write, and the artifacts |
| [Event routing](architecture/event-routing.md) | How GitHub events reach each agent through `route` |
| [Nightly runs](architecture/nightly-runs.md) | The 3 runs that start each night, what each one does, and how the sync writes a rule |
| [Data and state](architecture/data.md) | The Supabase tables, the state of each agent for each PR, the budget totals and the traces |
| [Security](architecture/security.md) | The 3 GitHub Apps, the secrets, the threats and the check for each threat |

### Agents

| Page | What it explains |
|---|---|
| [Reviewer](agents/reviewer.md) | The review pipeline, the life of a finding, rules and local mode |
| [Steward](agents/steward.md) | The fix loop, the watch lifecycle, merge conflicts and local mode |
| [Approvals](agents/approvals.md) | The policy evaluation, how policy files merge, and the wait for the Reviewer check |
| [Feedback](agents/feedback.md) | How mistakes of the agents become new eval cases and learned rules |
| [Evaluation](agents/evaluation.md) | How we test the agents: the datasets, the scores and the reports |

### Reference and guides

| Page | What it explains |
|---|---|
| [Configuration](reference/configuration.md) | All configuration options |
| [Commands](reference/commands.md) | The `@pr-agents` commands and how `route` parses them |
| [Policy file](reference/policy-file.md) | The Approvals policy file, conditions, people, custom classifiers and findings |
| [Getting started](getting-started.md) | How to set up a target repo |
| [Operations](operations.md) | Supabase, secrets, the ruleset for merges, and common problems |
| [Development](development.md) | How to develop and test this repo |
| [Glossary](glossary.md) | The terms these pages use |

## Diagrams

The C4 diagrams are draw.io files with the extension `.drawio.svg`. Each file is an SVG image and also holds the full draw.io source. To change a diagram:

1. Open the `.drawio.svg` file in the draw.io desktop app or the draw.io extension for VS Code.
2. Edit the diagram and save it. The file stays an SVG.
3. Run `node scripts/check-diagrams.ts`. CI runs the same check.

The rules for the diagrams are in [Diagram rules](superpowers/plans/2026-12-20-documentation-delivery.md#diagram-rules).

## Planning files

- [Product requirements](PRD-opencode-pr-agents.md)
- [Epics](epics.md)
- [System design](system-design.md)
- [Research: documentation with C4 diagrams](superpowers/specs/2026-12-20-documentation-research.md)
- [Plan: deliver the documentation in small PRs](superpowers/plans/2026-12-20-documentation-delivery.md)
