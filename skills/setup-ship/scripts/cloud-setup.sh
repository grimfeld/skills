#!/usr/bin/env bash
# Installs the project's build toolchains at the start of a Claude Code cloud session.
# Written by /ship:setup-ship, run by the SessionStart hook in .claude/settings.json.
#
#   bash ship-cloud-setup.sh [shipping.md]   (default: $CLAUDE_PROJECT_DIR/docs/agents/shipping.md)
#
# Outside a cloud session (CLAUDE_CODE_REMOTE is not "true") it does nothing. In one, it reads
# the "## Build environment" section of shipping.md, pulls its Image (`docker pull`) if there is
# one, then runs each Setup command. It always exits 0, so the session starts even when a
# command fails: it prints the failing ones, and the builder's own Check decides.
#
# It needs nothing from the ship plugin. Its reading of the section: only lines between
# "## Build environment" and the next "## " heading count; the Image is the first backticked
# span on the "- **Image:**" line, the Setup commands every backticked span on the
# "- **Setup:**" line; "none" (no backticks) leaves a line empty.

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0

shipping="${1:-${CLAUDE_PROJECT_DIR:-.}/docs/agents/shipping.md}"
[ -f "$shipping" ] || exit 0

# Prints the backticked spans of one Build environment line ("Image" or "Setup"), one per line.
spans() {
  awk -v name="$1" '
    /^## / { inside = ($0 ~ /^## Build environment[[:space:]]*$/); next }
    inside && index($0, "- **" name ":**") == 1 {
      line = $0
      while (match(line, /`[^`]+`/)) {
        print substr(line, RSTART + 1, RLENGTH - 2)
        line = substr(line, RSTART + RLENGTH)
      }
    }
  ' "$shipping"
}

commands=()
image="$(spans Image | head -n 1)"
[ -n "$image" ] && commands+=("docker pull $image")
while IFS= read -r command; do
  commands+=("$command")
done < <(spans Setup)

[ "${#commands[@]}" -gt 0 ] || exit 0

failed=0
for command in "${commands[@]}"; do
  # The commands' own output goes to stderr, out of the session's context.
  bash -c "$command" </dev/null >&2
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "ship cloud setup: failed (exit $status): \`$command\`"
    failed=$((failed + 1))
  fi
done
echo "ship cloud setup: ran ${#commands[@]} command(s) from the Build environment section of $shipping, $failed failed."
exit 0
