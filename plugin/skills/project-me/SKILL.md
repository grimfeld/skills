---
name: project-me
description: Start a new project in one session. Grills the owner about the app, then sets up everything specs and builds need: the tech stack as an ADR, a product doc with the MVP filed as spec:draft issues, CONSTRAINTS.md, commit hooks, Claude Code git guardrails, a security baseline, CI/CD and CLAUDE.md, and hands over to /swe-factory:setup-ship. Run once, in an empty folder or a fresh repository.
disable-model-invocation: true
argument-hint: "[an app idea in a sentence] (default: asked first)"
---

# Project me

One session that turns an app idea and an empty folder into a repository ready for the ship pipeline. It does in one go what `context-engineering`, `constraint-driven-development`, `setup-pre-commit`, `git-guardrails-claude-code` and `ci-cd-and-automation` do one by one, fitted to ship, and ends by running `/swe-factory:setup-ship`.

## What the project ends with

1. **The tech stack**, chosen with the owner, as `docs/adr/0001-<slug>.md`: the decision, each alternative considered and why it lost.
2. **The MVP:** `docs/product.md` from `${CLAUDE_SKILL_DIR}/templates/product.md` (problem, users, MVP scope, out of scope, the decisions every spec builds on), and one GitHub issue per MVP feature, labelled `spec:draft`, from `${CLAUDE_PLUGIN_ROOT}/skills/spec-me/templates/spec.md`: settled sections filled, the rest `_Open_`, every open branch under Open questions, so `/swe-factory:spec-me #<n>` finishes it.
3. **The quality and security harness:** `CONSTRAINTS.md` with its check scripts and floor guard, commit hooks for the stack, the git guardrail hook in `.claude/settings.json`, and a security baseline (`.gitignore` and `.env.example` for secrets, a secrets and a dependency scan in the checks, `.github/dependabot.yml`, Dependabot alerts and security updates on, secret scanning push protection where the plan allows it).
4. **CI/CD:** `.github/workflows/ci.yml` whose one required job is `check`, and deploys through the chosen host, previews per PR where it has them.
5. **Agent context:** `CLAUDE.md`, and path rules only where the stack has parts with different conventions.
6. **A scaffold** from the stack's official generator, holding no feature code, on which every check above runs and passes.
7. **The ship pipeline**, from `/swe-factory:setup-ship`, whose questions this session has already answered.

Each part is made as its guide in `${CLAUDE_SKILL_DIR}/guides/` says. A guide is an upstream skill condensed, with the changes ship needs (pushes builders make, no required approvals, one `check` job) written in. Before the first question run `uv run --no-project python ${CLAUDE_PLUGIN_ROOT}/skills/pr-review/scripts/check-drift.py --lenses ${CLAUDE_SKILL_DIR}/guides` and treat its output as `pr-review` step 1 does: on `DRIFT` ask the owner **sync** (rewrite the guide from the current upstream, keeping its ship changes, show the diff, save with the new hash) or **skip**; `UNVERIFIABLE` runs as written.

## Start

- **The folder** is new: not a git repository, a repository with no `origin`, an `origin` with no commits, or one holding only a README, licence or `.gitignore`. With app code or a `docs/agents/shipping.md` already there, stop: this skill is for new projects; name the five upstream skills and `/swe-factory:setup-ship` instead.
- **GitHub** through the rows of `${CLAUDE_PLUGIN_ROOT}/references/github.md`. Creating a repository needs `gh`; without it, stop and say so.
- **Notes:** keep every settled answer in `.scratch/project-me/notes.md` as it settles, untracked (`.scratch/` goes in the `.gitignore` this session writes). A run that finds notes resumes from them: what they settle stays settled unless the owner reopens it.

## Grill

Call the Skill tool with `grilling`. One question at a time, your recommendation first with its reason. Facts come from research (current stable versions, a host's free tier, a generator's flags), never from memory and never from the owner. Ask only what the owner must decide; take a sensible default for the rest and list it.

The frontier, in order:

1. **The product:** the problem, the users, the MVP as a short list of features (each one sentence and what done looks like), and what's out of scope.
2. **The stack:** a recommendation fitted to the product and to what the owner knows, with two alternatives and their trade-offs.
3. **The decisions later builds would stop on**, the categories of `${CLAUDE_PLUGIN_ROOT}/references/crucial-decisions.md`, each settled for the whole project now: the data model and how the schema changes (the migrations tool, what happens to existing data); sign-in and who can see or change what; which secrets exist and where each lives per environment; paid services, accounts and messages to real people; the host and its environments (preview per PR, production on merge, staging or not). Then, per MVP feature, any category it touches that these answers don't already settle: ask it now and write the answer into that feature's draft.
4. **The quality bar:** the one question in `${CLAUDE_SKILL_DIR}/guides/constraint-driven-development.md`.

The grilling is done when every item of "What the project ends with" has an answer or a listed default. A feature's acceptance criteria, UI states and test seams belong to `/swe-factory:spec-me`: record what came up, and leave the rest as the draft's Open questions.

## Show the plan

Print everything, grouped, and ask for one yes:

- **Repository**, only when something is missing: the same commands, owner, name and visibility choices as `/swe-factory:setup-ship`'s Repository group, but the first commit holds the foundation instead of being empty.
- **Files:** every path. Full text for `CLAUDE.md`, `CONSTRAINTS.md`, `docs/product.md`, the ADR, each workflow and `.claude/settings.json`; the generator command and what changes after it for the scaffold.
- **GitHub:** the `spec:draft` label (created with `--force`, as setup-ship does), each MVP issue's title and settled sections, the security settings.
- **For `/swe-factory:setup-ship`:** the answers it will be given (below), so the owner sees them once.
- **Defaults taken:** one line each, any of which the owner can overturn.
- **Owner to-dos:** linking the host to the repository, each secret by name and where to set it. Never ask for a value.

## Build it

On the yes, in this order:

1. Create what the Repository group lists, then the label and the MVP issues, so `docs/product.md` can name their numbers.
2. Scaffold, then write each part as its guide says. A generator that would replace a file already there runs in a temporary folder, and its files are merged in. Call the Skill tool with `domain-modeling` to write the stack ADR and a glossary of the domain's words, from the notes.
3. **Prove it:** every command in `CONSTRAINTS.md`'s tiers passes; each enforced row fails on a deliberate violation (then remove it); the guardrail's two checks give 2 and 0; the hook manager's dry run passes; `actionlint` passes; JSON and YAML parse. Then run `node ${CLAUDE_PLUGIN_ROOT}/skills/setup-ship/scripts/detect.mjs <folder>` and add any Setup or Check line it proposes that the Build environment answers lack.
4. **Land the foundation**, committed through its own hooks. An `origin` with no commits gets it as the default branch's first commit, since nothing can gate it yet. An `origin` with commits gets it as a PR, ready, which the owner merges themselves before the handover. Wait for `check` to pass on it; fix what fails.
5. Turn on the security settings, reading each back. One the plan or visibility refuses is reported, not retried.

## Hand over to `/swe-factory:setup-ship`

Read `${CLAUDE_PLUGIN_ROOT}/skills/setup-ship/SKILL.md` and follow it in this session to the end, as `${CLAUDE_PLUGIN_ROOT}/references/running-skills.md` says. This session replaces setup-ship's step 2 recommendations with this session's answers, offered as recommendations it still asks about:

- **Merge method:** merge. **Required checks:** `check`; it ran on the foundation and runs on setup-ship's own PR, which merges before the ruleset is applied. **Local checks:** the task tier's commands. **Bookkeeping files:** none.
- **Try it:** Previews from the host (or "none"), Run a branch and Serve from the scaffold's dev script, as setup-ship's step 1.4 would propose them.
- **Build environment:** Image: the stack's image if it uses one, else none. Setup: installing each toolchain and the hook manager, skipping what is installed. Check: proving each.

Setup-ship still shows its own plan and asks its own yes: it changes GitHub settings this session didn't show. If its `SKILL.md` can't be read, end by telling the owner to run `/swe-factory:setup-ship`.

## Report

The repository, the files written, each MVP issue with its `/swe-factory:spec-me #<n>` command, the defaults taken, every guide that ran stale, and the owner's to-dos, setup-ship's included.

## You must never

- write a file in the project outside `.scratch/`, create a repository, or change a GitHub setting before the owner's yes on the plan
- overwrite a file that was there before the session: merge into it, keeping what's there
- create a ruleset or branch protection, or turn on auto-merge, in this skill's own steps: setup-ship owns them. During the handover, setup-ship's own steps do what its `SKILL.md` says, the ruleset included, on its own yes
- ask for, print or store a secret's value
- label an issue `spec:ready`: the MVP's features leave as `spec:draft`, for `/swe-factory:spec-me`
- get a check green by weakening it: a lowered threshold, a skipped test, a suppression comment, `--no-verify`
- push to the default branch, except the foundation as the first commit of an `origin` with none
- add the `ship` label or merge a PR
