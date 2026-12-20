# Plan: deliver the documentation in small PRs

Date: 20 Dec 2026. Research: [Research: project documentation with C4 diagrams](../specs/2026-12-20-documentation-research.md).

## Decisions

- **Tools.** Markdown pages. draw.io for the C4 views (system context, container, component, deployment). Mermaid for flows, sequences, state diagrams and the ER diagram.
- **README.** It becomes short: 1 paragraph, the system context diagram, links to `docs/`.
- **Planning files.** The PRD, `epics.md`, `system-design.md` and `docs/superpowers/` stay where they are. `docs/index.md` links to them.
- **Delivery.** 1 PR for each area. Each PR has 1 to 4 diagrams, so you can review each diagram on its own.

## Diagram rules

These rules come from 8 test diagrams (see [Test of the rules](#test-of-the-rules)). Each PR follows them, and the reviewer checks them.

1. Save each draw.io diagram as `docs/<area>/diagrams/<name>.drawio.svg`. The SVG holds the draw.io source, so draw.io (desktop app or the VS Code extension "Draw.io Integration") opens and edits the same file. GitHub shows it as an image.
2. Export with `drawio -x -f svg -e -b 20 --theme light --embed-svg-fonts false -o <name>.drawio.svg <name>.drawio`. The light theme keeps a white background in GitHub dark mode. Without embedded fonts, a file is about 25 to 50 KB instead of 500 KB. The limit is 60 KB.
3. Use plain-text labels, not HTML labels. HTML labels add PNG copies of each label to the SVG.
4. Each arrow is a straight line, or it has at most 2 bends. No arrow crosses another arrow or a box. Each straight part of an arrow is at least 20 px long, so the arrow head has room. Place the boxes in rows and columns so that the arrows can be straight. An arrow may cross a dashed boundary line. Connect each end of an arrow to a fixed connection point of its box (the small blue cross in draw.io), so that the path is known.
5. Each arrow has a short label: what moves, and with which token or key when it matters. A horizontal arrow is long enough for its label: at least 6 px for each character plus 20 px. A label that does not fit covers the box borders.
6. Each box shows its name, its type in brackets, and 1 sentence about its job. In a C4 view the type is the C4 type (`[Container: ...]`). In another view it is the kind of thing (`[Policy file: ...]`, `[Data: ...]`, `[GitHub event]`).
7. Use the C4 colours: person `#08427B`, our system `#1168BD`, our container `#438DD5`, our component `#85BBF0` with black text, external system `#8C8C8C`. The untrusted `agent` job is red (`#C0504D`) with a dashed border. A database is a cylinder.
8. Each diagram has a legend with every colour and shape it uses, also the dashed boundary (for example "Deployment node" or "Package"). Put the legend items in a container with the label `Legend`, so that the checker does not count them as boxes. A diagram has at most 12 boxes. Split a larger diagram in 2.
9. When many boxes link to many boxes, the arrows must cross. Then use a hub box that all arrows go through, or write the links as text in the boxes, or use a table. Example: [the event routing diagram](../../architecture/diagrams/event-routing.drawio.svg) sends all events through `route`, and each agent box lists the events that wake it.
10. A rule or a fact without an arrow goes into a plain-text note next to its box, not into a box. Example: [the policy files diagram](../../agents/diagrams/approvals-policy-files.drawio.svg).
11. Mermaid diagrams use the same names as the draw.io boxes.

**The checker.** `node scripts/check-diagrams.ts` checks every `docs/**/*.drawio.svg` against the rules about the export, the labels, the arrows, the boxes, the colours and the legend. CI runs it on each PR and fails on a broken rule. To check 1 file, add its path: `node scripts/check-diagrams.ts docs/agents/diagrams/feedback-loop.drawio.svg`. The checker cannot see text that overflows a box, and it cannot judge the rules about many-to-many links, notes and Mermaid names. So the reviewer still looks at each image.

### Test of the rules

The test drew 8 diagrams with a small generator that also checks the rules. It counts the boxes, and checks the type in brackets, the label on each arrow, straight parts and bends, arrows that cross arrows or boxes, the label width on horizontal arrows and the SVG size. It takes the colours from a fixed list and builds the legend from the colours that the diagram uses. Then a person looked at each image.

| Diagram | File | Boxes | Arrows | Size |
| --- | --- | --- | --- | --- |
| System context | `docs/architecture/diagrams/system-context.drawio.svg` | 7 | 8 | 31 KB |
| Containers of 1 agent run | `docs/architecture/diagrams/containers.drawio.svg` | 9 | 13 | 46 KB |
| Deployment | `docs/architecture/diagrams/deployment.drawio.svg` | 7 | 7 | 39 KB |
| Events to agents | `docs/architecture/diagrams/event-routing.drawio.svg` | 10 | 9 | 37 KB |
| Secrets and jobs | `docs/architecture/diagrams/secrets-and-jobs.drawio.svg` | 7 | 8 | 30 KB |
| Reviewer components | `docs/agents/diagrams/reviewer-components.drawio.svg` | 11 | 10 | 44 KB |
| Approvals: which policy file decides | `docs/agents/diagrams/approvals-policy-files.drawio.svg` | 4 | 3 | 24 KB |
| Feedback loop | `docs/agents/diagrams/feedback-loop.drawio.svg` | 10 | 10 | 41 KB |

What the test changed in the rules:
- The first rules had no limit for label width. 11 labels were wider than their gap, and 2 of them covered the box borders in the images. The rule about arrow labels now gives the limit.
- The first legend left out the dashed boundaries. The rule about the legend now asks for them.
- The first plan had a draw.io diagram with arrows from 6 event groups to 3 agents. That needs 13 arrows that cross. The rule about many-to-many links now gives the way out.
- Policy files and data are not C4 elements. The rule about box types now names their type.

## How to review a PR

- The PR description has 1 section for each diagram: the image, what the diagram shows, and 3 to 5 questions for the reviewer (for example "Is an arrow missing?", "Is a label wrong?").
- Leave feedback on a diagram as a review comment on the Markdown line with `![...](diagrams/...)`. A comment on the `.drawio.svg` file itself is hard to place, because GitHub shows that file as 1 long line.
- Leave feedback on text as a normal review comment on its line.
- I fix the feedback in the same PR. A change to the diagram rules goes into the "Diagram rules" section of this plan, so the next PRs follow it.

## Waves

The PRs come in a base PR and 3 waves. The PRs in a wave are open at the same time, but each PR gets its own review.

| Step | PRs | Starts when |
|---|---|---|
| Base PR | Docs entry point and system context | now |
| Wave 1 | Architecture overview; Run model and trust boundary; Event routing and commands; Data and state; Security | the base PR is merged |
| Wave 2 | Reviewer; Steward; Approvals; Feedback and evals | the reviewer says "start wave 2" |
| Wave 3 | Reference pages; Guides; Short README | the reviewer says "start wave 3" |

Rules for a wave:

- **Own branch and worktree.** Each PR has its own agent, branch and git worktree, from `master`.
- **Own files only.** A PR changes only its page and its diagram files. No PR in a wave changes `docs/index.md` or this plan. The base PR adds the links to all pages in `docs/index.md`.
- **Draft until checked.** An agent opens its PR as a draft. It marks the PR ready for review after `node scripts/check-diagrams.ts` passes and it looked at each image.
- **Label for each wave.** Each PR has the label `docs-wave-1`, `docs-wave-2` or `docs-wave-3`. Find the PRs of a wave with `gh pr list --label docs-wave-1`.
- **Only the reviewer merges.** An agent never approves or merges a PR. Merge the PRs of a wave in any order.
- **Fix in the same PR.** Submit a review with "Request changes". The agent of that PR fixes each comment, pushes, and replies to the comment. Then use "Changes since your last review" on GitHub to see only the fix.
- **Rule change during a wave.** If a review changes a diagram rule, I add it to the "Diagram rules" section in a separate small PR and fix the other open PRs of the wave.

## The PRs

Each PR lists its files and its diagrams. "draw.io" and "Mermaid" name the tool.

### 1. Docs entry point and system context

- **Files.** `docs/index.md`, `docs/architecture/diagrams/system-context.drawio.svg`, the diagram checker `scripts/check-diagrams.ts` with its tests and CI step, the research and this plan.
- **Diagrams.** System context (draw.io), done as a prototype.
- **Text.** What the system is, the 3 agents in 1 sentence each, a map of all planned pages (the pages that do not exist yet are marked "coming"), links to the planning files.

### 2. Architecture overview

- **Files.** `docs/architecture/overview.md`, 2 diagrams.
- **Diagrams.** Containers of 1 agent run (draw.io), done as a prototype. Deployment: GitHub Actions runners, Supabase cloud, the model provider, Langfuse (draw.io).
- **Text.** The repositories and packages, the target repo files.

### 3. Run model and trust boundary

- **Files.** `docs/architecture/run-model.md`.
- **Diagrams.** Trust boundary: what each job can read and write (draw.io). The artifacts `context/` and `result/` and who writes them (draw.io). Concurrency group: 2 events on 1 PR, one waits for the other (Mermaid sequence).
- **Text.** The rules that make the split safe, the artifact files.

### 4. Event routing and commands

- **Files.** `docs/architecture/event-routing.md`, `docs/reference/commands.md`.
- **Diagrams.** GitHub events to agents through `route` (draw.io, done as a test). A PR is opened: all 3 agents start (Mermaid sequence). How `route` parses a command: exact words, synonyms, suggestion (Mermaid flowchart).
- **Text.** The routing table, the nightly judge and the retry, the commands table.

### 5. Data and state

- **Files.** `docs/architecture/data.md`.
- **Diagrams.** Supabase tables and their links (Mermaid ER diagram). Where each agent keeps its per-PR state (draw.io).
- **Text.** The hidden check run marker and its size limit, the budget totals, traces.

### 6. Security

- **Files.** `docs/architecture/security.md`.
- **Diagrams.** The 3 GitHub Apps, the secrets and the jobs that can read each secret (draw.io).
- **Text.** The threats and the check for each one.

### 7. Reviewer

- **Files.** `docs/agents/reviewer.md`.
- **Diagrams.** Components of `packages/reviewer` (draw.io). The review pipeline: scope, find, verify, rank, missed bugs (Mermaid flowchart). The life of a finding: open, replied, resolved, judged (Mermaid state). The score gate (Mermaid flowchart).
- **Text.** From the README sections "The Reviewer", "Score gate", "The failed-case loop", "Rules and levels" and "Local mode".

### 8. Steward

- **Files.** `docs/agents/steward.md`.
- **Diagrams.** Components of `packages/steward` and the Steward parts of `packages/core` (draw.io). The fix loop: plan, session, answer, push, reply (Mermaid flowchart). The watch lifecycle: watching, stopped, limits hit (Mermaid state). A merge conflict after a push to the base branch (Mermaid sequence).
- **Text.** From the README sections "The Steward" and "Local mode of the Steward", and the Steward parts of `system-design.md`.

### 9. Approvals

- **Files.** `docs/agents/approvals.md`.
- **Diagrams.** Components of `packages/approvals` (draw.io). The evaluation: policy, conditions, people, classifiers, conclusion (Mermaid flowchart). How the account policy, the repo policy and nested policies merge (draw.io). Approvals waits for the Reviewer check (Mermaid sequence).
- **Text.** From the README sections "Approvals", "The check and the comment", "Rollout" and "Bot PRs and Dependabot".

### 10. Feedback and evals

- **Files.** `docs/agents/feedback-and-evals.md`.
- **Diagrams.** The feedback loop: PR closed, judge, failed cases, eval set, learned rules (draw.io). The nightly judge (Mermaid sequence).
- **Text.** The eval runs, the score gate data, the learned-rule PRs.

### 11. Reference pages

- **Files.** `docs/reference/configuration.md`, `docs/reference/policy-file.md`.
- **Diagrams.** None. Tables and YAML examples only.
- **Text.** From the README sections "Configuration", "The policy file", "Conditions and people", "Custom classifiers" and "Findings and `findings.resolution`".

### 12. Guides

- **Files.** `docs/getting-started.md`, `docs/operations.md`, `docs/development.md`, `docs/glossary.md`.
- **Diagrams.** Set up a target repo: the steps in order (Mermaid flowchart).
- **Text.** From the README sections "Set up a target repo", "Supabase", "Proven mechanics" and "Develop".

### 13. Short README

- **Files.** `README.md`, `docs/index.md` (remove the "coming" marks).
- **Diagrams.** The system context diagram from the first PR, embedded again.
- **Text.** 1 paragraph and links. Check that no README section is lost: each old section has a new page.

## Check for each PR

- Every diagram follows the [Diagram rules](#diagram-rules): `node scripts/check-diagrams.ts` passes, and each image looks right.
- Every link works: `grep` the new pages for `](` and open each target.
- No short ID labels (project rule in `CLAUDE.md`).
- Each fact matches the code. Where `system-design.md` and the code disagree, the code wins, and the PR description names the difference.
