# swe-factory

`swe-factory` (called `ship` until its rename), a [Claude Code](https://claude.com/claude-code) plugin whose skills orchestrate other installed skills to take an idea to production: grill it (or a Claude Design design) into a spec, slice it, build it, review it, ship it. "Ship" still names its pipeline: the `ship` label and status, the `ship.yml` workflow, the Ship dashboard.

The repo holds the plugin and the apps that go alongside it, in separate folders, so the plugin installs on its own:

- `plugin/`: the plugin (skills, agents, references, hooks and its `plugin.json`).
- `apps/`: apps alongside the plugin (`apps/README.md`).
- `.claude-plugin/marketplace.json`: this repo is also its own marketplace, `grimfeld`, listing the plugin from `./plugin`.

Commands are namespaced by the plugin: `/swe-factory:pr-review`. So are its agents (`plugin/agents/`), each with only the tools its job needs: `swe-factory:pr-lens-<lens>` (one per review lens), `swe-factory:pr-lens-reviewer` (pr-review's reviewers and verifier), `swe-factory:implementer` (a build's tickets, test-first, on local ticket branches) and `swe-factory:fixer` (review fixes and red checks; sonnet for ordinary findings, the parent's model for property and diagnosis fixes).

## Skills

### `/swe-factory:pr-review`

Reviews a PR or branch with up to eight parallel reviewers, each in its own lane:

| Lens | Covers | Adapted from |
|---|---|---|
| `standards-and-spec` | Repo coding standards, a code-smell baseline, fidelity to the originating spec | `code-review` |
| `quality` | Correctness, tests, architecture, change size, dead code, dependency choice | `code-review-and-quality` |
| `security` | Threat model, injection, access control, SSRF, secrets, supply chain, privacy, LLM features | `security-and-hardening` |
| `performance` | Backend, data, query and algorithmic cost | `performance-optimization` |
| `simplification` | Readability and behaviour-preserving simplifications | `code-simplification` |
| `principles` | A personal set of engineering principles, plus `crapper` / `dryer` metrics | `ub-mode` |
| `web-quality` | Core Web Vitals, accessibility, SEO, best practices, agentic browsing, against a live preview when one is found | `web-quality-audit` |
| `design-fidelity` | For specs built from a design: the app against the design's reference in every look, theme and viewport, with contrast and token values checked mechanically | written here |

The flow:

1. **Drift check**: each lens records the hash of the skill it was adapted from. If that skill has changed since, the run pauses and offers to re-sync the lens.
2. **Prepare**: resolves the diff (in a temporary worktree for PRs that aren't checked out), the spec, CI status and any previous report.
3. **Route**: skips lenses with nothing to review, first by file type (no front-end files: no web audit; docs-only: standards and spec only, plus security when a ship skill under `plugin/skills/` changes; a GitHub Actions workflow or workflow template gets quality and security with an Actions checklist), then by size (under 200 changed code lines: only the standards, quality and security lenses, plus the web audit and design fidelity when they apply), then by reading the hunks of smaller diffs (no data or loop changes: no performance review).
4. **Find a preview URL** for the web audit: GitHub deployments, the Vercel bot comment, the Vercel MCP, then a local dev server already running. Never starts or deploys anything.
5. **Review** in parallel, one lightweight agent per lens, `swe-factory:pr-lens-<lens>` (four tools: Read, Grep, Glob, Bash). Each lens agent's system prompt holds its brief and the finding format, so the orchestrator doesn't write them into every prompt; the prompt carries only the review's paths, and the spec is saved once to a file each lens reads. A reviewer fetches no issue or PR, and reads the saved diff once, in ranges of at most 400 lines. The lens agents are generated from `plugin/skills/pr-review/lenses/*.md`, `references/finding-format.md` and the routing table by `plugin/skills/pr-review/scripts/lens-agents.mjs`, and each one's description carries a hash of what it was built from: when the session's copy of an agent is missing or has another hash (an older install, or a build running ship from a clone of `main`), that lens runs on the generic `swe-factory:pr-lens-reviewer` with its brief and the format in the prompt, as before, and the summary names it. The orchestrator reads nothing while the lenses run, and verification reads only the lines a finding cites. Reviewers write probe files only under `/tmp`; the orchestrator compares `git status` before and after the review, removes anything a reviewer left in the repo (keeping a copy in a private folder under `/tmp`) and lists it as a lens failure. Every reviewer is report-only and returns findings in one shared format. In a session without the Agent tool (a subagent), it reviews nothing and says "not run: no Agent tool in this session": the context that wrote the code doesn't review it.
6. **Dedupe** across lenses. A finding several lenses agree on ranks higher.
7. **Verify** every blocker and major against the code; false positives are dropped.
8. **Report**: findings are rewritten in plain language and kept in `.scratch/pr-review/<id>.json`; a script renders them into a readable report (`<id>.md`) that opens with the verdict and groups smaller findings by theme, plus a private Artifact page with the same content. Re-runs mark findings fixed, still open or new, and never resurface rejected ones. With `fix-round`, only the lenses that raised open approved findings, plus `quality`, re-check those findings and the fix diff, and a finding is marked fixed only when a lens confirms it.
9. **Approve** blockers and majors one by one, minors and nits as a batch.
10. **Spec and tickets** for the approved findings, in `.scratch/pr-review-<id>/`, ready for `/implement-spec`.

```
/pr-review 123                 # a GitHub PR
/pr-review                     # current branch vs. its merge-base with main
/pr-review base=develop        # current branch vs. another base
/pr-review 123 paths=src/api   # narrow the review
/pr-review 123 fix-round       # after fixes: re-check the approved findings and the fix diff only
```

#### Requirements

- [`gh`](https://cli.github.com/), authenticated, for PRs, CI status and deployment lookup.
- [`uv`](https://docs.astral.sh/uv/) to run the drift check.
- Optional: the Vercel MCP server (preview discovery and protected-preview access), Chrome DevTools MCP or `npx lighthouse` (live web audit), `crapper` and `dryer` (principles metrics).
- The source skills installed under `~/.claude/skills/` for the drift check: `code-review` from [mattpocock/skills](https://github.com/mattpocock/skills); `code-review-and-quality`, `security-and-hardening`, `performance-optimization` and `code-simplification` from [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills); `web-quality-audit` from [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills). `design-fidelity` has no upstream; it needs Playwright in the project (`scripts/design-capture.mjs` resolves it from there). `ub-mode` is a local skill; drop or rewrite `lenses/principles.md` if you don't have it.
- From [mattpocock/skills](https://github.com/mattpocock/skills): `grilling` and `domain-modeling` (spec-me), `to-tickets` (slice), `implement-spec` (pr-review's fix tickets, and the build), `retro` (retro-issues, which reads it). They're user-invoked only, so the ship skills run them by reading their `SKILL.md` (see `plugin/references/running-skills.md`); install them alongside. `diagnosing-bugs` and `tdd` (fix-me), from the same repository, are called with the Skill tool; fix-me fetches them as that file says when they're missing. Also `prototype` (prototype-me), which is model-invocable, so it is called with the Skill tool, and read from a clone only when it isn't installed.
- For the live web audit and the lens sources' extra references, the upstream skills under `~/.claude/skills/`; without them the lenses still run on their own briefs.

### `/swe-factory:spec-me`

Grills you about one idea, using `grilling` and, where the project keeps a glossary or ADRs, `domain-modeling`. It stops once the idea is **buildable**:

- testable acceptance criteria
- checks only a person can run, under Before ship / After merge
- what's out of scope
- what it touches
- data and migrations
- UI states, and whether a person must try it by hand: **Manual testing: needed (reason)** or **not needed**, recommended "needed" for a new screen or interaction
- implementation decisions
- test seams
- docs to update
- a size guess
- no open questions

Before asking for your yes, it runs a **pre-build sweep**. When the spec changes existing code, a subagent reads that code for files the change forces outside Touches, existing data a new rule doesn't cover, other places that reach the same behaviour, and text from other people the change reads or publishes. Then a pre-mortem lists the few choices a builder would most likely make itself, and it asks you only the crucial ones (`plugin/references/crucial-decisions.md`, plus your project's `Crucial decisions also:` areas) and those where a rule the spec settles meets a case it doesn't cover, so a build rarely has to stop on one. Your answers go in Implementation decisions. `design-me` and `retro-issues` run the same sweep before their yes.

The spec is a GitHub issue that's saved after every round:

- `spec:ready` once every item is answered
- `spec:draft` if you stop first, with its open questions listed, so `/swe-factory:spec-me #<n>` resumes it later

ADRs and glossary entries settled during the session go into the issue's Decision records, not a PR of their own, unnumbered: the build numbers them with the repo's own tool, or past the base and every open spec PR, and commits them in the spec's PR, so each spec ends in one PR.

### `/swe-factory:prototype-me`

Shows what a spec's UI could look like before it's built: `/swe-factory:prototype-me #<n>` on a `spec:draft` or `spec:ready` spec, or `/swe-factory:prototype-me <idea>`, which first opens a `spec:draft` issue holding its Problem and Solution. Add a count for more than the default 3 variants, up to 5. A spec at `spec:building` or later is refused.

It runs mattpocock's `prototype` (its UI branch) to draft structurally different variants, styled like the project after a subagent reads its tokens, CSS and the page the feature lives on, and publishes them as one private claude.ai Artifact, with a screenshot of each in chat. The page has a switcher bar at the bottom: ←/→ (the arrows or the keys) cycle the variants and update `?variant=`, so a reload or a shared link keeps the variant; **All** (`?variant=all`) shows every variant side by side, stacked on a phone; **Phone** frames the variant at 375px. It needs the Artifact tool and stops without it.

You pick in chat: name a variant, or a remix ("B's header with C's list"), which joins the same Artifact as a new variant for another round. Naming the winner writes a `## Prototype` entry into the spec (the question, the Artifact, every variant, your reasons verbatim, what was rejected), fills its UI states, and ends by pointing to `/swe-factory:spec-me #<n>` to finish the grilling. The build then reads the Artifact and rebuilds the winner's layout in the project's real components.

It commits nothing and pushes no branch: the variants, the page and the screenshots stay in the scratchpad (or `.scratch/prototype-me/`).

### `/swe-factory:design-me`

Turns a design made in Claude Design into specs, so the build routine builds it.

1. **Mark it done:** when you like a version, open an issue labelled `design:ready` with the artifact link, or run `/swe-factory:design-me <link>`, which opens it for you. To revise a design, relabel its issue `design:ready`.
2. **Intake:** it reads the artifact's files: the page (the reference), `HANDOFF.md`, the stylesheet and the prototype's source, plus the page's feedback notes. If the handoff files are missing, it tells you what to ask Claude Design for. `plugin/skills/design-me/templates/handoff-brief.md` is the brief to paste into Claude Design so every handoff has the same shape.
3. **Compare** with the handoff last built (`docs/design/<module>/`): only new or changed places get specs. Unbuilt specs for a changed place are replaced; a place with an open PR waits for it.
4. **Fidelity:** it writes `fidelity.json`, which says how to open each view of the reference and of the app, and screenshots the reference to check that every view opens from its URL. The brief asks Claude Design for that.
5. **Grill** you only on the handoff's open decisions, its gaps against the brief, and unaddressed feedback. A design with nothing open asks for one yes.
6. **Specs:** a foundation spec (looks, themes, Settings) when no ADR records the mechanism yet, a shell spec, then one per place, each `spec:ready` with a Design section pinning the handoff commit. The handoff is pushed on a `design/<module>-<version>` branch, and the first PR built from it commits it.

### `/swe-factory:fix-me`

Fixes a bug you found while testing, without a full spec: for a bug, "correct" is usually already known.

```
/swe-factory:fix-me the save button does nothing on phone   # fix it now, in this session
/swe-factory:fix-me #42                                     # fix an existing issue
/swe-factory:fix-me later                                   # file bugs for the build routine, one per line
```

- **Now (default), one bug:** it opens (or takes) a `bug` issue labelled `spec:building`, runs `diagnosing-bugs` with `tdd` for the regression test, and keeps the issue's symptom, repro, root cause and fix current. Then a draft PR on `fix/<n>-<slug>` (`Closes #n`, the root cause, the test that went red, Decisions), the project's checks, `/swe-factory:pr-review` and at most two fix rounds, as `/swe-factory:build-spec` does. The PR ends ready and the issue `spec:in-review`, waiting for your `ship` label. It never merges.
- **`later`:** files one `bug` + `spec:ready` issue per line, with the symptom, a repro and a best-guess Touches line from a background read of the code. It asks nothing and fixes nothing; the build routine builds them.
- **Too big** (nobody has said what correct looks like, it needs a migration, or it's more than one small PR): the same issue becomes a `spec:draft` spec, still labelled `bug` and now also `bug:specced`, holding the repro and root cause. `/swe-factory:spec-me #n` resumes it; once `spec:ready`, it is sliced and built like any spec.
- **Can't reproduce:** it asks you for what's missing. Still no failing check: it writes what it tried and what it needs to the issue and labels it `spec:stuck`, unless you say "fix it anyway", and then the PR says the fix has no failing test.
- **`unattended`** (the build routine): asks nothing; ends ready, stuck or `spec:draft`, and posts the same `night-shift` comment `build-spec` does. **`base=<branch>`** builds on that branch and opens the PR against it.
- **Cost:** like a build, it ends by writing the session's token cost into the PR's **Build cost** section and the issue's status comment.

### `/swe-factory:slice`

Sizes each `spec:ready` spec against prior PRs in the same areas. The rule is one PR per spec, about ten minutes to review: by default about 500 reviewable lines and three behaviours in one area.

- **Too big:** it proposes splitting into specs that ship on their own, split by behaviour and never by layer. It only splits once you approve.
- **Waiting parts:** a part that depends on another part gets `spec:waiting`, not `spec:ready`, so its build doesn't start before what it needs exists. Once that dependency's PR is ready for review, the part is relabelled `spec:ready` and builds stacked on its branch (its PR targets that branch and `/swe-factory:land` lands it after); once the dependency merges, it builds on the default branch. The dependency's build starts it, `/swe-factory:land` does after a merge, and each shift pass catches one either missed. A part that depends on two unmerged specs waits until one merges. A spec you label `spec:ready` yourself while its dependency isn't built goes to `spec:waiting` the same way, with a comment saying what it waits for, instead of getting stuck.
- **Tickets:** it then calls `to-tickets` for each spec. Tickets become commits on the spec's branch, not PRs.
- **Spec bodies:** it adds its Slicing section between markers without rewriting the rest of the spec, reads the body back after each write, and puts the saved body back if a heading went missing.
- **Unattended** (`/swe-factory:slice #<n> unattended`): it asks nothing. It applies its own keep-or-split decision and publishes `to-tickets`' breakdown as drafted, noting each in a `Sliced: unattended` line of the Slicing section. Builders run it this way on a `spec:ready` spec that has no Slicing section, so the shift builds unsliced specs without you: a spec kept whole is built in the same session; one split into parts is closed out with a `not-started` comment, and the parts, left `spec:ready`, are dispatched on later passes.

### `/swe-factory:shift`

GitHub starts the builds and the landings itself:
1. You grill a spec until it's `spec:ready`.
2. The repository's **build routine** fires within seconds. A cloud session slices the spec, builds it, reviews it, fixes it and leaves a PR.
3. You try the PR and add `ship` (or Approve on the dashboard).
4. The repository's **land routine** fires and lands it, as `/swe-factory:land` does.

Nothing has to run on your Mac for that. A shift **pass** does what GitHub can't trigger: it recovers builds that died or stuck for a mechanical reason, copies your dashboard answers into stuck specs, keeps testable copies of PRs flagged for manual testing, and writes the dashboard's snapshot.

```
/swe-factory:shift add acme/app       # manage this repository
/swe-factory:shift setup acme/app     # create its build and land routines (GitHub-triggered)
/swe-factory:shift remove acme/app    # stop managing it
/swe-factory:shift list               # the managed repositories, flagged
/swe-factory:shift                    # one pass: recover, answers, copies, snapshot
/loop /swe-factory:shift              # a pass now, then about every 30 minutes
/swe-factory:shift status             # what's building, what waits for you, recent recoveries
/swe-factory:shift try acme/app#42    # start the prepared copy of PR #42 (on your Mac)
```

- **The routines.** `setup` creates two routines per repository in `shipping.md`'s Cloud environment, with no connectors: `ship-build-<repo>`, fired by GitHub when an issue carrying `spec:ready` gets a label, and `ship-land-<repo>`, fired when a PR carrying `ship` gets a label. Each routine's own prompt only fetches its instructions from this repository's `main` (`plugin/skills/shift/templates/build-trigger.md` and `land-trigger.md`), so a change to them reaches every routine once it merges. Routines set up before the rename fetch them from the old path, `skills/shift/templates/`, where byte-identical copies stay (a test checks them) until every managed repo has run `setup` again; then delete that folder and its test, `scripts/legacy-templates.test.mjs`. The session learns which issue or PR fired it from the trigger context, and goes on only if the label just added was `spec:ready` (or `ship`) and the issue isn't already building. The build session posts its own `dispatched` comment, so supervision sees it, and runs the plugin from `main`'s tip: the installed copy (`swe-factory`, or `ship` before you moved) when it matches, else a fresh clone.
- **Pausing a repository.** Disable its build routine on claude.ai.
- **The build cap.** Each `spec:ready` label starts one build session, but a repository builds at most `shipping.md`'s **Build cap** specs at once (3 when the line is missing; `none` for no limit). A session first posts its `dispatched` comment, its place in line, then counts the builds that claimed a place before it: open `spec:building` specs, and `spec:ready` specs whose dispatch hasn't ended. At the cap, it relabels its spec `spec:queued` with a `not-started` comment and ends. GitHub numbers comments in the order it makes them, so of two sessions starting together the later one always sees the earlier one's claim: they can't both take the last place. A resume isn't held back. Each build that ends (ready, stuck, an environment failure, or a spec that turned out to wait) promotes the next queued spec back to `spec:ready`, `priority:high` first, then the oldest, which starts its build; so does `fix-me`. Each shift pass promotes one a build missed, when the repository builds fewer specs than its cap. The rules are in `plugin/skills/build-spec/scripts/queue.mjs`, with tests.
- **A pass** asks you nothing: give its session the permissions it needs (Bash for `node` on the plugin's scripts and `gh api`, file edits in `~/.ship/shift/tmp`, the Artifact database tool), or run it in auto mode. It uses your own `gh` login, and reads each repository's `shipping.md` with GraphQL (`shift.mjs shipping`), since some `gh` shims refuse the contents endpoint inside Claude sessions.
- **Repos.** `add` refuses a repository whose default branch has no `docs/agents/shipping.md` (run `/swe-factory:setup-ship` there first). `list` prints one line per repository, flagging one your `gh` login can't reach.
- **Try a PR on your Mac.** For a ready PR whose spec says **Manual testing: needed** and that has no preview, each pass keeps a testable copy on your Mac (`~/.ship/copies/worktrees/<owner>-<repo>/try-pr-<n>`): a worktree of the PR's branch, with the Build environment's Setup and the build steps of `shipping.md`'s Run a branch command already run in it. It prepares one copy per repository at a time, refreshes it when the branch moves, and removes it when the PR merges or closes, turns back to a draft, or loses its flag. `/swe-factory:shift try <owner/repo>#<pr>` starts the app from the copy in seconds, or says why there is none. **Prepared copies aren't sandboxed:** that Setup and build are the PR's own code, run as you before anyone reviews it. Their environment holds no GitHub token, SSH agent or Claude login, but they can read and write anything your account can. Every git call runs from the copies' own clone with hooks and fsmonitor off, reads none of your git config, and gets your `gh` login's token only for the fetch. The pass reads the PRs and specs inside `plugin/skills/shift/scripts/copies.mjs`, so no PR or spec text reaches its agent, and a spec's flag counts only when you, a member or a collaborator opened it. Forks get none.
- **Supervision and status.** Each pass classifies every build in flight, in every managed repository, from its comments, labels, PR and `shift.log`: running, stalled (still `spec:ready` 30 minutes after its dispatch, or `spec:building` for 4 hours with no status and no PR update), stopped at the usage limit, crashed, or reported ready, stuck or environment. A pass can't see a cloud session, so a builder proves it is alive itself: while it runs, a background script (`plugin/skills/build-spec/scripts/heartbeat.mjs`, started by `build-spec.mjs start` and restarted by every `build-spec.mjs` command, `token-usage.mjs mark` and each `ci-wait` poll; fix-me starts it too) refreshes a `heartbeat` time in its own `dispatched` comment about every 20 minutes, by editing it, at no model cost. A build whose heartbeat is over an hour old, with no push or status since and no CI running, is crashed, and recovery resumes or rebuilds it. A heartbeat counts only in a dispatched comment GitHub says was posted by the shift's own `gh` login, which the routines post as: another collaborator's comment can't fake a crash, and such a dispatch keeps the 4-hour rule. A build from an older builder, with no heartbeat, shows "session not checked" until it reports, and a crashed one shows only as stalled, after those 4 hours. Classifying changes nothing. `/swe-factory:shift status` prints, per repository, the builds in flight, the specs queued over the build cap, what waits for you (`spec:stuck` specs with their reason, and ready build PRs; a PR carrying `changes-requested` waits for an adjust), the recoveries of the last 24 hours, and when the next pass runs. The rules are in `plugin/skills/shift/scripts/supervise.mjs`, with tests.
- **Recovery.** After classifying, each pass recovers what failed for a mechanical reason, without you, at most **2 recoveries per build** (one dispatch until it is ready or stuck for good; a usage-limit stop doesn't count): a crashed build is resumed on its PR, or rebuilt from `spec:ready` when it has none; one stopped at the usage limit is, after the reset, resumed only if its session's own state showed the stop (a stop read from `shift.log` alone is only reported, since that session may still push), after 3 usage-limit recoveries it is only reported; a stalled one is only reported, and never a second session on its branch while the first may still push; one stuck on a red check after its fix rounds, a review head mismatch or a ticket that couldn't be built is resumed once per cause, with the shift's diagnosis as guidance (build-spec reads the cause from the shift's marker and applies the plugin's own text for it, never a comment's); one waiting on a dependency is put back to `spec:ready` once the dependency is closed or ready for review. One stuck for having no Slicing section (a build from before builders sliced unattended) is put back to `spec:ready` too, where its next builder slices it. A build stuck on a decision, a review finding for a person, the environment or anything the shift can't read is yours: it is never answered. A third failure stays `spec:stuck`, and its PR's Stuck section lists every attempt and its cause. Each recovery posts a `<!-- ship:shift {"recovery":…} -->` comment on the spec, saying what it saw and what it did (only those by someone with write access count), and a line in `shift.log`. The rules are in `plugin/skills/shift/scripts/recover.mjs`, with tests.
- **Landing.** Your `ship` label (or Approve on the dashboard) is the approval, of the PR as it was then: it fires the land routine, which merges main in, resolves conflicts, fixes what the merge broke and merges, as `/swe-factory:land` does. A PR pushed to after the label loses `ship`, with a comment listing the commits. A PR it couldn't merge keeps `ship` and land's comment saying why; adding a label to it again (removing and re-adding `ship`) starts another landing. Two PRs approved at once start two land sessions; a PR the other already merged isn't an error. The shift itself never adds `ship` or merges anything.
- **The Ship dashboard.** A pass with no dashboard in its config looks for your [dashboard](#shipdashboard) by its title, **Ship dashboard**, and stores its link in the config (`dashboard`); with none, it says so: publish one with `/swe-factory:dashboard`. Each pass then writes a `shift/snapshot` document to the dashboard's database, at the end of the pass: when it passed and passes next, the cap in force, your `gh` login's health and the repositories it couldn't reach, the builds in flight (repository, spec, since when, running, stalled or at the usage limit), the recoveries of the last 7 days, the crucial decisions waiting with the question, category and options parsed from each stuck PR's Stuck section (a section it can't read gives the stuck reason, with no options), the prepared copies with their `try` command, and the specs queued over the build cap (`queued`, which the page doesn't show yet). The dashboard's Shift panel and its Decide rows read it. The script reads the stuck PRs' bodies itself, so no PR text reaches the pass, and the pass writes that one document with the Artifact database tool and nothing else there; a failed write is one line in the pass's output and never stops it. A pass whose `gh` login fails still writes it, so the dashboard shows why. The rules are in `plugin/skills/shift/scripts/snapshot.mjs`, with tests.
- **Answers from the dashboard.** An answer you give on the dashboard's Decide row reaches the build through the next pass: after Recover, it lists the `answers/<owner>~<repo>~<spec>` documents in the dashboard's database, and for each spec still `spec:stuck` on a crucial decision it writes one line into the spec's `## Owner decisions` section (`- <question>: <option>`, the question and option as the shift parses them from the PR's Stuck section, never from the answer; or `- Guidance: <your words>`, on one plain line), comments on the spec, resumes the build on its PR (`build-spec … resume`, which reads the answer there; it takes a free build slot like any resume) and deletes the document. An answer it can't use (a key it can't read, a repo it doesn't manage, a spec no longer stuck on a decision, an option that isn't the question's, an answer given before the spec's current question, no free slot) stays in the database and is reported in the pass's output. On a spec the shift gave up on (its latest recovery marker is a give-up, with no build since: the dashboard's tried-twice row), **Retry** resumes the build once more on its PR (or rebuilds it from `spec:ready` without one): a recovery you granted, marked `"by":"owner"`, which takes a free build slot but doesn't count toward the build's 2 recoveries, one retry per answer. **Close** comments on the spec that you closed it from the dashboard, closes its draft PR (keeping the branch, so the work can be picked up again; a ready PR is left open) and closes the spec as not planned. Then it tells every open spec with a Depends on line naming it, wherever the line is (as the build reads it): a `spec:waiting`, `spec:ready` or `spec:queued` one becomes `spec:stuck`, with a status saying "its dependency #n was closed by the owner", so it shows under Decide instead of waiting for good; one already stuck keeps its own stuck reason and gets a comment naming the closed spec; a draft, or one building or in review, is only reported. Last it removes `spec:stuck` from the closed spec, so it reads as neither stuck nor landed. Once the spec is closed the answer is done: a dependent it couldn't tell, or a label it couldn't remove, is reported for you to do by hand. **Give guidance** there goes into Owner decisions like a decision's answer. Retry or Close on a spec the shift hasn't given up on, or given before it gave up, stays and is reported. When the spec's Owner decisions already holds a line the shift didn't write, the answer waits, reported as "Owner decisions has lines the owner hasn't confirmed on the dashboard": the resume would apply that line as yours, so settle the section first. An answer you change after the shift applied it isn't applied below the first: it waits, and is applied only if it's newer than the spec's next stuck status. The shift takes every answer document as yours: only you and the dashboard's editors can write them, so make only people you'd let answer editors. The rules are in `plugin/skills/shift/scripts/answers.mjs`, with tests.
- **Notifications.** Your Mac shows a desktop notification when a crucial decision waits for you (a `spec:stuck` spec whose stuck reason is a crucial question, a `needs-person` finding or a sign-off), once per decision rather than every pass (again only if the spec is stuck anew), and when your `gh` login fails: logged out, or refused by GitHub (expired or revoked), once until it works again. A failing login also stops the pass: nothing is recovered or prepared until a check succeeds, and `/swe-factory:shift status` says so first. The shift's script raises them with macOS's `osascript` (the text passed as its arguments, never inside the script). Each one also has a **phone message**, which the pass sends with Claude Code's `PushNotification` tool: with Remote Control connected to the session running `/loop /swe-factory:shift`, it reaches your phone. The script writes it, one line under 200 characters that leads with what to do ("Decide acme/app#12: a crucial question (scope) waits on the Ship dashboard.", "Run gh auth login: …"), from the repo, the number, the kind of wait (a crucial question, a review finding that needs a person, or a sign-off) and its category only, never issue or PR text; the pass sends it as is, once, as the desktop notification. What was notified is kept in `~/.ship/shift/notified.json`. The rules are in `plugin/skills/shift/scripts/notify.mjs`, with tests.
- **Labels.** `/swe-factory:shift add` creates `priority:high`.
- **Config.** The list, the caps and the hours live on your Mac in `~/.ship/shift/config.json` (`$SHIP_HOME` moves `~/.ship`), readable by you alone, never in a repository: `{"version":1,"repos":[…],"caps":{"day":1,"night":4},"hours":{"dayStart":"08:00","dayEnd":"20:00"},"dashboard":null,"routines":{}}` (`dashboard`: the Ship dashboard's link, which a pass finds and stores; `routines`: each repository's build and land routines, recorded by `setup`). The caps now only hold back the shift's own resumes. The rules are in `plugin/skills/shift/scripts/shift.mjs` (the config: `config.mjs`, the log: `log.mjs`, prepared copies: `copies.mjs`, supervision: `supervise.mjs`, the routines: `routines.mjs`, recovery: `recover.mjs`, notifications: `notify.mjs`, the dashboard's snapshot: `snapshot.mjs`, and its answers: `answers.mjs`, beside it), with tests.

### `/swe-factory:land`

Lands every approved PR, with no more input from you. `ship` is the whole approval: adding it means you have read the PR and its comments, as it was when you added it.

1. Checks `ship.yml` is version 3 or later; otherwise it stops and points at `/swe-factory:setup-ship`.
2. Adds `ship` to the PRs you name. It refuses a draft or closed one, with the reason.
3. Lands every open PR carrying `ship`, parents before the PRs stacked on them. First it checks nothing was pushed to it after its `ship` label, other than its own commits (below). For each, it merges the default branch in (never a rebase or force-push), waits for CI, merges it with the project's merge method, and retargets its children so they land in the same run.
4. When the merge conflicts, it resolves it: it reads what each side did from the commits and diffs behind the conflict (never PR or issue text, which anyone can edit), keeps both, runs the local checks and pushes. It comments with a `## Conflict resolution` section, each file and the choice it made (one line when only bookkeeping files conflicted). `ship` stays on and nobody re-approves.
5. When a check goes red because of its merge or resolution (it passes on the default branch, and either passed before the merge or fails in the PR's side of the merge), it fixes it on the PR's side (its own files and the resolution), never in a file only the default branch changed, pushes and waits again, at most twice. A check that was already red, or isn't shown passing on the default branch, isn't its to fix. Resolving and fixing run the project's local checks on the PR's code, on your machine or session, with your credentials.
6. When it can't land a PR (the two sides of a conflict contradict each other, a resolution that fails the local checks, a red check it can't fix, a merge GitHub refuses), it leaves a comment saying why, keeps `ship`, and lands the rest. For a contradiction it pushes nothing and names the decision to make. The PRs stacked on it wait.
7. After merging a `spec/<n>-…` PR, it closes spec #n and any of its tickets still open, with a comment naming the PR, reading only issue numbers and states.
8. Ends with one line per PR: merged (marked when it resolved a conflict or fixed a check), stopped, refused after approval or skipped, with the reason.

**The label approves a commit.** A PR with commits pushed after its latest `ship` label is refused: land removes `ship`, comments listing those commits (SHA and author, nothing they wrote), and lands the rest; its stacked PRs wait. Review them and add `ship` again. Land finds the head you approved from the branch's push history on GitHub (the repository activity API: which SHA each push left, and when), and the commits since are those in neither that head nor the default branch. Where the push history doesn't reach back to the label, it falls back to the commits' dates and GitHub's force-push events, which can refuse a PR but never approve it: a committer writes the date, so an old-dated commit may have been pushed late. With nothing to refuse, or a comparison GitHub cuts short (more commits than one page holds), land stops the PR and keeps `ship`. It merges only the head it checked, and checks the new head again if the branch moves before its merge is pushed. Its own commits don't count, known by the SHAs its `<!-- land … -->` comments record (a merge of the default branch, a conflict resolution, a CI fix), never by a commit message, which anyone can write. A commit it pushed but couldn't record (its session died in between) counts as yours to review. The dashboard's Approve, which needs a review of the PR's current head, approves exactly that head. Without `gh`, land can't check, so it lands nothing. The rules are in `plugin/skills/land/scripts/approval.mjs`, with tests.

```
/swe-factory:land 512 515 520   # approve these, then land everything carrying `ship`
/swe-factory:land               # land the PRs already labelled `ship`
```

### `/swe-factory:dashboard`

Publishes the ship dashboard: one private page on claude.ai showing every project's specs, designs and PRs, sorted by what they need from you. The page reads GitHub live while it's open, through your own connectors, so there is no token to hand over and nothing to host.

It shows every project set up for ship (a repo with `docs/agents/shipping.md` among your 100 most recently pushed, found on first open and on **Rescan**, plus any you **Add repo** by name), in two columns.

The main column, **Your move**, lists only what needs you, across every project, grouped by what to do. Each row says what to do in one line, gives the repo, the item and how long it has waited, and has one button:

| Group | Holds | Row | Button |
|---|---|---|---|
| **Decide** | `spec:stuck` specs | the shift's question for the spec, when it has one (see below); else the stuck reason from the spec's latest `night-shift` status comment ("Stuck: see the PR" without one); "blocks #a, #b" names the open specs waiting on it (any of their **Depends on** lines names it, wherever it is: the specs Close marks stuck), and those rows come first | **Answer** with the question; else **Open PR** (the spec's PR; **Open spec** when it has none) |
| **Review** | ready PRs with `pr-reviewed`, without `ship` or `changes-requested` | "Review: N decisions, try it, then approve" and the PR's evidence (see **Review rows** below) | **Approve** |
| **Finish a spec** | `spec:draft` specs | "Finish the spec: N open questions", from the spec's "Open questions" section | **Continue**: starts `/swe-factory:spec-me #n` (see below; **Open spec** without Claude Code Remote) |
| **Unblock** | ready PRs from the repo itself with a failing check or a conflict with their base branch | "<check> fails" and its cause ("failure", "timed out"), or "Conflicts with main: merge main into it"; the check first when both | **Open PR** |
| **Turn into specs** | `design:ready` designs | "Turn into specs: <design>", with a link to the design | **Start**: starts `/swe-factory:design-me #n` (see below; **Open design issue** without Claude Code Remote) |

**Review rows** show what you need to judge the PR before approving it. N counts the numbered `D<n>` lines of the PR's Decisions section; an older PR without them takes the count from the latest `night-shift` status comment on the spec its `spec/<n>-` branch builds, and with neither the title leaves the count out. "try it" is there when the PR has a Try it section. The context line gives the review's verdict, "screenshots" or "demo video" when the review's Screens have shots or a GIF or video, and "manual testing needed" when the Try it section says so. A line under it gives `/swe-factory:shift try <owner/repo>#<pr>` when the shift's snapshot lists a prepared copy of the PR, then **Read decisions**, **Try it** and **Full review** (the review's claude.ai report, else its section on the PR) and **Preview**, each only when the PR has it. A PR from a fork shows nothing read from its description.

An item shows in one group at most: a reviewed PR that fails or conflicts is under Unblock, not Review, since approving it wouldn't land it. A PR whose checks couldn't be read is in neither. An empty group is hidden; with none, the column says "Nothing needs you", how many specs are building and, once the shift has reported, when its next pass is due. Rows in a group show what has waited longest first, except that Decide rows blocking other specs come before the rest. While a project is still loading, skeleton rows follow the rows already there. The rail beside it (below it, on a phone) opens with the **Shift** panel, then the **Specs** and **PRs** panels, which show where every spec and PR stands across all projects, then the toolbar and one row per project (a repo that can't be read says so on one line, with **Retry**). Each panel has a coloured bar, one segment per stage as wide as its count, and a row per stage with its count; a stage with items opens to them (repo, number and title, linked to GitHub, with notes), an empty one shows 0 and doesn't open. While a project is still loading, the counts that are still 0 show as skeletons.

| Panel | Stage | Holds |
|---|---|---|
| **Specs** | Designs waiting | `design:ready` designs, in a strip above Draft (only when there are some) |
| | **Draft** · **Stuck** · **Ready** · **Queued** · **Waiting** · **Building** · **In review** | open specs labelled `spec:draft`, `spec:stuck`, `spec:ready`, `spec:queued`, `spec:waiting`, `spec:building`, `spec:in-review`; a spec's note "waits for #n" says "(stuck)" when #n is stuck |
| | **Landed 7 d** | specs closed in the last 7 days, newest first |
| **PRs** | **To review** | ready PRs with `pr-reviewed`, without `ship` or `changes-requested` (as Review) |
| | **Approved** | ready PRs carrying `ship`, waiting for `/swe-factory:land`, each with **Un-approve** |
| | **Being adjusted** | ready PRs labelled `changes-requested` |
| | **Blocked** | ready PRs with a failing check or a conflict with their base, reviewed or not, with the check and its cause or the conflict |

Each spec and PR is in one stage: a spec carrying two stage labels in the earlier of stuck, draft, ready, queued, waiting, building, in review; a PR in the first of Blocked, Approved, Being adjusted, To review. PRs count only from the repo itself, not forks. Builders' draft PRs are no PR stage items: their spec's item counts them ("2 draft PRs", linked when there is one). Building and In review specs name their PR ("→ PR #n"), a spec whose Slicing section depends on a spec still open says "waits for #n". Stages list what has waited longest first. A PR's item and its Review row also give its review's risk count (or "review out of date"), "lands after #n" for a stacked PR, and links to the review's **Full report** and **Preview**.

**Repo pills** in the header (**All repos**, then one per project) filter the whole page but the Shift panel: Your move, both panels, their counts, "Nothing needs you" and the project rows. Your browser remembers the choice; a repo no longer listed shows all of them again. The page refreshes every 5 minutes while it's open, and on **Refresh**.

The **Shift** panel shows what the always-on shift (`/swe-factory:shift`) last reported: when it last passed (red when that is over 30 minutes ago) and when it passes next, the cap in force (day or night), the health of your `gh` login and any repos it can't reach, each running build (spec, title, how long it has run, and whether it is running, stalled or at the usage limit), and "Recovered · 7 days", which opens to each recovery's cause, action and outcome. Each pass, the shift writes a snapshot into the page's own database, and the page reads it on open, on **Refresh** and every 5 minutes; the page's only writes to the database are your answers (below). Only you (and anyone you make an editor) can read or write the database. Without a snapshot the panel says "The shift hasn't reported. Is `/loop /swe-factory:shift` running?"; a snapshot it can't make sense of shows "shift: no data", and the rest of the page is unaffected.

**Answering decisions.** When the shift's snapshot has a question for a stuck spec, its Decide row shows the question (cut at 3 lines, with **more**), its category ("crucial: scope"), up to 4 options with the recommended one marked, and **Other** with a box for your own answer. **Answer** saves your choice (or your words), when, and who you are, as `answers/<owner>~<repo>~<spec>` in the page's database, and the row then reads "Answered, waiting for the shift" with what you answered. The shift's next pass copies the answer into the spec's Owner decisions, resumes the build and deletes the document. An answer writes nothing to GitHub. Answer with nothing chosen says so and saves nothing; a failed save shows its error under the button and keeps your choice. When the shift's recoveries ran out on a stuck spec (two recoveries in the snapshot and no question), its row reads "The shift tried twice: <cause>. Decide: retry, give guidance, or close" and offers **Retry**, **Give guidance** (a box for your words) and **Close**, answered the same way, with **Open PR** beside it; the next pass retries the build or closes the spec as **Answers from the dashboard** (in the shift's section) says. Without a question or tried-twice spec in the snapshot (or without the shift), the row shows the stuck reason and **Open PR** as before. Making someone an editor of the dashboard lets them answer, and so retry, close or guide builds.

Status comments are read only from people with write access to the repo; their reason is shown as plain text.

Links in descriptions and comments are only followed when they are `https://`.

Approving and landing can be done from the page:
- **Approve** on a reviewed PR's Review row (`pr-reviewed`, no `ship`, not a draft, not sent back) adds `ship`: the row leaves Review and the PR moves to Approved in the PRs panel. A failed Approve shows its error under the button. It needs the description's `/swe-factory:pr-review` section to be of the PR's current head: without one, or after a push since, the button is off and says to re-run the review. The label approves that head: `/swe-factory:land` refuses the PR if anything is pushed to it afterwards. Just before writing, the page reads the PR again: if that read fails, or the PR no longer qualifies (it went draft, gained `changes-requested`, lost `pr-reviewed`, or was pushed since), nothing is written. **Un-approve** on a PR carrying `ship`, in the PRs panel, removes it, with the same fresh read; the PR and its button share one state wherever they show.
- **Approve selected**: with two or more Review rows whose Approve is on, each has a checkbox and the Review group has **Approve selected**. It approves the checked PRs one at a time, each with the row's own Approve (the same fresh read, so a PR pushed or unreviewed since is refused, not approved), and shows each outcome under its row's button. Under Approve selected it says how many were approved and gives each failure with its error; the PRs not approved stay checked, so you can try them again. A PR in a project whose Approve is off is listed as a failure, not approved. Once no Review row has a checkbox, the checks and a failed run's errors go. It makes no other change.
- **Land** on a project row asks first, in place ("Land 2 PRs: #4, #7?", the project's Approved PRs, and its Blocked PRs carrying `ship`), then on **Confirm** starts a Claude cloud session on the project's repo running `/swe-factory:land`, which lands every PR carrying `ship`. It starts like the skill buttons below: in the environment chosen for the project (asking the first time), with the title `/swe-factory:land · owner/name`. While it starts, the button says so and can't be pressed twice; then the row links the new session (**Open session**). A failed start shows its error on the row and isn't retried. Land is off while no PR of the project carries `ship`, and hidden without Claude Code Remote.

Each click is one change (Approve selected, one per checked PR), made with your GitHub connector (Approve, Un-approve) or Claude Code Remote (Land), which ask for your approval the first time. The page is given the whole of GitHub's `issue_write` tool, since a page's access can't be narrowed to part of a tool, so in principle it could edit any issue. It only ever calls `issue_write` to update a PR's labels. On Claude Code Remote it likewise holds the whole `create_session` tool, so in principle it could start a session on any repo with any prompt and permission mode, including in an environment on your own machine; it only ever sends the four pinned fields: the row's ship command (`/swe-factory:land` for Land), a title of that command and the repo, the row's or project's repo, and the environment you chose. A test checks the page's source for any other use.

They need the project's `.github/workflows/ship.yml` to be version 3 or later (its first line, `# ship.yml version: 3`), as `/swe-factory:land` does: in older versions the workflow lands a `ship` PR itself, through auto-merge. With an older or missing file, the buttons are off and say to run `/swe-factory:setup-ship` to upgrade. A failed action shows its error under its button and isn't retried; commenting, sending a PR back and anything else that takes judgement stay with `/swe-factory:land`.

Rows that need a ship skill start one in a Claude cloud session on the row's repo, with the command as its first message:

| Row | Button | Command |
|---|---|---|
| Finish a spec (`spec:draft`) | **Continue** | `/swe-factory:spec-me #n` |
| Turn into specs (`design:ready`) | **Start** | `/swe-factory:design-me #n` |

While it starts, the button says so and can't be pressed twice; then the row links to the new session (**Open session**). A failed start shows its error on the row and isn't retried. The first time you start one for a project, the page asks which of your Claude Code environments it runs in (a bottom sheet on a phone), suggesting the one named like the repo, else your first cloud environment. It remembers the choice for that project in this browser, and starts later ones at once; **change** under the button picks again. Without browser storage it remembers the choice only until the page is closed; when the remembered environment is gone, it asks again.

Run it once and pin the page. Running it again (after a plugin update, say) republishes to the same page: it finds it among your artifacts by its title, "Ship dashboard".

It needs, in claude.ai:
- the **GitHub** connector, to read issues, PRs, their checks, the comments on stuck and in-review specs, `docs/agents/shipping.md` and `ship.yml`, and to change a PR's labels when you Approve or Un-approve
- optionally **Claude Code Remote**, to find your projects, to start skill sessions from rows and to start `/swe-factory:land` from Land: without it, add projects by name, and the skill buttons and Land are hidden

The first open asks you to allow both for the page.

### `/swe-factory:build-spec`

What each cloud session runs. Its `SKILL.md` holds what every build needs; the rarer cases (resume, adjust, chains, screenshots, an environment failure, stuck, attended questions, no Agent tool) are in `plugin/skills/build-spec/references/`, each read only when its case occurs. A builder stops only for a **crucial** decision, one a wrong choice would make expensive or impossible to undo after landing (`plugin/references/crucial-decisions.md`): irreversible data changes, security and access, money or the outside world, contradicting the spec (its Out of scope included), or removing something users have today, plus any areas the project lists in `shipping.md`'s Spec labels section with an optional `Crucial decisions also: <area>, <area>` line (added by hand; `/swe-factory:setup-ship` keeps it on upgrades). Every other open choice it decides itself, with the option it recommends, and lists as a numbered decision with its alternatives. The build routine passes `unattended`: nobody is asked anything, and a crucial question marks the spec stuck. Run it yourself, without `unattended`, and it asks you only the crucial questions (with its recommendation first), records your answer under Decisions as "decided by the owner", and carries on.
1. It builds the spec (`implement-spec`, tickets as commits on `spec/<n>-…`, draft PR). The PR opens with one `Closes` line for the spec and one per ticket, so merging it closes them all. Implementers keep their ticket branches local; the builder merges each into the spec branch inline and pushes only that branch. A ticket that blocks others leaves handoff notes for the next implementer. A ticket that changes no executable code is built by the builder itself; a code ticket goes to an implementer with `tdd`. build-spec lists every `implement-spec` step it keeps, replaces or skips: `implement-spec`'s own code review and mark-ready don't run, because build-spec's review and finish steps do that. In a chain, new test cases go in a file of their own, so merging a parent into its child doesn't conflict.
2. It runs the local checks `shipping.md` lists, at the scope it states, with anything that can run past 9 minutes in the background. While CI runs it ends its turn: one background wait (`scripts/build-spec.mjs ci-wait`) wakes it once per push, never a PR subscription that would wake it on every event. A red check's log is fetched and cut by a script (`build-spec.mjs ci-log`): it keeps the whole log in a file and prints only the failing step and at most 60 lines. The builder reads only that excerpt. The fixer gets the excerpt and the saved log's path, and opens the log (with its Read tool, in ranges, never through its shell or from GitHub) only when the excerpt doesn't show the cause.
3. It runs `pr-review <pr> unattended`, which approves the blockers and majors and leaves the rest for you.
4. It fixes them in at most two rounds. Minors and nits are fixed only inside a round, and nothing is pushed after the last round's review.
5. It marks the PR ready only when the head in the review section is the PR's head. If a commit slipped in after the last review, one more review that fixes nothing (not a round) must come back clean on that head; otherwise the spec ends stuck, naming the unreviewed commits.

**The environment check** comes first, in every mode (build, resume, adjust), before it touches a spec: it runs each Check command of `shipping.md`'s Build environment section, and when one fails, runs the Setup commands once and checks again (`scripts/environment-check.mjs`). A pass is named, check by check, in the PR's Environment notes; a project without the section skips it with a note. When a check still fails, an unattended build stops within minutes, before any branch, commit or PR: the spec goes to `spec:stuck` (a resume or an adjust keeps its labels) with an `environment` status comment naming the tool, the command and its last output line. Run it yourself and it shows you the failing command and asks whether to go on without it, install something first, or stop.

**Builder hooks.** The plugin's builder hooks (`plugin/hooks/hooks.json`) act only in a builder session and do nothing anywhere else. A builder session is an unattended build-spec run (the build routine's): it writes its **builder marker** first, in every mode, before the environment check, and a run you start yourself without `unattended` writes none, so your own sessions are never affected. The marker is a file at `/tmp/ship-builder-<uid>/<session id>.json` naming the run's specs (`scripts/builder-marker.mjs`), in a per-user folder made `0700` (a folder that is a symlink or someone else's turns the hooks off for that run, with a note), outside every repository and keyed by the session, so it marks no other session and is never committed. It stays until the session ends; to free a session yourself, delete the file from your own terminal. In a builder session, a `PreToolUse` guard (`scripts/builder-guard.mjs`) denies `gh pr merge` (and a merge through `gh api`, GraphQL or the GitHub MCP tools), a push to the default branch, any force-push (`--force`, `-f`, `+refspec`, `--force-with-lease`), adding the `ship` label, changing git's push configuration (`remote.<name>.push`, `.pushurl` and `.mirror`, `push.*`, `url.<base>.insteadOf` and `.pushInsteadOf`, `include.path` and `includeIf.<condition>.path`, `git remote set-url --push`, `git remote add --mirror`, `GIT_CONFIG_*` variables), and clearing, removing or overwriting the marker, each with a reason starting "ship builder guard:"; a normal push to the PR's branch goes through, and text in a heredoc (a PR body, a commit message) is never read as a command. Every push (and a `git $X` call) is also checked against git's effective configuration: the guard asks git, in the push's directory with its `-c`, `--config-env` and `--git-dir` options and the `HOME`, `XDG_CONFIG_HOME`, `GIT_DIR` and `GIT_CONFIG_*` values the command sets, includes resolved, and denies a push that a configured refspec, `push.default` or the branch's upstream sends to the default branch, a configured `+` refspec, and a mirror remote. That catches push configuration however it was set before the command ran. It fails closed: a push is denied when git can't be asked (an error, a value it can't read such as `HOME=$(…)` or `printf -v HOME`, past 5 s), or when an earlier part of the same command line changes what git reads (writes a git config file, runs `git remote add` or `git branch -u`). Its matching is best-effort: it backs up build-spec's rules, it doesn't replace them. Both guards are best-effort: the real boundary is the default branch's ruleset, with its required `ship` status, on the server. A bypass that sets git's config or environment some new way is a minor finding, not a blocker or major, unless it also gets past the ruleset. It doesn't catch, among others: a command built from variables or another program's output, a script or another language writing the marker folder (`node -e`, `python`, `sed -i`), or writing a git config file in the same command line as a push, a GraphQL label added by an ID fetched in an earlier command, or a `git` or `gh` reached through an alias or a wrapper script. A `Stop` hook (`scripts/builder-stop.mjs`) blocks every attempt to end a turn, with a message starting "ship builder stop:", while any spec of the run has no `night-shift` status comment (ready, stuck, no-feedback or environment) posted since the marker was written by the owner or a collaborator. It reads them with `gh api`, skips specs build-spec handed back, and lets a turn end while the builder has recorded a wait for CI or a long command (`builder-marker.mjs wait`, which expires after at most 180 minutes), after 5 blocks in a row, or when `gh` is missing or fails, so it can never hold a session in a loop. The guard acts in the builder's subagents too. Where the plugin isn't installed (a builder reading the skills from a clone), no hook loads and the rules stay in the prompt; the builder then runs its agents as general-purpose ones with the agent's rules in the brief.

**Owner hooks.** Two more hooks (`plugin/scripts/owner-hooks.mjs`) act in your own sessions, only while a `/swe-factory:` command (or `/ship:`, the old name) is the session's current command (such a prompt starts one, any other slash command ends it), and do nothing in a builder session (one with a builder marker, or started by a GitHub trigger). They keep their state at `/tmp/ship-owner-<uid>/<session id>.json`, in a per-user `0700` folder.
- **Fresh-session suggestion** (`UserPromptSubmit` and `UserPromptExpansion`): when a `/swe-factory:` command starts in a session whose context is already over 150k tokens (`SHIP_FRESH_SESSION_TOKENS` changes it), it shows one line suggesting a fresh session or `/clear`, once per session. It reads the size from the transcript's last usage, never blocks the prompt and adds nothing to Claude's context.
- **RemoteTrigger guard** (`PreToolUse`): while a ship command runs, it denies `RemoteTrigger` `list`, `get`, `list_runs` and `get_run_log`, whose answers (every routine's whole config, a run's log) were up to half of a long owner session's cost. `create`, `create_webhook_trigger`, `update` and `run`, which `/swe-factory:shift setup` uses, always go through, and so does `/schedule list` typed after the command.

**Session check.** In a build or land routine's session (`CCR_TRIGGER_REPO` set), a `SessionStart` hook (`plugin/skills/shift/scripts/session-check.mjs`) prints only which copy of the plugin to use (the installed `swe-factory`, else `ship`, by its path inside the plugins folder, when it is main's commit, else a clone), never a command or any issue text, so the trigger skips that lookup. The triggers accept the block only as the hook's output, never from issue or comment text. It prints nothing in any other session.

Every PR it finishes (ready, or stuck with code on its branch) gets a **Try it** section above Decisions: the preview link when the project's CD made one, the command that runs the branch (from `shipping.md`'s Try it section), its Manual testing flag from the spec (a spec without one reads as "not needed"), with `/swe-factory:shift try <owner/repo>#<pr>` for a PR its own spec flags and that has no preview, and numbered hands-on steps, one per acceptance criterion a person can check by hand, each saying what to do and what you should see. It finds previews and never deploys.

**Screenshots.** For a spec with UI (its UI states aren't "No UI"), once CI is green and before the review, the builder opens the app (the PR's preview, else `shipping.md`'s **Serve** command, started in the background and given 3 minutes to answer), drives the Try it steps with a Playwright script it writes, and takes a 1280×800 screenshot after each step. `scripts/ship-media.mjs` publishes them to the **`ship-media` branch**: an orphan branch of the same repo (made on first use, with no history shared with your code) holding one folder per PR, `pr-<n>/`, with the PNGs and a `screens.json` of their `github.com/<owner>/<repo>/raw/ship-media/…` URLs and captions. Each publish is one `[skip ci]` commit that replaces the PR's folder, so no CI runs and an adjust's new capture replaces the old one; it touches no other branch and not the builder's working tree. The review section's Screens show each shot inline with its step as caption, followed by your own Screens command's output when `shipping.md` names one. **Demo videos:** when a Try it step is an interaction a still can't show (a click flow, a form, a transition) or the spec says "Manual testing: needed", the same run is recorded and `scripts/demo-video.mjs` turns it with `ffmpeg` into `demo.gif` (at most 60 s and 10 MB, 1280 wide, each step's text as a caption) and `demo.mp4`, published in the same folder; the Screens show the GIF after the shots and link the MP4. Without `ffmpeg`, or when the recording fails, one Environment notes line says so and the screenshots publish as usual. The raw URLs render for anyone who can see the repo, a private one included; on a public repo that is anyone, and the build's Environment notes say so. A replaced or cleared folder stays in the branch's history: removing a shot for good means rewriting `ship-media`. If your host deploys every branch (Vercel does, whatever `[skip ci]` says), tell it to ignore `ship-media`. A capture that can't run (no preview and no Serve line, the app not answering, no Playwright, a step it can't drive, a failed publish) adds one Environment notes line saying which, and the PR goes on without shots: it never makes a spec stuck. A Tauri app gets none, with a note. The branch doesn't grow without end: at the start of each build, before its first spec, the builder removes the folders of PRs merged or closed more than 30 days ago in one `[skip ci]` commit (`ship-media.mjs prune`, whose 30-day rule is a tested pure function); folders whose PR it can't read are kept, and a failed cleanup is one Environment notes line that never blocks the build.

A review finding whose fix is a crucial choice, including one that would undo something the spec settles, is never fixed unattended: `pr-review` marks it `needs-person`, it is named under Decisions and the spec ends stuck with that choice. A finding with options that isn't crucial is fixed with the recommended option and listed as a numbered decision, the other options as its alternatives. Every choice the spec left open goes in the PR's Decisions section, numbered `D1`, `D2`, …: the option chosen in bold, why in one line, and 1–3 alternatives lettered `b`–`d`, each with its trade-off (a choice with no real alternative isn't listed; unfixed review findings keep their own unnumbered lines). Facts about how the build ran (where the skills came from, tools missing, pre-existing failures) go in Environment notes below it, so Decisions holds only what a reviewer could disagree with. The PR ends ready, or as a draft marked stuck with the reason. It never merges and never adds `ship`.

Unattended, its last step unsubscribes the session from the PRs it opened or reviewed, so later PR events (CI finishing, a PR marked ready) don't wake a finished builder.

**The mechanical ends are a script.** `scripts/build-spec.mjs start` opens each spec (token mark, builder marker, environment check, ship-media cleanup, reading and relabelling the spec, its base and branch), `open-pr` opens the draft PR with its Closes lines and sections, and `finish` closes it (the head check, Closes lines, Before ship boxes, Try it, the Stuck section, labels, mark ready, promoting waiting specs and the next queued one, the status comment) in one pass, so the builder spends its turns on the parts that need judgement.

**Build cost.** Every build, resume, adjust and fix-me ends with `build-spec.mjs cost`: it counts the session's tokens from its transcript (`scripts/token-usage.mjs`, priced with `scripts/prices.json`) and writes a **Build cost** section into the PR, one line per session (cost, turns, cache rewrites, and the cost of each phase: start, build (implement in an adjust, diagnose in fix-me), check, review, each fix round, finish), one line per subagent type under it, and the running total, and adds the tokens, phases and per-agent costs to the spec's status comment. A spec with no PR yet (one that waits on another, or was split by slicing) keeps the session's cost on its status comment, and the PR opened for it later starts its Build cost with it; each part of a split spec gets an equal share of the session that split it, added to a part's PR already open when that session records its cost, and until then shown as "cost not reported (splitting session's cost not recorded)". A session whose tokens can't be counted says "cost not reported" and why.

**`/swe-factory:build-spec #<pr> adjust`** changes a PR it built from your feedback, instead of rebuilding it. Try the PR, write what to change in its comments or a review, and label it `changes-requested`. The adjust reads the comments, review comments and review bodies posted since the last adjust (or since the PR was marked ready) by people with write access to the repository, and says how many others it ignored (`scripts/select-feedback.mjs`). It changes the code on the PR's own branch, runs `pr-review <pr> fix-round` (at most two rounds), refreshes Try it, removes `changes-requested` and leaves a `build:adjusted` marker comment. Feedback that contradicts the spec wins: it is recorded under Decisions as "changed from the spec by the owner", and the spec issue is edited to match. To pick another option for a numbered decision, comment `D<n>: <letter>` (or `D<n>: <your own choice>`) and add `changes-requested`: the adjust takes it as an instruction, never a question, changes the code to that option and rewrites the decision as "**<new choice>** (chosen by the owner, was <old>)". A `D<n>` that doesn't exist is named in its Decisions line and ignored; on an older PR without numbered decisions, `D<n>:` lines are ordinary feedback. With no feedback since the last adjust, it changes nothing and the label stays on. Feedback that leaves a choice open is decided like any build question: a crucial one is asked when you run it yourself and leaves the PR stuck under `unattended`; any other is decided and listed as a numbered decision.

**`resume`** finishes a stuck build instead of starting it again: `/swe-factory:build-spec #<n> unattended resume`, on a `spec:stuck` spec with an open PR, relabels it `spec:building`, reads your answer from the spec's `## Owner decisions` section, and goes on from the step that stuck on the same branch and PR, keeping its commits, review and Decisions. It runs at most one more fix round, then ends ready or stuck as usual. Without an open PR, or on a spec that isn't `spec:stuck`, it refuses and says why. The build routine passes it when a stuck spec that still has its PR is relabelled `spec:ready`.

In a session without the Agent tool (a subagent), it builds the tickets inline, stops after the checks, and hands the draft PR back: "review pending: run build-spec steps 4–6 from a session with the Agent tool". The caller runs those steps.

`pr-review unattended` never asks: it skips lens syncs, reviews any size, publishes the page only where the Artifact tool exists, and marks a finding with options `needs-person` only when its choice is crucial; any other it approves with its recommended option. `plugin/references/github.md` gives each GitHub call as a REST `gh api` form first, which works in cloud sessions where `gh issue` and `gh pr` (GraphQL) are refused, and the GitHub MCP tool to use where there is no `gh`.

### `/swe-factory:project-me`

Starts a new project in one session, in an empty folder or a fresh repository: `/swe-factory:project-me <idea>`. It does what you'd otherwise get from five skills run by hand (`context-engineering`, `constraint-driven-development`, `setup-pre-commit`, `git-guardrails-claude-code`, `ci-cd-and-automation`), fitted to ship, then runs `/swe-factory:setup-ship`.

It grills you like spec-me, one question at a time with its recommendation first, on what only you can decide: the problem, users and MVP features; the stack; and up front, the decisions builds would otherwise stop on (`plugin/references/crucial-decisions.md`): the data model and migrations, sign-in and access, secrets, paid or outside services, hosting and environments. Everything else takes a default, listed for you to overturn. It keeps its notes in `.scratch/project-me/notes.md`, so a stopped session resumes.

Then it shows every file and GitHub setting, and on one yes writes:

- **Stack:** an ADR, `docs/adr/0001-<slug>.md`, with the alternatives and why each lost, and a scaffold from the stack's official generator.
- **MVP:** `docs/product.md` (problem, users, scope, out of scope, the project-wide decisions), and one `spec:draft` issue per feature holding what was settled and its open questions, for `/swe-factory:spec-me #<n>`.
- **Harness:** `CONSTRAINTS.md` with its check tiers and floor guard; commit hooks for the stack (Husky and lint-staged for JS/TS, `pre-commit` for Python, lefthook otherwise; tests run on pre-push); a guardrail hook in `.claude/settings.json` (Node, sharing its git-command rules with the plugin's builder guard through `plugin/skills/build-spec/scripts/git-rules.mjs`, copied into the project) that blocks force-pushes, pushes to the default branch (except a new repository's first push to its configured remote), setting git's push configuration or a push that git's effective configuration sends to the default branch, `reset --hard`, `clean -f`, `branch -D`, `checkout .`, `restore .` and `commit --no-verify`, but lets builders push their branches (best-effort, like the builder guard: the default branch's ruleset is the real boundary); a security baseline (`.env.example`, secrets and dependency scans, Dependabot).
- **CI/CD:** `ci.yml` with one required job, `check`, on every PR, actions pinned to SHAs; deploys and previews through the host's Git integration.
- **Context:** `CLAUDE.md`, and path rules where the stack has distinct parts.

Every check is run on the scaffold, and made to fail once on a deliberate violation, before the foundation is committed: as the first commit of a new repository, or as a PR you merge in one that has commits. It then reads setup-ship and runs it with this session's answers (merge method, the `check` required check, local checks, Try it, Build environment), so its questions are mostly a yes. Its own steps never create a ruleset, branch protection or auto-merge: setup-ship's steps create the ruleset during the handover, on setup-ship's own yes. It never handles a secret's value, and never marks a spec `spec:ready`.

Each part follows a condensed guide in `plugin/skills/project-me/guides/` that records its upstream skill's hash; a run first checks them with pr-review's drift check and offers to re-sync a guide whose upstream changed.

### `/swe-factory:setup-ship`

Run once per project. It works in an empty folder too: it creates the local repo, the GitHub repo and a first empty commit on your yes, before the setup PR. Afterwards, a person approves a reviewed PR with the **`ship`** label, and `/swe-factory:land` lands it.

- **Required `ship` status:** a commit status, required by the default branch's ruleset, that stays pending until the label is on, so nothing unreviewed merges. It is the only job of `ship.yml`, apart from Dependabot's label: the workflow merges nothing.
- **Landing:** `/swe-factory:land`, an agent that merges every `ship` PR itself, parents before their stacked children. Nothing merges on its own: no auto-merge, no scheduled run.
- **Dependabot:** patch updates and GitHub Actions updates are labelled `ship` and land with the next `/swe-factory:land`.
- **Labels:** `ship`, `pr-reviewed`, `changes-requested`, `bug`, `bug:specced`, `priority:high` (the shift's), and the `spec:*` and `design:*` labels the pipeline uses. A re-run adds any of them that's missing.
- **`docs/agents/shipping.md`:** the rules, written down for people and for the other skills, including the cloud environment the build and land routines run in (it lists your environments and asks). The skills read it, and `docs/agents/issue-tracker.md`, from the fetched default branch, never the working tree; without them they use the defaults in `plugin/references/project-docs.md` (GitHub issues, the `spec:*` labels, the project's own checks).
- **Try it:** `shipping.md` records how a branch is tried: where previews come from (the project's own CD, or "none") and the command that runs a branch, with a `<branch>` placeholder (or "none"). Setup proposes both from what it finds (deployments on PRs, a Vercel or Netlify config, a `dev` or `start` script). `/swe-factory:build-spec` fills each build PR's Try it section from them. Since version 8 it also has a **Serve** line, the command that starts the app locally and the URL it serves (`` `npm run dev` at `http://localhost:5173` ``, or "none"), which setup proposes from the dev script: it is how `/swe-factory:build-spec` opens the app for its screenshots when there is no preview. With no preview deploys, the report says so and suggests turning them on in your CD; setup changes nothing to make them.
- **Build environment:** `shipping.md` says what the project's cloud builds need: a container image if any, the Setup commands that install its toolchains, and the Check commands that prove each one works. Setup proposes them from the repo's files (a `Cargo.toml`, a lockfile, Cypress or Playwright, a Dockerfile or devcontainer) and writes only the lines you accept. For a project with UI (a web UI framework or a Tauri app) it also proposes Playwright, pinned, to capture its screens, and a project with a web UI (not a Tauri-only app) also gets ffmpeg, as a Setup line with no Check (a missing ffmpeg never blocks a build), to record demo videos.
- **Shift:** `shipping.md`'s Shift section names the cloud environment and has a Shift line, `running` by default; `paused` makes `/swe-factory:shift` skip the repository.
- **The project's `.claude/settings.json`:** enables the plugin, and adds a `SessionStart` hook (keeping every other key and hook) that runs `.claude/hooks/ship-cloud-setup.sh`, a setup script setup-ship commits next to it. In a cloud session (`CLAUDE_CODE_REMOTE=true`) the script pulls the Build environment's Image, if any, and runs its Setup commands, printing any that fail; it always exits 0, and elsewhere it does nothing. It reads `shipping.md` itself, so it works without the plugin installed.

Run it again in a project set up by an older version and it offers an upgrade: it re-renders `ship.yml` and `shipping.md` with the values already installed, keeps your own edits to them, and shows the diff first. Upgrading from version 2 also turns auto-merge off and retires the `conflicts` label. Upgrading from version 3 asks only for the cloud environment. Upgrading from version 4 asks only for the two Try it values. Upgrading from version 6 asks only for the Build environment values. Upgrading from version 7 asks only for the Serve line and, for a project with UI, the Playwright lines and the ffmpeg Setup line. Upgrading from version 8 adds the Shift section, reading `running`, and asks nothing else, except the ffmpeg Setup line for a project with a web UI whose Build environment lacks it. Upgrading from version 9 drops the Night builds and Day builds sections and the Mac lines, moves the Cloud environment line under Shift, and asks nothing; delete the `build:mac` and `build:cloud` labels yourself if the repository has them. Upgrading from version 10 pins `ship` approval to the PR's head in the rule text, adds the Build cap line (3) under Shift and the `spec:queued` label, and asks nothing. Upgrading from version 11 renames the plugin: `/ship:` becomes `/swe-factory:` in `ship.yml`, `shipping.md` and your edits, `ship@grimfeld` becomes `swe-factory@grimfeld` and the marketplace `grimfeld/swe-factory` in `.claude/settings.json`, the labels that name a command get new descriptions, and it asks nothing. Run on a current install, setup offers the ffmpeg line, written only if you accept.

After adding a CI job, add it to the "Required on" line of `docs/agents/shipping.md` and merge that, then re-run `/swe-factory:setup-ship`: it shows the checks it would add or remove from the ruleset (`+ check`, `- check`, or "required checks in sync") and writes them on your yes, keeping `ship` and every other rule.

GitHub settings are shown first and applied only after you approve them. You create the `SHIP_TOKEN` Dependabot secret yourself, in a separate terminal (`gh secret set SHIP_TOKEN --app dependabot --repo <owner>/<repo>`; with `!` in the session it saves an empty value), or on the repository's Dependabot secrets page; the skill only checks it is listed and never handles tokens. Deploys stay with the project's CD.

`pr-review` writes its review into the PR description: what changes by area, risks, preview, screens, and what to fix before merge. That is the page you read before adding `ship`.

### `/swe-factory:retro-issues`

Runs a retro on a session (mattpocock's `retro`: navigation, automated checks, coding standards, steering files, tool economy, information access) and files what isn't filed yet:

1. **Route** each finding to the repo that owns the file it changes: this one, another (an installed skill's source), or local only (your global `CLAUDE.md`), which is listed but never filed.
2. **Dedupe** against each target repo's open issues and PRs: **new**, **duplicate** (dropped, with a link) or **related** (a comment on that issue instead).
3. **Pick** from one numbered list; merge items with "merge 1+5".
4. **Grill** you, in one `grilling` round, on the decisions the picked findings need. The rest it settles itself.
5. **File** after one yes on their acceptance criteria: specs labelled `retro` + `spec:ready` for the build routine, `spec:draft` for any you stopped grilling before settling. Repos without the ship pipeline get a plain issue labelled `retro`.

```
/swe-factory:retro-issues             # the current session
/swe-factory:retro-issues <session>   # another session on this machine
```

`retro` is user-invoked only, so the skill reads its `SKILL.md` rather than calling it; install it from [mattpocock/skills](https://github.com/mattpocock/skills).

### `/swe-factory:version`

Says which swe-factory is installed: its version (the commit it was installed from, since `plugin.json` sets no `version`), scope and last update, read from Claude Code's plugin registry, or the branch and commit of a working copy loaded with `--plugin-dir`. It then checks `main` and, when it has moved on, gives the update command.

```
swe-factory d3e22cf54201: swe-factory@grimfeld, installed user
Commit: d3e22cf54201d299d19fd5eb72feaf228738f83f
Updated: 2026-11-23T17:56:53.353Z
Up to date with main (d3e22cf54201).
```

Skills copied in by the cloud fallback below aren't a plugin, so their version can't be told.

## Install

```sh
claude plugin marketplace add grimfeld/swe-factory
claude plugin install swe-factory@grimfeld
```

or, inside Claude Code, `/plugin marketplace add grimfeld/swe-factory`, then `/plugin install swe-factory@grimfeld`.

A project can suggest it to everyone who opens it, in its `.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "grimfeld": { "source": { "source": "github", "repo": "grimfeld/swe-factory" } }
  },
  "enabledPlugins": { "swe-factory@grimfeld": true }
}
```

`plugin.json` sets no `version`, so every commit on `main` is a new version and `claude plugin update swe-factory@grimfeld` picks it up.

If you installed the old way, remove the symlinks `~/.claude/skills/pr-review` and `~/.claude/agents/pr-lens-reviewer.md`, or you get the skill twice.

## Moving from ship

The plugin was `ship` and its repository `grimfeld/skills`. Once, after the rename:

1. Re-add the marketplace, so it points at the new repository: `claude plugin marketplace remove grimfeld`, then `claude plugin marketplace add grimfeld/swe-factory`.
2. Uninstall `ship` and install `swe-factory`: `claude plugin uninstall ship@grimfeld`, then `claude plugin install swe-factory@grimfeld`. Do the same for cloud sessions on claude.ai/customize/plugins (Cloud sessions, below).
3. Re-run `/swe-factory:shift setup <owner/repo>` for each managed repo, so its build and land routines fetch their instructions from `grimfeld/swe-factory`'s `plugin/skills/shift/templates/`. Until then the old routines keep working from the copies at `skills/shift/templates/`.
4. Re-run `/swe-factory:setup-ship` in each project. It upgrades `ship.yml` to version 12, rewrites `ship@grimfeld` to `swe-factory@grimfeld` and the marketplace's repository in the project's `.claude/settings.json`, and `/ship:` to `/swe-factory:` in its rendered files.
5. Update the cloud environment's setup script if it clones `grimfeld/skills`: clone `grimfeld/swe-factory`, and read skills from its `plugin/skills/`.
6. Point your local clones at the new name: `git remote set-url origin https://github.com/grimfeld/swe-factory` (or `git@github.com:grimfeld/swe-factory.git`).

GitHub redirects the old name. Only the routines set up before the rename rely on it, until step 3: they fetch `raw.githubusercontent.com/grimfeld/skills/main/skills/shift/templates/…`, which reaches the copies kept at that path. The labels, the `ship` status, the comment markers, the Ship dashboard and `~/.ship` keep their names: nothing to move there.

### Developing

```sh
claude --plugin-dir /path/to/this/repo/plugin   # load the working copy; /reload-plugins after edits
claude plugin validate .                        # the marketplace
claude plugin validate plugin                   # the plugin
```

The two pass with exactly these three warnings between them, all deliberate. A warning not on this list is new: look into it.

| Warning (as `validate` prints it) | From | Why it stays |
|---|---|---|
| `plugins[0] plugin.json → version: No version specified` | `validate .` | The marketplace entry sets no version, so every commit on `main` is a version, which `/swe-factory:version` and `claude plugin update` rely on. |
| `version: No version specified` | `validate plugin` | `plugin.json` sets none, for the same reason. |
| `.claude-plugin/plugin.json icon: No icon (ICON_MISSING)` | `validate plugin` | Deliberate for now: the directory takes an icon only once, so adding one is a separate, considered step. |

The root `CLAUDE.md` no longer sits at the plugin's root, so its old warning is gone.

The `check` workflow (`.github/workflows/check.yml`) runs on every pull request and on pushes to `main`. Run the same commands locally before marking a PR ready; `docs/agents/shipping.md` lists them:

```sh
node --test plugin/skills/*/scripts/*.test.mjs plugin/scripts/*.test.mjs                   # Node tests
find plugin/skills -path '*/scripts/test_*.py' -execdir python3 -m unittest {} +           # Python tests beside skill scripts
printf '%s\0' plugin/skills/*/scripts/*.mjs plugin/scripts/*.mjs | xargs -0 -n1 node --check # script syntax
python3 -m py_compile plugin/skills/*/scripts/*.py
printf '%s\0' plugin/skills/*/scripts/*.sh | xargs -0 -n1 bash -n
actionlint .github/workflows/*.yml                                                         # workflows, with shellcheck
! grep -rn '__[A-Z_]*__' .github/workflows docs/agents                                     # no placeholder left
node --test scripts/*.test.mjs && node scripts/check-paths.mjs                             # every path a skill cites resolves where it runs
claude plugin validate . && claude plugin validate plugin                                  # the marketplace and the plugin
```

After changing a lens, `plugin/skills/pr-review/references/finding-format.md` or pr-review's routing table, regenerate the lens agents with `node plugin/skills/pr-review/scripts/lens-agents.mjs write` and commit them: the Node tests fail while an agent file differs from its sources.

Editing a skill: check the new instructions against its "You must never" list and other skills' contracts, as `docs/agents/editing-skills.md` says.

Shared rules the skills read live in `plugin/references/`. `plugin/references/untrusted-input.md` says how a skill handles PR, issue, commit and CI text before it writes or pushes code (field projections, git-only code, branch-name checks, rule files from the default branch); `land` and `build-spec` read it first, and `pr-review`'s `security` lens checks a diff that changes `plugin/skills/` against it.

### Cloud sessions

Cloud sessions install a project's toolchains from the repo: the `SessionStart` hook `/swe-factory:setup-ship` writes into `.claude/settings.json` runs the committed `.claude/hooks/ship-cloud-setup.sh`, which pulls the Build environment's Image and runs its Setup commands from `docs/agents/shipping.md`. Nothing goes in the cloud environment's setup script. The hook doesn't run in multi-repo sessions; the builder's own environment check covers those.

Cloud sessions don't install the plugins a repository enables in `.claude/settings.json` (adding a marketplace needs the trust prompt, which they never show). Builders get the plugin from your claude.ai account plugins instead: on claude.ai/customize/plugins, add the marketplace `grimfeld/swe-factory` and enable `swe-factory`. A builder that finds no plugin reads the skills from a clone of this repository (`plugin/` in it), and says so in its PR's Environment notes.

## Credits

The lenses in `plugin/skills/pr-review/lenses/`, the guides in `plugin/skills/project-me/guides/` and `plugin/skills/project-me/scripts/block-dangerous-git.mjs` are condensed adaptations of MIT-licensed skills:

- [mattpocock/skills](https://github.com/mattpocock/skills): Copyright (c) 2026 Matt Pocock
- [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills): Copyright (c) 2025 Addy Osmani
- [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills): Copyright (c) 2026 Addy Osmani

Each is distributed under the MIT License; see the linked repositories for the full text.

## License

[MIT](LICENSE)
