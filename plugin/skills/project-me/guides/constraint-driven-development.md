---
guide: constraint-driven-development
source: constraint-driven-development
upstream_path: ~/.claude/skills/constraint-driven-development/SKILL.md
upstream_hash: 650641498643c3c9fc6c567dc2f38ff23811053c
---

# Guide: quality bar

What `constraint-driven-development` sets up, condensed for a new project. It writes `CONSTRAINTS.md`, the check scripts, and the floor guard. Upstream's folder has the two files to copy, `~/.claude/skills/constraint-driven-development/scripts/quality-gate.mjs` and `~/.claude/skills/constraint-driven-development/references/floor-guard.md`; when it isn't installed, clone `addyosmani/agent-skills` as `${CLAUDE_PLUGIN_ROOT}/references/running-skills.md` says and take them from there.

## The one question

Upstream asks four. In a new project three have a sound default, so ask only the first and list the rest as defaults:

1. **Which dimensions beyond the floor are enforced:** coverage on changed lines, security scanning (code, secrets, dependencies), performance budgets, accessibility, architecture boundaries. Recommend coverage and security for every app, and accessibility and performance too for a web UI with previews (they need a URL). Say what each costs: performance and accessibility need a running URL, architecture needs a rules file.
2. Block or warn: **block**. Builds run unattended; a warning nobody reads is no gate.
3. Numbers: a new project has no history to measure, so take the sane defaults below; there is nothing to ratchet yet.
4. Slowest check before the agent hands work back: **90 seconds** at task end, unlimited in CI.

## CONSTRAINTS.md

One file at the repo root, in upstream's shape:

- `Last reviewed: <date>`.
- **Floor**, always enforced: no new suppression comments (`@ts-ignore`, `eslint-disable`, `# noqa`, `# type: ignore`, and the stack's equivalents), no unimplemented stubs or empty `catch`, no skipped or deleted tests without a reason in the commit message, no secrets in source, this file is not weakened to make a change pass.
- **Enforced with numbers:** a table of Dimension, Rule, Checked by (the exact command), Runs at (`every edit`, `task end`, `CI`, `preview`). A dimension with a number and no command is an aspiration: leave it out.
- **Measured, not yet enforced:** empty in a new project, with its columns (Metric, Today, Direction).
- **Exceptions:** an empty table with ID, Rule, Path, Reason, Owner, Expires (90 days by default).

Each number carries its reason. At least one row is external (a vulnerability database, axe, Lighthouse), not judged by the project's own tests.

## Sane defaults

| Constraint | Default | Why |
|---|---|---|
| Types and lint | zero errors | the stack's checkers, from the first commit |
| Coverage of changed lines | ≥ 80% | forces a test, allows a config line |
| Dependency vulnerabilities | nothing at high or above | below that is mostly noise |
| Secrets | none in source, `gitleaks dir . --redact` | `--redact` keeps a found secret out of the transcript |
| LCP / CLS | ≤ 2500 ms / ≤ 0.1 | Core Web Vitals "good" |
| Accessibility | zero critical or serious axe violations | moderate and minor are debatable |
| Exception lifetime | 90 days | long enough to plan the fix |

## Tools per dimension

Use the de facto tool, never a hand-rolled checker: types (`tsc --noEmit`, `mypy`, the compiler), lint (the stack's linter), coverage (the test runner's, read from the lcov it already writes, intersected with the diff), secrets (`gitleaks`), dependencies (`osv-scanner scan source -r .`, or the package manager's audit), code (`semgrep scan --config p/default`, gated by `quality-gate.mjs` since it exits 0 on findings), performance (Lighthouse against the preview), accessibility (`@axe-core/cli` against the preview, gated by `quality-gate.mjs`), architecture (`dependency-cruiser` or the stack's equivalent).

Wrap them in the project's own scripts (`package.json` scripts, a `Makefile`, or `just`) as three tiers, each mirroring the table, with `CONSTRAINTS.md` the source when they disagree:

- **fast:** types, lint, the floor guard; seconds; what runs after an edit.
- **task:** fast plus the tests with coverage; under the 90 s budget; the agent runs it before calling work done. This is the local checks line `/swe-factory:setup-ship` writes.
- **full:** task plus the security scans; what CI's `check` job runs.

Preview-only checks (Lighthouse, axe) run against the preview URL in CI, not in these tiers.

## Floor guard

Adapt upstream's floor guard (`~/.claude/skills/constraint-driven-development/references/floor-guard.md`) into the project's `scripts/` (its Node reference, or the same contract in the stack's language): diff-scoped against the default branch, exit 0 clean, 1 violation, 2 couldn't run, reporting rule and location, never a secret's value. It runs in the fast tier.

## Wire it in

Add `Read CONSTRAINTS.md before writing code. Do not weaken it to make a change pass.` to `CLAUDE.md`.

## Check

Every enforced row's command runs on the scaffold and passes. Before calling a row enforced, run it once against a deliberate violation (a suppression comment, a fake key in a scratch file, a skipped test) and confirm it fails, then remove the violation. A row that can't fail isn't a gate.
