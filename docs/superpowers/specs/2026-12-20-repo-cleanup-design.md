# Repo cleanup: design

Dec 20, 2026 · Status: approved by the owner on 20 Dec 2026

## Intent

All epics are done. This cleanup makes the repo safer and faster to change. The behavior of the agents does not change.

## Scope

- **Score gate paths.** `packages/core/src/opencode.ts` goes on `EVAL_APPROVALS_PATHS`, because the Approvals replay runs its sessions with it. `package-lock.json` goes on all 3 path lists, because it sets the OpenCode version. Before, such a PR could make an agent worse, and the gate still passed; the merge then saved the worse score as the new baseline. Each change of the lockfile now runs the 3 replays.
- **Stop script.** The step that stops the processes of `pr-agent` is in `.github/scripts/stop-agent.sh`. The 6 steps of `eval.yml` and the step of `execute.yml` use it. Its arguments are the names of the result files that may leave.
- **Git test helpers.** `packages/core/test/git.ts` has the shared helpers of 10 test files. Special helpers stay in their own file.
- **Slow test.** `steward-git.test.ts` builds its test repos once and copies them for each case.
- **README and system design.** The text about the score gate names 3 replays and the new paths.
- **Old branches.** The remote and local branches whose last commit is in a PR are deleted.

Not in scope: the proof log in the README, the other findings of the review, and any change to a prompt, a model or an agent.

## Approaches

| Part | Chosen | Not chosen |
| --- | --- | --- |
| Slow test | Copy repos that real Git built once. A trial took 25 s, not 70 s | A mock of Git: the test proves that real Git refuses hostile commits, and a mock only repeats our own answers |
| Stop script | 1 shell file | A shared GitHub action: an action gets the runtime token, and the agent must stop before that. A YAML anchor: it cannot work across 2 workflow files |
| OpenCode version | The whole `package-lock.json` | A check of only the OpenCode lines: more code, and the lockfile changes rarely |

## Safety

- The runner starts the script from its own checkout. `pr-agent` cannot read or write that folder.
- The script fails when a process of `pr-agent` still runs, and then it copies no file.
- A live run on the sandbox proves the change of `execute.yml`. The Eval run of the PR proves the change of `eval.yml`.
