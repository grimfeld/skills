# skills

`ship`, a [Claude Code](https://claude.com/claude-code) plugin whose skills orchestrate other installed skills to take an idea to production: grill it (or a Claude Design design) into a spec, slice it, build it, review it, ship it. This repo is also its own marketplace, `grimfeld`.

Commands are namespaced by the plugin: `/ship:pr-review`, and the agent is `ship:pr-lens-reviewer`.

## Skills

### `/ship:pr-review`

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
3. **Route**: skips lenses with nothing to review, first by file type (no front-end files: no web audit; docs-only: standards and spec only, plus security when a ship skill under `skills/` changes; a GitHub Actions workflow or workflow template gets quality and security with an Actions checklist), then by size (under 200 changed code lines: only the standards, quality and security lenses, plus the web audit and design fidelity when they apply), then by reading the hunks of smaller diffs (no data or loop changes: no performance review).
4. **Find a preview URL** for the web audit: GitHub deployments, the Vercel bot comment, the Vercel MCP, then a local dev server already running. Never starts or deploys anything.
5. **Review** in parallel, one lightweight `pr-lens-reviewer` agent per lens. Each prompt carries the lens's brief, the finding format and the whole spec, so a reviewer fetches none of them; it reads the saved diff once, in ranges of at most 400 lines. The orchestrator reads nothing while the lenses run, and verification reads only the lines a finding cites. Reviewers write probe files only under `/tmp`; the orchestrator compares `git status` before and after the review, removes anything a reviewer left in the repo (keeping a copy in a private folder under `/tmp`) and lists it as a lens failure. Every reviewer is report-only and returns findings in one shared format. In a session without the Agent tool (a subagent), it reviews nothing and says "not run: no Agent tool in this session": the context that wrote the code doesn't review it.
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
- From [mattpocock/skills](https://github.com/mattpocock/skills): `grilling` and `domain-modeling` (spec-me), `to-tickets` (slice), `implement-spec` (pr-review's fix tickets, and the night build), `retro` (retro-issues, which reads it). They're user-invoked only, so the ship skills run them by reading their `SKILL.md` (see `references/running-skills.md`); install them alongside. `diagnosing-bugs` and `tdd` (fix-me), from the same repository, are called with the Skill tool; fix-me fetches them as that file says when they're missing. Also `prototype` (prototype-me), which is model-invocable, so it is called with the Skill tool, and read from a clone only when it isn't installed.
- For the live web audit and the lens sources' extra references, the upstream skills under `~/.claude/skills/`; without them the lenses still run on their own briefs.

### `/ship:spec-me`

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

Before asking for your yes, it checks the spec against the crucial categories (`references/crucial-decisions.md`, plus your project's `Crucial decisions also:` areas) and asks you about each one the spec touches without settling, so a build rarely has to stop for a night on one. Your answers go in Implementation decisions.

The spec is a GitHub issue that's saved after every round:

- `spec:ready` once every item is answered
- `spec:draft` if you stop first, with its open questions listed, so `/ship:spec-me #<n>` resumes it later

ADRs and glossary entries settled during the session go into the issue's Decision records, not a PR of their own, unnumbered: the build numbers them with the repo's own tool, or past the base and every open spec PR, and commits them in the spec's PR, so each spec ends in one PR.

### `/ship:prototype-me`

Shows what a spec's UI could look like before it's built: `/ship:prototype-me #<n>` on a `spec:draft` or `spec:ready` spec, or `/ship:prototype-me <idea>`, which first opens a `spec:draft` issue holding its Problem and Solution. Add a count for more than the default 3 variants, up to 5. A spec at `spec:building` or later is refused.

It runs mattpocock's `prototype` (its UI branch) to draft structurally different variants, styled like the project after a subagent reads its tokens, CSS and the page the feature lives on, and publishes them as one private claude.ai Artifact, with a screenshot of each in chat. The page has a switcher bar at the bottom: ←/→ (the arrows or the keys) cycle the variants and update `?variant=`, so a reload or a shared link keeps the variant; **All** (`?variant=all`) shows every variant side by side, stacked on a phone; **Phone** frames the variant at 375px. It needs the Artifact tool and stops without it.

You pick in chat: name a variant, or a remix ("B's header with C's list"), which joins the same Artifact as a new variant for another round. Naming the winner writes a `## Prototype` entry into the spec (the question, the Artifact, every variant, your reasons verbatim, what was rejected), fills its UI states, and ends by pointing to `/ship:spec-me #<n>` to finish the grilling. The night build then reads the Artifact and rebuilds the winner's layout in the project's real components.

It commits nothing and pushes no branch: the variants, the page and the screenshots stay in the scratchpad (or `.scratch/prototype-me/`).

### `/ship:design-me`

Turns a design made in Claude Design into specs, so the night shift builds it.

1. **Mark it done:** when you like a version, open an issue labelled `design:ready` with the artifact link, or run `/ship:design-me <link>`, which opens it for you. To revise a design, relabel its issue `design:ready`.
2. **Intake:** it reads the artifact's files: the page (the reference), `HANDOFF.md`, the stylesheet and the prototype's source, plus the page's feedback notes. If the handoff files are missing, it tells you what to ask Claude Design for. `skills/design-me/templates/handoff-brief.md` is the brief to paste into Claude Design so every handoff has the same shape.
3. **Compare** with the handoff last built (`docs/design/<module>/`): only new or changed places get specs. Unbuilt specs for a changed place are replaced; a place with an open PR waits for it.
4. **Fidelity:** it writes `fidelity.json`, which says how to open each view of the reference and of the app, and screenshots the reference to check that every view opens from its URL. The brief asks Claude Design for that.
5. **Grill** you only on the handoff's open decisions, its gaps against the brief, and unaddressed feedback. A design with nothing open asks for one yes.
6. **Specs:** a foundation spec (looks, themes, Settings) when no ADR records the mechanism yet, a shell spec, then one per place, each `spec:ready` with a Design section pinning the handoff commit. The handoff is pushed on a `design/<module>-<version>` branch, and the first PR built from it commits it.

### `/ship:fix-me`

Fixes a bug you found while testing, without a full spec: for a bug, "correct" is usually already known.

```
/ship:fix-me the save button does nothing on phone   # fix it now, in this session
/ship:fix-me #42                                     # fix an existing issue
/ship:fix-me later                                   # file bugs for tonight, one per line
```

- **Now (default), one bug:** it opens (or takes) a `bug` issue labelled `spec:building`, runs `diagnosing-bugs` with `tdd` for the regression test, and keeps the issue's symptom, repro, root cause and fix current. Then a draft PR on `fix/<n>-<slug>` (`Closes #n`, the root cause, the test that went red, Decisions), the project's checks, `/ship:pr-review` and at most two fix rounds, as `/ship:build-spec` does. The PR ends ready and the issue `spec:in-review`, waiting for your `ship` label. It never merges.
- **`later`:** files one `bug` + `spec:ready` issue per line, with the symptom, a repro and a best-guess Touches line from a background read of the code. It asks nothing and fixes nothing; the night shift builds them.
- **Too big** (nobody has said what correct looks like, it needs a migration, or it's more than one small PR): the same issue becomes a `spec:draft` spec, still labelled `bug` and now also `bug:specced`, holding the repro and root cause. `/ship:spec-me #n` resumes it; once `spec:ready`, it is sliced and built like any spec.
- **Can't reproduce:** it asks you for what's missing. Still no failing check: it writes what it tried and what it needs to the issue and labels it `spec:stuck`, unless you say "fix it anyway", and then the PR says the fix has no failing test.
- **`unattended`** (the night shift): asks nothing; ends ready, stuck or `spec:draft`, and posts the same `night-shift` comment `build-spec` does. **`base=<branch>`** builds on that branch and opens the PR against it.

### `/ship:slice`

Sizes each `spec:ready` spec against prior PRs in the same areas. The rule is one PR per spec, about ten minutes to review: by default about 500 reviewable lines and three behaviours in one area.

- **Too big:** it proposes splitting into specs that ship on their own, split by behaviour and never by layer. It only splits once you approve.
- **Tickets:** it then calls `to-tickets` for each spec. Tickets become commits on the spec's branch, not PRs.
- **Spec bodies:** it adds its Slicing section between markers without rewriting the rest of the spec, reads the body back after each write, and puts the saved body back if a heading went missing.

### `/ship:night-shift`

**Deprecated:** [`/ship:shift`](#shipshift) replaces it. It still runs for a repository the shift doesn't manage. For one the shift manages (in `~/.ship/shift/config.json` on the machine it runs on), the evening refuses and points to `/ship:shift` (`/ship:shift remove <owner/repo>` hands the repository back); the morning still runs, to read the night shift's own builds, and leaves out the shift's.

**Evening, with you.**
1. It runs `/ship:design-me` on every `design:ready` design, then slices tonight's `spec:ready` specs.
2. It compares their Touches, Data and decisions:
   - Independent specs build in parallel.
   - Specs that overlap but don't disagree are chained without asking: built in order in one session, each PR on top of the previous one.
   - Conflicting decisions go to you, in one round.
   - A design's place specs wait until its foundation and shell have merged.
   - Open PRs labelled `changes-requested` become **adjust sessions**: `/ship:build-spec #<pr> adjust unattended` changes the PR on its own branch from your feedback on it. The conflict check treats an adjust like a spec whose Touches are the PR's changed files.
3. Once you approve the plan, it gives each session its prompt on a reused pool of builder routines (`ship-builder-<repo>-N`, since routines can't be deleted through the API) and starts them. The routines run in the cloud environment `docs/agents/shipping.md` names (its "Cloud environment" line); without one, the plan asks you to pick tonight's, never taking the default. The routines carry no plugin fields and no MCP connections: each one is checked with a `get` after it is created and every time it is reused, fixed if it carries any, and not started if it still does. Each builder reads `build-spec` from the installed plugin (or from a clone when there is none; never through the Skill tool, which refuses ship skills) and runs it with `<specs> unattended`, so nothing is asked overnight.
4. About two minutes after starting them, it checks each session is still running before reporting it as building. A session that already ended without reporting its specs is shown with the cause from its log, and offered one restart; specs of a session not restarted stay `spec:ready` with a `not-started` comment.
5. The plan shows a **Load** line comparing tonight with the last recorded night, and warns when a night that size already stopped at the 5-hour limit.
6. **Mac builds.** The plan shows each session's host, `cloud` or `mac`, and why, and you can change a session's host before saying yes. A spec goes to the Mac when `shipping.md`'s Build environment says **Builds** `mac`, when its last build stopped on an environment failure in the cloud, or when one of the section's **Mac only** checks applies to what its Touches names; otherwise to the cloud (`day-shift.mjs host` decides, from `shipping.md`, the spec's status comments, and the evening's judgement of the Mac only checks). A chain goes to the Mac when any spec in it does. An environment failure has an end: a spec whose last build stopped on an environment failure on the Mac (after one in the cloud, or its first when it was sent to the Mac) is never built again. The evening labels it `spec:stuck` with a Stuck comment naming each command that failed, so you know what to install on the Mac; relabel it `spec:ready` once it's there, and it rebuilds on the Mac. The evening hands every Mac session to one detached runner on your Mac (`skills/day-shift/scripts/mac-runner.mjs`) instead of the routines. It builds them in ship's own clone (`~/.ship`, never your checkout), one worktree and one headless `claude -p` per session, **Mac builds at once** at a time, keeps the Mac awake with `caffeinate` until the queue is done, and keeps going after the evening session ends. Each spec gets a dispatch comment with `"host":"mac"` and its build record (id and log path) instead of a routine and session. The evening must run on the Mac for this: run anywhere else, it says so and leaves those specs `spec:ready`. The plugin must be installed on the Mac, and the builds use its `claude`'s default model. **Mac builds aren't sandboxed:** where a cloud builder runs in a throwaway VM, a Mac builder is an unattended `claude -p` with Bash and WebFetch, running as you on your Mac with your GitHub and Claude credentials, so text it reads (an issue, a web page, a dependency) could act on your Mac. The runner narrows what it can reach: `claude` gets only the variables a build needs (path, home, locale, Claude and GitHub credentials, the SSH agent, proxies; `BUILDER_ENV` in `mac-runner.mjs`), not the rest of your environment; `~/.ship` is readable by you alone; a build still running after 5 hours is stopped (`SHIP_MAC_BUILD_HOURS` changes it). The evening posts the dispatch comments before the runner starts, and a runner builds only its own queue: a build left queued by a runner that died is ended unbuilt, and read as crashed in the morning.
7. Bugs (`bug` + `spec:ready`, from `/ship:fix-me later`) are never sliced, except one `fix-me` found too big (`bug:specced`), which is a spec. Bugs that don't overlap tonight's specs share one builder session, each its own PR off the default branch; a bug that overlaps a spec is fixed in that spec's session after it, with its PR stacked on the spec's. Builders run `/ship:fix-me #<n> unattended` for each, and the morning page lists bugs with their PRs and cost like specs.

**`/ship:night-shift morning`** gathers the results into one page:
- PRs ready to review, smallest first, each with its verdict, risks and the decisions to check, and how to try it: the preview link when there is one, the command that runs the branch, and `/ship:shift try <owner/repo>#<pr>` for a PR flagged for manual testing that the shift prepares a copy of on the Mac
- for a PR built from a design, its fidelity grid: reference beside app in every look, theme and viewport, with the views the review flagged shown full size
- designs whose specs have all merged are closed
- stuck specs, and what each needs from you
- environment failures: a builder whose environment check failed stops before building anything and puts the spec back to `spec:ready` with an `environment` status. Each gets its own card with the host (`cloud` when the comment doesn't say), the reason, the last output line and what comes next: a cloud build failure "rebuilds on the Mac next"; a Mac one is stuck, and the next evening labels it `spec:stuck` with what to install (the stuck rule, under Mac builds). The morning itself never marks it stuck or crashed. A resume or an adjust that fails its check keeps its labels, and its card says the next resume or adjust retries. Only comments by an owner, member or collaborator count
- a warning, once, when any builder ran ship from a clone: "ship not installed in builder sessions: add it to your claude.ai plugins". The PRs keep their cards
- crashed Mac builds: a build on the Mac whose process is gone without a status comment (read from the build records on the Mac, `~/.ship/builds`) is marked `spec:stuck` with a stuck comment, like a cloud session that ended without reporting, and its Stuck card quotes its log's last lines (scrubbed of tokens). Run the morning on the Mac to read them
- specs still building, when builders are still running: their own section, no cost yet, never in the `/ship:land` line; run the morning again later and it updates the same page
- builder sessions stopped at the 5-hour limit, with their specs: open the session after the reset and send `Try again` (re-running the routine starts over). Each morning also records the night's size, cost and limit stops in `.scratch/night-shift/nights.jsonl`, for the evening's Load line
- under each decision, how to answer it: tell the morning session `#<pr>: <choice>` (`#<pr> D<n>: <letter or choice>` for a numbered decision), and it comments the answer on the PR and keeps the PR in the `/ship:land` line or sends it back (`changes-requested`) to be adjusted the next night
- to change a PR you've tried: write the feedback on the PR and label it `changes-requested`; the next night adjusts it on its own branch. To rebuild it from scratch, close the PR and relabel its spec `spec:ready`
- what each spec, each session and the whole night would have cost at API prices, counted by each builder from its own transcript (`scripts/token-usage.mjs`, prices in `scripts/prices.json`); builders mark each spec's start, so a chained session's tokens land on the spec being worked on, and a spec nothing was counted toward reads "cost not reported"
- the `/ship:land` command to run once you've reviewed: it approves the PRs you name and lands every PR carrying `ship`

Each collected spec gets a comment linking the morning page, marked `<!-- ship:morning-page -->`, so the page can be found from the spec. A spec whose newest such comment already names that URL gets no new one, so republishing the page to the same URL posts nothing.

**Day builds.** `/ship:day-shift` builds on the same builder pool during the day, so the shifts never overlap: every dispatch comment says which shift wrote it (`"shift":"night"` or `"shift":"day"`; one without the field counts as night). The evening dispatches nothing while a day build is still `spec:building`: it names those specs and asks you to wait for them or stop them, and to stop the day loop. The morning page leaves out day builds, which the day shift has already reported.

### `/ship:day-shift`

**Deprecated:** [`/ship:shift`](#shipshift) replaces it. It still runs for a repository the shift doesn't manage; for one the shift manages, a pass refuses, points to `/ship:shift`, and ends the loop.

The night shift for small things, while you're at your machine: a bug fix or a small adjustment specced in the morning is built within the hour instead of waiting for the evening.

```
/loop /ship:day-shift          # start it: one pass now, then it paces itself
/ship:day-shift #12 #14        # build these now, whatever their size
```

Each pass:
1. Checks the night shift isn't building and tonight's evening run hasn't dispatched; otherwise it dispatches nothing and says why.
2. Reports each day build that became ready: one terminal message (PR link, review verdict, risks, decisions to check, cost at API prices, and `/ship:land #<pr>` to run once you've tried it) and a push notification, "#<pr> ready: <spec title>". Nothing is labelled `ship`: you approve and land as usual. A day build on the Mac whose process is gone without a status comment is a crashed build: labelled `spec:stuck` with a stuck comment, as a crashed cloud build is, and reported with its log's last lines (scrubbed of tokens). A day build that ended in an environment failure (its builder's environment check failed, so nothing was built and the spec is back to `spec:ready`) is reported once with its host, its reason and what comes next ("rebuilds on the Mac next" from the cloud; stuck from the Mac), and dropped from the pass's builds; it doesn't count as a build in flight.
3. Lists the small `spec:ready` specs nobody has dispatched yet, each with its estimate, and asks you yes or no for each; larger ones are listed on one line as left for tonight. A no isn't asked again until tomorrow (kept in `.scratch/day-shift/declined.json`). A yes on a spec not sliced yet runs `/ship:slice` first; parts that come out too big wait for the night.
4. Dispatches the approved specs on the night shift's builder routines, with the same `build-spec … unattended`, overlapping ones chained in one builder, at most `Day shift builders` at once; the rest wait for a free builder.

**Mac builds.** The proposal shows each spec's host and why, chosen as the night shift chooses it (**Builds** `mac`, a last cloud build stopped on an environment failure, or a **Mac only** check in scope), and you can approve a spec on the other host instead. A spec you name takes its host without a question, but one sent to the Mac by anything other than **Builds** `mac` is announced first, with its reason and the unsandboxed warning. Specs approved for the Mac go to the night shift's Mac runner on your Mac, at most **Mac builds at once** of them, counted apart from `Day shift builders`. Only one runner runs per repository: a later pass adds to the running one's queue rather than starting another. The dispatch comment carries `"host":"mac"` and the build record. A Mac build queued but not started yet still counts as building for both shifts, so neither dispatches over it. Run from anywhere but the Mac, the pass says so and keeps the specs queued. As at night, Mac builds aren't sandboxed: they run as you, with your credentials. A night Mac build still queued blocks the day shift until its record is read: a pass on the Mac reads it, and one that crashed (never started) is marked `spec:stuck` and blocks no more; anywhere else, the pass names it and asks you to run `/ship:night-shift morning` on the Mac. The night shift's stuck rule holds here too: a spec whose last build stopped on an environment failure on the Mac is never proposed or dispatched again, named or not; the pass labels it `spec:stuck` with a Stuck comment naming each command that failed.

**Stuck builds** are asked about in the pass that finds them, since you're there to answer. A build stuck on a question gets it as a multiple-choice question: the blocker, the options and a recommendation. One stuck on something else (a red check, review blockers left after two rounds) gets three choices: give guidance and resume, accept the PR as it is (marked ready, with a note under Decisions and its Stuck section removed; offered only once the PR is reviewed, and a red check stays red), or leave it stuck. An answer or guidance is written into the spec's `## Owner decisions` section, and a builder resumes on the same branch and PR (`build-spec … resume`, at most one more fix round), recording it under Decisions as "decided by the owner" (or "owner's guidance"). Lines already in that section are shown to you first, so only answers you stand by are applied. A resumed build that sticks again is asked about again; a question you leave unanswered waits for the next pass.

"Small" and the builder count come from two optional lines in `docs/agents/shipping.md`, `Day shift: ≤200 lines, 1 behaviour` and `Day shift builders: 2` (those are also the defaults). A pass wakes again in about 5 minutes while one of its builds is running, and in about an hour otherwise. Pause it by stopping the loop or closing the session; dispatched builds finish in the cloud (or on the Mac) and are reported on the next pass. It never overlaps the night shift: each refuses to dispatch while the other's builds are `spec:building` (or queued on the Mac), decided from the dispatch comments on GitHub (`"shift":"day"` or `"shift":"night"`), so it holds across machines. The rules (thresholds, small or left for tonight, the exclusion, the declines) are in `skills/day-shift/scripts/day-shift.mjs`, with tests.

### `/ship:shift`

The one shift that will replace night-shift and day-shift: it runs on your Mac and looks after every repository you give it. A `launchd` job runs one headless pass about every 10 minutes; each pass dispatches the `spec:ready` specs that fit, across the repositories on its list. Once a repository is on the list, `/ship:night-shift` (its evening) and `/ship:day-shift` refuse to run there, so two orchestrators never dispatch the same specs (`shift.mjs managed <owner/repo>` is the check).

```
/ship:shift add acme/app       # manage this repository
/ship:shift remove acme/app    # stop managing it
/ship:shift list               # the managed repositories, flagged
/ship:shift status             # what's building, what waits for you, recent recoveries, the next pass (on your Mac)
/ship:shift install            # the token and the launchd job (on your Mac)
/ship:shift uninstall          # remove the job; the token stays
/ship:shift try acme/app#42    # start the prepared copy of PR #42 (on your Mac)
```

- **Install.** Add your repositories first, then run `/ship:shift install` on your Mac. It walks you through creating the shift's token, checks the token reaches each managed repository (naming any it can't), and installs a `launchd` job (`~/Library/LaunchAgents/ship.shift.plist`) that runs a pass at once and then every 10 minutes, its output in `~/.ship/shift/launchd.log`. The job runs `~/.ship/shift/pass.sh`, which reads the token from the Keychain into `GH_TOKEN` and runs `claude -p "/ship:shift" --permission-mode dontAsk` under your `/login` subscription, never with `--bare` (it would skip hooks and the Keychain login). A pass that finds another still running exits at once (`~/.ship/shift/pass.lock` holds the running pass's pid; a dead pass's lock is taken over).
- **The token, and why it's limited.** A fine-grained personal access token for the managed repositories only, with Contents, Issues, Pull requests and Checks set to read and write and nothing else. A pass runs unattended every 10 minutes without asking, so it gets what building needs, never your full `gh` login, which can delete repositories and edit workflows. You store it yourself in your terminal with `security add-generic-password -U -s ship-shift -a github -w`, typing it at the prompt: it never passes through the chat. A fine-grained token reaches one owner's repositories; adding a repository later means adding it to the token's repository access too.
- **Uninstall.** `/ship:shift uninstall` unloads the job and deletes its plist and wrapper; the config, the log and the token stay. To revoke the token, delete it at github.com/settings/personal-access-tokens and run `security delete-generic-password -s ship-shift -a github`.

- **Repos.** `add` refuses a repository whose default branch has no `docs/agents/shipping.md` (run `/ship:setup-ship` there first), saying why; adding one already listed changes nothing. `list` prints one line per repository, flagging one the shift's token can't reach and one whose `shipping.md` says `Shift: paused`; with none, it says to run `/ship:shift add`.
- **Pausing a repository.** `shipping.md` (version 9) has a Shift section whose line reads `- **Shift:** running`. Change it to `paused` on the default branch and the shift skips that repository, while it stays on the list.
- **Dispatch.** Each pass reads every managed repository's `spec:ready` and `spec:building` issues and starts builds until the cap for the time of day is reached, counting the builds in flight (a spec whose latest `night-shift` comment is a dispatch) across every repository. Order: specs labelled `priority:high` first, then round-robin across repositories (starting after the one the last dispatch came from, so a cap of 1 doesn't starve the others), oldest first within a repository (by when the issue was opened). A paused repository dispatches nothing; its builds in flight still count. A `bug` issue labelled `spec:ready` is built by `/ship:fix-me`, one bug per session.
- **Where a spec builds.** As `/ship:day-shift` chooses (the Build environment's `Builds`, a last cloud build that failed on the environment, a Mac only check in scope), unless the spec carries `build:mac` or `build:cloud`: the label wins. A Mac build also waits for a free slot under its repository's `Mac builds at once`. The spec's `dispatched` comment records `"shift":"shift"`, the `host` (`cloud` or `mac`) and the `reason`, with the cloud `session` or the Mac runner's `record`. A cloud build starts with `claude --cloud` from ship's clone of the repository (`~/.ship/clones/`); its session first checks it has the ship plugin and no connectors, and stops `spec:stuck` with a `session check:` reason if not.
- **Try a PR on your Mac.** For a ready PR whose spec says **Manual testing: needed** and that has no preview, each pass keeps a testable copy on your Mac: a worktree of the PR's branch in the copies' own clone of the repository, apart from the Mac runner's (`~/.ship/copies/worktrees/<owner>-<repo>/try-pr-<n>`), with the Build environment's Setup and the build steps of `shipping.md`'s Run a branch command already run in it. **Prepared copies aren't sandboxed:** like a Mac build, that Setup and build are the PR's own code, run as you on your Mac before anyone reviews it. Their environment holds no GitHub token, SSH agent or Claude login, but they can read anything your account can, the Keychain included (where the shift's token is). Every git call on a copy runs from the copies' clone, never inside the copy, with git hooks and fsmonitor off, and without the GitHub token, except the fetch. Before that fetch the preparer checks the clone holds only the config ship writes and no hooks or attributes, and clones it again otherwise; the clone and the fetch read none of your global or system git config and use ship's own credential helper (the shift's token, for github.com only) over https only, so git config a copy's build plants in the clone or in your `~/.gitconfig` never runs with the token. The shift's fetch of a private repo therefore uses the shift's token, not your own git credential helper. That build can still write anything your account can, the Mac runner's clone and your own git config included: separate clones keep ship's own git from running what it plants, they don't confine the build. The pass reads the PRs and their specs inside the shift's script (`skills/shift/scripts/copies.mjs`, with `gh api`), so no PR or spec body reaches its agent, and a spec's flag counts only when the spec was opened by you, a member or a collaborator. It prepares one only in a Mac slot no build needs, at low priority, refreshes it when the branch moves, and removes it when the PR merges or closes, turns back to a draft, or loses its flag. A repo whose PRs it can't read keeps its copies, and so does a PR whose spec it can't read. Unflagged PRs, PRs with a preview, and PRs from forks get none. `/ship:shift try <owner/repo>#<pr>` opens the copy and starts the Run a branch command's last step there (the app), so it starts in seconds; for a PR without a copy, it says so and why (unflagged, previewed, not ready yet, its spec unreadable, not prepared yet, being prepared, or failed, with its log). Each copy's record and output are in `~/.ship/shift/copies/`.
- **Keeping ready PRs up to date.** Each pass looks at the ready build PRs awaiting review (non-draft, from the repository itself, on a `spec/<n>-…` or `fix/<n>-…` branch based on the default branch) and, for one that is behind the default branch or conflicts with it, starts a job on your Mac (`/ship:shift green <owner/repo>#<pr>`, a headless `claude -p` in a worktree of the green jobs' own clone, apart from the Mac runner's, `~/.ship/green/worktrees/<owner>-<repo>/green-pr-<n>`). The job merges the default branch in as `/ship:land` does (a merge commit, conflicts resolved keeping both sides from the commits alone, the local checks run, `references/merge-default-in.md`), then runs a confirming review (`pr-review <pr> unattended`) on the new head, so the review section matches the head you approve. It posts a comment marked `<!-- ship:shift {…} -->` (only such markers from you, a member or a collaborator count) and keeps one line per push in a section just below the review section. When the two sides contradict, or the checks fail after resolving, it pushes nothing, says why in a comment, and tries again only once the branch or the default branch moves. A ready PR that is up to date but has a failed check (the `ship` status and `ship.yml`'s `gate` and `dependabot` jobs aside) gets that check re-run once per head, by the pass itself (`gh api` on the workflow run's `rerun-failed-jobs`, with a marked comment, no job), in case it is flaky (a workflow run already past its first attempt counts as re-run). Still red after that, it gets a fix round in a job: the job reads the failing job's log as data, fixes it on the PR's side only (never skipping, disabling or loosening a test, never editing `.github/`, `shipping.md`, `CLAUDE.md` or `AGENTS.md`), runs the local checks, pushes, and runs the same confirming review, comment and review-section line as a merge. A check that fails on the default branch too, or a fix it can't make, gets a comment and the PR is left as it was. At most 2 fix rounds per PR per UTC day, counted from the shift's marked comments and the jobs it started (a job that dies before commenting isn't started again at the same head: the pass names its log); merging the default branch in comes first, since its push runs every check again. Re-running and reading logs need the token's Actions permission. It never pushes to a PR carrying `ship` (that would land work nobody reviewed) or `changes-requested` (it waits for an adjust), and reads the labels again right before each push. One job runs per repository at a time; none starts before a usage limit's reset. The job has Bash, file edits and subagents (for the review's lenses) but no web access, and runs with the shift's token: GitHub may refuse a push that brings in a change to `.github/workflows/` from a token without the Workflows permission; the job then stops with a comment, as for any refused push. The job runs the PR's local checks with that token; what they write in the green jobs' clone stays out of the next job's start and your Mac builds: ship's own git there runs from the clone with hooks off and without the token except its fetch, and clones it again first if it holds config, hooks or attributes ship didn't write. Each job's record and output are in `~/.ship/shift/green/`.
- **Supervision and status.** Each pass classifies every build in flight, in every managed repository, including those `/ship:night-shift` and `/ship:day-shift` dispatched (read from their `dispatched` comments): running (queued on the Mac runner, or waiting on its PR's checks), stalled (its output hasn't grown for 45 minutes and its PR isn't waiting on CI; in the cloud, still `spec:ready` 30 minutes after its dispatch), stopped at the usage limit, crashed (its session or Mac process ended with no status comment), or reported ready, stuck or environment. A Mac build's output is its log and its session's transcript (`claude -p` writes the log only at the end); a pass can't see a cloud session's state, so a cloud build is read from its comments, labels, its PR and `shift.log`, and shows as running "session not checked" until it reports, or until it has been `spec:building` for 4 hours with no status and no update to its PR: it is then stalled (one nudge, then reported). What remains: a cloud session that crashed shows only after those 4 hours, as stalled rather than crashed, so it is never resumed automatically, and a cloud usage-limit stop shows only from `shift.log`. Classifying changes nothing; recovery (below) acts on it. `/ship:shift status` prints, per repository, the builds in flight (host, since when, state), what waits for you (`spec:stuck` specs with their reason, and ready build PRs awaiting your review; a PR carrying `changes-requested` waits for an adjust, not you), the recoveries of the last 24 hours with their causes (from `shift.log`), and when the next pass runs (from the last pass's start, kept in `~/.ship/shift/last-pass.json`). With no repository it says to run `/ship:shift add`; with the shift's token failing, that first; with the job not installed, to run `install`. The rules are in `skills/shift/scripts/supervise.mjs`, with tests.
- **Recovery.** After classifying, each pass recovers what failed for a mechanical reason, without you, at most **2 recoveries per build** (one dispatch until it is ready or stuck for good; a usage-limit stop doesn't count): a crashed build is resumed on its PR, or rebuilt from `spec:ready` when it has none; one stopped at the usage limit gets `Try again` sent into its cloud session after the reset (`claude -p "Try again" --cloud <session>`), and when that doesn't reach it is resumed only if its session's own state showed the stop (a stop read from `shift.log` alone is only reported, since that session may still push), while a Mac build, whose process has ended on claude's own usage-limit message, is resumed; after 3 usage-limit recoveries it is only reported; a stalled one gets one nudge into its session, then is only reported, and never a second session on its branch while the first may still push; one stuck on a red check after its fix rounds, a review head mismatch or a ticket that couldn't be built is resumed once per cause, with the shift's diagnosis as guidance (build-spec reads the cause from the shift's marker and applies the plugin's own text for it, never a comment's); one waiting on a dependency is put back to `spec:ready` once the dependency is closed or ready for review. A build stuck on a decision, a review finding for a person, the environment or anything the shift can't read is yours: it is never answered. A third failure stays `spec:stuck`, and its PR's Stuck section lists every attempt and its cause. Each recovery posts a `<!-- ship:shift {"recovery":…} -->` comment on the spec, saying what it saw and what it did (only those by someone with write access count), and a line in `shift.log`. The rules are in `skills/shift/scripts/recover.mjs`, with tests.
- **The Ship dashboard.** `/ship:shift install` asks for the home repo, one of the managed repos (the first private one by default, else the first), and stores it in the config (`home`); its "Ship shift" issue is where the snapshot for your [dashboard](#shipdashboard) goes, readable by everyone who can read that repo. A config from before, holding the dashboard's link and no `home`, writes no snapshot until `install` runs again. Each pass then writes its snapshot as one comment on that issue, at the end of the pass: when it passed and passes next, the cap in force, the token's health and the repositories it couldn't reach, the builds in flight (repository, spec, host, since when, running, stalled or at the usage limit), the recoveries of the last 7 days, the crucial decisions waiting with the question, category and options parsed from each stuck PR's Stuck section (a section it can't read gives the stuck reason, with no options), and the prepared copies with their `try` command. The dashboard's Shift panel and its Decide rows read it. The script makes its own `gh api` calls, so no PR, issue or comment text reaches the pass: it finds the open issue marked `<!-- ship:shift-home -->` whose author is the token's login (creating it, titled "Ship shift", on the first pass), and edits that login's one comment starting `<!-- ship:shift-snapshot {json} -->` in place each pass. The JSON has every `--` written `-\u002d`, so no text can close the comment, and over GitHub's comment limit the oldest recoveries are dropped first. When the home repo is public and a managed repo is private (or its visibility can't be read), the pass writes nothing and says `Snapshot not written: <home> is public and the shift manages private repos`, since the snapshot names every managed repo's builds and questions. A failed write is one line in the pass's output and never stops it. A pass whose token fails still writes it, so the dashboard shows why. The rules are in `skills/shift/scripts/snapshot.mjs`, with tests.
- **Answers from the dashboard.** An answer you give on the dashboard's Decide row is a comment on the spec, starting `<!-- ship:answer {json} -->`, and reaches the build through the next pass: after Recover, `shift.mjs answers` reads the comments of each spec still `spec:stuck` on a crucial decision with `gh` and takes your newest answer comment that has no "copied" reply yet. Only comments written by the shift token's own login and never edited count, so the token must be yours: anyone else's answer comment, a collaborator's included, is ignored, and so is one someone edited (anyone with write access can edit your comment, and it still shows you as its author). It writes one line into the spec's `## Owner decisions` section (`- <question>: <option>`, the question and option as the shift parses them from the PR's Stuck section, never from the comment; or `- Guidance: <your words>`, on one plain line), resumes the build on its PR (`build-spec … resume`, which reads the answer there; it takes a free build slot like any resume), and once the resume has started replies on the spec with its own `<!-- ship:answer-copied {"answer":<id>} -->` comment naming your answer comment (`shift.mjs answer-copied`). An answer with that reply is done, so a later pass doesn't apply it again, and your comment is never deleted. One whose resume failed has no reply, so the next pass tries again, without writing its line twice; the shift records each reply it owes in its own state (`~/.ship/shift/copied-pending.json`) when it writes the line, and marks it started when the resume has started, before any other step of the reply, so one whose resume started but whose reply failed gets the reply on the next pass, even if the build has stopped on a new question by then. An edited newest answer comment is not applied and is reported as "the answer comment was edited: answer again on the dashboard". An answer it can't use (a spec without a stuck build and PR, an option that isn't the question's, an answer posted before the spec's current question, no free slot) waits and is reported in the pass's output; **Retry** and **Close** answers are not applied yet. When the spec's Owner decisions already holds a line the shift didn't write, the answer waits, reported as "Owner decisions has lines the owner hasn't confirmed on the dashboard": the resume would apply that line as yours, so settle the section first. An answer you change after the shift applied it waits, and is applied only if it's newer than the spec's next stuck status. The rules are in `skills/shift/scripts/answers.mjs`, with tests.
- **Notifications.** Your Mac shows a desktop notification when a crucial decision waits for you (a `spec:stuck` spec whose stuck reason is a crucial question, a `needs-person` finding or a sign-off), once per decision rather than every pass (again only if the spec is stuck anew), and when the shift's token fails: missing from the Keychain, or refused by GitHub (expired or revoked), once until it works again. A failing token also stops the pass: nothing is dispatched, relaunched, recovered, re-run, merged in, fixed or prepared until a check succeeds, and `/ship:shift status` says so first. The shift's script raises them with macOS's `osascript` (the text passed as its arguments, never inside the script), so the pass needs no extra tool; there is no phone push, since a headless run has no documented route to one. What was notified is kept in `~/.ship/shift/notified.json`. The rules are in `skills/shift/scripts/notify.mjs`, with tests.
- **Labels.** `/ship:shift add` creates `priority:high`, `build:mac` and `build:cloud` in the repository, as `/ship:setup-ship` does.
- **Usage limit.** When starting a cloud build fails on the account's usage limit, the pass logs the stop with its reset time (read from claude's message; an hour later when it gives none) in `~/.ship/shift/shift.log`, and no pass dispatches anything until then.
- **Config.** The list, the caps and the hours live on your Mac in `~/.ship/shift/config.json` (`$SHIP_HOME` moves `~/.ship`), readable by you alone, never in a repository: `{"version":1,"repos":[…],"caps":{"day":1,"night":4},"hours":{"dayStart":"08:00","dayEnd":"20:00"},"home":null}` (`home`: the home repo, which `install` stores; it must be a managed repo). A missing file or key takes those defaults: at most 1 build at once from 08:00 to 20:00, 4 otherwise. Edit the caps and hours by hand; a malformed value takes its default, with a warning. The rules are in `skills/shift/scripts/shift.mjs` (the config: `config.mjs`, the log: `log.mjs`, prepared copies: `copies.mjs`, keeping ready PRs green: `green.mjs`, supervision: `supervise.mjs`, recovery: `recover.mjs`, notifications: `notify.mjs`, the dashboard's snapshot: `snapshot.mjs`, and its answers: `answers.mjs`, beside it), with tests.

### `/ship:land`

Lands every approved PR, with no more input from you. `ship` is the whole approval: adding it means you have read the PR and its comments.

1. Checks `ship.yml` is version 3 or later; otherwise it stops and points at `/ship:setup-ship`.
2. Adds `ship` to the PRs you name. It refuses a draft or closed one, with the reason.
3. Lands every open PR carrying `ship`, parents before the PRs stacked on them. For each, it merges the default branch in (never a rebase or force-push), waits for CI, merges it with the project's merge method, and retargets its children so they land in the same run.
4. When the merge conflicts, it resolves it: it reads what each side did from the commits and diffs behind the conflict (never PR or issue text, which anyone can edit), keeps both, runs the local checks and pushes. It comments with a `## Conflict resolution` section, each file and the choice it made (one line when only bookkeeping files conflicted). `ship` stays on and nobody re-approves.
5. When a check goes red because of its merge or resolution (it passes on the default branch, and either passed before the merge or fails in the PR's side of the merge), it fixes it on the PR's side (its own files and the resolution), never in a file only the default branch changed, pushes and waits again, at most twice. A check that was already red, or isn't shown passing on the default branch, isn't its to fix. Resolving and fixing run the project's local checks on the PR's code, on your machine or session, with your credentials.
6. When it can't land a PR (the two sides of a conflict contradict each other, a resolution that fails the local checks, a red check it can't fix, a merge GitHub refuses), it leaves a comment saying why, keeps `ship`, and lands the rest. For a contradiction it pushes nothing and names the decision to make. The PRs stacked on it wait.
7. After merging a `spec/<n>-…` PR, it closes spec #n and any of its tickets still open, with a comment naming the PR, reading only issue numbers and states.
8. Ends with one line per PR: merged (marked when it resolved a conflict or fixed a check), stopped or skipped, with the reason.

The label approves the PR, not a commit: pushes after it land with it. Remove `ship` before pushing more work to an approved PR.

```
/ship:land 512 515 520   # approve these, then land everything carrying `ship`
/ship:land               # land the PRs already labelled `ship`
```

### `/ship:dashboard`

Publishes the ship dashboard: one private page on claude.ai showing every project's specs, designs and PRs, sorted by what they need from you. The page reads GitHub live while it's open, through your own connectors, so there is no token to hand over and nothing to host.

It shows every project set up for ship (a repo with `docs/agents/shipping.md` among your 100 most recently pushed, found on first open and on **Rescan**, plus any you **Add repo** by name), in two columns.

The main column, **Your move**, lists only what needs you, across every project, grouped by what to do. Each row says what to do in one line, gives the repo, the item and how long it has waited, and has one button:

| Group | Holds | Row | Button |
|---|---|---|---|
| **Decide** | `spec:stuck` specs | the shift's question for the spec, when it has one (see below); else the stuck reason from the spec's latest `night-shift` status comment ("Stuck: see the PR" without one) | **Answer** with the question; else **Open PR** (the spec's PR; **Open spec** when it has none) |
| **Review** | ready PRs with `pr-reviewed`, without `ship` or `changes-requested` | "Review: N decisions, try it, then approve" and the PR's evidence (see **Review rows** below) | **Approve** |
| **Finish a spec** | `spec:draft` specs | "Finish the spec: N open questions", from the spec's "Open questions" section | **Continue**: starts `/ship:spec-me #n` (see below; **Open spec** without Claude Code Remote) |
| **Unblock** | ready PRs from the repo itself with a failing check or a conflict with their base branch | "<check> fails" and its cause ("failure", "timed out"), or "Conflicts with main: merge main into it"; the check first when both | **Open PR** |
| **Turn into specs** | `design:ready` designs | "Turn into specs: <design>", with a link to the design | **Start**: starts `/ship:design-me #n` (see below; **Open design issue** without Claude Code Remote) |

**Review rows** show what you need to judge the PR before approving it. N counts the numbered `D<n>` lines of the PR's Decisions section; an older PR without them takes the count from the latest `night-shift` status comment on the spec its `spec/<n>-` branch builds, and with neither the title leaves the count out. "try it" is there when the PR has a Try it section. The context line gives the review's verdict, "screenshots" or "demo video" when the review's Screens have shots or a GIF or video, and "manual testing needed" when the Try it section says so. A line under it gives `/ship:shift try <owner/repo>#<pr>` when the shift's snapshot lists a prepared Mac copy of the PR, then **Read decisions**, **Try it** and **Full review** (the review's claude.ai report, else its section on the PR) and **Preview**, each only when the PR has it. A PR from a fork shows nothing read from its description.

An item shows in one group at most: a reviewed PR that fails or conflicts is under Unblock, not Review, since approving it wouldn't land it. A PR whose checks couldn't be read is in neither. An empty group is hidden; with none, the column says "Nothing needs you", how many specs are building and, once the shift has reported, when its next pass is due. Rows in a group show what has waited longest first. While a project is still loading, skeleton rows follow the rows already there. The rail beside it (below it, on a phone) opens with the **Shift** panel, then the **Specs** and **PRs** panels, which show where every spec and PR stands across all projects, then the toolbar and one row per project (a repo that can't be read says so on one line, with **Retry**). Each panel has a coloured bar, one segment per stage as wide as its count, and a row per stage with its count; a stage with items opens to them (repo, number and title, linked to GitHub, with notes), an empty one shows 0 and doesn't open. While a project is still loading, the counts that are still 0 show as skeletons.

| Panel | Stage | Holds |
|---|---|---|
| **Specs** | Designs waiting | `design:ready` designs, in a strip above Draft (only when there are some) |
| | **Draft** · **Stuck** · **Ready** · **Building** · **In review** | open specs labelled `spec:draft`, `spec:stuck`, `spec:ready`, `spec:building`, `spec:in-review` |
| | **Landed 7 d** | specs closed in the last 7 days, newest first |
| **PRs** | **To review** | ready PRs with `pr-reviewed`, without `ship` or `changes-requested` (as Review) |
| | **Approved** | ready PRs carrying `ship`, waiting for `/ship:land`, each with **Un-approve** |
| | **Being adjusted** | ready PRs labelled `changes-requested` |
| | **Blocked** | ready PRs with a failing check or a conflict with their base, reviewed or not, with the check and its cause or the conflict |

Each spec and PR is in one stage: a spec carrying two stage labels in the earlier of stuck, draft, ready, building, in review; a PR in the first of Blocked, Approved, Being adjusted, To review. PRs count only from the repo itself, not forks. Builders' draft PRs are no PR stage items: their spec's item counts them ("2 draft PRs", linked when there is one). Building and In review specs name their PR ("→ PR #n"), a spec whose Slicing section depends on a spec still open says "waits for #n", and a spec the shift is building says where (cloud or mac). Stages list what has waited longest first. A PR's item and its Review row also give its review's risk count (or "review out of date"), "lands after #n" for a stacked PR, and links to the review's **Full report** and **Preview**.

**Repo pills** in the header (**All repos**, then one per project) filter the whole page but the Shift panel: Your move, both panels, their counts, "Nothing needs you" and the project rows. Your browser remembers the choice; a repo no longer listed shows all of them again. The page refreshes every 5 minutes while it's open, and on **Refresh**.

The **Shift** panel shows what the always-on shift (`/ship:shift`) last reported: when it last passed (red when that is over 30 minutes ago) and when it passes next, the cap in force (day or night), the health of its GitHub token and any repos it can't reach, each running build (spec, title, whether it runs in the cloud or on the Mac, how long it has run, and whether it is running, stalled or at the usage limit), and "Recovered · 7 days", which opens to each recovery's cause, action and outcome. Each pass, the shift writes its snapshot as a comment on its "Ship shift" issue in the home repo, and the page reads it through your GitHub connector on open, on **Refresh** and every 5 minutes: among the repos it lists, it finds the open issue marked `<!-- ship:shift-home -->` that you wrote, and reads its `<!-- ship:shift-snapshot {json} -->` comment, also only one you wrote, so nobody else's issue or comment can fill the panel. Without a snapshot the panel says "The shift hasn't reported yet. Is `/ship:shift install` done?"; a snapshot it can't make sense of shows "shift: no data", and the rest of the page is unaffected.

**Answering decisions.** When the shift's snapshot has a question for a stuck spec, its Decide row shows the question (cut at 3 lines, with **more**), its category ("crucial: scope"), up to 4 options with the recommended one marked, and **Other** with a box for your own answer. **Answer** posts your choice (or your words) and when as a comment on the spec through your GitHub connector (`add_issue_comment`), starting `<!-- ship:answer {json} -->` and followed by a readable line, and the row then reads "Answered, waiting for the shift" with what you answered. The row shows an answer only from a comment you wrote (your login, from `get_me`) and nobody edited, since the spec got stuck; a collaborator's answer comment isn't shown. The shift's next pass copies the answer into the spec's Owner decisions, resumes the build and replies that it did. The page has no database. Answer with nothing chosen says so and posts nothing; while it posts, the button reads "Answering…"; a failed post shows the connector's error under the button and keeps your choice, unsent. When the shift's recoveries ran out on a stuck spec (two recoveries in the snapshot and no question), its row reads "The shift tried twice: <cause>. Decide: retry, give guidance, or close" and offers **Retry**, **Give guidance** (a box for your words) and **Close**, answered the same way, with **Open PR** beside it. Without a question or tried-twice spec in the snapshot (or without the shift), the row shows the stuck reason and **Open PR** as before.

**Project rows** link the latest **Morning page** from `/ship:night-shift morning`, found in its comments on the project's specs updated in the last 7 days.

Status comments are read only from people with write access to the repo; their reason is shown as plain text.

Links in descriptions and comments are only followed when they are `https://`.

Approving and landing can be done from the page:
- **Approve** on a reviewed PR's Review row (`pr-reviewed`, no `ship`, not a draft, not sent back) adds `ship`: the row leaves Review and the PR moves to Approved in the PRs panel. A failed Approve shows its error under the button. It needs the description's `/ship:pr-review` section to be of the PR's current head: without one, or after a push since, the button is off and says to re-run the review. Just before writing, the page reads the PR again: if that read fails, or the PR no longer qualifies (it went draft, gained `changes-requested`, lost `pr-reviewed`, or was pushed since), nothing is written. **Un-approve** on a PR carrying `ship`, in the PRs panel, removes it, with the same fresh read; the PR and its button share one state wherever they show.
- **Approve selected**: with two or more Review rows whose Approve is on, each has a checkbox and the Review group has **Approve selected**. It approves the checked PRs one at a time, each with the row's own Approve (the same fresh read, so a PR pushed or unreviewed since is refused, not approved), and shows each outcome under its row's button. Under Approve selected it says how many were approved and gives each failure with its error; the PRs not approved stay checked, so you can try them again. A PR in a project whose Approve is off is listed as a failure, not approved. Once no Review row has a checkbox, the checks and a failed run's errors go. It makes no other change.
- **Land** on a project row asks first, in place ("Land 2 PRs: #4, #7?", the project's Approved PRs, and its Blocked PRs carrying `ship`), then on **Confirm** starts a Claude cloud session on the project's repo running `/ship:land`, which lands every PR carrying `ship`. It starts like the skill buttons below: in the environment chosen for the project (asking the first time), with the title `/ship:land · owner/name`. While it starts, the button says so and can't be pressed twice; then the row links the new session (**Open session**). A failed start shows its error on the row and isn't retried. Land is off while no PR of the project carries `ship`, and hidden without Claude Code Remote.

Each click is one change (Approve selected, one per checked PR), made with your GitHub connector (Approve, Un-approve, Answer) or Claude Code Remote (Land), which ask for your approval the first time. The page is given the whole of GitHub's `issue_write` tool, since a page's access can't be narrowed to part of a tool, so in principle it could edit any issue. It only ever calls `issue_write` to update a PR's labels, and `add_issue_comment` to post an answer's comment on its own spec. On Claude Code Remote it likewise holds the whole `create_session` tool, so in principle it could start a session on any repo with any prompt and permission mode, including in an environment on your own machine; it only ever sends the four pinned fields: the row's ship command (`/ship:land` for Land), a title of that command and the repo, the row's or project's repo, and the environment you chose. A test checks the page's source for any other use.

They need the project's `.github/workflows/ship.yml` to be version 3 or later (its first line, `# ship.yml version: 3`), as `/ship:land` does: in older versions the workflow lands a `ship` PR itself, through auto-merge. With an older or missing file, the buttons are off and say to run `/ship:setup-ship` to upgrade. A failed action shows its error under its button and isn't retried; commenting, sending a PR back and anything else that takes judgement stay with `/ship:land`.

Rows that need a ship skill start one in a Claude cloud session on the row's repo, with the command as its first message:

| Row | Button | Command |
|---|---|---|
| Finish a spec (`spec:draft`) | **Continue** | `/ship:spec-me #n` |
| Turn into specs (`design:ready`) | **Start** | `/ship:design-me #n` |

While it starts, the button says so and can't be pressed twice; then the row links to the new session (**Open session**). A failed start shows its error on the row and isn't retried. The first time you start one for a project, the page asks which of your Claude Code environments it runs in (a bottom sheet on a phone), suggesting the one named like the repo, else your first cloud environment. It remembers the choice for that project in this browser, and starts later ones at once; **change** under the button picks again. Without browser storage it remembers the choice only until the page is closed; when the remembered environment is gone, it asks again.

Run it once and pin the page. Running it again (after a plugin update, say) republishes to the same page: it finds it among your artifacts by its title, "Ship dashboard".

It needs, in claude.ai:
- the **GitHub** connector, to read issues, PRs, their checks, the comments on recent, stuck and in-review specs, `docs/agents/shipping.md` and `ship.yml`, and to change a PR's labels when you Approve or Un-approve
- optionally **Claude Code Remote**, to find your projects, to start skill sessions from rows and to start `/ship:land` from Land: without it, add projects by name, and the skill buttons and Land are hidden

The first open asks you to allow both for the page.

### `/ship:build-spec`

What each cloud session runs. A builder stops only for a **crucial** decision, one a wrong choice would make expensive or impossible to undo after landing (`references/crucial-decisions.md`): irreversible data changes, security and access, money or the outside world, contradicting the spec (its Out of scope included), or removing something users have today, plus any areas the project lists in `shipping.md`'s Spec labels section with an optional `Crucial decisions also: <area>, <area>` line (added by hand; `/ship:setup-ship` keeps it on upgrades). Every other open choice it decides itself, with the option it recommends, and lists as a numbered decision with its alternatives. night-shift's builders pass `unattended`: nobody is asked anything, and a crucial question marks the spec stuck. Run it yourself, without `unattended`, and it asks you only the crucial questions (with its recommendation first), records your answer under Decisions as "decided by the owner", and carries on.
1. It builds the spec (`implement-spec`, tickets as commits on `spec/<n>-…`, draft PR). The PR opens with one `Closes` line for the spec and one per ticket, so merging it closes them all. Implementers keep their ticket branches local; the builder merges each into the spec branch inline and pushes only that branch. A ticket that blocks others leaves handoff notes for the next implementer. A ticket that changes no executable code is built by the builder itself; a code ticket goes to an implementer with `tdd`. build-spec lists every `implement-spec` step it keeps, replaces or skips: `implement-spec`'s own code review and mark-ready don't run, because build-spec's review and finish steps do that. In a chain, new test cases go in a file of their own, so merging a parent into its child doesn't conflict.
2. It runs the local checks `shipping.md` lists, at the scope it states, with anything that can run past 9 minutes in the background. While CI runs it ends its turn and lets the PR subscription (or a background wait loop) wake it.
3. It runs `pr-review <pr> unattended`, which approves the blockers and majors and leaves the rest for you.
4. It fixes them in at most two rounds. Minors and nits are fixed only inside a round, and nothing is pushed after the last round's review.
5. It marks the PR ready only when the head in the review section is the PR's head. If a commit slipped in after the last review, one more review that fixes nothing (not a round) must come back clean on that head; otherwise the spec ends stuck, naming the unreviewed commits.

**The environment check** comes first, in every mode (build, resume, adjust), before it touches a spec: it runs each Check command of `shipping.md`'s Build environment section, and when one fails, runs the Setup commands once and checks again (`scripts/environment-check.mjs`). A pass is named, check by check, in the PR's Environment notes; a project without the section skips it with a note. When a check still fails, an unattended build stops within minutes, before any branch, commit or PR: the spec goes back to `spec:ready` (not `spec:stuck`; a resume or an adjust keeps its labels) with an `environment` status comment naming the tool, the command and its last output line. Run it yourself and it shows you the failing command and asks whether to go on without it, install something first, or stop. Every status comment it writes says where the build ran (`"host":"cloud"` or `"mac"`, from the builder prompt; a comment without it reads as `cloud`).

**Builder hooks.** The plugin ships hooks (`hooks/hooks.json`) that act only in a builder session and do nothing anywhere else. A builder session is an unattended build-spec run (night-shift's and day-shift's builders): it writes its **builder marker** first, in every mode, before the environment check, and a run you start yourself without `unattended` writes none, so your own sessions are never affected. The marker is a file at `/tmp/ship-builder-<uid>/<session id>.json` naming the run's specs (`scripts/builder-marker.mjs`), in a per-user folder made `0700` (a folder that is a symlink or someone else's turns the hooks off for that run, with a note), outside every repository and keyed by the session, so it marks no other session and is never committed. It stays until the session ends; to free a session yourself, delete the file from your own terminal. In a builder session, a `PreToolUse` guard (`scripts/builder-guard.mjs`) denies `gh pr merge` (and a merge through `gh api`, GraphQL or the GitHub MCP tools), a push to the default branch, any force-push (`--force`, `-f`, `+refspec`, `--force-with-lease`), adding the `ship` label, changing git's push configuration (`remote.<name>.push`, `push.*`), and clearing, removing or overwriting the marker, each with a reason starting "ship builder guard:"; a normal push to the PR's branch goes through, and text in a heredoc (a PR body, a commit message) is never read as a command. Its matching is best-effort: it backs up build-spec's rules, it doesn't replace them. It doesn't catch, among others: a command built from variables or another program's output, a script or another language writing the marker folder (`node -e`, `python`, `sed -i`), a push refspec already configured before the run, a GraphQL label added by an ID fetched in an earlier command, or a `git` or `gh` reached through an alias or a wrapper script. A `Stop` hook (`scripts/builder-stop.mjs`) blocks every attempt to end a turn, with a message starting "ship builder stop:", while any spec of the run has no `night-shift` status comment (ready, stuck, no-feedback or environment) posted since the marker was written by the owner or a collaborator. It reads them with `gh api`, skips specs build-spec handed back, and lets a turn end while the builder has recorded a wait for CI or a long command (`builder-marker.mjs wait`, which expires after at most 180 minutes), after 5 blocks in a row, or when `gh` is missing or fails, so it can never hold a session in a loop. Where the plugin isn't installed (a builder reading the skills from a clone), no hook loads and the rules stay in the prompt.

Every PR it finishes (ready, or stuck with code on its branch) gets a **Try it** section above Decisions: the preview link when the project's CD made one, the command that runs the branch (from `shipping.md`'s Try it section), its Manual testing flag from the spec (a spec without one reads as "not needed"), with `/ship:shift try <owner/repo>#<pr>` for a PR its own spec flags and that has no preview, and numbered hands-on steps, one per acceptance criterion a person can check by hand, each saying what to do and what you should see. It finds previews and never deploys.

**Screenshots.** For a spec with UI (its UI states aren't "No UI"), once CI is green and before the review, the builder opens the app (the PR's preview, else `shipping.md`'s **Serve** command, started in the background and given 3 minutes to answer), drives the Try it steps with a Playwright script it writes, and takes a 1280×800 screenshot after each step. `scripts/ship-media.mjs` publishes them to the **`ship-media` branch**: an orphan branch of the same repo (made on first use, with no history shared with your code) holding one folder per PR, `pr-<n>/`, with the PNGs and a `screens.json` of their `github.com/<owner>/<repo>/raw/ship-media/…` URLs and captions. Each publish is one `[skip ci]` commit that replaces the PR's folder, so no CI runs and an adjust's new capture replaces the old one; it touches no other branch and not the builder's working tree. The review section's Screens show each shot inline with its step as caption, followed by your own Screens command's output when `shipping.md` names one. **Demo videos:** when a Try it step is an interaction a still can't show (a click flow, a form, a transition) or the spec says "Manual testing: needed", the same run is recorded and `scripts/demo-video.mjs` turns it with `ffmpeg` into `demo.gif` (at most 60 s and 10 MB, 1280 wide, each step's text as a caption) and `demo.mp4`, published in the same folder; the Screens show the GIF after the shots and link the MP4. Without `ffmpeg`, or when the recording fails, one Environment notes line says so and the screenshots publish as usual. The raw URLs render for anyone who can see the repo, a private one included; on a public repo that is anyone, and the build's Environment notes say so. A replaced or cleared folder stays in the branch's history: removing a shot for good means rewriting `ship-media`. If your host deploys every branch (Vercel does, whatever `[skip ci]` says), tell it to ignore `ship-media`. A capture that can't run (no preview and no Serve line, the app not answering, no Playwright, a step it can't drive, a failed publish) adds one Environment notes line saying which, and the PR goes on without shots: it never makes a spec stuck. A desktop app (Mac builds, Tauri) gets none, with a note. The branch doesn't grow without end: at the start of each build, before its first spec, the builder removes the folders of PRs merged or closed more than 30 days ago in one `[skip ci]` commit (`ship-media.mjs prune`, whose 30-day rule is a tested pure function); folders whose PR it can't read are kept, and a failed cleanup is one Environment notes line that never blocks the build.

A review finding whose fix is a crucial choice, including one that would undo something the spec settles, is never fixed at night: unattended `pr-review` marks it `needs-person`, it is named under Decisions and the spec ends stuck with that choice. A finding with options that isn't crucial is fixed with the recommended option and listed as a numbered decision, the other options as its alternatives. Every choice the spec left open goes in the PR's Decisions section, numbered `D1`, `D2`, …: the option chosen in bold, why in one line, and 1–3 alternatives lettered `b`–`d`, each with its trade-off (a choice with no real alternative isn't listed; unfixed review findings keep their own unnumbered lines). Facts about how the build ran (where the skills came from, tools missing, pre-existing failures) go in Environment notes below it, so Decisions holds only what a reviewer could disagree with. The PR ends ready, or as a draft marked stuck with the reason. It never merges and never adds `ship`.

Unattended, its last step unsubscribes the session from the PRs it opened or reviewed, so later PR events (CI finishing, a PR marked ready) don't wake a finished builder.

**`/ship:build-spec #<pr> adjust`** changes a PR it built from your feedback, instead of rebuilding it. Try the PR, write what to change in its comments or a review, and label it `changes-requested`. The adjust reads the comments, review comments and review bodies posted since the last adjust (or since the PR was marked ready) by people with write access to the repository, and says how many others it ignored (`scripts/select-feedback.mjs`). It changes the code on the PR's own branch, runs `pr-review <pr> fix-round` (at most two rounds), refreshes Try it, removes `changes-requested` and leaves a `build:adjusted` marker comment. Feedback that contradicts the spec wins: it is recorded under Decisions as "changed from the spec by the owner", and the spec issue is edited to match. To pick another option for a numbered decision, comment `D<n>: <letter>` (or `D<n>: <your own choice>`) and add `changes-requested`: the adjust takes it as an instruction, never a question, changes the code to that option and rewrites the decision as "**<new choice>** (chosen by the owner, was <old>)". A `D<n>` that doesn't exist is named in its Decisions line and ignored; on an older PR without numbered decisions, `D<n>:` lines are ordinary feedback. With no feedback since the last adjust, it changes nothing and the label stays on. Feedback that leaves a choice open is decided like any build question: a crucial one is asked when you run it yourself and leaves the PR stuck under the night shift's `unattended`; any other is decided and listed as a numbered decision.

**`resume`** finishes a stuck build instead of starting it again: `/ship:build-spec #<n> unattended resume`, on a `spec:stuck` spec with an open PR, relabels it `spec:building`, reads your answer from the spec's `## Owner decisions` section, and goes on from the step that stuck on the same branch and PR, keeping its commits, review and Decisions. It runs at most one more fix round, then ends ready or stuck as usual. Without an open PR, or on a spec that isn't `spec:stuck`, it refuses and says why. The night shift's builder prompt can pass it.

In a session without the Agent tool (a subagent), it builds the tickets inline, stops after the checks, and hands the draft PR back: "review pending: run build-spec steps 4–6 from a session with the Agent tool". The caller runs those steps.

`pr-review unattended` never asks: it skips lens syncs, reviews any size, publishes the page only where the Artifact tool exists, and marks a finding with options `needs-person` only when its choice is crucial; any other it approves with its recommended option. `references/github.md` gives each GitHub call as a REST `gh api` form first, which works in cloud sessions where `gh issue` and `gh pr` (GraphQL) are refused, and the GitHub MCP tool to use where there is no `gh`.

### `/ship:setup-ship`

Run once per project. It works in an empty folder too: it creates the local repo, the GitHub repo and a first empty commit on your yes, before the setup PR. Afterwards, a person approves a reviewed PR with the **`ship`** label, and `/ship:land` lands it.

- **Required `ship` status:** a commit status, required by the default branch's ruleset, that stays pending until the label is on, so nothing unreviewed merges. It is the only job of `ship.yml`, apart from Dependabot's label: the workflow merges nothing.
- **Landing:** `/ship:land`, an agent that merges every `ship` PR itself, parents before their stacked children. Nothing merges on its own: no auto-merge, no scheduled run.
- **Dependabot:** patch updates and GitHub Actions updates are labelled `ship` and land with the next `/ship:land`.
- **Labels:** `ship`, `pr-reviewed`, `changes-requested`, `bug`, `bug:specced`, `priority:high`, `build:mac`, `build:cloud` (the shift's), and the `spec:*` and `design:*` labels the pipeline uses. A re-run adds any of them that's missing.
- **`docs/agents/shipping.md`:** the rules, written down for people and for the other skills, including the cloud environment night-shift's builders run in (it lists your environments and asks). The skills read it, and `docs/agents/issue-tracker.md`, from the fetched default branch, never the working tree; without them they use the defaults in `references/project-docs.md` (GitHub issues, the `spec:*` labels, the project's own checks).
- **Try it:** `shipping.md` records how a branch is tried: where previews come from (the project's own CD, or "none") and the command that runs a branch, with a `<branch>` placeholder (or "none"). Setup proposes both from what it finds (deployments on PRs, a Vercel or Netlify config, a `dev` or `start` script). `/ship:build-spec` fills each build PR's Try it section from them. Since version 8 it also has a **Serve** line, the command that starts the app locally and the URL it serves (`` `npm run dev` at `http://localhost:5173` ``, or "none"), which setup proposes from the dev script: it is how `/ship:build-spec` opens the app for its screenshots when there is no preview. With no preview deploys, the report says so and suggests turning them on in your CD; setup changes nothing to make them.
- **Build environment:** `shipping.md` (version 7) says what the project's builds need: where builds run (`cloud` or `mac`), how many Mac builds run at once (default 1), a container image if any, the Setup commands that install its toolchains, the Check commands that prove each one works, and the Mac only checks a cloud session can't run (over 30 GB of disk, a command over 10 minutes, a GUI or hardware, macOS-only tools). Setup proposes them from the repo's files (a `Cargo.toml`, a lockfile, Cypress or Playwright, a Dockerfile or devcontainer, a Tauri or desktop Rust build) and writes only the lines you accept. For a project with UI (a web UI framework or a Tauri app) it also proposes Playwright, pinned, to capture its screens, and a project with a web UI (not a Tauri-only app) also gets ffmpeg, as a Setup line with no Check (a missing ffmpeg never blocks a build), to record demo videos; a Mac only command must be one of the local checks, and setup refuses one that isn't, naming it.
- **Shift:** `shipping.md` (version 9) has a Shift line, `running` by default; `paused` makes `/ship:shift` skip the repository.
- **The project's `.claude/settings.json`:** enables the plugin, and adds a `SessionStart` hook (keeping every other key and hook) that runs `.claude/hooks/ship-cloud-setup.sh`, a setup script setup-ship commits next to it. In a cloud session (`CLAUDE_CODE_REMOTE=true`) the script pulls the Build environment's Image, if any, and runs its Setup commands, printing any that fail; it always exits 0, and elsewhere it does nothing. It reads `shipping.md` itself, so it works without the plugin installed.

Run it again in a project set up by an older version and it offers an upgrade: it re-renders `ship.yml` and `shipping.md` with the values already installed, keeps your own edits to them, and shows the diff first. Upgrading from version 2 also turns auto-merge off and retires the `conflicts` label. Upgrading from version 3 asks only for the cloud environment. Upgrading from version 4 asks only for the two Try it values. Upgrading from version 6 asks only for the Build environment values. Upgrading from version 7 asks only for the Serve line and, for a project with UI, the Playwright lines and the ffmpeg Setup line. Upgrading from version 8 adds the Shift section, reading `running`, and asks nothing else, except the ffmpeg Setup line for a project with a web UI whose Build environment lacks it. Run on a current install, setup offers that same line, written only if you accept.

After adding a CI job, add it to the "Required on" line of `docs/agents/shipping.md` and merge that, then re-run `/ship:setup-ship`: it shows the checks it would add or remove from the ruleset (`+ check`, `- check`, or "required checks in sync") and writes them on your yes, keeping `ship` and every other rule.

GitHub settings are shown first and applied only after you approve them. You create the `SHIP_TOKEN` Dependabot secret yourself, in a separate terminal (`gh secret set SHIP_TOKEN --app dependabot --repo <owner>/<repo>`; with `!` in the session it saves an empty value), or on the repository's Dependabot secrets page; the skill only checks it is listed and never handles tokens. Deploys stay with the project's CD.

`pr-review` writes its review into the PR description: what changes by area, risks, preview, screens, and what to fix before merge. That is the page you read before adding `ship`.

### `/ship:retro-issues`

Runs a retro on a session (mattpocock's `retro`: navigation, automated checks, coding standards, steering files, tool economy, information access) and files what isn't filed yet:

1. **Route** each finding to the repo that owns the file it changes: this one, another (an installed skill's source), or local only (your global `CLAUDE.md`), which is listed but never filed.
2. **Dedupe** against each target repo's open issues and PRs: **new**, **duplicate** (dropped, with a link) or **related** (a comment on that issue instead).
3. **Pick** from one numbered list; merge items with "merge 1+5".
4. **Grill** you, in one `grilling` round, on the decisions the picked findings need. The rest it settles itself.
5. **File** after one yes on their acceptance criteria: specs labelled `retro` + `spec:ready` for tonight's night shift, `spec:draft` for any you stopped grilling before settling. Repos without the ship pipeline get a plain issue labelled `retro`.

```
/ship:retro-issues             # the current session
/ship:retro-issues <session>   # another session on this machine
```

`retro` is user-invoked only, so the skill reads its `SKILL.md` rather than calling it; install it from [mattpocock/skills](https://github.com/mattpocock/skills).

### `/ship:version`

Says which ship is installed: its version (the commit it was installed from, since `plugin.json` sets no `version`), scope and last update, read from Claude Code's plugin registry, or the branch and commit of a working copy loaded with `--plugin-dir`. It then checks `main` and, when it has moved on, gives the update command.

```
ship d3e22cf54201: ship@grimfeld, installed user
Commit: d3e22cf54201d299d19fd5eb72feaf228738f83f
Updated: 2026-11-23T17:56:53.353Z
Up to date with main (d3e22cf54201).
```

Skills copied in by the cloud fallback below aren't a plugin, so their version can't be told.

## Install

```sh
claude plugin marketplace add grimfeld/skills
claude plugin install ship@grimfeld
```

or, inside Claude Code, `/plugin install ship --marketplace grimfeld/skills`.

A project can suggest it to everyone who opens it, in its `.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "grimfeld": { "source": { "source": "github", "repo": "grimfeld/skills" } }
  },
  "enabledPlugins": { "ship@grimfeld": true }
}
```

`plugin.json` sets no `version`, so every commit on `main` is a new version and `claude plugin update ship@grimfeld` picks it up.

If you installed the old way, remove the symlinks `~/.claude/skills/pr-review` and `~/.claude/agents/pr-lens-reviewer.md`, or you get the skill twice.

### Developing

```sh
claude --plugin-dir /path/to/this/repo   # load the working copy; /reload-plugins after edits
claude plugin validate .                 # manifest and marketplace checks
```

`claude plugin validate .` passes with exactly these four warnings, all deliberate. A warning not on this list is new: look into it.

| Warning (as `validate` prints it) | Why it stays |
|---|---|
| `plugins[0] plugin.json → version: No version specified` | The marketplace entry sets no version, so every commit on `main` is a version, which `/ship:version` and `claude plugin update` rely on. |
| `version: No version specified` | `plugin.json` sets none, for the same reason. |
| `root: CLAUDE.md at the plugin root is not loaded as project context` | The root `CLAUDE.md` is this repo's instructions for agents working on it, not context the plugin ships. |
| `.claude-plugin/plugin.json icon: No icon (ICON_MISSING)` | Deliberate for now: the directory takes an icon only once, so adding one is a separate, considered step. |

The `check` workflow (`.github/workflows/check.yml`) runs on every pull request and on pushes to `main`. Run the same commands locally before marking a PR ready; `docs/agents/shipping.md` lists them:

```sh
node --test skills/*/scripts/*.test.mjs                                   # Node tests
find skills -path '*/scripts/test_*.py' -execdir python3 -m unittest {} +  # Python tests beside skill scripts
printf '%s\0' skills/*/scripts/*.mjs | xargs -0 -n1 node --check          # script syntax
python3 -m py_compile skills/*/scripts/*.py
printf '%s\0' skills/*/scripts/*.sh | xargs -0 -n1 bash -n
actionlint .github/workflows/*.yml                                        # workflows, with shellcheck
! grep -rn '__[A-Z_]*__' .github/workflows docs/agents                    # no placeholder left
node --test scripts/*.test.mjs && node scripts/check-paths.mjs            # every path a skill cites resolves where it runs
```

Editing a skill: check the new instructions against its "You must never" list and other skills' contracts, as `docs/agents/editing-skills.md` says.

Shared rules the skills read live in `references/`. `references/untrusted-input.md` says how a skill handles PR, issue, commit and CI text before it writes or pushes code (field projections, git-only code, branch-name checks, rule files from the default branch); `land` and `build-spec` read it first, and `pr-review`'s `security` lens checks a diff that changes `skills/` against it.

### Cloud sessions

Cloud sessions install a project's toolchains from the repo: the `SessionStart` hook `/ship:setup-ship` writes into `.claude/settings.json` runs the committed `.claude/hooks/ship-cloud-setup.sh`, which pulls the Build environment's Image and runs its Setup commands from `docs/agents/shipping.md`. Nothing goes in the cloud environment's setup script. The hook doesn't run in multi-repo sessions; the builder's own environment check covers those.

Cloud sessions don't install the plugins a repository enables in `.claude/settings.json` (adding a marketplace needs the trust prompt, which they never show). Builders get ship from your claude.ai account plugins instead: on claude.ai/customize/plugins, add the marketplace `grimfeld/skills` and enable `ship`. A builder that finds no plugin reads the skills from a clone of this repository, says so in its PR's Environment notes, and the morning page warns you.

## Credits

The lenses in `skills/pr-review/lenses/` are condensed adaptations of MIT-licensed skills:

- [mattpocock/skills](https://github.com/mattpocock/skills): Copyright (c) 2026 Matt Pocock
- [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills): Copyright (c) 2025 Addy Osmani
- [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills): Copyright (c) 2026 Addy Osmani

Each is distributed under the MIT License; see the linked repositories for the full text.

## License

[MIT](LICENSE)
