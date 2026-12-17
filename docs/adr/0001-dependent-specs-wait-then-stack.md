# Dependent specs wait, then build stacked on their dependency

Since GitHub labels start builds (a `spec:ready` label fires the repo's build routine), every part of a split spec started building at once. A part whose dependency wasn't built yet got stuck and needed the owner to restart it. So a spec whose Depends on isn't built carries `spec:waiting` instead of `spec:ready`, and one script (`plugin/skills/build-spec/scripts/waiting.mjs`) relabels it `spec:ready` once it is due: every dependency merged or ready for review, and at most one still unmerged. A due spec builds on that unmerged dependency's branch (a stacked spec), and `/swe-factory:land` lands it after its parent. The dependency's build, `/swe-factory:land` and each shift pass all run the script, so a session that ends early doesn't leave a spec waiting forever.

## Considered options

- **Build only after the dependency merges.** No stacks, but every part waits for the owner's review and landing of the one before it, so a split of four parts takes four review cycles end to end. Rejected: the owner's review pace would gate the whole split.
- **Build the whole chain in one session**, as the night shift did. Rejected: it brings back one long session per chain, and a stuck part blocks the parts after it in the same session.
- **Leave dependents `spec:ready` and let the build skip them.** Rejected: a skipped build has no event to retry it, so someone has to relabel it, which is the problem this solves.

## Consequences

- A parent sent back with `changes-requested` needs its fix merged into the stacked PRs; `build-spec`'s adjust already does this for the PRs built on its branch.
- A spec depending on two unmerged specs waits until one merges, since a PR has one base.
