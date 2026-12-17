#!/bin/bash
# Claude Code PreToolUse hook (matcher "Bash"): blocks destructive git commands before they run.
# Adapted from mattpocock's git-guardrails-claude-code for repositories that ship with the `ship`
# plugin: pushing a branch stays allowed, because builders push their PR branches.
#
# Blocked:
#   - force-pushing: --force, -f (alone or in a short-flag group), --force-with-lease, --force-if-includes, +refspec
#   - --mirror, --all and --delete pushes, and deleting a ref with ":<ref>"
#   - pushing to the default branch: naming it as the destination, or a bare `git push` while on it.
#     The very first push of a branch the remote doesn't have yet (no refs/remotes/origin/<default>) is allowed,
#     so a new repository can get its first commit.
#   - git reset --hard, git clean -f/-fd/-fx, git branch -D, git checkout ., git restore .
#   - git commit --no-verify (or -n): it skips the commit hooks that enforce CONSTRAINTS.md
#
# Input: the hook's JSON on stdin ({"tool_input": {"command": "..."}}). Exit 0: allowed. Exit 2 with a
# reason on stderr: blocked; Claude sees the reason. Matching is best-effort on the command text; without
# jq it matches the raw input. The default branch is origin/HEAD's, else main.

INPUT=$(cat)
if command -v jq >/dev/null 2>&1; then
  COMMAND=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null)
else
  COMMAND=$INPUT
fi
[ -z "$COMMAND" ] && exit 0

block() {
  echo "BLOCKED by .claude/hooks/block-dangerous-git.sh: $1. The owner has ruled this out for agents in this repository; ask them to run it if it is really needed." >&2
  exit 2
}

DEFAULT=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null)
DEFAULT=${DEFAULT#origin/}
DEFAULT=${DEFAULT:-main}

# Split on command separators so each git invocation is read on its own.
SEGMENTS=$(printf '%s\n' "$COMMAND" | awk '{ gsub(/&&|\|\||;|\|/, "\n"); print }')

while IFS= read -r seg; do
  # Normalise: drop leading spaces and "git -C <dir>" / "git -c k=v" options before the subcommand.
  seg=$(printf '%s' "$seg" | sed -E 's/^[[:space:]]+//; s/git([[:space:]]+-[Cc][[:space:]]+[^[:space:]]+)+/git/')
  case "$seg" in
    *"git "*) ;;
    *) continue ;;
  esac
  args=${seg#*git }

  case "$args" in
    push*)
      rest=" ${args#push} "
      if printf '%s' "$rest" | grep -qE '[[:space:]](--force|--force-with-lease(=[^[:space:]]*)?|--force-if-includes|-[a-zA-Z]*f[a-zA-Z]*)[[:space:]]|[[:space:]]\+[^[:space:]]+'; then
        block "force-pushing rewrites history others build on; merge instead of rebasing, and push without force"
      fi
      if printf '%s' "$rest" | grep -qE '[[:space:]](--mirror|--all|--delete|-d)[[:space:]]|[[:space:]]:[^[:space:]]+'; then
        block "mirror, all-branch and delete pushes are refused"
      fi
      # Positional words after the remote: the refspecs.
      words=$(printf '%s' "$rest" | tr ' ' '\n' | grep -vE '^(-.*)?$')
      remote=$(printf '%s\n' "$words" | sed -n 1p)
      refspecs=$(printf '%s\n' "$words" | sed -n '2,$p')
      if [ -z "$refspecs" ]; then
        current=$(git symbolic-ref --short HEAD 2>/dev/null)
        [ "$current" = "$DEFAULT" ] || continue
        dests=$DEFAULT
      else
        dests=$(printf '%s\n' "$refspecs" | sed -E 's/^[^:]*://; s#^refs/heads/##')
      fi
      if printf '%s\n' "$dests" | grep -qxF "$DEFAULT"; then
        git rev-parse --verify -q "refs/remotes/${remote:-origin}/$DEFAULT" >/dev/null 2>&1 || continue
        block "pushing to the default branch ($DEFAULT) bypasses review; push a branch and open a PR"
      fi
      ;;
    reset*--hard*) block "git reset --hard discards uncommitted work" ;;
    clean*)
      printf '%s' " ${args#clean} " | grep -qE '[[:space:]]-[a-zA-Z]*f' && block "git clean -f deletes untracked files"
      ;;
    branch*)
      printf '%s' " ${args#branch} " | grep -qE '[[:space:]](-D|--delete[[:space:]]+--force|-[a-zA-Z]*D[a-zA-Z]*)[[:space:]]' && block "git branch -D deletes a branch with unmerged work"
      ;;
    checkout*)
      printf '%s' " ${args#checkout} " | grep -qE '[[:space:]](--[[:space:]]+)?\.[[:space:]]' && block "git checkout . discards every uncommitted change"
      ;;
    restore*)
      printf '%s' " ${args#restore} " | grep -qE '[[:space:]]\.[[:space:]]' && block "git restore . discards every uncommitted change"
      ;;
    commit*)
      printf '%s' " ${args#commit} " | grep -qE '[[:space:]](--no-verify|-[a-zA-Z]*n[a-zA-Z]*)[[:space:]]' && block "git commit --no-verify skips the hooks that enforce CONSTRAINTS.md; fix what they report instead"
      ;;
  esac
done <<EOF
$SEGMENTS
EOF

exit 0
