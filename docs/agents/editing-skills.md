# Editing skills

Before adding or changing an instruction in the plugin's `plugin/skills/`, `plugin/agents/` or `plugin/references/`, check the diff three ways. A reviewer applies the same checks.

1. **Its own never-list.** Read the skill's "You must never" list. A new instruction that tells the agent to do something on that list, with the list unchanged, is a **blocker**: an unattended agent told both things behaves unpredictably. Change the instruction, or change the list in the same PR and say why.
2. **Other skills' contracts.** Find every skill that writes or reads what the instruction touches, and check they still agree. A contract changed in one skill is changed in all its readers in the same PR, never split across PRs. Contracts live in:
   - each skill's "You must never" list;
   - `plugin/references/running-skills.md` (how one skill runs another, and subagents' scratch folders);
   - the comment markers: `<!-- night-shift … -->` (its JSON statuses), `<!-- land … -->`, `build:decisions`, `build:cost` (build-spec.mjs writes and reads it), and `pr-review`'s `pr-review:start`/`pr-review:end`;
   - the labels in `docs/agents/shipping.md`: `spec:*` (`spec:waiting` and `spec:queued` included), `design:*`, `ship`, `pr-reviewed`, `changes-requested`;
   - the `ship` label's approval, pinned to the PR's head when it was added (`plugin/skills/land/scripts/approval.mjs`), and the `sha` in `<!-- land … -->` records it reads.
3. **The project's rules for these skills.** `plugin/references/untrusted-input.md` (rules for steps that write or push code), `plugin/references/project-docs.md` (reading `docs/agents/` from the default branch), and `plugin/references/github.md` (every GitHub call). A path the skill cites must resolve where it runs: `node scripts/check-paths.mjs`.

A finding from these checks is a `standards:` finding that cites this file.
