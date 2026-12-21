# Data and state

The agents keep data in 3 places:

- **GitHub.** Each agent keeps the state of a PR on the PR itself: in a check run, in comments and in labels.
- **Supabase.** A Postgres database keeps the runs, the costs, the results and the counts of each agent.
- **Langfuse.** It keeps 1 trace for each run, the scores of a closed PR and the review queue of failed cases.

Only the trusted jobs read and write this data. The untrusted `agent` job has no key for GitHub, Supabase or Langfuse.

## Per-PR state of each agent

Each agent reads its state at the start of a run and writes it again in `publish`. The diagram shows where each agent keeps it. The Reviewer and Approvals keep their state on GitHub, and the Steward keeps its state in Supabase.

![Per-PR state: the Reviewer and Approvals keep a hidden marker in their check runs, the Steward keeps its state in Supabase tables](diagrams/agent-state.drawio.svg)

| Agent | Main state | Other places |
|---|---|---|
| Reviewer | The hidden marker in its check run `PR Agents Review` | 1 review thread for each posted finding. The tables `runs`, `findings`, `finding_outcomes` and `feedback_events`. |
| Steward | The tables `steward_watches`, `steward_attempts` and `steward_signals` | The labels `pr-agents-steward-watching` and `pr-agents-steward-working`. The status comment "PR Steward". |
| Approvals | The hidden marker in its check run `PR Agents Approvals` | Its comment, its approving review, and the comments, labels and reviewers that its classifiers added. The table `approvals_decisions`. |

### Why the Steward state is in Supabase

The Steward counts its attempts and pushes, and it must see a stop. A person with write access can edit a comment, so a count in a comment is not safe. Thus the status comment has no hidden marker. Its ID is in the column `steward_watches.comment_id`. Without an answer from Supabase, the Steward does not push.

### Opt-out markers

A person can turn an agent off for 1 PR with a marker in the PR description. `<!-- pr-agents-disable:reviewer -->` turns off the Reviewer. The list can name more agents, for example `<!-- pr-agents-disable:reviewer,approvals -->`. `<!-- pr-agents-steward-disable -->` also turns off the Steward.

## The hidden check run marker

The Reviewer and Approvals write their state as JSON in an HTML comment at the end of the check run text. GitHub does not show the comment.

```text
<!-- pr-agents-state:v1 {"v":1, ...} -->
```

- **Format.** `encodeState` in `packages/core/src/state.ts` writes the marker. It writes `<` and `>` in the JSON as `\u003c` and `\u003e`, so the JSON cannot close the comment.
- **Who can write it.** Only the App of the agent can change its own check run. `readState` reads only check runs of its own App, so text from people and other Apps does not count.
- **Which marker counts.** `decodeState` takes the last marker in a text. `readState` looks at the check runs of the newest 20 commits of the PR, newest first. After a force push it also looks at the removed commits, up to 50 commits in total.
- **Markers from a model or a PR.** `stripMarkers` removes each `<!-- pr-agents-` comment from untrusted text before the agent posts it. So a model cannot plant a false state.

### Size limit

GitHub allows 65,535 characters in the text of a check run. The marker must fit next to the other text, so `encodeState` refuses a marker of more than 60,000 characters. The marker keeps IDs, SHAs and counts, not long texts.

| Agent | What happens when the state is too large |
|---|---|
| Reviewer | The marker has a limit of 30,000 characters. The Reviewer first cuts the text of each finding to 200 characters, then to 0. Then it drops the last findings. |
| Approvals | `publish` drops, oldest first in each step: the closed findings, the results of advisory and unnamed classifier calls, the texts of open findings, the oldest results, and last the open findings without a thread. |

### What each marker holds

| Marker | Where | Fields |
|---|---|---|
| `pr-agents-state:v1` of the Reviewer | Check run `PR Agents Review` | The reviewed commit, base branch and fingerprint. The count of incomplete reviews. The open Important findings. The findings without a thread. The flag `partial`. The subscription (`default`, `always` or `stopped`). |
| `pr-agents-state:v1` of Approvals | Check run `PR Agents Approvals` | The push record. The answers about diffs. The comment ID. The classifier results. What each classifier added to the PR. The findings and their closes. The head commits it saw. The approving review. |
| `pr-agents-finding:v1` | Each review thread of the Reviewer | The finding ID, the severity, the category, the run, and `fixed` or `withdrawn` when it is closed. |
| `pr-agents-severity` | Check run `PR Agents Review` | The count of open findings for each severity. Approvals reads it for the classifier `reviewer/code_review`. |

## Supabase tables

All tables are in `supabase/migrations/`. The diagram shows the key columns only. A solid line is a foreign key. A dashed line is a link by value that has no foreign key.

```mermaid
erDiagram
  runs ||..o{ findings : "run_id"
  runs ||..o{ steward_attempts : "run_id"
  runs ||..o| approvals_decisions : "run_id"
  findings ||--o| finding_outcomes : "repo, pr, finding_id"
  findings ||..o{ feedback_events : "finding_id"
  steward_watches ||..o{ steward_attempts : "repo, pr"
  steward_watches ||..o{ steward_signals : "repo, pr"
  findings ||..o{ failed_cases : "finding_id"
  failed_cases ||--o| eval_cases : "failed_case_id"

  runs {
    uuid id PK
    text repo
    int pr
    text agent
    text trace_id
    numeric cap_usd
    numeric cost_usd
    text status
  }
  findings {
    text repo PK
    int pr PK
    text finding_id PK
    uuid run_id
    text severity
  }
  finding_outcomes {
    text repo PK
    int pr PK
    text finding_id PK
    text outcome
  }
  feedback_events {
    text github_id PK
    text finding_id
    text kind
    boolean trusted
  }
  steward_watches {
    text repo PK
    int pr PK
    text status
    bigint comment_id
  }
  steward_attempts {
    text repo PK
    int pr PK
    uuid run_id PK
    text key PK
    text kind
    text result
  }
  steward_signals {
    text repo PK
    int pr PK
    text commit_sha PK
    text kind PK
  }
  approvals_decisions {
    uuid run_id PK
    text repo
    int pr
    text conclusion
    jsonb classifiers
  }
  failed_cases {
    uuid id PK
    text source
    text agent
    text finding_id
    text trace_id
    text status
  }
  eval_cases {
    text id PK
    uuid failed_case_id FK
    jsonb bugs
  }
  eval_runs {
    uuid id PK
    text agent
    text branch
    numeric recall
    numeric precision
  }
  candidate_rules {
    uuid id PK
    text repo
    text kind
    text status
    jsonb support
  }
```

Most links have no foreign key on purpose. A run row can be missing when Supabase was down at the start of the run, and the result must still be saved.

| Table | What it is for |
|---|---|
| `runs` | 1 row for each agent run: the repo, the PR, the agent, the trigger, the model, the cap, the cost, the status and the trace ID. The budget reads it. |
| `findings` | The findings that the Reviewer posted. |
| `finding_outcomes` | The judgement after the PR closed: `fixed`, `not_fixed` or `unclear`. |
| `feedback_events` | The reactions, replies and commands of people on the findings. |
| `steward_watches` | 1 row for each PR that the Steward watched: the status, the instruction and the ID of the status comment. |
| `steward_attempts` | 1 row for each problem in a Steward run: the kind, the result and the commit. The loop guard counts these rows. |
| `steward_signals` | What people did to a Steward commit: `reverted`, `still_failing` or `rewritten`. |
| `approvals_decisions` | 1 row for each completed Approvals evaluation: the conclusion, the rules, the seats and the classifier results. A merged revert PR sets `reverted_at`. |
| `eval_runs` | 1 row for each offline eval run. The [score gate](../agents/evaluation.md) compares a run with the last complete run of the base branch for the same agent. |
| `failed_cases` | A mistake of the Reviewer or the Steward that a trusted person showed. It stays a candidate until a person confirms or rejects it in Langfuse. |
| `eval_cases` | A confirmed failed case, as the replay of the score gate reads it. |
| `candidate_rules` | A rule for `REVIEW.md` that the Reviewer proposes from failed cases. The column `support` holds the failed cases behind the rule. |

**Access.** Row-level security is on for each table, and no table has a policy. So only the service key (`SUPABASE_SERVICE_KEY`) can read or write. Only the trusted jobs have this key.

## Budget totals

The budget has 3 limits:

1. **Cap of each run.** `capsUsd` in the configuration, by default $3 for the Reviewer, $6 for the Steward and $1 for Approvals. The orchestrator stops the model sessions at the cap.
2. **Monthly cap of each repo.** `monthlyCapUsd`, by default $40 for each repo and UTC month. A repo can only lower the caps.
3. **Cap of the model key.** The provider limits the spend of `MODEL_API_KEY`. It is the last hard limit.

**How the monthly total works.** `prepare` calls the Supabase function `month_cost(repo)`. It adds `cost_usd` of all runs of the repo in the current UTC month. A run that has no cost yet counts as its full `cap_usd` for 2 hours after its start. After 2 hours it counts as $0, because it was cancelled before it started. When the total is at or above `monthlyCapUsd`, `prepare` skips the run. On an open PR the agent posts a budget notice. The nightly judge also stops at the monthly cap.

**How a run records its cost.** `prepare` adds the row to `runs` with `cap_usd`. For the Steward, `collect` adds it. `publish` writes `cost_usd` and `cost_estimated` at the end. Without a result, the full cap counts as the cost.

**Without Supabase.** When Supabase does not answer, the Reviewer and Approvals still run. Then only the cap of each run and the cap of the model key apply. The Steward does not push without Supabase.

## Traces

`publish` sends 1 trace for each run to Langfuse. `sendTrace` in `packages/core/src/traces.ts` builds it from the result of the run.

- **Trace ID.** `prepare` makes the trace ID from the run ID and saves it in `runs.trace_id`. So a run row links to its trace.
- **Content.** The root span has the name `<agent> <command or trigger>`, and metadata such as the run ID, the repo, the PR, the head commit and the cost. Each model session is 1 child generation with the model, the prompt, the output, the tokens and the cost.
- **Failure.** `publish` waits at most 10 seconds for Langfuse. A lost trace does not stop `publish`.
- **Keys.** `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`. Only the trusted jobs have them.

Langfuse also keeps:

- the scores of a closed PR, for the dashboard "Reviewer",
- 1 trace for each failed case, with the trace ID in `failed_cases.trace_id`, and the review queue `pr-agents-failed-cases`,
- the experiment runs of the score gate, in the dataset `pr-agents-reviewer`.
