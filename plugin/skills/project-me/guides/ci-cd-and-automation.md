---
guide: ci-cd-and-automation
source: ci-cd-and-automation
upstream_path: ~/.claude/skills/ci-cd-and-automation/SKILL.md
upstream_hash: 7da17da7c380f6890d4fb495cd9adcf57d6d812a
---

# Guide: CI/CD

What `ci-cd-and-automation` sets up, condensed and fitted to the ship pipeline. Upstream's gates, in order: lint, types, unit tests, build, integration, E2E (optional), security audit, bundle size. No gate is skipped: a failing one is fixed, never disabled.

## CI: `.github/workflows/ci.yml`

- **One required job, named `check`,** running `CONSTRAINTS.md`'s full tier: lint, types, tests with coverage, build, the floor guard, the secrets and dependency scans. One job gives the ruleset one stable name, and it is the check `/swe-factory:setup-ship` requires, so the two never disagree.
- **Triggers:** `pull_request` with no branch filter (stacked PRs target their parent's branch, not the default one) and `push` to the default branch. No path filters on `check`: a required job that skips some PRs leaves them unmergeable.
- **Optional jobs**, never required: integration tests against a service container (credentials from GitHub secrets even in CI, never hardcoded), E2E (Playwright, uploading its report on failure), and, for a web UI with previews, Lighthouse and axe against the preview URL. They may use path filters.
- **Hardening:** `permissions: contents: read` at the top; `actions/checkout` with `persist-credentials: false`; every `uses:` pinned to a full commit SHA with its tag in a comment (`actions/checkout@<sha> # v6.1.0`), looked up when writing, never guessed; inputs passed through `env:`, never interpolated into `run:`; the toolchain's own cache (`setup-node`'s `cache:`), not a cached `node_modules`.
- Keep it under 10 minutes; past that, cache, then split jobs, then shard.

## CD

Deploy through the host chosen while grilling, by its Git integration where it has one (Vercel, Netlify, Cloudflare Pages, Fly, Render): it deploys the default branch to production and every PR to a preview, which ship's Try it reads. A workflow deploys only when the host has no integration; its token is a GitHub secret the owner sets, and it has a `workflow_dispatch` rollback taking the version through `env:`.

- **Environments:** preview per PR, production on merge; staging only when the owner asked for it.
- **Feature flags:** none to start; name the mechanism in the stack ADR if the MVP needs one.
- **Rollback:** the host's instant rollback, or the dispatch workflow above. Say which in `CLAUDE.md`.
- A library or CLI with nothing to host: no CD, and say so.

## Environment files

`.env.example` committed, listing every variable the app reads, with no real values; `.env` and `.env.*` (except `.env.example`) in `.gitignore`. CI never holds production secrets; each secret's name goes in the owner's to-do list, never its value.

## Automation

`.github/dependabot.yml`: the stack's ecosystem and `github-actions`, weekly, at most 5 open PRs. `ship.yml` labels the patch and Actions updates `ship` so they land with the next `/swe-factory:land`.

## Upstream advice the ship pipeline replaces

- **Required reviews and auto-merge:** not here. The ruleset `/swe-factory:setup-ship` writes has no required approvals (the `ship` label is the review) and nothing merges on its own. Never create a ruleset or branch protection here: setup-ship owns them.
- **Build cop:** `/swe-factory:land` fixes red checks caused by its merges; the rest goes to a spec or `/swe-factory:fix-me`.

## Check

`actionlint` passes on every workflow. The `check` job's commands pass locally on the scaffold. YAML parses.
