---
guide: git-guardrails-claude-code
source: git-guardrails-claude-code
upstream_path: ~/.claude/skills/git-guardrails-claude-code/SKILL.md
upstream_hash: ceed97af09633b300826d0ca0b1464c527ec9a35
---

# Guide: git guardrails

What `git-guardrails-claude-code` sets up, adapted to the ship pipeline. Upstream copies a script into `.claude/hooks/` and registers it as a `PreToolUse` hook on `Bash` that exits 2, with a reason, on a dangerous git command.

## The ship difference

Upstream blocks every `git push`. In a ship project the builders push their PR branches from cloud sessions that load this same `.claude/settings.json`, so blocking every push would stop every build. `${CLAUDE_SKILL_DIR}/scripts/block-dangerous-git.mjs` keeps upstream's list and narrows the push rule: pushing a branch is allowed; force-pushing, mirror, all-branch and delete pushes, pushing to the default branch, and setting git's push configuration (`remote.<name>.push`, `.pushurl` and `.mirror`, `push.*`, `url.<base>.insteadOf` and `.pushInsteadOf`, `include.path` and `includeIf.<condition>.path`, `--config-env`, `git remote set-url --push`, `git remote add --mirror`, `GIT_CONFIG_*` variables) are blocked. Every push is also checked against git's effective configuration: the guard asks git, with the push's own options and the `HOME`, `XDG_CONFIG_HOME`, `GIT_DIR` and `GIT_CONFIG_*` values it sets, includes resolved, and blocks a push that configuration sends to the default branch, forces or mirrors. It blocks the push when git can't be asked, or when an earlier part of the same command line changes what git reads. The first push of a new repository's default branch is let through, only to a configured remote that doesn't have that branch yet at any address the push would use (`git remote get-url --push --all`, then `git ls-remote`). It also blocks `git commit --no-verify`, which would skip the hooks that enforce `CONSTRAINTS.md`. Its header lists exactly what it blocks. Its push rules and command parsing come from `${CLAUDE_SKILL_DIR}/scripts/git-rules.mjs`, a copy of the module the plugin's own builder guard uses, so the two guards read a git command the same way (`cd`, `git -C`, `bash -c`, `eval`, `env -S`, `xargs`, function bodies, `NAME=value`, `NAME+=value`, `export` and `printf -v`). The two guards are best-effort: the real boundary is the default branch's ruleset, with its required `ship` status, on the server. A bypass that sets git's config or environment some new way is a minor finding, not a blocker or major, unless it also gets past the ruleset.

## Scope

Project scope only (`.claude/settings.json`), never the owner's global settings: the guard is part of the project's harness, committed and reviewed with it. Upstream asks; here the answer is fixed.

## Install

1. Copy `${CLAUDE_SKILL_DIR}/scripts/block-dangerous-git.mjs` and `${CLAUDE_SKILL_DIR}/scripts/git-rules.mjs` into `.claude/hooks/`, side by side. They need Node and nothing from the plugin; for a stack without Node, the Build environment's Setup installs it (`command -v node >/dev/null || …`), and the plan says why. Without Node the hook fails open, with an error, rather than blocking every command.
2. Merge into `.claude/settings.json`, keeping every other key and hook:

   ```json
   {"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/block-dangerous-git.mjs\"", "timeout": 10}]}]}}
   ```

   Skip it when a `PreToolUse` hook's command already names `block-dangerous-git.mjs`.
3. Upstream's last question, adding or removing patterns, is a default here: the list as shipped. The owner edits the copy later if they want.

## Check

```
echo '{"tool_input":{"command":"git push --force origin main"}}' | node .claude/hooks/block-dangerous-git.mjs   # exits 2, BLOCKED on stderr
echo '{"tool_input":{"command":"git push origin feature"}}' | node .claude/hooks/block-dangerous-git.mjs        # exits 0
```

Run both after installing. The foundation push still goes through once the guard is installed: it lets a default branch the remote doesn't have yet be pushed.
