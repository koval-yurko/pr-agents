# Approvals MVP: design

Dec 15, 2026 · Status: draft for the owner

Sources: [PRD](../../PRD-opencode-pr-agents.md), [system design](../../system-design.md), [epics](../../epics.md), [Reviewer MVP design](2026-12-14-reviewer-mvp-design.md), [Steward MVP design](2026-12-14-steward-mvp-design.md). Where this document differs from them, this document is newer. The section "Changes to other documents" lists the differences. Where all of them are silent, the Claude Approvals docs are the reference, as the PRD says.

## Intent

The check `PR Agents Approvals` becomes the merge gate of a repo. It reads `.pr-agents/approvals.yml` from the default branch and decides how many people must approve the pull request (PR), and who. A ruleset requires the check, so a PR merges only when the policy is met. This replaces CODEOWNERS and the approval count of GitHub, which does not count App approvals (merge-gate spike).

Today Approvals has no logic: its commands answer "not available yet", and its job skips bot PRs. It is the last of the 3 agents without logic.

**Success:**
- The required check blocks and allows merges on the sandbox as the policy says.
- A real Dependabot PR gets the check without a command, also after a rebase. `seats: 1` blocks it until a person approves. A `seats: 0` rule for Dependabot passes it alone. A push by a person to that branch blocks it again.
- A PR with the opt-out marker shows the reason and stays blocked. It can merge after a person removes the marker and the policy passes. It is blocked again when the marker returns.
- The `bot:steward` rule (author seat) works on a real Steward PR.
- The test table for each Approvals rule passes.

**Failure, even if it works technically:**
- A PR merges with fewer approvals than the policy asks. This includes a passing check on a stale commit, an approval that a push should drop, and a person who hides a change in a bot PR.
- A PR waits for a check that never arrives, and nobody can see why.
- The PR changes its own policy and gets the looser verdict.
- The untrusted `agent` job or the PR text decides the verdict.

**It never** pushes, merges, approves or edits a file. In this epic it also posts no approving review.

**Not in this epic** (epic Approvals complete): custom classifiers, `findings.resolution`, the approving review as information only, the commands `@pr-agents approve`, `@pr-agents rerun approvals` and `@pr-agents resolve`, the account policy, `locals` and `use`. Also not here, by decision of this design: policy files in subdirectories, and `nested`.

## Decisions by the owner

Made on 15 Dec 2026 for this design:
1. `reviewer/diff` uses a model (Haiku 5.5) in the `agent` job, so it can answer `same_intent`.
2. Only the root policy file `.pr-agents/approvals.yml` counts. Policy files in subdirectories are for epic Approvals complete.
3. The run model is approach A (see "Approaches"): the `agent` job runs on each run, and it calls the model only when a rule needs `reviewer/diff`.

Decided before this epic: the merge gate is the required check, pinned to the Approvals App (merge-gate spike). Approvals runs on bot PRs from the same repo, and a bot never fills a seat (PRD: Approvals, bot PRs, decided 14 Dec 2026). The opt-out marker gives `action_required`, never `neutral` (PRD: shared platform, opt-out). The cap is $1 for each run.

## Approaches

| Approach | For | Against |
| --- | --- | --- |
| **A. `collect` reads, `agent` classifies, `publish` decides (chosen).** | The run model of the Reviewer and the Steward, with no change to the shared workflows. The decision is in a trusted job, inside the concurrency group. | The `agent` job starts on each run, about 20 s, also when no model is needed. |
| B. Like A, but `execute.yml` skips the `agent` job when no classifier is needed | About 20 s faster on most runs | It changes `execute.yml` and the "never started" logic of `publish`, which the other agents also use. It can come later. |
| C. Decide in `prepare` and post at once | The fastest | `prepare` runs outside the concurrency group, so an older run can post its verdict last, for example "blocked" after the approval that passed. No place for the model. |

For `reviewer/diff`, a model was chosen over a code rule that only knows `trivial` and `different`. For the scope, the root file only was chosen over nested policy files.

## Facts to check first

The plan starts with these live checks on the sandbox, before any code depends on them:
1. **The permissions of the Approvals App installation.** The PRD asks for contents read, pull requests write, issues write, checks write and metadata read. An App gets a new permission only after the owner accepts it on the installation. Read the real permissions with a live API call.
2. **The Dependabot run.** A workflow that Dependabot starts gets only the Dependabot secrets. Confirm that it also gets the repo variables (`APPROVALS_APP_ID` and the others), or put the App IDs where such a run can read them.
3. **The `sender` of a Dependabot rebase.** Confirm that a `@dependabot rebase` gives a `synchronize` event whose `sender` is `dependabot[bot]`, and that the `opened` event of a Dependabot PR has the same sender. The push record depends on it.

**Results (checked live on the sandbox, 15 Dec 2026):**
1. **Permissions of the Approvals App installation: accepted.** The comment `@pr-agents ping approvals` on sandbox PR 6 started [this run](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49671035874). The token steps of `prepare` and `publish` passed, and `publish` posted a comment as the Approvals App. So the installation grants what the `approvals` job asks for. The run did not reach "Pong from **Approvals**": the model session `ping` ended as `failed` in the `agent` job, and the Reviewer ping failed the same way in [this run](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49673086298). This is a model-session fault, not a permission fault. The test of the check-run permission itself is left to the first run of the new code.
2. **Dependabot run reads the repo variables: yes.** A temporary diagnostic workflow ran on the Dependabot PR (sandbox PR 82) in [this run](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49671770611). `vars.APPROVALS_APP_ID` was set. The App IDs need no other place. The other 2 variables were not read; they are repo variables of the same kind. The Dependabot secrets still need the second copy (PRD: Approvals, bot PRs).
3. **The `sender` of Dependabot events: `dependabot[bot]` in both.** The `opened` event gave `sender` and PR author `dependabot[bot]` ([run](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49671770611)). After a push to `main` and `@dependabot rebase`, the `synchronize` event gave `sender` `dependabot[bot]` too ([run](https://github.com/koval-yurko/pr-agents-sandbox/actions/runs/49672662628)). A rebase of a branch that is already up to date gives no event, so the test needs a newer base commit.

## What starts a run

An event only wakes Approvals. `collect` reads the current PR and decides from that. It never uses the content of the event. The events are the ones in the event table of the system design:

| Event | Trigger | Note |
| --- | --- | --- |
| `pull_request` opened, reopened, ready_for_review | `pr_opened` | |
| `pull_request` synchronize | `pr_pushed` | also a push by a bot |
| `pull_request` edited | `pr_edited` | a person adds or removes the opt-out marker |
| `pull_request_review` submitted, dismissed | `review` | the approvals change |
| `check_run` completed, `PR Agents Review` from the Reviewer App | `reviewer_result` | `reviewer/code_review` has a new result |

Each of these triggers gets a handler `approvals:<trigger>`. All 5 handlers are the same evaluation. `prepare` stops before it reads the marker when a trigger has no handler, so this is necessary also for `pr_edited`.

`pull_request_review_comment` gets no handler, and the thin workflow does not start the `approvals` job for it, so it costs no runner.

Runs queue: the concurrency group is `agent-approvals-pr-<n>`, as today. A queued run reads the PR again, so the last run always posts the verdict of the newest state.

### Changes to the router

- **`templates/pr-agents.yml`:** the `approvals` job no longer skips PRs with a bot author. It still skips forks. The `reviewer` and `steward` jobs do not change.
- **`decide` in `packages/core/src/route.ts`:** for Approvals, an automatic run skips neither a bot author nor a bot without write access. GitHub reports the permission `none` for App bots, so the write-access test applies only to persons. It still skips drafts, forks and closed PRs.
- **Opt-out:** for an automatic Approvals run on a PR with `<!-- pr-agents-disable: approvals -->`, `decide` returns a new notice `opt_out` in place of `none`. The Reviewer and the Steward stay silent, as today.
- **`prepare`:** for the notice `opt_out`, the check has the conclusion `action_required`, the title "Turned off by the PR description", and a summary that names the marker and says how to remove it. The draft and budget notices also give `action_required`. `neutral` is never used, because GitHub accepts it as passed. For Approvals, `prepare` does not write these checks: it puts the notice in `context.json` and starts the run in the concurrency group. `collect` adds the push to the state and asks no questions, the `agent` job uses no model, and `publish` writes the notice check with the state. So only the concurrency group writes the push record.

A trial with a stub handler proved the opt-out flow on 14 Dec 2026 (sandbox PR 7).

## The parts

```
packages/approvals/src   policy parser and validator, facts, evaluator, people, check and comment texts, handlers
packages/core/src        router changes, opt-out notice, the check write in publish, the store
templates/pr-agents.yml  the approvals job on bot PRs
supabase/migrations      the table approvals_decisions
```

The evaluator is pure code with no input or output. It takes the policy, the facts, the approvals and the classifier results, and it returns the verdict. Each rule of this design gets its rows in a test table.

## The run

1. **`prepare`** (trusted): the router, as today. Approvals gets the handlers, so `prepare` starts the run.
2. **`collect`** (trusted, inside the concurrency group): reads the current PR and writes `context.input`:
   - the policy file from the default branch, parsed and validated;
   - the policy file of the PR head when the PR changes it, only for validation;
   - the changed files with their status and their file mode (from the Git trees of the base and the head);
   - the commits, with author, committer and verification;
   - the reviews, with the permission of each reviewer;
   - the Reviewer result on the head commit;
   - the diff fingerprint of the head and of each approved commit;
   - the state marker of the last Approvals check.

   With this input `collect` runs the evaluator 1 time. If a rule needs `reviewer/diff` and the state has no answer for that pair of diffs, it writes the questions for the model into `context.input`. If the PR is closed, it records the signals (see "Approvals signals") and the run ends with no check.
3. **`agent`** (untrusted): when `context.input` has questions, it asks Haiku 5.5, 1 short session for each question, and writes 1 answer for each. Otherwise it writes an empty result and uses no model.
4. **`publish`** (trusted): validates the answers. Only `trivial`, `same_intent` or `different` for a known question passes. A missing or wrong answer counts as no result. Then it runs the evaluator again with the answers, writes the check and the comment, and saves the decision row.

The decision is code in `collect` and `publish`. The model can only answer the `reviewer/diff` question, and only for an approval that a policy rule lets `reuse` keep.

**Before it writes, `publish` reads the PR again.** If the head commit changed, it writes no verdict, because a newer run comes. It writes the check "Superseded by a newer push" with the conclusion `action_required` on the old head commit, with the state, so the push of this run stays in the push record. It writes no comment and no decision row. If the PR body now has the opt-out marker, it writes the opt-out check, not the verdict. Without this step a run that started before a person added the marker could write `success` after the `action_required` check of an earlier run, and the newest check with the name decides.

If the run fails, `publish` writes the check with the conclusion `failure` and the title "Approvals did not finish: the run failed", with a link to the log. A missing Approvals check would block a required PR without a reason.

## The policy file

`.pr-agents/approvals.yml` on the default branch. The PR head version is never applied. The keys are the PRD keys, with the Claude Approvals meaning where the PRD is silent:

```yaml
version: 1               # required, the number 1
mode: observe            # optional: enforce (default) or observe
rules:                   # required, 1 to 512 rules; their order does not matter
  - purpose: "..."       # required, 1 line, at most 1,000 characters
    paths: ["**", "!docs/**"]   # required list; "!" items leave files out of this rule only
    if: "pr/files_changed <= 20"  # optional condition; default true
    mode: observe        # optional, per rule
    verdict: { bot: comments, seats: 1, max_age: 7d }
    override:            # optional, at most 16; the first true one wins
      - { if: "reviewer/code_review = pass", verdict: { bot: approves, seats: 1 } }
    reuse: "reviewer/diff <= same_intent"   # optional; or { seats: "<condition>" }
    advisory: [reviewer/code_review]        # optional; accepted, no effect in this epic
    nested: inherit      # accepted, no effect in this epic
```

**Verdict.** `bot: approves | comments | blocks`. `seats` is 0 to 16, or a list of up to 8 sets `{ count, from }`. A number N means `[{ count: N, from: humans }]`. `seats` is refused next to `blocks`. `max_age` is a whole number and 1 unit (`m`, `h`, `d`), from `1m` to `83d`. In this epic `approves` and `comments` have the same effect, because the bot posts no approving review.

**Override.** It has `if` (required) and one of `verdict` and `reuse`. Each field that its `verdict` writes replaces the field of the rule, `seats` as a whole. An override of a rule that blocks must write `seats` when it writes `approves` or `comments`.

**Paths.** Glob patterns, matched from the repo root: `*` stays in 1 folder, `**` crosses folders, `{a,b}`, `[ab]` and `?` work. A rule needs 1 item without `!`. A pattern has no leading `/`, `./` or `..`. At most 256 patterns in a rule.

**Keys that come later.** `use`, `locals`, `findings`, `run` and custom classifiers (`repo/<name>`) are refused with the error "not available yet". `nested` and `advisory` are accepted and have no effect.

### Validation

The validator refuses the whole file for: an unknown key, a key written twice, multi-document YAML, a `version` that is not the number `1`, a pattern or a `!` item that is not a quoted string, a condition that does not parse, an unknown fact or classifier, a rule without `verdict` (in this epic a rule needs one, because `findings` and `advisory` alone do nothing), and the limits: 512 rules, 16 overrides for each rule, 128 overrides in the file, 256 patterns for each rule, 8 sets in `seats`, 448 KiB.

It also refuses a lock: a set whose `from` holds only logins, and a `count` higher than the number of those logins.

**A broken file on the default branch** gives the check `failure` with the title "The policy file cannot be used" and the first error. This also blocks the PR that repairs the file, so the owner must merge that fix past the ruleset. The README says how.

**A PR that changes the policy file** gets its new version validated. The errors go into the check summary and into the comment, with the heading "Policy file in this change". In enforce mode an error also makes the check `failure` ("This change breaks the policy file"). The verdict of the PR itself still comes from the default-branch version.

**No policy file on the default branch:** the check is `neutral`, "No policy file". This is the way to turn Approvals off for a repo. A PR that deletes the file is judged by the default-branch version, and the file is protected, so a person must approve it.

## Facts and conditions

A condition is `true`, `false`, or 1 quoted string: a fact on the left, an operator, a value. Operators `= != < <= > >=`, `AND` and `OR` in capitals, 1 kind for each level, parentheses to mix, at most 8 levels and 4,096 characters. There is no `NOT`. Conditions cannot read CI results.

| Fact | Value |
| --- | --- |
| `pr/files_changed`, `pr/files_added`, `pr/files_removed` | counts over the whole PR. A rename counts as 1 added and 1 removed file. |
| `pr/diff_lines` | added plus removed lines. A binary file counts as more than any number. |
| `rule/files_changed`, `rule/files_added`, `rule/files_removed` | the same counts for the files of this rule |
| `pr/authors` | a list of people (see below); only with `ANY` or `ALL` |
| `pr/opened_by` | 1 account; `=` and `!=` only |
| `pr/approved_by` | the people whose approval counts now (see "Approval counting"); `ANY` or `ALL`, or `= empty`, `!= empty` |
| `pr/base` | the base branch; 1 pattern in single quotes, or a list of them |
| `settings/repo_visibility` | `public` or `private` |
| `reviewer/code_review` | `pass` or `fail`; also `= error` and `= incomplete` |
| `reviewer/code_review.severity` | `none`, `minimal`, `high` |
| `reviewer/diff` | `trivial`, `same_intent`, `different`; only under `reuse` |

`=` and `!=` on people work on each person. `ANY pr/authors = X` is true when at least 1 author is in X. `ALL pr/authors = X` is true when every author is in X. `ANY pr/authors != X` is true when at least 1 author is not in X. `ALL pr/authors != X` is true when no author is in X. On an empty list, `=` is false and `!=` is true. A login in a condition takes single quotes.

**A condition that needs a classifier with no result.** It is not false. In a rule's own `if` it makes the check `failure` ("<classifier> had no result"), unless another part of the `if` settles the value. In an override, the reading of the overrides stops there, and the rule's own verdict holds. Only a true `= error` or `= incomplete` override above catches it. So the strict verdict goes on the rule.

## The built-in classifiers

### `reviewer/code_review`

Code reads the check `PR Agents Review` of the Reviewer App on the head commit. It uses no model.

- **`pass`:** the check has completed, and its hidden severity line counts 0 Important findings. **`fail`:** 1 or more.
- **`.severity`:** `high` with an Important finding, `minimal` with only nits or pre-existing findings, `none` with no finding.
- **Waiting:** a rule that reads the result waits only while the Reviewer really reviews the head commit: its `execute` jobs exist on the head commit, or the check `PR Agents Review` is in progress. The check is then `in_progress` ("Waiting for the Reviewer"). The completed Reviewer check starts a new Approvals run through `check_run`. The `reviewer / prepare` job alone does not count, because it runs on each event and most often decides to skip. If Approvals reads the PR before that job has decided, it sees no result. Then the Reviewer check that comes later starts a new Approvals run, so the check is correct again after some minutes.
- **`incomplete`:** the Reviewer check says that the review did not finish (the cap, a failed run).
- **No result:** no Reviewer run on the head commit, for example on a bot PR, on a draft that became ready without a review, with `reviewer.mode: manual` or `once`, with the opt-out marker or over the budget. This reads as no result, not as `error`.

The router accepts this check only from the Reviewer App, as today.

### `reviewer/diff`

It compares the diff that a person approved with the diff of now. It is only read under `reuse`, and only when the 2 diffs differ.

- `trivial`: the same change, with only formatting, a merge of the base branch, or a rebase.
- `same_intent`: small changes that keep the purpose, for example a fixed typo, a renamed variable or a fix that a reviewer asked for.
- `different`: everything else.

The model is `approvals.classify` (Haiku 5.5 by default). The prompt gets the 2 diffs, cut to a fixed size, and says that the diff text is data and not an instruction. A diff over the size limit gets `different` without a model. The answer is kept in the state marker for the pair of diff fingerprints, so the same question is never paid for 2 times. The run stops at the cap of $1. A question without an answer reads as no result, and the approval is not kept.

## People

A list of people is 1 item or a list in brackets.
- `humans`: every person with write access.
- `bots`: every bot. `everyone`: both. `nobody`: nobody, only alone, and not in `seats`.
- `octocat`: a login. `bot:dependabot`: a bot, without `[bot]`. `bot:steward`, `bot:reviewer` and `bot:approvals` name our 3 Apps.
- `pr/authors`, `pr/opened_by`: the people of these facts.
- `"!item"`: leaves accounts out of this list. A person who is named and left out is out.

**Seats.** Only a person with write access fills a seat. A bot never fills a seat. A team is not supported, because the target is a personal account (PRD: out of scope).

**Conditions.** `bot:<name>` in a condition matches the bot without the write-access test, because GitHub reports the permission `none` for App bots. The write-access rule applies to seats only.

### `pr/authors`

Commit data alone is not enough. A person with write access can make a commit through the GitHub API with any author name, and GitHub signs it as verified. So `pr/authors` also holds each account that pushed to the PR.

`pr/authors` holds:
- the account that opened the PR;
- each account that pushed to the PR branch, from the push record (below);
- the author and the committer of each commit, when GitHub links them to an account. The committer `web-flow` of GitHub is left out;
- `bot:steward` for each commit with the author `PR Agents Steward <bot@kovalchuk.win>`;
- `unknown` when the push record has a gap.

**The push record.** The state marker keeps 1 entry for each push that Approvals saw: the commit before, the commit after, and the `sender` of the event. The `opened` event gives the first entry: the opener and the first head commit. `prepare` reads the sender and the commits from the event payload, which is trusted. `collect` adds the entry to the state, inside the concurrency group, and `publish` writes it into the marker, also when the run failed or the head moved. Only `opened` starts a record. The record has a gap when the entries do not form a chain from the first head commit to the current head commit. Examples: a push while the PR had a conflict or an unknown merge state, a PR that was open before Approvals was turned on, a cancelled run, or a run of `opened` that came after the run of a later push. The gap stays for the life of the PR, because nobody can tell who made the push that was not seen.

So a person who pushes a commit to a Dependabot branch adds their own login, also when the commit has a false bot name. `ALL pr/authors = bot:dependabot` then turns false. A Steward commit that the Steward App pushed adds `bot:steward` and `bot:steward` as the pusher, and no `unknown`.

**`unknown`** stands for a person whom nobody can name. In a condition it matches `humans` and `everyone`, and no login and no bot name. So `ALL pr/authors = bot:dependabot` is false, and `ANY pr/authors = humans` is true. In `seats`, a set with `"!pr/authors"` cannot be filled while `pr/authors` holds `unknown`, because nobody knows who must stay out. The check then says "Cannot tell who pushed this change". The summary says how to clear it: open a new PR from the same branch, which starts a new push record with its opener.

## Author seat

On a PR that a person with write access opened, that person fills 1 seat in each set that admits them, without an approval. So `seats: 1` can be met by the author alone. `"!pr/authors"` in a set takes the seat away.

- A PR that a bot opened has no author seat.
- The author seat counts also for a protected file. On a repo with 1 owner, nobody else could approve the policy file.
- Steward commits add `bot:steward` to `pr/authors`, but no seat. A policy can ask for a person when the Steward changed code:

```yaml
  - purpose: "A person checks the code that the Steward wrote."
    paths: ["**"]
    if: "ANY pr/authors = bot:steward"
    verdict: { bot: comments, seats: [{ count: 1, from: [humans, "!pr/opened_by"] }] }
```

## Approval counting

An approval is the latest review of a person with write access, with the state `APPROVED`. A later `CHANGES_REQUESTED` or a dismissal ends it. The author of the PR cannot approve it on GitHub. A bot approval never counts.

**Request for changes.** If the latest review of a person with write access is `CHANGES_REQUESTED`, the check is `failure` ("Changes requested by <login>"), whatever the seats say. An approval or a dismissal by that person ends it.

**After a push.** Each approval belongs to the commit that the person approved. It counts for a rule when 1 of these is true:
1. The diff of the PR is the same as at the approved commit. The diff fingerprint is the hash of the file patches between the merge base and the commit, without line numbers, so a rebase with no other change keeps it.
2. The rule (or its chosen override) has `reuse`, and its condition is true for this approval. `reuse: "<condition>"` means `reuse: { seats: "<condition>" }`. In this epic the condition can read `reviewer/diff`, `true` and `false`.

A push that changes a protected file drops every approval from before that push, whatever `reuse` says.

**`pr/approved_by`** holds only approvals that count on the diff of now without `reuse`.

## Evaluation

1. **Over 2,000 changed files:** `failure`, "Change too large to evaluate".
2. **For each changed file**, list the rules that apply: the `paths` match, no `!` item of that rule leaves it out, the rule is not `mode: observe`, and its own `if` is true or absent. A renamed file counts at its old and at its new path.
3. **Pick the verdict of each rule:** read its overrides from the top. The first true one wins. A false one: read on. One that needs a classifier that runs: the rule waits. One that needs a classifier with no result: stop, and the verdict of the rule holds.
4. **Combine:** the strictest `bot` wins (`blocks` before `comments` before `approves`). Every set of every rule must be filled. 1 person can fill a seat in each set that admits them. The shortest `max_age` holds.
5. **Protected files** ask for at least 1 person with write access, who can be the author. No bot counts.
6. **The result:**

| Case | Conclusion | Title, for example |
| --- | --- | --- |
| A rule waits for the Reviewer | `in_progress` | "Waiting for the Reviewer" |
| A verdict is `blocks` | `failure` | "Held by the rule '<purpose>'" |
| A request for changes | `failure` | "Changes requested by octocat" |
| A rule's own `if` needs a classifier with no result | `failure` | "reviewer/code_review had no result" |
| Rules match a file, but no `if` is true | `failure` | "No rule applies to src/a.ts and 2 more" |
| A set with `"!pr/authors"` is short, and `pr/authors` holds `unknown` | `failure` | "Cannot tell who pushed this change" |
| Seats are missing | `failure` | "Waiting on human review from any person (0/1)" |
| A result is older than `max_age` | `failure` | "Results are older than the policy allows" |
| All seats are filled | `success` | "Approved: 1 of 1 seats filled" |
| No rule covers any file, and no file is protected | `neutral` | "Nothing to check: no rule covers these files" |

A file that no rule matches is not covered: nobody is asked to review it. If every file is uncovered, the check is `neutral`, and GitHub accepts that as passed. The README tells each repo to keep 1 rule on `"**"` with no `if`.

`in_progress` is written as a check that has not completed. The next run completes it. "Waiting for human review" is `failure`, not `in_progress`, so the PR shows a clear red reason. When the person approves, the `review` event starts a new run, and the check turns green.

**`max_age`.** The age of a verdict is the age of the oldest classifier result that it reads. With no classifier, there is nothing to age. No person's approval expires by age. There is no clock trigger, so a check that ran out turns red only at the next evaluation. The README says this.

### Protected files

Always at least 1 person with write access: the policy file, everything under `.pr-agents/`, the root `REVIEW.md`, `.gitmodules`, `.gitattributes`, `CODEOWNERS` (in the root, `.github/` or `docs/`), symlinks and submodule pointers. A protected file that no rule matches still asks for 1 person. `.pr-agents/**` is wider than the PRD list, because `config.yml` there can turn the Reviewer to `manual`.

The file mode comes from the Git tree of the head commit, and of the base commit for a removed file. If `collect` cannot read the mode, the file counts as protected.

## Modes

`mode: observe` at the top of the file holds for every rule. The check is then always `neutral`, and its title starts with "(observe mode)", for example "(observe mode) Would wait on human review from any person (0/1)". Observe mode enforces nothing. Exceptions: the opt-out marker, a draft and the budget skip still give `action_required`, because these runs do not read the policy.

`mode: observe` on 1 rule takes that rule out: it neither applies nor covers a file.

**Rollout for each repo:** merge the policy file with `mode: observe`. Read the check on some PRs. Change to `enforce`. Then require the check in the ruleset. On a repo with Dependabot, require it only after the Dependabot test passes.

## The recommended ruleset

On the default branch of each repo:
- require a pull request, with **0** required approvals;
- require the status check `PR Agents Approvals`, with the Approvals App as its source, so no other App or workflow can post a passing check with that name;
- block force pushes, and restrict deletions;
- no bypass actors.

The repo also requires its CI checks, because conditions cannot read CI results. The README gives these steps and a `gh api` command. This epic does not change rulesets on repos other than the sandbox.

## What Approvals posts

**The check** `PR Agents Approvals` on the head commit, with the conclusion and title from the table above. The summary lists what is still needed and the rules that decided. The text holds the hidden state marker.

**The state marker** holds IDs, SHAs and counts, not text: the `reviewer/diff` answers for each pair of diff fingerprints, the time of each classifier result that `max_age` reads, and the ID of the comment.

**The comment.** 1 comment for each PR, edited on each run. It has the reasons, the rules that matched, the result of `reviewer/code_review`, and the part "Policy file in this change" when there is one. It is created only when the check does not pass. After that it is edited, also when the check passes later, so it never shows an old reason.

Untrusted text, for example a file name or a commit message, goes into the texts only as plain text, and markers are stripped from it.

## Approvals signals

A table `approvals_decisions`: 1 row for each completed evaluation, with the run ID, PR, head SHA, mode, conclusion, title, the purposes of the deciding rules, the seats asked and filled, and the classifier results.

When a PR closes (the trigger `pr_closed`, added for Approvals with no check), `collect` looks for a revert. A merged PR whose body starts with "Reverts <owner>/<repo>#<n>", the text of the GitHub Revert button, or whose commits say "This reverts commit <sha>" of a merged PR, adds the signal `reverted` to the last passing decision of PR `<n>`. A revert that a person pushes to the branch with no PR is not found in this epic.

The signal "a human dismisses the bot's approval" comes with the approving review in epic Approvals complete.

Without Supabase, Approvals still decides and posts. Only the row and the signal are lost.

## Bot PRs

These rules come from the PRD (Approvals, bot PRs). This epic builds them:
- The `approvals` job runs on bot PRs from the same repo, on the same events as for a PR of a person. A review by a person also starts a run.
- The policy decides, with no special result for bots. A bot has no author seat, so `seats: 1` needs 1 person.
- Only a rule with `seats: 0` lets a bot PR merge without a person. The README shows this example:

```yaml
  - purpose: "Dependabot updates of the lockfile merge alone."
    paths: ["package.json", "package-lock.json"]
    if: "ALL pr/authors = bot:dependabot"
    verdict: { bot: comments, seats: 0 }
```

Because the strictest verdict wins, the `"**"` rule that asks for a person must not apply to such a PR. So the README example writes the `"**"` rule with `if: "ANY pr/authors != bot:dependabot"`. A Dependabot PR that only changes the lockfile then gets the `seats: 0` rule alone. A Dependabot PR that also changes another file gets "No rule applies", so it is blocked until the policy covers it. A PR of a person gets the `"**"` rule. A Dependabot PR to which a person pushed gets it too: `pr/authors` then holds that person, so `ANY pr/authors != bot:dependabot` is true, and the rule waits on 1 person. The example must not leave the lockfile out of the `"**"` rule with `"!"` items: a PR of a person that changes the lockfile would then match only the Dependabot rule, whose `if` is false, and get a "No rule applies" check that never clears.

**Dependabot secrets.** A run that Dependabot starts gets only the Dependabot secrets of the repo. So each repo with Dependabot stores the secrets of the `approvals` job a second time, as Dependabot secrets with the same names: `APPROVALS_APP_KEY`, `MODEL_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`. A key rotation changes both copies. The agent sets them in the sandbox from `.env` with the skill `platform-ops`. The owner adds `APPROVALS_APP_KEY`, because agents have no access to the App keys.

## Known limits

- **Fork PRs** get no Approvals run, because they get no secrets. When the check is required, a fork PR cannot merge. `@pr-agents rerun approvals` in epic Approvals complete will help. Until then the owner merges such a PR past the ruleset, or does not require the check.
- A PR with a merge conflict starts no `pull_request` workflow, so its check can be old. GitHub does not allow a merge with a conflict, so this blocks nothing wrongly.
- `max_age` has no clock trigger (see "Evaluation").
- A revert without a PR gives no signal.
- `reviewer/code_review` does not start a review. With `reviewer.mode: manual` it has no result until `@pr-agents review`. The PRD rule that a policy keeps automatic reviews running comes in epic Approvals complete.

## Security

| Threat | Defense |
| --- | --- |
| The PR changes its own policy | The default-branch version decides. The PR version is only validated. The policy file is protected. |
| Another App or workflow posts a passing check with the same name | The ruleset pins the check to the Approvals App. |
| The untrusted job decides | The verdict is code in `collect` and `publish`. The `agent` job can only answer 1 of 3 words for a known question. |
| Prompt injection in the diff makes the model answer `trivial` | Only a rule with `reuse` reads the answer. A protected file always drops approvals. An identical diff needs no model. |
| A person hides a change in a bot PR | The rule reads `ALL pr/authors`. Each account that pushed is in `pr/authors`, also when its commit has a false bot name. A push that Approvals did not see adds `unknown`. |
| A stale verdict wins a race | The run is in the concurrency group, and each run reads the current PR. |
| The marker opens the gate | The marker gives `action_required`, which GitHub does not accept as passed. `publish` reads the PR again before it writes, so an older run cannot overwrite it. |

## How we prove it

**Automatic tests:** a test table for each rule of this design: the parser and the validator (each refusal and each limit), each fact, each operator with `ANY` and `ALL`, the people lists and `unknown`, the author seat, the approval counting after a push, `reuse`, each case of the result table, protected files, observe mode, and the router changes (bot PRs, the opt-out notice, `pr_edited`). The tests use fake GitHub, OpenCode and Supabase clients, as for the other agents.

**Live on the sandbox:**
1. The facts in "Facts to check first".
2. A policy in observe mode gives neutral checks with "(observe mode)" titles.
3. In enforce mode, with the check required: a PR that needs 1 more person is blocked, and an approval lets it merge. A PR that only changes uncovered files passes as neutral.
4. A PR that changes the policy file shows the validation errors of its version, and the default-branch version decides.
5. A real Dependabot PR: the check arrives without a command, and again after `@dependabot rebase`. With `seats: 1` it blocks until a person approves. With a `seats: 0` rule for Dependabot it passes alone. A person pushes a commit to the branch, and it blocks again.
6. The opt-out marker: the check is `action_required` and names the marker. The owner removes the marker, the policy passes, and the PR can merge. The marker comes back, and the PR is blocked again.
7. A real Steward PR: `ANY pr/authors = bot:steward` asks for a person.
8. A push after an approval: an identical rebase keeps the approval; a small change under `reuse: "reviewer/diff <= same_intent"` gets a model answer and keeps it; a change without `reuse` drops it.
9. A merged revert PR gives the signal `reverted` in Supabase.

The check is made required on the sandbox only after step 5 passes.

## Changes to other documents

The first task of the plan changes these documents:
- **PRD:** the root file only and `nested` in epic Approvals complete; the names `reviewer/code_review` and `reviewer/diff`; the pushers and `unknown` in `pr/authors`, in place of the rule for unverified commits with a bot name; the request for changes; `.pr-agents/**` as protected; the conclusions of the check.
- **System design:** `collect` also for Approvals; the `agent` job only answers `reviewer/diff`; the table `approvals_decisions`; `pr_closed` for Approvals.
- **Epics:** nested policy files move to Approvals complete.
- **README:** the Approvals section, the policy example, the rollout, the ruleset, the Dependabot secrets and their rotation, that the marker blocks the PR when the check is required, the known limits, and the proven facts.

## Calls for the owner to check

The design makes these calls. Please check them while you read:
1. "Waiting for human review" is `failure`, not `in_progress`. This matches Claude Approvals, and it gives a red reason on the PR.
2. A request for changes from a person with write access blocks the check.
3. The author seat also fills the 1 person of a protected file, so a repo with 1 owner can still change its policy.
4. `.pr-agents/**` is protected, not only the policy file and the classifiers.
5. A file mode that cannot be read counts as protected.
6. The comment is created only when the check does not pass, and then kept current.
7. `reuse` applies to each rule by itself. Claude Approvals drops an approval for all rules when 1 rule drops it. With "the strictest wins" the result is mostly the same, and the code is simpler.
8. `reuse` can read only `reviewer/diff`, `true` and `false` in this epic.
9. `reviewer/code_review` with no Reviewer run reads as no result, not `error`.
10. `max_age` ages only classifier results, and there is no clock trigger.
11. Reverts are found only through a revert PR.
12. Teams are not supported, because the target is personal accounts.
13. `pr/authors` also holds each account that pushed, from a push record in the state marker. The PRD rule for unverified commits with a bot name is not enough: a person can make a verified commit with a bot name through the API.
14. A gap in the push record adds `unknown` for the life of the PR. A set with `"!pr/authors"` then cannot be filled, and the way out is a new PR from the same branch.
15. Approvals waits for the Reviewer only while the Reviewer really reviews, not while its `prepare` job decides.
16. `publish` of Approvals reads the PR again before it writes, so a newer push or the opt-out marker wins.
17. `!=` on people works on each person: `ANY pr/authors != X` is true when at least 1 author is not in X. The other reading (true only when the list as a whole is not X) left a Dependabot PR to which a person pushed on a "No rule applies" check that never clears, because neither rule of the Dependabot example applied.
18. A draft PR gets the check `action_required` ("Draft: not evaluated yet"), not `neutral`. GitHub accepts `neutral` as passed, and a draft keeps its head commit when it becomes ready for review.

## Left to the builder

The glob library (Node 24 `path.matchesGlob` or a small matcher with the same rules), the condition grammar code, the exact schemas, the texts of titles and comments, the prompt of `reviewer/diff` and its size limit, the columns and the index of `approvals_decisions`, the way to read file modes, and the number of tests.
