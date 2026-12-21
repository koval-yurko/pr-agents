# pr-agents

pr-agents has 3 GitHub pull request agents that run on OpenCode. This repo holds their shared code and the reusable workflow `run-agent.yml`. A target repo calls the workflow, and each agent posts to the PR as its own GitHub App.

- **Reviewer.** It looks for bugs in a PR and posts each finding as a comment on its line.
- **Steward.** It fixes failing checks, merge conflicts, Important review findings and review comments, and pushes the fix to the PR branch.
- **Approvals.** It decides if a PR can merge, based on the policy file `.pr-agents/approvals.yml`.

![System context: people and external systems around pr-agents](docs/architecture/diagrams/system-context.drawio.svg)

**Status:** all 3 agents work, and their live tests on [pr-agents-sandbox](https://github.com/koval-yurko/pr-agents-sandbox) pass.

## Documentation

- [Documentation entry point](docs/index.md)
- [Getting started](docs/getting-started.md): set up a target repo
- [Development](docs/development.md): develop and test this repo
