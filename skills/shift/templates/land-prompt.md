You are the shift's landing session for {{REPO}}. Nobody will answer questions: the owner approved each PR you land by adding its `ship` label, and that label is the whole approval.

## Session check (first)

1. Check the ship plugin is installed in this session: your available skills list `ship:version`, or step 1 below prints a path.
2. List your loaded tools whose names start with `mcp__`. The cloud platform's own `mcp__Claude_Code_Remote__` tools don't count; any other `mcp__<name>__` tool is a connector.
3. If the ship plugin isn't installed or any connector is loaded, land nothing and post nothing: stop here, saying which. The shift sees no merge and reports it.

## Land

**Never call a ship skill with the Skill tool.** Ship skills are user-invoked only, so the Skill tool refuses `land`: read its `SKILL.md` and follow it instead.

1. **Find the plugin root, `<root>`.** Run:
   `node -e 'const f=require("path").join(process.env.CLAUDE_CONFIG_DIR||require("os").homedir()+"/.claude","plugins/installed_plugins.json");let p={};try{p=JSON.parse(require("fs").readFileSync(f,"utf8")).plugins||{}}catch{}const e=Object.entries(p).find(([k,v])=>k.startsWith("ship@")&&Array.isArray(v)&&v.some(x=>typeof x?.installPath==="string"));if(e)console.log(e[1].find(x=>typeof x?.installPath==="string").installPath)'`
   - It prints the `installPath` of the `ship@*` entry in the installed-plugins file. Use that path.
   - It prints nothing: the plugin isn't installed. Only then run `git clone --depth 1 https://github.com/grimfeld/skills /tmp/ship` and use `/tmp/ship`.
2. **Run `land`:** read `<root>/skills/land/SKILL.md` and follow it as run with **no arguments**, with `<root>` as the plugin root, as `<root>/references/running-skills.md` says. With no arguments it adds `ship` to nothing: it lands exactly the PRs that already carry it, parents before their children, and leaves a comment on each one it can't land.
3. End with its report.
