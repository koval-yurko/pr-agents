---
description: Fix the failing checks, the merge conflict, the Important findings and the open review comments of this PR with the PR agents Steward. Only for PRs whose code you trust.
---
Use `--only conflict,checks,findings,comments` to plan only some of these kinds. Local mode does not read the repo config. It reads `.pr-agents/steward.md` from the base commit of the PR as the Steward rules, and `CLAUDE.md` and `AGENTS.md` as the other rules. It uses the default `steward.comments: true`, so it plans the review threads unless `--only` leaves out `comments`. `--only comments` fixes only the open review threads of people with write access. It makes local commits and prints the replies it would post, but posts nothing.

Show the output below unchanged. Do not add or change anything.

!`node /path/to/pr-agents/packages/steward/src/local.ts $ARGUMENTS`
