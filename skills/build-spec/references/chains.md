# Chains

Read when the run builds several specs (a chain, each on top of the previous), when `start` says a spec waits and later specs of the chain depend on it, or when a branch you changed has a later spec of the chain built on it (an adjust included).

**Waiting, down the chain.** When `start` prints `next: "waiting"` for a spec, handle every later spec of this chain whose Depends on names it, directly or through another, the same way: relabel it `spec:waiting` and post a `not-started` status, written by a serializer and posted as a file as for a split (`${CLAUDE_SKILL_DIR}/references/slice-first.md`), with the reason "waiting on #<n> (spec:waiting)".

**Test files in a chain** (the spec has a parent or a child in this chain): the implementer brief says to put the spec's new test cases in a new file named for the feature (following the repo's naming for test files), unless the repo's docs (`CLAUDE.md`, `AGENTS.md`, a test README) say cases for that area live in one named file. A file the repo requires to be edited in place (a registry or list, such as a screens table) is still edited in place; it is expected to conflict down the chain, and the conflict is resolved by keeping both sides. Existing cases in a shared file that the change breaks are still edited where they are: the rule is about where new cases go. When you keep new cases in a shared file because of a repo rule, record "new tests in <file>: <the repo rule>" under Decisions.

**Reaching the chain:** after a fix round on a spec whose branch a later spec in this chain is built on, merge it into its child, then that child into the next, down the chain:
- `git merge --no-ff --no-commit <parent's branch>` on the child's branch, then `git commit` with the build's message conventions and attribution, then push. Never rebase.
- A conflict: resolve it keeping what both sides meant, then run the child's local checks (step 3) before the push.
- A child already reviewed is reviewed again if the merge changed files in its diff: `pr-review <pr> unattended` in fix-round mode where `pr-review` has one (it falls back to a full review on a range holding a base merge), else a full review. Its findings start the child's next fix round.

**A stuck spec in a chain** stops only the specs whose Depends on names it, directly or through another spec in this chain. Mark each of those stuck, "depends on #N, which is stuck".

A spec stacked on the stuck one without depending on it is built, reviewed and finished as usual, on that branch (on the stuck spec's base if it left no branch). Its PR body and `night-shift` comment say "stacked on stuck #N; lands after it, or retarget".
