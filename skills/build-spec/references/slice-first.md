# Slice first

Read when `start` prints `next: "slice"` (unattended, and the spec has no Slicing section).

Slice it yourself: run `slice` with `#<n> unattended`, as `${CLAUDE_PLUGIN_ROOT}/references/running-skills.md` says, then run `start` again with `--again` added.

- **Kept** (it has its Slicing section and tickets): go on with the new `next`.
- **Split** (slice made it a parent and its parts are `spec:ready` or `spec:waiting` sub-issues): build none of it in this run. Post a `not-started` status on it, written by a serializer and posted as a file as the Comment row of `${CLAUDE_PLUGIN_ROOT}/references/github.md` says (`node -e 'const a=process.argv[1];require("fs").writeFileSync("/tmp/build-spec-<n>/split.md","<!-- night-shift "+JSON.stringify({status:"not-started",reason:"split by slice into "+a,parts:(a.match(/\d+/g)||[]).map(Number)})+" -->\nsplit into parts by an unattended slice: they build on their own.\n")' '<the parts, as #a #b>'`; its `parts` let step 7's `cost` give each part's PR its share of this session), record it handed back (`node ${CLAUDE_PLUGIN_ROOT}/skills/build-spec/scripts/builder-marker.mjs handback --specs "<n>"`), and handle every later spec of this chain the same way, with the reason "not built: #<n> before it was split" and its label left `spec:ready`. Each part's `spec:ready` label starts its own build; a `spec:waiting` part starts once what it depends on is ready for review (step 6).
- **Slice itself fails** (its splice check, `to-tickets`, GitHub): mark the spec stuck with its error as the reason.

Either way, the next spec in the chain is handled as for any stuck spec.
