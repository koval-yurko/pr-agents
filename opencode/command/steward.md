---
description: Fix the failing checks, the merge conflict, the Important findings and the open review comments of this PR with the PR agents Steward. Only for PRs whose code you trust.
---
Use `--only conflict,checks,findings,comments` to plan only some of these kinds. Without `--only`, review threads are planned only when `steward.comments` is on. `--only comments` plans them even when it is off, and fixes only the open review threads of people with write access. It makes local commits and prints the replies it would post, but posts nothing.

Show the output below unchanged. Do not add or change anything.

!`node /path/to/pr-agents/packages/steward/src/local.ts $ARGUMENTS`
