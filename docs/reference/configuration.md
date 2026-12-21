# Configuration

This page lists every option that sets how the 3 agents run in a target repo. The rules for Approvals are in a separate file, the [policy file](policy-file.md).

## Where the options come from

The agents read the options from 2 places. Both are optional.

| Source | Where it is | Notes |
|---|---|---|
| `.pr-agents/config.yml` | The default branch of the target repo | A PR cannot change it, because the agents never read it from the PR. |
| `PR_AGENTS_CONFIG` | A repo variable in the GitHub settings, with the same YAML text | It wins over the file, key by key. |

The agents merge the values in this order: the defaults, then the file, then the variable. Each key replaces only the same key. For example, the variable can set `steward.drafts` and keep the other `steward` keys of the file.

## Example

```yaml
models:
  reviewer.find: { model: claude-sonnet-5-5, effort: medium }
  steward: { model: claude-sonnet-5-5 }
capsUsd: { reviewer: 2, steward: 6, approvals: 1 }
monthlyCapUsd: 20
reviewer: { mode: every_push, tips: true, level: standard }
steward: { mode: auto, update: when_behind }
approvals: { account: koval-yurko/pr-agents/account }
```

## All options

| Option | Type | Default | What it does |
|---|---|---|---|
| `models.<stage>.model` | model ID | See [Model stages](#model-stages) | Sets the model of 1 stage. |
| `models.<stage>.effort` | `low`, `medium` or `high` | not set | Sets the reasoning effort of the model of 1 stage. |
| `capsUsd.reviewer` | number, dollars | `3` | Stops a Reviewer run at this cost. |
| `capsUsd.steward` | number, dollars | `6` | Stops a Steward run at this cost. |
| `capsUsd.approvals` | number, dollars | `1` | Stops an Approvals run at this cost, and limits the classifier budgets. |
| `monthlyCapUsd` | number, dollars | `40` | Skips the agent runs of the repo when the cost of the UTC month reaches it. |
| `reviewer.mode` | `every_push`, `once` or `manual` | `every_push` | Sets when the Reviewer reviews; see [Reviewer modes](#reviewer-modes). |
| `reviewer.tips` | boolean | `true` | With `false`, the Reviewer posts no tip comment when no automatic review follows. |
| `reviewer.level` | `quick`, `standard` or `deep` | `standard` | Sets how much work a review does; see [Reviewer levels](#reviewer-levels). |
| `steward.mode` | `auto`, `manual` or `off` | `auto` | Sets when the Steward starts; see [Steward modes](#steward-modes). |
| `steward.comments` | boolean | `true` | With `false`, the Steward does not fix review comments. |
| `steward.checks` | boolean | `true` | With `false`, the Steward does not fix failing checks and merge conflicts. |
| `steward.findings` | boolean | `true` | With `false`, the Steward does not fix the Important findings of the Reviewer. |
| `steward.drafts` | boolean | `false` | With `true`, the Steward starts on a draft PR as on a normal PR. |
| `steward.update` | `only_on_conflicts`, `when_behind` or `never` | `only_on_conflicts` | Sets when the Steward merges the base branch into the PR; see [Branch update](#branch-update). |
| `steward.workflows` | boolean | `false` | With `true`, the Steward can change files in `.github/workflows/`, except the thin workflow `pr-agents.yml`. |
| `approvals.account` | text `<owner>/<repo>/<folder>`, or `null` | `null` | Turns on the account policy in that folder; see [The account policy](policy-file.md#the-account-policy). |

### Model stages

A stage is 1 step of an agent that asks a model. The model must be 1 of the models with a price in `opencode/opencode.json`: `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5` or `claude-haiku-5-5`.

| Stage | What it does | Default model |
|---|---|---|
| `reviewer.find` | The Reviewer finds possible bugs. | `claude-sonnet-5-5` |
| `reviewer.verify` | The Reviewer checks each possible bug. | `claude-opus-5-5` |
| `reviewer.rank` | The Reviewer sorts the findings. | `claude-haiku-5-5` |
| `steward` | The Steward fixes a problem. | `claude-sonnet-5-5` |
| `approvals.classify` | Approvals answers `reviewer/diff`. | `claude-haiku-5-5` |
| `judge` | The Reviewer checks its open findings again and judges a closed PR. The nightly sync writes candidate rules, always with the default model. | `claude-sonnet-5-5` |
| `suggest` | The Reviewer guesses the command that a person wanted after an unknown `@pr-agents` command. `@pr-agents ping` uses it too. | `claude-haiku-5-5` |

A custom classifier of Approvals does not use `approvals.classify`. It names its own model in its `def.yml`.

### Reviewer levels

`reviewer.level` changes the models of the 3 Reviewer stages. A model that you set in `models` for a stage wins over the level.

| Level | `reviewer.find` | `reviewer.verify` | `reviewer.rank` |
|---|---|---|---|
| `quick` | `claude-haiku-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` |
| `standard` | the configured model | the configured model | the configured model |
| `deep` | `claude-opus-5-5` | `claude-fable-5-2` | `claude-sonnet-5-5` |

The level also changes the lenses and the diff context of a review. The README section "Rules and levels" has that table.

### Reviewer modes

| Mode | What it does |
|---|---|
| `every_push` | The Reviewer reviews when a PR opens and after each push. |
| `once` | The Reviewer reviews when a PR opens, but not after a push. |
| `manual` | The Reviewer reviews only after `@pr-agents review`. |

`@pr-agents review always` turns on a review of each push for 1 PR, in every mode.

### Steward modes

| Mode | What it does |
|---|---|
| `auto` | The Steward starts on its own on a new PR. It skips drafts, forks, bot PRs, authors without write access and the opt-out marker. |
| `manual` | The Steward starts only after `@pr-agents fix` or the label `pr-agents-steward-watching`. |
| `off` | The Steward never starts, and its nightly run stops. |

### Branch update

| Value | What it does |
|---|---|
| `only_on_conflicts` | The Steward merges the base branch only when the PR has a merge conflict. |
| `when_behind` | The Steward also merges the base branch when the PR is behind it without a conflict. |
| `never` | The Steward makes no merge. A conflict gets 1 comment that asks a person to solve it. |

## Caps can only go down

`capsUsd` and `monthlyCapUsd` can only lower the defaults. A higher value does not fail. The default applies, and the `prepare` job writes a warning, for example `capsUsd.reviewer: 5 is above the limit, so 3 applies`.

## Errors

The values must match the types in [All options](#all-options). An unknown key, a wrong type or a model without a price is an error. The `prepare` job then fails and the agent does not run. The error names the source and the key, for example `.pr-agents/config.yml: Unrecognized key: "foo"`.

## Turn an agent off for 1 PR

This is not a config option. Put a marker in the PR description, for example `<!-- pr-agents-disable: steward -->`. The page [Data and state](../architecture/data.md#opt-out-markers) explains the markers.
