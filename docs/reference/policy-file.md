# Policy file

The policy file `.pr-agents/approvals.yml` tells Approvals how many people must approve a PR, and who. This page lists every key of the file, the conditions, the people, the custom classifiers and the findings. The other settings of the agents are on the [Configuration](configuration.md) page.

## Where policy files are

| File | What it covers |
|---|---|
| `.pr-agents/approvals.yml` | The root policy file. It covers the whole repo. |
| `<dir>/.pr-agents/approvals.yml` | A policy file for 1 directory and the directories below it. |
| `approvals.yml` in the folder that `approvals.account` names | The account policy for many repos; see [The account policy](#the-account-policy). |

- **Only the default branch counts.** A PR cannot change the policy that judges it. Approvals only validates the version in the PR.
- **Not a policy file.** A file inside a `.pr-agents` folder, or below one, is refused. A file `approvals.yml` outside a `.pr-agents` folder is ignored.
- **No policy file.** Without a policy file on the default branch, the check is `neutral` ("No policy file").

## Example

This file asks for 1 person for each change. It blocks a PR with an Important finding of the Reviewer. It keeps an approval after a small push.

```yaml
version: 1
mode: observe
rules:
  - purpose: "A person reviews each change."
    paths: ["**"]
    verdict: { bot: comments, seats: 1 }
    override:
      - { if: "reviewer/code_review = fail", verdict: { bot: blocks } }
    reuse: "reviewer/diff <= same_intent"
  - purpose: "A person checks the code that the Steward wrote."
    paths: ["**"]
    if: "ANY pr/authors = bot:steward"
    verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/opened_by"] }] }
```

## Top-level keys

| Key | Type | Default | What it does |
|---|---|---|---|
| `version` | the number `1` | required | Marks the format of the file. |
| `mode` | `enforce` or `observe` | `enforce` | Sets if the file decides the check; see [Mode: observe or enforce](#mode-observe-or-enforce). |
| `nested` | `overwrite`, `inherit` or `bypass` | `overwrite` | Sets the default `nested` of each rule in the file. |
| `run` | `sequential` or `parallel` | `sequential` | Sets the default `run` of each rule in the file. |
| `locals` | map | none | Holds named values that the rules reuse; see [`locals` and `use`](#locals-and-use). |
| `rules` | list of 1 to 512 rules | required | Holds the rules. Their order does not matter. |

## Rule keys

| Key | Type | Default | What it does |
|---|---|---|---|
| `purpose` | text, 1 line | required | Names the rule in the check and the comment. |
| `paths` | list of quoted patterns | required | Selects the changed files of the rule; see [`paths`](#paths). |
| `if` | condition | `true` | Makes the rule apply only when the condition is true. |
| `mode` | `enforce` or `observe` | `enforce` | With `observe`, Approvals skips the rule. |
| `verdict` | map | required | Says what the rule asks for; see [Verdict](#verdict). |
| `override` | list of up to 16 overrides | none | Changes the verdict when a condition is true; see [Overrides](#overrides). |
| `reuse` | condition | none | Keeps an older approval after a push when the condition is true. |
| `findings` | map with `resolution` | none | Says who may close a finding; see [Findings and `findings.resolution`](#findings-and-findingsresolution). |
| `advisory` | list of classifier calls | none | Asks classifiers whose answers show in the comment but do not count. |
| `nested` | `overwrite`, `inherit` or `bypass` | the file value | Sets how the rule works with other policy files; see [`nested`](#nested). |
| `run` | `sequential` or `parallel` | the file value | With `parallel`, Approvals asks all classifiers of the `if` at once. |
| `use` | list of up to 8 `"@name"` | none | Copies keys from map locals; see [`locals` and `use`](#locals-and-use). |

## Verdict

| Key | Type | What it does |
|---|---|---|
| `bot` | `approves`, `comments` or `blocks` | `blocks` holds the PR, `comments` does not approve, and `approves` also posts an approving review. |
| `seats` | `0` to `16`, or a list of up to 8 sets `{ count, from }` | Says how many people must approve, and who; a number means people from `humans`. |
| `max_age` | `1m` to `83d`, or `unset` | Fails the check when the oldest model result that the deciding rules read is older. |

- **`seats` with `blocks`.** The validator refuses this pair.
- **Sets.** `count` is 1 to 16. `from` is a people list; see [People](#people). A set of logins only must have at least `count` logins.
- **Approving review.** Approvals posts it only when the check is `success` and every deciding rule says `approves`. The policy must enforce, no protected file can change, and the PR cannot be a fork.

```yaml
verdict:
  bot: comments
  seats: [{ count: 1, from: [humans, "!pr/authors"] }, { count: 1, from: [alice, bob] }]
  max_age: 7d
```

### How verdicts combine

Over all the rules that decide for all changed files:

- The strictest `bot` wins: `blocks`, then `comments`, then `approves`.
- Every seat of every rule must be filled.
- The shortest `max_age` wins.

## Overrides

An override has an `if` and exactly 1 of `verdict` and `reuse`. It can also have `findings`.

- **The first true `if` wins.** Its `verdict` fields replace only the same fields of the rule.
- **Its `reuse` replaces the `reuse` of the rule.** Its `findings` replaces the whole `findings` of the rule.
- **No answer yet.** An override whose `if` has no result stops the reading of the overrides.
- **Limits.** At most 16 overrides for each rule and 128 for each file.

```yaml
override:
  - { if: "pr/diff_lines > 500", verdict: { seats: 2 } }
  - { if: "ALL pr/authors = bot:dependabot", reuse: true }
```

## `paths`

| Pattern | Meaning |
|---|---|
| `"**"` | Every file. |
| `"src/**"` | Every file under `src/`. |
| `"*.md"` | A `.md` file in the directory of the policy file only. |
| `"!docs/**"` | Leaves the files under `docs/` out of this rule only. |

- **Quotes.** Each item must be a quoted string.
- **Form.** An item has no leading `/`, `./` or `..`. A list has at most 256 items and at least 1 item without `!`.
- **Start.** The paths of a policy file in a directory start at that directory.
- **Renames.** A renamed file matches by its new path or its old path.
- **Coverage.** Keep 1 rule on `"**"` with no `if`. A file that no rule matches needs no review.

## Conditions

A condition is `true`, `false` or 1 quoted text: a fact, an operator and a value.

- **Operators.** `=`, `!=`, `<`, `<=`, `>` and `>=`. Some facts take only `=` and `!=`.
- **Joins.** `AND` and `OR` in capitals, 1 kind for each level. Use parentheses to mix them. There is no `NOT`.
- **No CI results.** A condition cannot read CI results, so the ruleset must also require the CI checks.

```yaml
if: "(pr/files_changed > 20 OR pr/diff_lines > 500) AND pr/base = 'release/*'"
```

### Facts

| Fact | Value |
|---|---|
| `pr/files_changed`, `pr/files_added`, `pr/files_removed`, `pr/diff_lines` | Counts over the whole PR; a rename counts as 1 added and 1 removed file. |
| `rule/files_changed`, `rule/files_added`, `rule/files_removed` | The same counts for the files of the rule only. |
| `pr/authors` | The people who wrote the PR; only with `ANY` or `ALL`. |
| `pr/opened_by` | The account that opened the PR; only `=` and `!=`. |
| `pr/approved_by` | The people whose approval counts now; `ANY`, `ALL`, `= empty` or `!= empty`. |
| `pr/base` | The base branch; patterns in single quotes. |
| `settings/repo_visibility` | `public` or `private`. |
| `reviewer/code_review` | `pass`, `fail`, `error` or `incomplete`, from the check `PR Agents Review`. |
| `reviewer/code_review.severity` | `none`, `minimal` or `high`: the worst open Reviewer finding. |
| `repo/<name>.<output>`, `org/<name>.<output>` | The answer of a custom classifier; see [Custom classifiers](#custom-classifiers). |
| `repo/<name>.severity`, `org/<name>.severity` | The worst open finding of a classifier with the tool `findings`. |
| `reviewer/diff` | `trivial`, `same_intent` or `different`; only in `reuse`. |
| `finding/severity` | The severity of 1 finding; only in the `if` of a `findings.resolution` set. |

- **`rule/*` of an `overwrite` rule.** It leaves out the files under a deeper enforcing policy file.
- **People with `=` and `!=`.** They work on each person. `ANY pr/authors != X` is true when 1 author is not in X. On an empty list, `=` is false and `!=` is true.
- **Who is in `pr/authors`.** The account that opened the PR and each account that pushed. Also each linked commit author and committer, and `bot:steward` for a Steward commit.
- **`unknown` in `pr/authors`.** Approvals adds it after a push that it did not see. A set with `"!pr/authors"` then cannot be filled.

## People

| Item | Meaning |
|---|---|
| `humans` | Every person with write access. |
| `bots` | Every bot. |
| `everyone` | `humans` and `bots`. |
| `nobody` | Nobody; it cannot fill a seat, and in `findings.resolution` it stands alone. |
| `octocat` | 1 login. |
| `bot:dependabot` | 1 bot, without `[bot]`. |
| `bot:reviewer`, `bot:steward`, `bot:approvals` | The 3 Apps of pr-agents. |
| `pr/authors`, `pr/opened_by` | The people of these facts. |
| `"!item"` | Leaves these accounts out of the list. |

- **Who fills a seat.** Only a person with write access. A bot never fills a seat. Teams are not supported.
- **Author seat.** The person who opened the PR fills 1 seat in each set that admits them, without an approval. `"!pr/authors"` or `"!pr/opened_by"` removes this seat. A bot PR has no author seat.
- **Approval.** The latest review `APPROVED`, or the latest comment `@pr-agents approve`, of a person with write access.
- **Approval after a push.** It counts only when the diff is the same as at the approved commit, or when `reuse` is true.
- **Change request.** A change request of a person with write access makes the check `failure`.

## Protected files

Each protected file needs 1 person with write access, who can be the author. This holds also when no rule matches the file.

- Everything under each `.pr-agents/` folder, so also each policy file.
- The root `REVIEW.md`, `.gitmodules`, `.gitattributes` and `CODEOWNERS` in the root, `.github/` or `docs/`.
- Symlinks and submodule pointers.

A push that changes a protected file drops every older approval.

## `nested`

A changed file can be under more than 1 policy file. `nested` says how the rules of these files work together.

| Value | What it does |
|---|---|
| `overwrite` | The rule decides for its files, and the files above do not count. This is the default. |
| `inherit` | The rule is a minimum for every file below it. A deeper file cannot remove it. |
| `bypass` | The rule skips the rules of all files below it, also stricter ones. |

```yaml
# billing/.pr-agents/approvals.yml
version: 1
rules:
  - purpose: "Billing code needs 2 people."
    paths: ["**"]
    nested: inherit
    verdict: { bot: comments, seats: 2 }
```

### Which file decides

For each changed file, Approvals reads the enforcing files above it: the account policy, the root file, then each directory file down to the deepest.

1. A rule applies to the file when its `paths` match and its `if` is not false.
2. When a file has an applying rule with `bypass`, the highest such file decides. Its `inherit` and `bypass` rules count, but its `overwrite` rules do not.
3. Otherwise the deepest file with an applying rule decides, with all its applying rules.
4. In both cases, the `inherit` rules that apply in the files above it count too.

- **A false `if` does not stop the walk.** A rule whose `if` is false does not apply, so a file above can still decide.
- **No rule applies.** When rules match a file but none applies, the check is `failure` ("No rule applies to ...").

## Mode: observe or enforce

| Where | Effect of `observe` |
|---|---|
| `mode` at the top of a file | The file does not decide, and the files above it decide. |
| `mode` on a rule | Approvals skips the rule. |

- **A file observes** when its `mode` is `observe` or when all its rules observe.
- **The check is in observe mode only when every loaded policy file observes.** This includes the account policy. The check is then `neutral`, with a title that starts with "(observe mode)".
- **In observe mode.** Approvals posts no approving review, opens no thread, runs no classifier tool and closes no finding.

To roll out a new policy, merge it with `mode: observe`. Read the check on some PRs, then remove `mode: observe`.

## The account policy

The account policy applies to many repos. A repo turns it on with the config key `approvals.account`; see [Configuration](configuration.md#all-options).

| Item | Value |
|---|---|
| The file | `approvals.yml` in the folder that `approvals.account` names, on the default branch of that repo. |
| Its classifiers | `<folder>/classifiers/<name>/` in the same repo, read as `org/<name>`. |
| Its place | Above the root policy file of each repo; the rules of [Which file decides](#which-file-decides) apply. |

- **Paths.** Each item has the form `"org:<repo-glob>/<path-glob>"`, also an item with `!`. `*` is the only wildcard in the repo name.
- **Only here.** An `org:` path in a repo policy file refuses that file.
- **Other repos.** A rule drops out for a repo that no `org:` item names. With no rule for the repo, the account policy does not count.
- **Failure.** A missing or broken account policy gives the check title "The account policy did not load".

```yaml
# account/approvals.yml, with approvals.account: koval-yurko/pr-agents/account
version: 1
rules:
  - purpose: "Each migration in any repo needs 1 person who did not write it."
    paths: ["org:*/migrations/**"]
    nested: inherit
    verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/authors"] }] }
```

## `locals` and `use`

`locals` holds named values. `"@name"` stands for a local in `paths`, a people list, `verdict`, `seats`, `override` and conditions.

```yaml
version: 1
locals:
  humans_only: [humans, "!pr/authors"]
  strict: { verdict: { bot: comments, seats: [{ count: 1, from: "@humans_only" }] } }
rules:
  - purpose: "Infra changes need a person who did not write them."
    paths: ["infra/**"]
    use: ["@strict"]
```

| Item | Meaning |
|---|---|
| `"!@name"` | Leaves out what the local holds, in `paths` or a people list. |
| `"@^name"` | Reads the local from the file above. |
| `'\@x'` | A plain `@`. |
| `use` on a rule | Copies `verdict`, `override`, `if`, `paths`, `reuse`, `advisory` and `findings` from map locals. |
| `use` on an override | Copies `verdict` and `findings`. |

- **Visibility.** A local is visible in its file and in the files below it. The account policy is above each root file. The nearest file wins.
- **Own key wins.** A key on the rule replaces the copied key.
- **No locals here.** `mode`, `nested`, `run`, `version` and `purpose` do not take a local.
- **Limits.** A chain has at most 8 steps, and a circle is refused. A list from locals has at most 1,024 items.

## Custom classifiers

A custom classifier is a question that a model answers about a PR. A rule reads the answer in a condition.

| Item | Value |
|---|---|
| The folder | `<dir>/.pr-agents/classifiers/<name>/`, next to a policy file. |
| The name | Lower-case letters, digits and `_`, at most 64 characters. |
| `def.yml` | Required, at most 64 KiB. |
| `prompt.md` | The prompt, at most 512 KiB, when `def.yml` has no `prompt`. |
| Other files | Up to 20 text files of at most 512 KiB, sent to the model as reference files. |

Only the default branch counts. A PR that changes a classifier is only validated, and the classifier does not run.

### Keys in `def.yml`

| Key | Type | What it does |
|---|---|---|
| `version` | the number `1` | Marks the format. Required. |
| `description` | text, 1 line, at most 1,000 characters | Says what the classifier answers. Required. |
| `model` | `haiku`, `sonnet`, `opus` or a model ID | Picks the model; a family name means the newest model of that family. Required. |
| `prompt` | text | The question; required here or in `prompt.md`, not both. |
| `outputs` | map | The answers: `type: criteria` or `ordinal` with `values`, or `type: numeric` with whole `min` and `max`. |
| `inputs` | map | Values that a call passes: `values` with a `default`, or whole `min`, `max` and `default`. |
| `tools` | list | Any of `code`, `comment`, `labels`, `reviewers`, `findings`; `findings` and `reviewers` cannot be together. |
| `budget.time` | whole seconds | Stops the session; default `600`, at most `3600`. |
| `budget.cost` | dollars | Stops the session; default `0.25` or the run cap, at most `capsUsd.approvals`. |

- **Refused names.** The output names `severity`, `comment`, `labels` and `reviewers`. The values `true`, `false`, `error`, `incomplete` and `complete`.
- **Too high a budget.** Approvals cuts it to the maximum and writes a warning in the comment.

```yaml
# .pr-agents/classifiers/docs_only/def.yml
version: 1
description: Whether a change touches only documentation.
model: haiku
prompt: |
  Answer yes only if every change is documentation.
  Answer no if any code, configuration or test changes.
outputs:
  docs_only:
    type: criteria
    values: [yes, no]
```

### Calls in a condition

Write `repo/<name>(input=value).output = value`. The inputs are optional and take their defaults. The output can be left out when there is only 1.

```yaml
override:
  - { if: "repo/docs_only.docs_only = yes", verdict: { seats: 0 } }
```

- **Where a rule finds `repo/<name>`.** In the folder of its own policy file, or of a policy file above it. Never below.
- **`org/<name>`.** From the account folder; see [The account policy](#the-account-policy).
- **Missing answer.** `error`, `incomplete` or no answer is a missing result for every operator, also `!=`. Only `repo/<name> = error` and `= incomplete` read it.
- **Own `if` without a result.** When a deciding rule cannot read its own `if`, the check is `failure` ("`repo/<name>` had no result").
- **Kept answers.** An answer stays while the diff of the PR stays the same. `@pr-agents rerun approvals` asks again.
- **Limits.** At most 16 different classifiers in each policy file, and 64 classifier folders in the repo and in the account.

### Tools

Tools run only in enforce mode and not on a fork PR. The `publish` job checks each request before it acts.

| Tool | What the model can do |
|---|---|
| `code` | Read the PR checkout with `read`, `grep` and `glob`. Without it, a cut diff gives `incomplete`. |
| `comment` | Write 1 comment of at most 5,000 characters, under the heading "Classifier <name>". |
| `labels` | Add or remove up to 8 labels that exist in the repo, but not `pr-agents*` or `approvals:*`. |
| `reviewers` | Request or remove up to 8 reviewers, but not the PR author or the head commit author. |
| `findings` | Report findings and close its own findings; see [Findings and `findings.resolution`](#findings-and-findingsresolution). |

## Findings and `findings.resolution`

A classifier with the tool `findings` reports problems as findings. A rule reads the worst open finding with `.severity`.

| Item | Value |
|---|---|
| Severities | `minimal`, `low`, `medium`, `high`, `critical`, from least to most; `none` means no open finding. |
| A Reviewer finding | `important` is `high`, and `nit` and `pre_existing` are `minimal`. |
| A finding ID | `f-` and 8 hex characters; a Reviewer finding keeps its own ID. |
| Threads | 1 review thread for each open finding with a file and a line, at most 16 for each classifier. |

### Who may close a finding

By default nobody closes a finding by hand. A classifier closes its own findings, and the Reviewer closes its own. `findings.resolution` on a rule or an override names the people who may close a finding.

| Form | Meaning |
|---|---|
| a people list | These people may close each finding. |
| a list of up to 16 sets `{ if, from }` | The first set whose `if` is true decides; a set without `if` must be last. |
| a map from a classifier to 1 of the forms above | A separate list for `reviewer/code_review`, `repo/<name>` or `org/<name>`. |

- **How a person closes.** They resolve the thread, or they write `@pr-agents resolve` and 1 to 8 finding IDs.
- **Who counts.** Only a person with write access. A bot and the 3 Apps never count.
- **The `if` of a set.** It reads PR facts and `finding/severity`. It cannot read a classifier.
- **A map key.** It must name `reviewer/code_review` or a classifier with the tool `findings`.
- **Not on the list.** The finding stays open. The comment says "Resolved by <login>, who is not on the list of this rule".
- **Observe mode.** `@pr-agents resolve` closes nothing.

```yaml
findings:
  resolution:
    repo/security_scan:
      - { if: "finding/severity >= high", from: [humans, "!pr/authors"] }
      - { from: [humans] }
    reviewer/code_review: nobody
```

## Bot PRs and Dependabot

Approvals judges a bot PR like a PR of a person, but a bot has no author seat. So `seats: 1` needs 1 person. Only a rule with `seats: 0` lets a bot PR merge alone.

This policy lets Dependabot updates of the lockfile merge alone:

```yaml
version: 1
rules:
  - purpose: "A person reviews each change that is not only from Dependabot."
    paths: ["**"]
    if: "ANY pr/authors != bot:dependabot"
    verdict: { bot: comments, seats: 1 }
  - purpose: "Dependabot updates of the lockfile merge alone."
    paths: ["package.json", "package-lock.json"]
    if: "ALL pr/authors = bot:dependabot"
    verdict: { bot: comments, seats: 0 }
```

- **Why the `"**"` rule has an `if`.** The strictest verdict wins. So the rule that asks for a person must not apply to a Dependabot PR.
- **Other files.** A Dependabot PR that also changes another file gets "No rule applies" and stays blocked.
- **A person pushes.** Then `pr/authors` holds that person, and the `"**"` rule applies.
- **Do not leave the lockfile out of the `"**"` rule with `"!"` items.** Then a PR of a person that changes the lockfile gets "No rule applies". That check never clears.

## Known limits

| Limit | What happens |
|---|---|
| More than 2,000 changed files | The check is `failure` ("Change too large to evaluate"). |
| More than 300 files between an approved commit and the head | `reviewer/diff` is `different`, so only a `reuse` that accepts `different` keeps the approval. |
| 250 or more commits in the PR | `pr/authors` gets `unknown`. |
| A diff of more than 40,000 characters | `reviewer/diff` is `different`, without a model. |
| A gap in the push record | `pr/authors` gets `unknown` for the life of the PR; a new PR from the same branch clears it. |
| `max_age` | No clock starts a run, so a too old result turns the check red only at the next run. |
| Fork PRs | They get no Approvals run, because they get no secrets. |
| A PR with a merge conflict | GitHub starts no workflow, so the check can be old. |
| `reviewer/code_review` | Approvals does not start a review, so with no review the fact has no result. |
| A revert without a PR | Only a merged revert PR marks the reverted decision in Supabase. |

A gap comes from a push that Approvals did not see. Examples are a push during a merge conflict, a PR that was open before Approvals, or a cancelled run.

## Validation

The validator refuses the whole file for any of these. A broken file on the default branch makes each check `failure` ("The policy file cannot be used").

- An unknown or a doubled key, or more than 1 YAML document.
- A file over 448 KiB.
- A condition that does not parse, or an unknown local.
- A rule without `verdict`, or an override without exactly 1 of `verdict` and `reuse`.
- A `paths` item that is not a quoted string.
- A set of logins only with a `count` higher than the number of logins.
- A limit from the tables above.

A PR that changes a policy file shows the errors of its version under "Policy files in this change". In enforce mode, these errors also make the check `failure`.

## Limits

| Limit | Value |
|---|---|
| Policy files in a repo | 64 |
| Rules in a file | 512 |
| Overrides | 16 for each rule, 128 for each file |
| Patterns in `paths` | 256 |
| Seat sets in a verdict | 8 |
| Classifiers in a file | 16 |
| Changed files in a PR | 2,000; more gives "Change too large to evaluate" |
