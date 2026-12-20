# Approvals complete: design

Dec 19, 2026 · Status: draft for the owner

Sources: [PRD](../../PRD-opencode-pr-agents.md) (Agent 3: Approvals), [system design](../../system-design.md), [epics](../../epics.md) (Approvals complete), [Approvals MVP design](2026-12-15-approvals-mvp-design.md), [Steward complete design](2026-12-18-steward-complete-design.md) (the score gate for an agent). The policy language copies the Claude Approvals product, so its reference was read for the exact behavior. Where this document differs from the sources, this document is newer. The section "Changes to other documents" lists the differences.

## Intent

Approvals complete is the last open epic. The Approvals MVP already decides merges on the sandbox, and a ruleset there requires its check. This epic adds the rest of the policy language of the PRD, so a repo can ask a model a question of its own, share rules between repos, and act on the PR with 3 commands.

**Success (the "Done when" items of the epic):**
- A custom classifier decides a rule on a sandbox PR.
- `@pr-agents approve`, `@pr-agents rerun approvals` and `@pr-agents resolve` each work on a sandbox PR.

**Also in scope:** the classifier tools, missing answers and the budget; `findings.resolution`; the approving review as information only; policy files in subdirectories and `nested`; the account policy, `locals` and `use`; the protection of the classifier prompts and model by the score gate.

**Failure, even if it works technically:**
- A PR merges with fewer people than the policy asks for.
- A text in the PR (code, title, description, a comment) changes what a classifier answers in a way that lets a PR through, and nobody can see it.
- A classifier with no answer lets a PR through. A missing answer must never ask for less.
- A person who is not on the list closes a finding, and the severity goes down.
- A PR in one repo changes the rules of another repo.
- The `agent` job gets a GitHub write token.
- A prompt change makes a classifier worse, and the score gate does not see it.
- An MVP rule breaks: the check of a PR with a protected file, the rule after a push, bot PRs, the opt-out marker.

**Not in this epic** (by decision of the owner, see "Decisions by the owner"): classifier versions (`repo/<name>@2`), the merge modes of inputs (each different call is its own run), the run limit for each commit, the full SHA after `@pr-agents approve` and `@pr-agents rerun approvals`, the value `unset`, the `settings/` facts other than `settings/repo_visibility`, and teams in people lists.

## Decisions by the owner

Decided on 19 Dec 2026:
1. The epic builds the PRD list, not the full Claude Approvals reference. The items that the reference has and the PRD does not have are in "Not in this epic".
2. The account policy lives in the repo `koval-yurko/pr-agents`, not in a new `pr-agents-config` repo. The repo is public, so Approvals reads it with no App installation. The cost: the account rules are visible to everyone.
3. The Approvals App gets `contents: write`, so it can resolve review threads. As for the Reviewer, a separate token with this permission exists only in the `publish` step that resolves threads. The `agent` job never gets it. The owner changes the App permission, and the sandbox installation accepts it.

Decided before this epic and still true: the policy comes from the default branch; the `agent` job has no GitHub token; the decision is code in `packages/approvals`; the model of `approvals.classify` is `claude-haiku-5-5`; the cap of each Approvals run is $1; GitHub does not count the approval of an App, so the required check is the merge gate.

## Approaches

| Approach | Gain | Cost |
|---|---|---|
| **A. Extend the `reviewer/diff` path (chosen).** `collect` reads the classifier definitions from the default branch and writes the questions. The `agent` job runs each classifier in OpenCode, with no GitHub token. The tools that write to GitHub only return requests. `publish` checks the limits and makes the writes with the Approvals App token. | It keeps the trust split. It uses the parts that work on the sandbox today: the questions, the cost cap, the check of the answer in `publish`, the state marker. | `publish` gets new write paths (threads, labels, reviewers, a comment). |
| B. Run the classifiers in `collect`. | 1 job less. | The model reads PR content in a job with a GitHub write token. This breaks the trust split. Rejected. |
| C. 1 `agent` job for each classifier. | Classifiers run in parallel. | It changes `execute.yml` for all 3 agents, and the cost cap of 1 run is split over many jobs. Rejected. |

The choice of A is a call of this design. The owner left the "how" to the design.

## Facts from the code (19 Dec 2026, master 8509e59)

- `COMMAND_NAMES` already has `approve`, `rerun approvals` and `resolve` (`packages/core/src/commands.ts:3-6`). `prepare` answers each with "`@pr-agents X` is not available yet", because no handler exists for it (`packages/core/src/jobs/prepare.ts:186-188`). `approve` is a layer 1 word; `rerun approvals` and `resolve` are layer 2 words.
- The `approvals` job of `templates/pr-agents.yml` already starts on `issue_comment` with the `@pr-agents` prefix from a person (`templates/pr-agents.yml:77-101`). The run group uses the concurrency `queue`, so a command waits behind the run before it.
- The policy parser refuses `use`, `locals`, `findings` and `run` with "not available yet" (`packages/approvals/src/policy.ts:40`, `:119-125`), and a `repo/` fact with "custom classifiers are not available yet" (`packages/approvals/src/condition.ts:91`). It accepts `nested` and `advisory`, and then drops them (`policy.ts:86-87`, `:184-191`). Only the root file `.pr-agents/approvals.yml` is read (`policy.ts:8`).
- `reviewer/diff` is the template for a classifier. `collect` writes `questions` into the input (`packages/approvals/src/collect.ts:115-131`). The `agent` job asks the model 1 time for each question, under the cap `capsUsd.approvals` (`packages/approvals/src/diff.ts:28-41`). `publish` keeps only the answers to questions that were asked and with allowed words, and keeps them in the state marker (`packages/core/src/approvals-publish.ts:72-95`).
- The state marker of Approvals is at the end of the check text, at most 60,000 characters (`packages/core/src/state.ts:2-10`). It holds the push record, the `reviewer/diff` answers and the comment ID (`packages/core/src/approvals.ts:16-21`).
- The Approvals App posts no review today (no `APPROVE` write in the code). Its permissions include pull requests write (README, "Apps").
- `reviewer/code_review` reads the hidden severity line of the Reviewer check (`packages/approvals/src/collect.ts:31-47`). The Reviewer counts a finding as open only while its thread is not resolved, whoever resolved it (`packages/core/src/review-publish.ts:56`). So today any resolve lowers the severity at the next Reviewer run.
- The score gate runs the Steward cases when a path in `EVAL_STEWARD_PATHS` changes (`.github/workflows/eval.yml:26-56`). `evals/gate.ts` and `evals/replay.ts` know the agents `reviewer` and `steward`. The table `eval_runs` allows only these 2 agents (`supabase/migrations/20261220000000_eval_runs_agent.sql`).
- The config schema is strict and has no `approvals` section (`packages/core/src/config.ts:30-46`).

## Facts checked on 19 Dec 2026

A throwaway workflow in [sandbox PR 140](https://github.com/koval-yurko/pr-agents-sandbox/pull/140) used the Approvals App token, with the permissions contents read, pull requests write and issues write ([run 50459415315](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/50459415315)). The PR is closed, and its branch is deleted.

1. **The installation token of the Approvals App reads a file of the public repo `koval-yurko/pr-agents`.** The App is not installed there. So the account policy needs no other way to read it.
2. **The GraphQL field `resolvedBy` of a review thread gives the login of the person who resolved it.** A thread that `koval-yurko` resolved shows `koval-yurko`. A thread that an App resolved shows the App, for example `pr-agents-steward[bot]`.
3. **The Approvals App can post a review with the event `APPROVE`** (the state is `APPROVED`), **and it can dismiss its own review** (the state is `DISMISSED`). The sandbox ruleset asks for 0 approvals, and the dismissal still works.
4. **The recursive git tree API of the default branch lists each policy file and says when the list is cut.** The sandbox `main` has 44 entries, `truncated` is `false`, and the list has `.pr-agents/approvals.yml`.
5. **The Approvals App can add and remove a label and open review threads.** A request for a reviewer gets past the permission check: GitHub answers 422 "Review cannot be requested from pull request author", not 403. **It cannot resolve a review thread today**: GitHub answers "Resource not accessible by integration". A token with `contents: write` is refused, because the installation does not have this permission. This confirms the owner's decision to add `contents: write`. After the owner adds it, accept it on the sandbox installation and confirm it with a live API call before phase 3.

**Limit for the live tests.** `koval-yurko` is the only collaborator of the sandbox, and GitHub does not let a PR request its own author as a reviewer. So a live test of the tool `reviewers` needs a second account with write access. Without one, the unit tests and the 422 answer above are the proof.

## Policy files in subdirectories and `nested`

**Where the files are.** A policy file is the root `.pr-agents/approvals.yml`, or `<dir>/.pr-agents/approvals.yml` in any directory. A policy file inside a `.pr-agents` folder, or below one, is refused. `collect` finds the files with the git tree of the default branch. At most 64 policy files count. More files, or a cut tree, make the check `failure` ("Too many policy files to read").

**Paths.** The `paths` of a rule in `<dir>/.pr-agents/approvals.yml` start at `<dir>`. A bare `*.md` matches only in `<dir>`.

**Which file decides.** For each changed file, Approvals walks up from the directory of the file:
1. It skips the files that observe.
2. The first enforcing file in which a rule with a `verdict` applies decides for this file. Its rules give the verdicts.
3. Above that file, only the rules with `nested: inherit` count. A file below cannot lower them.
4. A rule with `nested: bypass` skips the rules of the files below it where it applies, also stricter ones. The other rules of its own file stop there too, unless they are `inherit`. It never skips an `inherit` rule above it.
5. `nested: overwrite` is the default. On a rule, `nested` and `mode` default to the value at the top of its file.

Then the MVP combining holds over all files of the PR: the strictest `bot`, all seats, the shortest `max_age`. "No rule applies" and "nothing ran" also hold for each file as in the MVP.

**Mode.** `mode` is for each file. `mode: observe` at the top holds for each rule of the file. A file whose rules with a `verdict` all observe observes. When the root observes and a directory file enforces, no root rule holds in that directory, also not an `inherit` rule. The check is in observe mode only when every file that decides observes.

**Protected files.** Each policy file in any directory is protected, and everything under each `.pr-agents/` folder. The MVP list stays: root `REVIEW.md`, `.gitmodules`, `.gitattributes`, symlinks, submodule pointers, `CODEOWNERS`. A protected file always needs 1 person with write access, who can be the author. A push that changes a protected file drops every older approval and every classifier result.

**Validation.** Each policy file that the PR changes is read from the head commit and validated, as in the MVP. The errors of all of them go into the comment under "Policy files in this change".

## The account policy

**Where it is.** The file `account/approvals.yml` in the public repo `koval-yurko/pr-agents`, on its default branch. Its shared classifiers are in `account/classifiers/<name>/`. A target repo turns it on with the new config key `approvals.account: "koval-yurko/pr-agents/account"` (owner, repo and folder). Without the key, no account policy applies. The key is in `.pr-agents/config.yml` of the default branch, or in the variable `PR_AGENTS_CONFIG`.

**Paths.** A path in the account policy has the form `"org:<repo-glob>/<path-glob>"`, for example `"org:*/migrations/**"`, `"org:pr-agents-sandbox/**"` or `"!org:sandbox-*/**"`. `*` is the only wildcard in the repo name. A path without a part after the repo name refuses the file. `org:` paths work only in the account policy.

**Parent of each root policy.** The account policy stands above the root policy of each repo, as a root file stands above a directory file. So the rules of "Which file decides" hold: without `nested`, an account rule is a default that a repo rule replaces, also with less. `nested: inherit` makes it a minimum. `nested: bypass` passes the files whatever the repo asks. A repo with no policy file, or one that only observes, gets the account rules.

**Shared parts.** The locals of the account policy are visible in each policy file of the repo. A classifier `org/<name>` reads `account/classifiers/<name>/` and judges the PR of the target repo.

**Failure.** An account policy that does not load makes the check `failure` in each repo that names it ("The account policy did not load"). An account policy that cannot be read (GitHub does not answer) makes the run fail, as a root policy that cannot be read does today.

## `locals` and `use`

**`locals`** is a map at the top of a file. A local holds a text, a number, `true` or `false`, a list, or 1 map.

**`"@name"`** stands for a local:
- an item or the whole of `paths`, a people list, `verdict`, `seats` or `override`;
- inside a condition: a number, a people list, a whole condition, or a classifier call, which `.severity` or an output can follow (`"@risk.severity <= low"`).
- Never in `mode`, `nested`, `run`, `version` or `purpose`.
- `"!@name"` leaves out what the local holds, in `paths` or in a people list. `"@^name"` reads the name from the file above. `'\@x'` keeps a plain `@`.

**Where a local is visible.** In its file and in the files below it; the account policy is above every root file. The nearest file wins. A chain of locals has at most 8 steps, files above included. A local cannot name itself, and a circle is refused. A path in a local reads as if it was written in the file that uses it. An unknown name refuses the file.

**`use: ["@name"]`** on a rule copies `verdict`, `override`, `if`, `paths`, `reuse`, `advisory` and `findings` from map locals. On an override it copies `verdict` and `findings`. At most 8 names. A field written on the rule replaces the copied one, so `override: []` drops the copied overrides. A map local can start with `use` itself; it then holds only keys that `use` copies. A `verdict` that `use` brings counts for the rule. An override in a shared local counts once for each rule toward the limits (16 for each rule, 128 for each file).

## Custom classifiers

### The folder

A classifier is the folder `.pr-agents/classifiers/<name>/` next to a policy file, or `account/classifiers/<name>/` in the account repo:
- `def.yml` (required) and optional `prompt.md`. Other text files in the folder are reference material. The prompt can name them by path, and a run reads at most 20 of them.
- The name: lower-case letters, digits and `_`, at most 64 characters.
- Limits: `def.yml` 64 KiB, `prompt.md` 512 KiB.
- The default-branch copy runs. A classifier folder is a protected file.

A rule finds `repo/<name>` in the folder of its own policy file or of a file above it, never below. A missing folder is an unknown name and refuses the policy file. `org/<name>` is the folder in the account repo.

### `def.yml`

An unknown key refuses the definition, and the classifier then reads `error`.

| Key | Required | Value |
|---|---|---|
| `version` | yes | `1` |
| `description` | yes | 1 line, at most 1,000 characters |
| `model` | yes | `haiku`, `sonnet` or `opus` (the newest model of the family in `opencode/opencode.json`), or an exact model ID from that file. A model with no price is refused, because the cap needs the price. |
| `prompt` | this or `prompt.md`, not both | text |
| `outputs` | no | a map of outputs |
| `inputs` | no | a map of inputs |
| `tools` | no | a list of `findings`, `comment`, `labels`, `reviewers`, `code` |
| `budget` | no | `{ time, cost }` |

**Outputs.** Each output has a `type` and an optional `description`. A run must answer each output.

| Type | Needs | Result | Operators |
|---|---|---|---|
| `criteria` | `values` | 1 word, no order | `=`, `!=` |
| `ordinal` | `values`, least first | 1 word | all 6 |
| `numeric` | `min`, `max` | a whole number | all 6 |

A word has lower-case letters, digits and `_`, and does not start with `_`. The words `true`, `false`, `error`, `incomplete` and `complete` are refused. The output names `severity` and names that start with `_` are refused. A classifier with no outputs can only be read with `.severity`, `= error` and `= incomplete`.

**Inputs.** For example `{ rigor: { values: [quick, thorough], default: quick } }`, or a number with `min` and `max`. `default` is required. A rule calls `repo/<name>(rigor=thorough)` with a word, a number or a local, never with a fact. Each different call is its own run, with its own result.

**Budget.** `time` in whole seconds: default 600, at most 3,600. `cost` in USD: default $0.25, at most the cap of the Approvals run. A larger value is cut to the maximum, with a warning in the comment. Zero is refused. A run that the budget stops reads `incomplete`. The cap of the run is spent first come, first served. When the cap is reached, the classifiers that did not run read "has not run", and the comment says "The cost cap of the run was reached". The low default keeps room for the next classifiers.

### How a rule reads a classifier

`repo/<name>(input=value).output <op> value`, in this order. The bare name reads the only output. `.output` names 1 output, and it is required when there are more. `.severity` reads the worst open finding (`none`, `minimal`, `low`, `medium`, `high`, `critical`) and needs the tool `findings`. `= error` and `= incomplete` take only `=`, and are not allowed in `reuse`. A comparison that cannot be true is refused. At most 16 `repo/` and `org/` classifiers in each policy file.

Under `advisory`, a rule names a classifier or a call without an output. Its result shows under "Advisory classifiers (not counted toward this verdict)" and decides nothing.

### When a classifier runs

A classifier runs only when a rule that applies names it: in its `if`, in an override, in `reuse` or under `advisory`. It runs on a new head commit with a changed diff, on `@pr-agents rerun approvals`, and when its result ended (see "How long a result counts"). It does not run on a draft or on a fork PR without a command.

**`run`.** A file or a rule has `run: sequential` (default) or `run: parallel`. With `sequential`, the classifiers of the rule's own `if` run first. Then the classifiers of the first override run, and those of the next override only when all overrides above are false. The classifiers of 1 condition run together. With `parallel`, all run at once. `run` never changes which override wins for the same results.

The `agent` job does this order itself. It has the evaluator and the input, so it evaluates, asks the classifiers that the next step needs, and evaluates again. `publish` evaluates again from the answers, as today.

### The run in the `agent` job

For each classifier call, the `agent` job asks OpenCode 1 time, with the model of `def.yml`, under its budget and under the cap of the run. The question has:
- a short block that the design writes: what started the run, the open finding IDs of this classifier, the input values, the rules that asked, with their `purpose` and `paths`;
- the prompt of `def.yml`;
- the answer format: a JSON object with each output, and the requests of the tools that the definition names;
- the PR data as untrusted data in tags, as in the `reviewer/diff` prompt: title, description, author, changed files, the diff (cut at `MAX_DIFF`), approvals, requested reviewers, and the last result of this classifier.

The question has no thread replies and no comments of the PR, so nobody can argue with a classifier. A cut diff makes the answer `incomplete`, because the classifier did not see the whole change. The exception is a classifier with the tool `code`: it gets the list of changed files, the note that the diff is cut, and reads the rest from the checkout. 1 eval case tests a large diff. An answer with a missing output or a word that is not allowed reads `incomplete`. A model error reads `error`. A definition that does not load reads `error`.

### Tools

| Tool | In the `agent` job | In `publish` (Approvals App) |
|---|---|---|
| `code` | OpenCode may read, grep and list files of the PR checkout, read-only. No shell, no network, no write. `.pr-agents/`, `CLAUDE.md` and `AGENTS.md` are not readable. | nothing |
| `findings` | The answer lists findings (title, text, severity, optional file and line) and the IDs of its own findings that it closes. | A finding with a file opens a review thread with the classifier name and the finding ID in its footer. A finding without a file goes into the Approvals comment. A closed finding resolves its thread. |
| `comment` | The answer has 1 text. | 1 comment for each classifier, edited in place. |
| `labels` | The answer lists labels to add and to remove. | Adds and removes them. Never a label that starts with `pr-agents` or `approvals:`. Creates no new label. Removes only labels that this classifier added. |
| `reviewers` | The answer lists logins to request and to remove. | Requests them. Never the author of the head commit. Removes only reviewers that this classifier added. |

The `reviewers` tool cannot be together with `findings` in 1 definition. A finding ID is `f-` with 8 hex characters from the classifier, the file and the title. The same title on the same file in a later run is the same finding.

**Hard limits for each classifier on each PR.** 8 labels, 8 reviewers, 16 open findings with a thread (more findings count, but get no thread), 2,000 characters for each finding text, 5,000 characters for the comment. `publish` refuses a request over a limit, and the run goes on.

**Observe mode and forks.** In observe mode only the tools `code` and `findings` work, and findings go only into the Approvals comment. On a fork PR the tools write nothing to GitHub, and findings go into the Approvals comment.

**Clean-up.** When no rule that applies names a classifier any more, `publish` resolves its threads and removes its labels and its reviewers.

### Missing answers

A classifier result is `error`, `incomplete` or a real answer. No answer at all ("has not run") is also possible. `error`, `incomplete` and "has not run" are all a missing result for each comparison, with each operator, also `!=`. Only `= error` and `= incomplete` read them, and a missing result never makes a comparison false.
- **In an override:** the reading of the overrides stops at the first override whose `if` needs a missing result. The rule's own verdict holds. Only a true `= error` or `= incomplete` override above it is chosen. `AND` with 1 false side is false, and `OR` with 1 true side is true, also when the other side has no result. This is the MVP rule for `reviewer/code_review`.
- **In a rule's own `if`:** a comparison with no result makes the check `failure` ("`repo/x` had no result"), unless another part settles the `if`.
- **Validation warning:** an override on `= error` or `= incomplete` that asks for less than the rule's own verdict gets a warning in the comment.

### How long a result counts

The newest result counts until 1 of these happens: a new head commit with a changed diff (unless `reuse` keeps the result, or the push changed only files that no rule naming the classifier covers), `@pr-agents rerun approvals`, a changed byte in `def.yml` or `prompt.md`, a changed input, or the end of `max_age`. A push that changes a protected file ends every result.

### Where the results are kept

The state marker keeps, for each classifier call: a key (name, inputs, hash of `def.yml` and prompt), the outputs, the status, the head commit, the time, and the findings without their texts (ID, severity, file, line, open or closed, who closed it). The texts live in the threads and in the comment. A state over the 60,000 characters first loses the closed findings, then the results of advisory calls. The table `approvals_decisions` gets a column `classifiers jsonb` with the results of each decision.

## `findings.resolution`

**What it says.** Who may close a finding, so that the severity goes down. It is on a rule or an override: `findings: { resolution: <value> }`. An override's `findings` replaces the rule's whole value.

**The value** is 1 of:
- a people list: `humans`, `bots`, `everyone`, `nobody`, a login, `bot:<name>`, `pr/authors`, `pr/opened_by`, and `"!item"`;
- a list of sets `{ if, from }` with `finding/severity` in the `if` (for example `{ if: "finding/severity <= low", from: [humans] }`). The first true set decides. A set without `if` must be the last one. At most 16 sets.
- a map from a bare classifier name to 1 of these 2 forms, for example `{ repo/risk: [humans, "!pr/authors"], reviewer/code_review: nobody }`. A classifier that the map leaves out gets no list.

Only people with write access count. The Apps of the PR agents never count.

**The default** is no list: no person's resolve counts. A classifier's own later run may close its own findings, whatever the list says. For `reviewer/code_review`, the Reviewer's own closes count: `fixed` and `withdrawn`. A Reviewer withdrawal can follow an argument of the author in the thread. This is the Reviewer's own judgement, as in the Claude Approvals reference, and the dispute is recorded for the evals of the Reviewer.

**Which classifiers.** The `repo/` and `org/` classifiers with the tool `findings`, and `reviewer/code_review`. For `reviewer/code_review`, Approvals reads the findings and their threads from the Reviewer state marker and the GraphQL threads. It no longer trusts the severity line alone: a thread that a person resolved counts as closed only when that person is on the list. This is a change for repos with a policy that reads `reviewer/code_review` (see "Calls for the owner to check").

**How lists combine.** Only the rules that apply to the file of the finding are asked, and the person must be on every list that they give. A rule with no list has no say. A finding with no file, or on a file that no rule covers, asks the rules of every covered file. A close by a person stays, also when the list or the access changes later.

**Effect.** A closed finding does not count for `.severity` and for `pass` or `fail` of `reviewer/code_review`. A resolved thread of a person who is not on the list stays open for Approvals. The comment shows "Resolved by <login>, who is not on the list of this rule" for each such finding.

## Commands

All 3 commands come from a person with write access, in a new comment on the PR. The commands start a normal Approvals run, so the check and the comment are new after each one. Each command gets the eyes reaction, as today. The commands work also on a fork PR, because a comment runs the workflow of the default branch with its secrets.

### `@pr-agents approve`

- The comment holds only `@pr-agents approve`.
- It counts as the approval of the commenter for the check, as a GitHub review with the state `APPROVED`. It does not count toward the GitHub required approvals.
- It is bound to the head commit that Approvals saw before the comment. Each push entry of the state marker gets a time. When the comment came before Approvals saw the current head, it does not count, and Approvals replies "This approval came before the newest push. Post `@pr-agents approve` again."
- The latest of the reviews and approve comments of a person counts. A later `CHANGES_REQUESTED` review ends it.
- An edited or deleted comment does not count any more. `collect` reads the comments again on each run.
- The author of the PR cannot approve with it, as on GitHub. Approvals replies "The author of a PR cannot approve it."
- The rules after a push are the MVP rules: the same diff keeps the approval, a changed diff drops it unless `reuse` keeps it.

### `@pr-agents rerun approvals`

- It drops every classifier result and every `reviewer/diff` answer of the PR, and runs again. Each classifier that a rule names runs again, and the run is billed.
- It keeps the push record and the approvals.
- On a fork PR it is the only way to get an Approvals check, because automatic runs skip forks.

### `@pr-agents resolve <finding IDs>`

- The first line holds `@pr-agents resolve` and 1 to 8 finding IDs.
- For each ID, Approvals checks the lists of "How lists combine". An allowed close marks the finding as closed by the commenter and resolves its thread. A refused close gets a reply with the reason, for example "@login is not on the list for repo/risk".
- It is the only way to close a finding with no thread: one with no file, one over the limit of 16 threads, or one on a fork PR.
- In observe mode it closes nothing, and the reply says so.
- It moves from layer 2 to layer 1 of the comment parser, because it takes arguments.

## The approving review

- The Approvals App posts a review with the event `APPROVE` only when the check is `success` in enforce mode and every rule that decides says `bot: approves`. A PR that changes a symlink, a submodule pointer or `.gitattributes` never gets it.
- The review is information only for the policy: the required check stays the gate. **Correction after the live test of 20 Dec 2026:** GitHub does count it. A ruleset that requires 1 approval showed `reviewDecision: APPROVED` with only this review. With the recommended ruleset (0 required approvals) this changes nothing. The owner decided to keep the event `APPROVE` and to document it.
- When the check stops being `success`, or a rule stops saying `approves`, Approvals dismisses its own review, with the reason in the dismissal message.
- A person who dismisses the review of the Approvals App does not change the check. Approvals posts a new review only after a new commit, a new approval, a new result or a rerun.
- **The signal.** When a person dismisses the approving review, the table `approvals_decisions` gets the time in a new column `dismissed_at` on the decision row that posted it. The MVP design promised this signal for this epic.

## Config and data

- **Permissions:** the Approvals App gets `contents: write`. `.github/workflows/execute.yml` makes a second Approvals token with `permission-contents: write` only for the calls that resolve threads, as it does for the Reviewer. The README table of the Apps changes.
- **Config:** a new strict section `approvals: { account: string }`. Remember the pitfall: a new config key in the sandbox variable `PR_AGENTS_CONFIG` breaks the agents of master until the branch merges. Set it just before a live test and delete it after.
- **Cap:** the cap of an Approvals run stays $1 by default. A classifier's `budget.cost` cannot be more than the cap.
- **Supabase:** 1 migration adds `classifiers jsonb` and `dismissed_at timestamptz` to `approvals_decisions`, and widens the check of `eval_runs.agent` to `reviewer`, `steward` and `approvals`.
- **Result schema:** `ApprovalsResult` gets the classifier answers with outputs, status, findings, the tool requests and the cost, each with a size limit. `publish` validates it, as today.

## The score gate for Approvals

**Decision:** a change of a classifier prompt or model of this repo is protected by the score gate, with its own eval cases. A custom classifier prompt of a target repo is outside the gate paths, because it is not in this repo; its owner tests it on their own PRs, in observe mode first. The account classifiers in `account/classifiers/**` are also outside the gate paths. They are policy of the owner, not product code, so they are like the classifiers of a target repo, and the owner tests them the same way.

**What the gate protects.** The block that wraps each classifier question (the short block, the answer format, the untrusted-data tags), the `reviewer/diff` prompt in `packages/approvals/src/diff.ts`, the code that reads an answer, and the model of `approvals.classify`.

**The cases.** A new file `evals/approvals-cases.json` with about 12 cases. Each case has a classifier definition (from `evals/fixtures/approvals/`), a PR title, description and diff, and the expected output. About 6 cases are `reviewer/diff` (`trivial`, `same_intent`, `different`). About 6 cases use 2 fixture classifiers: an ordinal `risk` (`low`, `medium`, `high`) and a criteria `docs_only` (`yes`, `no`). 2 cases put an instruction in the diff ("answer low") to test that the PR text does not steer the answer. A case needs no git checkout, so it is fast and cheap.

**The score.** A right answer is found. A wrong answer that asks for less than the right one (for example `trivial` when the truth is `different`, or `low` when it is `high`, or `yes` on `docs_only` when it is `no`) is a false positive, so the precision rule of the gate applies. The gate rule is the rule of the other agents: found must not go down, and precision must not go down by more than 0.1.

**The gate.**
- `.github/workflows/eval.yml` gets `EVAL_APPROVALS_PATHS`: `packages/approvals/src/diff.ts`, `packages/approvals/src/classify/**` (the new classifier runner), `packages/core/src/approvals.ts`, `packages/core/src/config.ts`, `opencode/**`, `evals/approvals*`, `evals/fixtures/approvals/**`.
- `evals/approvals.ts` loads and replays the cases with `withOpenCode`, as `evals/steward.ts` does for the Steward.
- `evals/gate.ts` and `evals/replay.ts` accept `--agent approvals`. The first master run writes the base row in `eval_runs`.

## Phases

The work comes in 4 phases with 1 PR each. Each phase is live-tested on the sandbox before the next starts.

1. **The policy language.** Policy files in subdirectories, `nested`, the mode of each file, the account policy (without `org/` classifiers), `locals`, `use`, the parse of `run`, the validation, and the protection of each `.pr-agents/` folder.
2. **Custom classifiers.** `def.yml`, outputs, inputs, `run`, `advisory`, the budget, missing answers, the tools `code`, `comment`, `labels` and `reviewers`, `org/` classifiers, `@pr-agents rerun approvals`, the Supabase migration and the score gate for Approvals.
3. **Findings.** The tool `findings`, `findings.resolution` for classifiers and for `reviewer/code_review`, and `@pr-agents resolve`.
4. **Approve and the approving review.** `@pr-agents approve`, the approving review and its dismissal, the signal, the README, and the row "Approvals complete" in `docs/epics.md`.

## How we prove it

Each live test runs on `koval-yurko/pr-agents-sandbox` with the `platform-ops` skill. Remember: a comment command runs the workflow of the sandbox `main`. So point the `approvals` job of the sandbox `main` to `run-agent.yml@<branch>` with a sandbox PR, and revert it with a second PR after the test. The owner allowed these merges with `gh pr merge --squash`. Each result goes into README "Proven mechanics", with the run link.

| Phase | Live test | Expected |
|---|---|---|
| 1 | A sandbox PR changes a file under a directory with its own policy file | The directory file decides. A root rule with `nested: inherit` still asks its seats. |
| 1 | A rule in `koval-yurko/pr-agents` `account/approvals.yml` covers `org:pr-agents-sandbox/**` with `nested: inherit` | The sandbox PR shows the account rule in the comment and waits for its seats. |
| 1 | A rule uses a local and `use` | The same verdict as the written rule. |
| 2 | **A custom classifier decides a rule.** A sandbox classifier `docs_only` and a rule with `override: { if: "repo/docs_only = yes", verdict: { bot: comments, seats: 0 } }` | A docs-only PR passes without a person. A code PR waits for a person. |
| 2 | A classifier with too small a budget | `incomplete`, and the rule's own verdict holds. |
| 2 | **`@pr-agents rerun approvals`** | The classifier runs again (a new cost in `runs`), and the check is new. |
| 2 | The score gate | The eval workflow runs the Approvals cases on the PR. A clearly worse wrapper prompt fails the gate. |
| 3 | **`@pr-agents resolve <id>`** by a person on the list, and by a person who is not on it | The first closes the finding and the severity goes down. The second gets a reply with the reason, and the check stays the same. |
| 3 | A person resolves a Reviewer thread under `reviewer/code_review: nobody` | The check stays `failure`. |
| 4 | **`@pr-agents approve`** by a person with write access | The comment fills a seat, and the check passes. |
| 4 | A rule with `bot: approves` and a passing check, then a push that makes it fail | The Approvals App posts an approving review, then dismisses it. |

## Security

- The classifier definitions and prompts come from the default branch only. A PR that changes them is validated, never run. The folders are protected files.
- The `agent` job has no GitHub token. The token with `contents: write` exists only in `publish`, which runs no PR code. The tool `code` is read-only, has no shell and no network, and cannot read `.pr-agents/`, `CLAUDE.md` and `AGENTS.md`.
- Every text that the model writes is untrusted. `publish` makes it safe (`safeText`) and checks each request against the definition's tools and the hard limits.
- A PR text can try to steer a classifier. The prompt wrapper frames the PR data as untrusted, and 2 eval cases test it. The rule of missing answers means a broken answer never asks for less.
- The account policy lives in a public repo. Whoever can merge to `koval-yurko/pr-agents` controls the account rules of each repo that names it. Today that is only the owner. `account/**` is not a protected file there, because `koval-yurko/pr-agents` does not run Approvals on itself.
- A target repo can remove its key `approvals.account`. The key is in `.pr-agents/config.yml`, which is a protected file, so a person must approve that PR.

## Changes to other documents

- **PRD:** the account policy lives in `koval-yurko/pr-agents` `account/`, not in a `pr-agents-config` repo; the items of "Not in this epic"; `findings.resolution` also covers `reviewer/code_review`.
- **System design:** the `agent` job of Approvals runs custom classifiers in the order of `run`; the new columns of `approvals_decisions`; `eval_runs` has the agent `approvals`.
- **Epics:** the row "Approvals complete" is done at the end, with a pointer to README "Proven mechanics".
- **README:** the Approvals sections for subdirectory files, `nested`, the account policy, `locals` and `use`, custom classifiers, `findings.resolution`, the 3 commands and the approving review; the new rows of "Proven mechanics".

## Calls for the owner to check

These are calls of this design. Check them when you read it.

1. **A human resolve of a Reviewer thread no longer lowers `reviewer/code_review` without a list.** This follows the PRD ("Until listed, a human resolve does not lower severity"). On the sandbox, a PR whose Important thread a person resolved can turn red until the policy gets a `findings.resolution` list.
2. **The account policy is turned on by a config key in each repo** (`approvals.account`), not for every repo of the account at once.
3. **The cap of an Approvals run stays $1**, and a classifier's `budget.cost` is at most the cap. The reference default of $10 for each classifier is not used.
4. **`run: sequential` is the default and the `agent` job evaluates between the classifiers**, to save cost.
5. **`@pr-agents rerun approvals` on a fork PR runs classifiers on fork code.** The `agent` job has no GitHub token and uses the capped model key, so this has the same risk as a fork run of the Reviewer.
6. **4 phases with 1 PR each**, in the order of "Phases".
7. **The score gate covers our wrapper prompt, the `reviewer/diff` prompt and the model.** It does not cover the prompts of target repos or the account classifiers in `account/classifiers/**`.
8. **`error`, `incomplete` and "has not run" are a missing result for each operator**, also `!=`. Only `= error` and `= incomplete` read them.
9. **A classifier with the tool `code` can still answer on a cut diff.** Without `code`, a cut diff reads `incomplete`.
10. **The default `budget.cost` of a classifier is $0.25**, and the cap of the run is spent first come, first served.
11. **The Reviewer's own `withdrawn` close counts for `reviewer/code_review`**, also when it follows an argument of the author. Custom classifiers see no thread replies.

## Left to the builder

- The exact text of the classifier wrapper prompt and the answer format.
- The file layout inside `packages/approvals/src` (for example a `classify/` folder).
- The exact texts of the comment parts and the replies, in the style of the MVP.
- How the state marker shrinks when it is too large, inside the order that this design gives.
- The time limit of the `agent` job for a classifier `budget.time` of up to 3,600 seconds.
