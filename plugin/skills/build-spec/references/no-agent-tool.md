# Without the Agent tool

Read when `Agent` isn't among your tools (ToolSearch `select:Agent` finds nothing), as in a subagent. You can build but not review, and you can't reach the user, so handle questions as `unattended` does.

- **Step 2:** build `implement-spec`'s tickets one after another in your own context, on the spec branch, instead of in implementer subagents. Record "no Agent tool: tickets built inline" under Environment notes. Overrides that describe implementer worktrees, merger subagents or handoff notes don't apply on this path.
- **Step 3, the hand-back:** stop the spec there, once CI has finished: leave the spec `spec:building` and the PR a draft, post no `night-shift` comment, record the hand-back in the builder marker (`node ${CLAUDE_PLUGIN_ROOT}/skills/build-spec/scripts/builder-marker.mjs handback --specs "<n>"`, so its Stop hook doesn't wait for that comment), and end with the PR number and "review pending: run build-spec steps 4–6 from a session with the Agent tool". Specs in the chain after it are built the same way, each ending with its own hand-back.
- **Steps 4–6** don't run for a spec handed back: a caller holding the hand-back runs them for that PR itself, from a session that has the Agent tool.
- **Step 7:** for each spec handed back, your last message gives the PR number and the line "review pending: run build-spec steps 4–6 from a session with the Agent tool".
