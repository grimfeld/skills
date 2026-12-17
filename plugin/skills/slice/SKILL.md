---
name: slice
description: Size a spec:ready spec and cut it so each PR it produces takes about ten minutes to review. Keep it as one spec, or split it into specs that ship on their own (with the user's OK), then break each into tickets that are built as local commits on one branch. Run on one spec, or on every spec:ready spec.
disable-model-invocation: true
argument-hint: "#<issue> | all [unattended]"
---

# Slice

The rule: **one spec, one PR, about ten minutes to review.** The reviewer reads the PR's review section (what changes, risks, findings), not the diff. So the limit is how much behaviour one person can judge in ten minutes, not how many lines change.

Tickets are how the builder breaks the work up. They become commits on the spec's branch, never PRs of their own.

Read the project's `docs/agents/issue-tracker.md` (how issues are created, edited and linked here) and `docs/agents/shipping.md` (a **review budget**, if the project sets one) as `${CLAUDE_PLUGIN_ROOT}/references/project-docs.md` says: from the default branch, with its defaults for a missing file. Reach GitHub through the rows of `${CLAUDE_PLUGIN_ROOT}/references/github.md`.

**`unattended`** (a builder, or the shift, slicing with nobody there): you ask nothing. Where the steps below ask the user for a yes, take your own recommendation as the answer and write it down instead: step 3's keep or split, and `to-tickets`' approval of its breakdown (step 5). Each Slicing section then carries a `- **Sliced:** unattended; <the decision, and why, in one line>` line, so the owner sees what was decided without them.

## 1. Pick the specs

- `#<n>`: that issue. It must be labelled `spec:ready`. If it isn't, stop and say why. A `spec:draft` goes back to `/swe-factory:spec-me #<n>`. If it is labelled `bug`, stop: a bug is one PR with no tickets, built by `/swe-factory:fix-me #<n>`. A `bug` issue that also carries `bug:specced` is a spec (fix-me found it too big): slice it.
- `all`: every open `spec:ready` issue without a "Slicing" section, leaving out bugs (as above).

## 2. Estimate

For each spec, from its Touches, Data, UI states and acceptance criteria:

1. **Explore** the areas it touches with a subagent, enough to know what exists and what must be built. One subagent per spec, each writing only to its own scratch folder, as "Subagents' scratch folders" in `${CLAUDE_PLUGIN_ROOT}/references/running-skills.md` says.
2. **Find prior art.** Look for two or three merged PRs that did something similar in the same areas: the "Search merged PRs" row of `${CLAUDE_PLUGIN_ROOT}/references/github.md` with the area words, then each PR's additions, deletions and files one at a time (a list query with additions can hit GitHub's size limit).
3. **Estimate** in **reviewable lines**: the hand-written lines changed, excluding tests, lockfiles, generated files, snapshots and docs. Give a range, and say which PR it is based on.
4. **Count the distinct behaviours** a reviewer has to judge: one per acceptance-criteria group that a user would notice separately.

The budget is the project's review budget, or else **about 500 reviewable lines and at most three behaviours, all in one area of the product**.

Done when each spec has a range, its prior art and a behaviour count.

## 3. Decide

- **Within budget:** keep it as one spec.
- **Over budget, or spanning unrelated areas:** propose a split into specs that each ship on their own and are each useful (or at least harmless) on their own.
  - Split by user-visible behaviour, never by layer. Don't split into "the schema PR, then the UI PR".
  - When one part is needed by the others (a new field, a shared component), it becomes the first spec, and the others list it under **Depends on**.
  - A part that must not reach users yet ships behind the project's flag, or a hidden route, named in the spec.

Show every decision in one message: per spec, the estimate, its basis, and keep or split. For each proposed split, show the new specs' titles, their acceptance criteria and their Depends on.
Ask for one yes, or for changes. A split happens only on a yes. Keeping a spec as it is needs no approval. **Unattended:** show nothing and ask nothing: apply your own decision, keep or split, as if the user had said yes.

## 4. Write it down

Every Slicing section goes into a spec body by one way only: the "Splice a section into an issue body" row of `${CLAUDE_PLUGIN_ROOT}/references/github.md` (`update-pr-body.py --issue <n> --markers slice <section.md>`, or its `--body-file` form through the GitHub MCP). It writes between `<!-- slice:start -->` and `<!-- slice:end -->`, keeps the rest of the body byte for byte, puts a new section right after the template's `<!-- Below this line …` marker, and drops an unmarked `## Slicing` left by an older slice. Never write a spec body any other way.

**The splice check**, around every splice. `<scratch>` is the session's scratchpad directory when it has one, else `.scratch/`.
1. Before: save the body as read to `<scratch>/slice-<n>/body.before.md`.
2. After: read the body back and check that every `## ` heading the saved body had is still there (an unmarked `## Slicing` excepted: the splice replaces it), that `## Problem` and `## Slicing` are present, and, in step 5, that the Tickets line is present.
3. A failed check: put the saved body back (the "Edit an issue's body" row, with `body.before.md`), say which spec and which headings were missing, and stop slicing that spec. The report (step 6) lists it.

**Kept spec:** splice a "Slicing" section into the issue body:

```
## Slicing

- **Estimate:** ~<range> reviewable lines, <k> behaviours (basis: #<prior PR>, #<prior PR>)
- **Decision:** one PR
- **Depends on:** #<spec> | none
```

**Split spec:** create the new specs.

1. Create one issue per part, with its full body in one create call.
   - Copy the parent's template sections, narrowed to the part.
   - Each part gets its own acceptance criteria, Touches and Data.
   - Under UI states, a part keeps the parent's `Manual testing:` line when its own UI states still hold a new screen or interaction, and reads `Manual testing: not needed` otherwise.
   - Each Decision record goes to the first part that relies on it, so it ships once.
   - Add a Depends on line where it applies.
   - Label it `spec:ready` when its Depends on is none, or names only specs already merged (closed as completed). Label every other part `spec:waiting`, never `spec:ready`: each `spec:ready` label starts a build at once, and a part whose dependency isn't built can't build yet. A waiting part starts on its own once what it depends on is ready for review or merged (`${CLAUDE_PLUGIN_ROOT}/skills/build-spec/scripts/waiting.mjs`, which the dependency's build, `/swe-factory:land` and the shift run).
   - Link each one as a sub-issue of the parent, using the tracker doc's operation.
   - Splice its own Slicing section in, with the splice check.
2. Splice a "Slicing" section listing its parts into the parent, with the splice check.
3. Remove the parent's `spec:ready` label, so the parts are built instead of it. Leave the parent open: it closes when its last part ships.

## 5. Tickets

For each spec that will be built, kept or new, run `to-tickets` on its issue, as `${CLAUDE_PLUGIN_ROOT}/references/running-skills.md` says. The Skill tool can't call it.

- When it runs in subagents, one per spec, each gets its own scratch folder, as "Subagents' scratch folders" in that file says.
- Tickets are tracer-bullet vertical slices with blocking edges, published as sub-issues. That's what `implement-spec` reads.
- `to-tickets` asks the user to approve the breakdown, which is fine here: slicing happens while the user is present. **Unattended:** tell it the breakdown it drafts is approved as drafted: skip its quiz and publish its tickets.
- Tell `to-tickets` to apply no triage label (no `ready-for-agent`): ship tracks work by the spec's `spec:*` label, and the repo may not have that label.
- When it's done, add a "Tickets" line listing them in order to the spec's Slicing section. The line sits inside the `slice` markers, so splice the whole Slicing section again, Tickets line included, with the splice check.

## 6. Report

Print one table, with one row per spec sliced:

| Column | What goes in it |
|---|---|
| Issue | the spec |
| Estimate | reviewable lines |
| Behaviours | how many |
| Tickets | how many |
| Depends on | the spec it waits for, or none |
| Label | `spec:ready`, or `spec:waiting` for a part whose dependency isn't built |

Then list the parents that were split, and anything the user asked to change. Add one line per spec whose splice check failed: the headings that were missing, and that its body was put back.
