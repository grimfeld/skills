---
guide: git-guardrails-claude-code
source: git-guardrails-claude-code
upstream_path: ~/.claude/skills/git-guardrails-claude-code/SKILL.md
upstream_hash: ceed97af09633b300826d0ca0b1464c527ec9a35
---

# Guide: git guardrails

What `git-guardrails-claude-code` sets up, adapted to the ship pipeline. Upstream copies a script into `.claude/hooks/` and registers it as a `PreToolUse` hook on `Bash` that exits 2, with a reason, on a dangerous git command.

## The ship difference

Upstream blocks every `git push`. In a ship project the builders push their PR branches from cloud sessions that load this same `.claude/settings.json`, so blocking every push would stop every build. `${CLAUDE_SKILL_DIR}/scripts/block-dangerous-git.sh` keeps upstream's list and narrows the push rule: pushing a branch is allowed; force-pushing, mirror, all-branch and delete pushes, and pushing to the default branch are blocked (the first push of a new repository's default branch is let through). It also blocks `git commit --no-verify`, which would skip the hooks that enforce `CONSTRAINTS.md`. Its header lists exactly what it blocks.

## Scope

Project scope only (`.claude/settings.json`), never the owner's global settings: the guard is part of the project's harness, committed and reviewed with it. Upstream asks; here the answer is fixed.

## Install

1. Copy the script to `.claude/hooks/block-dangerous-git.sh`, executable.
2. Merge into `.claude/settings.json`, keeping every other key and hook:

   ```json
   {"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/block-dangerous-git.sh"}]}]}}
   ```

   Skip it when a `PreToolUse` hook's command already names `block-dangerous-git.sh`.
3. Upstream's last question, adding or removing patterns, is a default here: the list as shipped. The owner edits the copy later if they want.

## Check

```
echo '{"tool_input":{"command":"git push --force origin main"}}' | .claude/hooks/block-dangerous-git.sh   # exits 2, BLOCKED on stderr
echo '{"tool_input":{"command":"git push origin feature"}}' | .claude/hooks/block-dangerous-git.sh        # exits 0
```

Run both after installing. The foundation push still goes through once the guard is installed: it lets a default branch the remote doesn't have yet be pushed.
