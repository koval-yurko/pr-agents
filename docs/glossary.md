# Glossary

The terms that these pages use, in alphabetical order.

| Term | Meaning |
|---|---|
| **Classifier** | A model question of Approvals, for example `reviewer/diff`, whose answer a policy rule can use. |
| **Custom classifier** | A classifier that a target repo defines in `.pr-agents/classifiers/`. |
| **Dataset** | The list of eval cases of 1 agent. See [Evaluation](agents/evaluation.md#what-is-in-the-datasets). |
| **Eval case** | 1 example with its right answer, for example a code change with a known bug. |
| **Failed case** | A mistake of an agent that a person confirms in the Langfuse queue `pr-agents-failed-cases`. |
| **Finding** | A bug that the Reviewer reports, as a comment on its line and in the check `PR Agents Review`. |
| **Important finding** | A finding that the PR causes and that must be fixed before the merge. |
| **Learned rule** | A rule line for `REVIEW.md` that the Steward proposes in a PR after support from 3 PRs. |
| **Local mode** | A run of the Reviewer or the Steward on your own machine that posts nothing to GitHub. |
| **Marker** | A hidden HTML comment, for example `<!-- pr-agents-disable: steward -->`, that holds an instruction or a state. |
| **Opt-out marker** | The marker `<!-- pr-agents-disable: ... -->` in a PR description that keeps agents off the PR. |
| **Policy file** | The file `.pr-agents/approvals.yml` with the rules that decide if a PR can merge. |
| **Score gate** | The check `eval` that fails a PR to `pr-agents` when an agent does worse on its dataset than on `master`. See [Evaluation](agents/evaluation.md). |
| **Seat** | 1 approval of a person that a policy rule asks for. |
| **Target repo** | A repo whose PRs the agents work on. |
| **Thin workflow** | `.github/workflows/pr-agents.yml` in a target repo, a copy of `templates/pr-agents.yml`. |
| **Trusted job** | The jobs `prepare`, `collect` and `publish`, which hold the App key and do not run PR code. |
| **Untrusted job** | The job `agent`, which runs OpenCode on the PR code with only the capped model key. |
| **Watch** | The state in which the Steward keeps a PR green, shown by the label `pr-agents-steward-watching`. |
