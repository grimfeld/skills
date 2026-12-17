---
guide: setup-pre-commit
source: setup-pre-commit
upstream_path: ~/.claude/skills/setup-pre-commit/SKILL.md
upstream_hash: 5b63f9f665bacc9be04cae51982e9ef1469d6699
---

# Guide: commit hooks

What `setup-pre-commit` sets up, generalised from Husky to any stack. Upstream installs Husky and lint-staged, formats every staged file with Prettier, then runs the typecheck and tests on each commit.

## Pick the hook manager by stack

- **JavaScript or TypeScript:** upstream's own: `husky` and `lint-staged` as dev dependencies, installed with the lockfile's package manager (npm, pnpm, yarn, bun). `npx husky init` adds `"prepare": "husky"`; write `.husky/pre-commit` (no shebang from Husky 9). The formatter is the stack's choice: Prettier (upstream's `.prettierrc` defaults when none exists: 2 spaces, width 80, double quotes, `es5` trailing commas, semicolons, `arrowParens: always`) or Biome when the stack ADR picked it.
- **Python:** the `pre-commit` framework, `.pre-commit-config.yaml` with ruff (lint and format) and the typechecker, each hook pinned to a tag; installed by `pre-commit install` in the project's setup.
- **Anything else, or several stacks in one repo:** `lefthook`, one `lefthook.yml`, installed by `lefthook install` in the project's setup. One binary, no runtime of its own.

## What the hooks run

- **pre-commit:** the formatter and linter on staged files only (lint-staged, `pre-commit`'s own staging, lefthook's `{staged_files}`), then the fast tier from `CONSTRAINTS.md` (types, the floor guard), and `gitleaks git --pre-commit --staged --redact` when `gitleaks` is on the PATH (skipped with a printed note otherwise, since CI scans anyway).
- **pre-push:** the tests. Upstream runs them on every commit; here they move to pre-push so a commit stays within the fast tier's seconds, as `constraint-driven-development` asks, and builders still can't push red tests.

Omit a line whose script doesn't exist yet, and say so.

## Builders commit through them too

The hooks install with the project's own install step (Husky's `prepare`, `pre-commit install`, `lefthook install`), and that step is in the Build environment's Setup, so a cloud builder commits through the same hooks as the owner. A hook needing a tool Setup doesn't install would fail every build's commits: every tool a hook calls is installed by Setup, or skipped when missing as `gitleaks` is.

## Check

The hook file exists and is executable; the manager's dry run passes on the scaffold (`npx lint-staged`, `pre-commit run --all-files`, `lefthook run pre-commit`). The foundation commit itself goes through the hook: the smoke test upstream ends with.
