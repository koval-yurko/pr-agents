# Research: project documentation with C4 diagrams

Date: 20 Dec 2026. Status: decided. The user chose Markdown with Mermaid, and draw.io for the C4 views, because the Mermaid C4 layout had too many arrows on top of each other. The delivery is in [Plan: deliver the documentation in small PRs](../plans/2026-12-20-documentation-delivery.md).

## Goal

Put the project documentation in `docs/`, with `docs/index.md` as the entry point and 1 file for each area. A reader must understand how the system works from diagrams first and from text second.

## What exists now

| File | Lines | What it holds | Problem |
| --- | --- | --- | --- |
| `README.md` | 671 | Setup, all 3 agents, policy file reference, configuration, proven mechanics, develop | Too long for a README. It mixes a user guide, a reference and a history of tests. It has 0 diagrams. |
| `docs/system-design.md` | 355 | Context, repositories, identities, run model, event routing, agent designs, data, security, cost | Good content and 7 Mermaid diagrams. It is a design record with "Proposal" marks, not a guide to the current system. |
| `docs/PRD-opencode-pr-agents.md` | 352 | Product requirements | A planning record. Keep it as it is. |
| `docs/epics.md` | 162 | The epics and their order | A planning record. Keep it as it is. |
| `docs/superpowers/specs/` and `plans/` | 7 specs, 17 plans | The design and plan of each phase | History. Keep it, link it from the area pages. |

Facts from the code that the new documents must show:

- 4 packages: `core`, `reviewer`, `steward`, `approvals`. The design names a `feedback` package, but that code lives in `core` (`failed-cases.ts`, `learned-rules.ts`, `nightly.ts`, `scores.ts`).
- 4 jobs in `packages/core/src/jobs/`: `prepare`, `collect`, `agent`, `publish`. The route logic runs inside `prepare`.
- 5 workflows in `.github/workflows/`: `run-agent.yml`, `execute.yml`, `ci.yml`, `eval.yml`, `failed-cases.yml`. The target repo copies `templates/pr-agents.yml`, which has 3 jobs: `reviewer`, `steward`, `approvals`.

## What C4 is

C4 is a method to draw software architecture at 4 zoom levels. Each level answers 1 question for 1 kind of reader. Each box has a name, a type, a technology and 1 sentence about its job. Each arrow has a label.

| Level | Question | Reader |
| --- | --- | --- |
| 1. System context | Who uses the system, and which outside systems does it talk to? | Everybody |
| 2. Container | Which programs and data stores run, and how do they talk? | Developers, operators |
| 3. Component | Which parts are inside 1 container? | Developers of that container |
| 4. Code | Which classes and functions are inside 1 component? | Usually skipped: the code is the source of truth |

C4 also has 3 supporting views:

- **Dynamic view.** The numbered steps of 1 flow through the boxes, for example "a PR is opened and the Reviewer posts findings".
- **Deployment view.** Where each container runs, for example GitHub Actions runners, Supabase cloud, the model provider.
- **System landscape.** All systems of an organisation. This project has 1 system, so this view is not needed.

C4 does not cover state machines, data models or decision tables. For these, use a Mermaid state diagram, an ER diagram or a table next to the C4 views.

## C4 mapped to this system

### Level 1: System context

```mermaid
C4Context
  title System context: PR agents
  Person(dev, "Developer", "Opens PRs, writes comments and @pr-agents commands")
  Person(admin, "Repo admin", "Installs the thin workflow and writes policy files")
  System(pra, "PR agents", "Reviewer, Steward and Approvals for pull requests")
  System_Ext(gh, "GitHub", "Repos, events, Actions, checks, Apps")
  System_Ext(llm, "Model provider", "ocp.kovalchuk.win/v1, chat completions")
  System_Ext(sb, "Supabase", "Outcome store and budget totals")
  System_Ext(lf, "Langfuse", "Traces, review queue, datasets")
  Rel(dev, gh, "PRs, comments, reviews")
  Rel(admin, gh, "Workflow, config, policy")
  Rel(gh, pra, "Events")
  Rel(pra, gh, "Comments, checks, reviews, pushes")
  Rel(pra, llm, "Prompts")
  Rel(pra, sb, "Runs, findings, outcomes")
  Rel(pra, lf, "Traces")
```

### Level 2: Container

A C4 container is a thing that runs or stores data on its own. Here each job of the run is a container, because each job runs on its own runner with its own token. This view shows the trust boundary, which is the most important idea of the design.

```mermaid
C4Container
  title Containers: one agent run
  System_Ext(gh, "GitHub", "Events and API")
  Container_Boundary(run, "GitHub Actions run") {
    Container(thin, "Thin workflow", "templates/pr-agents.yml", "Copied to each target repo, calls run-agent.yml")
    Container(prep, "prepare", "Node 24 job, trusted", "Route, skip checks, budget, reads config from the default branch")
    Container(coll, "collect", "Node 24 job, trusted", "Reads PR state inside the concurrency group, writes context/")
    Container(agent, "agent", "OpenCode job, untrusted", "No GitHub token, capped model key, writes result/")
    Container(pub, "publish", "Node 24 job, trusted", "Validates result/, writes to GitHub, Supabase, Langfuse")
  }
  ContainerDb(sb, "Supabase", "Postgres", "runs, findings, steward_*, approvals_decisions")
  System_Ext(llm, "Model provider", "LLM")
  Rel(gh, thin, "Event")
  Rel(thin, prep, "workflow_call")
  Rel(prep, coll, "Go")
  Rel(coll, agent, "context/ artifact")
  Rel(agent, llm, "Prompts")
  Rel(agent, pub, "result/ artifact")
  Rel(pub, gh, "Write token")
  Rel(pub, sb, "Service key")
```

### Level 3: Component

1 component view for each package. Example for `core`:

```mermaid
C4Component
  title Components: packages/core
  Container_Boundary(core, "packages/core") {
    Component(route, "Router", "route.ts, commands.ts", "Event to agent and command, permission check")
    Component(cfg, "Config", "config.ts", "Reads .pr-agents/config.yml")
    Component(art, "Artifacts", "artifacts.ts", "Schema of context/ and result/")
    Component(val, "Publish validator", "publish-validate.ts", "Checks result/ before any write")
    Component(state, "State marker", "state.ts, checks.ts", "Hidden JSON in check run output")
    Component(store, "Store", "store.ts", "Supabase client, budget")
    Component(fb, "Feedback", "failed-cases.ts, learned-rules.ts, nightly.ts", "Judge, failed cases, learned rules")
  }
  ContainerDb(sb, "Supabase", "Postgres")
  System_Ext(gh, "GitHub", "API")
  Rel(route, cfg, "Uses")
  Rel(val, art, "Uses")
  Rel(state, gh, "Reads and writes check runs")
  Rel(store, sb, "SQL")
  Rel(fb, store, "Uses")
```

### Dynamic view

Example: a PR is opened and the Reviewer posts findings. A Mermaid sequence diagram is easier to read than `C4Dynamic` for long flows, so the plan uses sequence diagrams for dynamic views.

```mermaid
sequenceDiagram
  autonumber
  actor Dev as Developer
  participant GH as GitHub
  participant P as prepare
  participant C as collect
  participant A as agent (untrusted)
  participant LLM as Model provider
  participant Pub as publish
  participant SB as Supabase
  Dev->>GH: Open PR
  GH->>P: pull_request opened
  P->>P: Route, skip checks, budget
  P->>C: Go
  C->>GH: Read PR, diff, rules, earlier findings
  C->>A: context/
  A->>LLM: Find, verify, rank
  A->>Pub: result/
  Pub->>Pub: Validate schema, paths, allow-list
  Pub->>GH: Review comments, check PR Agents Review
  Pub->>SB: runs, findings
```

### Deployment view

```mermaid
C4Deployment
  title Deployment
  Deployment_Node(gha, "GitHub Actions", "ubuntu-latest runners") {
    Container(trusted, "Trusted jobs", "prepare, collect, publish", "Hold App keys and the Supabase key")
    Container(untrusted, "Untrusted job", "agent", "permissions: {}, capped model key")
  }
  Deployment_Node(sbc, "Supabase cloud") {
    ContainerDb(db, "Postgres", "Outcome store")
  }
  Deployment_Node(prov, "Model provider") {
    Container(api, "Chat API", "ocp.kovalchuk.win/v1")
  }
  Rel(trusted, db, "Service key")
  Rel(untrusted, api, "Capped key")
```

## Diagrams that help beyond C4

| Diagram | Type | Shows |
| --- | --- | --- |
| Event routing | Flowchart or table | Which GitHub event starts which agent |
| Trust boundary | Flowchart with 2 colours | What each job can read and write |
| Reviewer pipeline | Flowchart | Find, verify, rank, missed bugs, re-check |
| Finding lifecycle | State diagram | Open, replied, resolved, judged |
| Steward watch lifecycle | State diagram | Watching, stopped, limits hit, done |
| Steward fix loop | Flowchart | Plan, session, answer, push, reply |
| Approvals evaluation | Flowchart | Policy, conditions, people, classifiers, conclusion |
| Approvals policy merge | Flowchart | Account policy, repo policy, nested policies |
| Feedback loop | Flowchart | Close, judge, failed cases, eval set, learned rules |
| Outcome store | ER diagram | All Supabase tables and links |
| Commands | Table | Each `@pr-agents` command, who may use it, what it does |

## Proposed structure of `docs/`

```
docs/
  index.md                 # what the system is, the context diagram, a map of all pages
  getting-started.md       # set up a target repo (from README)
  architecture/
    overview.md            # C4 context, container, deployment
    run-model.md           # jobs, artifacts, trust boundary, concurrency
    event-routing.md       # events, commands, dynamic views
    data.md                # per-PR state, Supabase ER diagram, traces
    security.md            # identities, secrets, threat checks
  agents/
    reviewer.md            # component view, pipeline, score gate, rules, local mode
    steward.md             # component view, fix loop, lifecycle, toggles, local mode
    approvals.md           # component view, evaluation, policy file, classifiers
    feedback-and-evals.md  # judge, failed cases, eval runs, learned rules
  reference/
    configuration.md       # every config key and default
    policy-file.md         # .pr-agents/approvals.yml reference
    commands.md            # @pr-agents commands
  operations.md            # Supabase, secrets, sandbox tests, cost
  development.md           # repo layout, tests, typecheck, evals
  glossary.md              # finding, watch, seat, classifier, learned rule
  history/                 # PRD, epics, system-design, superpowers specs and plans (moved, or linked in place)
```

After the move, `README.md` becomes a short page: 1 paragraph, the context diagram, and links to `docs/index.md` and `docs/getting-started.md`.

## Tool options for the diagrams

| Tool | Renders on GitHub without a build | C4 support | Single model for all views | Extra tooling |
| --- | --- | --- | --- | --- |
| Mermaid in Markdown | Yes | `C4Context`, `C4Container`, `C4Component`, `C4Dynamic`, `C4Deployment`; the layout is a simple grid | No, each diagram repeats the boxes | None |
| Mermaid flowcharts styled as C4 | Yes | Manual: colours and labels copy the C4 look; better layout than the C4 syntax | No | None |
| LikeC4 | No, it exports | Full, with zoom between levels and dynamic views | Yes | `likec4` CLI; `likec4 build` makes a static site, `likec4 codegen mermaid` makes Mermaid, `likec4 export png` makes images |
| Structurizr DSL | No, it exports | Full, the reference tool of the C4 author | Yes | Java or Docker for Structurizr Lite or CLI |
| draw.io (`.drawio.svg`) | Yes, as an image | Shape library | No | Manual edits in draw.io |
| PlantUML with C4-PlantUML | No | Full | No | A renderer in CI |

Note: GitHub renders Mermaid with its own Mermaid version. The C4 syntax works there, but its layout is weaker than a flowchart. Check each C4 diagram on GitHub after the first push.

## Options for the final approval

All options use the same page structure from [Proposed structure of `docs/`](#proposed-structure-of-docs). They differ in the diagram tool and in the place where a reader reads the documents.

### Markdown and Mermaid only (recommended)

- **What.** All pages in `docs/` as Markdown. All diagrams as Mermaid blocks inside the pages: C4 syntax for context and container, flowcharts for components, sequence diagrams for dynamic views, state and ER diagrams for the rest.
- **Gains.** No new tool and no build step. GitHub, IDEs and the model read the same text. A change to the code and its diagram goes in 1 PR. The repo already uses Mermaid.
- **Costs.** Each diagram repeats the box names, so a rename needs edits in several pages. The C4 syntax has a simple layout.
- **Risk.** Diagrams drift from the code. A short check list in `docs/index.md` lowers this risk.
- **Size.** About 17 pages and 25 to 30 diagrams.

### LikeC4 model plus Markdown pages

- **What.** 1 LikeC4 model in `docs/architecture/model/*.c4` holds every box and arrow once. CI runs `likec4 codegen mermaid` or `likec4 export png`, and the Markdown pages embed the result. Optional: `likec4 build` publishes an interactive site on GitHub Pages, where a reader clicks a box to zoom in.
- **Gains.** The most visual result: real C4 zoom from context to component. A rename happens in 1 place. The model validates broken references.
- **Costs.** A new dev dependency and a CI step. Contributors learn a small DSL. State, ER and sequence diagrams stay in Mermaid, so the docs use 2 tools.
- **Risk.** Generated files and hand-written pages can disagree when CI does not run.

### Documentation site with Mermaid

- **What.** The option "Markdown and Mermaid only" plus a static site generator (for example VitePress or MkDocs Material) that publishes `docs/` on GitHub Pages, with a side menu, search and Mermaid support.
- **Gains.** Search, navigation and a better reading view than GitHub. Pages stay plain Markdown, so the site can be removed later.
- **Costs.** A site config, a build workflow and a GitHub Pages setup. More files to keep in sync with the menu.
- **Risk.** Low. The content is the same as in "Markdown and Mermaid only".

### Structurizr DSL with exported images

- **What.** 1 Structurizr workspace file holds the C4 model. A CI step or a local Docker command exports PNG or SVG files to `docs/images/`, and the pages embed them.
- **Gains.** The canonical C4 tool. Strict model rules.
- **Costs.** Java or Docker in the tool chain. Images in Git, and a diff of an image is not readable in a review.
- **Risk.** Image files go out of date when nobody runs the export.

### Recommendation

Choose "Markdown and Mermaid only" now. It gives all the diagrams with no new tool, and it keeps each diagram next to its text. The option "Documentation site with Mermaid" can come later without a rewrite, because it uses the same pages. Choose "LikeC4 model plus Markdown pages" only if interactive zoom between C4 levels is the main goal.

## Decisions to take with the option

1. **README.** Make it short and move its content to `docs/`, or keep it as it is and link it.
2. **History files.** Move the PRD, epics, `system-design.md` and the `superpowers` folder to `docs/history/`, or leave them in place and link them from `docs/index.md`. A move breaks links in older PRs.
3. **Scope of the first delivery.** All pages in 1 PR, or architecture pages first and agent pages in a second PR.
