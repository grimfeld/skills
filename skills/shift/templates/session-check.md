## Session check (first)

The shift started this session in the cloud and needs it to have the ship plugin and no connectors. Before anything else:

1. Check the ship plugin is installed in this session: your available skills list `ship:version`, or step 1 below ("Find the plugin root") prints a path.
2. List your loaded tools whose names start with `mcp__`. The cloud platform's own `mcp__Claude_Code_Remote__` tools don't count; any other `mcp__<name>__` tool is a connector.
3. If the ship plugin isn't installed or any connector is loaded, build nothing. On each issue of this session ({{ISSUES}}), post with `gh api` this comment, `<what>` being `ship plugin missing` or `connectors loaded`, and the connector names (letters, digits, `_` and `-` only) on the text line:

   ```
   <!-- night-shift {"status":"stuck","host":"cloud","pr":null,"reason":"session check: <what>"} -->
   shift: this cloud session failed its check (<what>: <names>). Install the ship plugin in the claude.ai account's plugins, or turn the connectors off for Claude Code, then relabel it `spec:ready`.
   ```

   Then relabel it `spec:ready` → `spec:stuck` and stop. Otherwise go on below.

