# Stuck

Read when a spec will end stuck: a crucial question in an unattended run, items still blocking after the fix rounds, a ticket that can't be built, or any other reason SKILL.md names.

**A crucial question, unattended** (step 2): a person settles it, so the spec will be stuck, but first finish what doesn't depend on the answer: build, merge and push every ticket whose work doesn't depend on it (and the tickets they unblock that don't either), open the draft PR if there is none, and leave the dependent tickets unbuilt. Then go to step 6 as stuck, without the check, review and fix steps, and without step 6's head check and confirming review: the branch is unreviewed, and the Stuck section says so; the resume's "From step 2" runs the full `pr-review`.

**Finishing stuck** (step 6): write the Stuck section's text to `/tmp/build-spec-<n>/stuck.md` and run `finish` with `--status stuck --stuck /tmp/build-spec-<n>/stuck.md --reason "<stuck reason>"`. A stuck spec with no PR and nothing built runs it without `--pr` and `--steps`; one with code but no PR opens its PR first (`open-pr`). Finish leaves the PR a draft, writes your Stuck section below Decisions and Environment notes, and relabels the spec `spec:stuck`.

**The Stuck section** says what blocks, what you tried, and what a person has to decide.
- For a crucial question, name its category (from `${CLAUDE_PLUGIN_ROOT}/references/crucial-decisions.md`), the question on a `Question:` line, the options under an `Options:` line with your recommendation first, and the tickets left unbuilt until it is answered.
- For a `needs-person` finding, name the finding, the spec line it contradicts if any, and the choice: keep the spec and accept or document the finding, or change the spec (or pick one of its options).
- For items still blocking after the fix rounds, name each blocking item and what you tried.
