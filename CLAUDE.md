# CLAUDE.md

How work ships: `docs/agents/shipping.md`.

Editing the plugin's `plugin/skills/`, `plugin/agents/` or `plugin/references/`: check each new instruction as `docs/agents/editing-skills.md` says.

The plugin is `plugin/`; the marketplace is the root `.claude-plugin/marketplace.json`. `claude plugin validate .` (the marketplace) and `claude plugin validate plugin` print three known warnings between them (two missing versions, no icon), listed with their reasons in the README's Developing section. A warning not on that list is new.
