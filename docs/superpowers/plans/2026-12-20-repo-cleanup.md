# Repo cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close 2 gaps of the score gate, keep the stop script and the Git test helpers in 1 place, and make the slowest test file faster.

**Architecture:** 1 shell script for 2 workflows, 1 test helper module for 10 test files, and path lists that are changed only in `eval.yml`.

**Tech Stack:** GitHub Actions, Bash, Node 24 with `node:test`.

**Spec:** [Repo cleanup: design](../specs/2026-12-20-repo-cleanup-design.md)

## Global Constraints

- The behavior of the agents does not change. No file in `packages/*/src` changes.
- No step that uses an action runs between the agent and the stop step.
- No new dependency. No test is removed.

## Review Focus

- A process of `pr-agent` survives: the script exits with 1 and copies nothing (Task 2).
- The user `pr-agent` does not exist, because an earlier step failed: the script exits with 0 (Task 2).
- A rerun must not overwrite the first result: each stop step names only its own files (Task 2).
- A case changes its copied repo: the next case still gets the original (Task 4).

### Task 1: Score gate paths

**Files:** Modify `.github/workflows/eval.yml`, `evals/changed.test.ts`, `evals/approvals.test.ts`, `packages/core/test/workflows.test.ts`, `README.md`, `docs/system-design.md`

- [ ] Tests: `package-lock.json` is a gate path of all 3 lists; `packages/core/src/opencode.ts` is a gate path of `EVAL_APPROVALS_PATHS`. Run `node --test evals/changed.test.ts evals/approvals.test.ts`. Expected: FAIL.
- [ ] Add the paths to `eval.yml`. Run the same command. Expected: PASS.
- [ ] Correct the 2 documents: 3 replays, and the new paths. Commit.

### Task 2: Stop script

**Files:** Create `.github/scripts/stop-agent.sh`. Modify `eval.yml`, `execute.yml`, `packages/core/test/workflows.test.ts`

**Interfaces:** `bash .github/scripts/stop-agent.sh <file name pattern>...` copies the matching regular files of `/home/pr-agent/result` to `result/`.

- [ ] Tests with fake `id`, `sudo`, `ps`, `pgrep` and `sleep` in `PATH`: no user gives exit 0 and no `sudo` call; a process that survives gives exit 1 and no `find` call; the normal case locks the user, kills, and then copies only the named files.
- [ ] Tests of the workflows: the 7 stop steps call the script with their own names. Run `node --test packages/core/test/workflows.test.ts`. Expected: FAIL.
- [ ] Write the script and change the 7 steps. Run the test again. Expected: PASS. Commit.

### Task 3: Git test helpers

**Files:** Create `packages/core/test/git.ts`. Modify the 10 test files that have a copy.

**Interfaces:** `GIT_ENV`; `git(dir: string, ...args: string[]): string` (trimmed output); `write(dir: string, path: string, text: string): void`; `commit(dir: string, message = "c"): string` (adds all, gives the SHA); `tempDir(prefix: string): string` and `removeLater(path: string): void` (removed after the tests of the file).

- [ ] Write the module, and replace the copies. `steward-git.test.ts` keeps its own `git` and `commit`, because they write objects without a working tree.
- [ ] Run `npm run typecheck` and the 10 test files. Expected: PASS with the same number of tests. Commit.

### Task 4: Faster steward-git test

**Files:** Modify `packages/core/test/steward-git.test.ts`

- [ ] `scenario(headRef = "feat")` builds the repos of a branch name once and gives each case its own copy (`cpSync`).
- [ ] Run the file. Expected: 54 tests pass in less than half of the time before. Commit.

### Task 5: Proof

- [ ] Run `npm run typecheck` and `npm test`. Expected: all pass.
- [ ] Push the branch. On a sandbox PR, change the `reviewer` job to `run-agent.yml@<branch>`. Expected: the step "Stop the agent" passes and the review is posted. Close the PR and delete its branch.
