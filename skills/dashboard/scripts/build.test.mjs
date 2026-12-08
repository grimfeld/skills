// node --test skills/dashboard/scripts/build.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "build.mjs");
const board = readFileSync(join(here, "board.mjs"), "utf8");

test("build inlines the bucketing module into the page, with no placeholder left", () => {
  const out = join(mkdtempSync(join(tmpdir(), "dashboard-")), "nested", "dashboard.html");
  const printed = execFileSync("node", [script, out], { encoding: "utf8" });
  const page = readFileSync(out, "utf8");
  assert.equal(printed.trim(), out);
  assert.match(page, /<title>Ship dashboard<\/title>/);
  assert.ok(page.includes("function toCards(project, issues, prs, checks, now)"));
  assert.ok(page.includes(board.match(/const PR_RULES = \[[^]*?\n\];/)[0]), "the rules arrive verbatim");
  assert.doesNotMatch(page, /@@BOARD@@/);
  assert.doesNotMatch(page, /^export /m);
});

test("build fails when the page has no placeholder", () => {
  const dir = mkdtempSync(join(tmpdir(), "dashboard-"));
  writeFileSync(join(dir, "page.html"), "<title>Ship dashboard</title><script></script>");
  assert.throws(
    () => execFileSync("node", [script, join(dir, "out.html"), "--page", join(dir, "page.html")], { stdio: "pipe" }),
    /no \/\*@@BOARD@@\*\/ placeholder/,
  );
});

test("SKILL.md's capabilities name exactly the connector tools the page calls, and declare the database and the viewer", () => {
  const skill = readFileSync(join(here, "..", "SKILL.md"), "utf8");
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const capabilities = JSON.parse(skill.match(/```json\n([^]*?)\n```/)[1]);
  assert.deepEqual(Object.keys(capabilities).sort(), ["db", "mcp", "user"]);
  // Only the owner and editors (admin) write the database, and only they read it.
  assert.deepEqual(capabilities.db, { rules: [{ path: "", read: "admin", write: "admin" }] });
  assert.deepEqual(capabilities.user, {});
  const declared = capabilities.mcp.servers;
  const literal = page.match(/const CONNECTORS = (\{[^]*?\n\s*\});/)[1];
  const called = Object.values(new Function(`return ${literal}`)());
  const shape = (servers) => Object.fromEntries(servers.map((s) => [s.server, [...s.tools].sort()]));
  assert.deepEqual(shape(declared), shape(called));
  assert.equal(declared.length, called.length, "each server once");
});

test("references/connectors.md has an entry for every connector tool the page calls", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const reference = readFileSync(join(here, "..", "references", "connectors.md"), "utf8");
  const literal = page.match(/const CONNECTORS = (\{[^]*?\n\s*\});/)[1];
  const called = Object.values(new Function(`return ${literal}`)()).flatMap((s) => s.tools).sort();
  const documented = [...reference.matchAll(/^### `([a-z_]+)`$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(documented, called);
});

test("the page writes only through callWrite (issue_write's update with labels) and its one create_session, which Land starts too", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  // Every connector call: reads go through readOnce, discovery through list_repos, GitHub writes
  // through callWrite, and a session start through its one create_session.
  const callTools = [...page.matchAll(/callTool\(([^,]+), ([^,]+),/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(callTools.sort(), ["REMOTE \"list_repos\"", "REMOTE \"create_session\"", "server tool", "GH tool"].sort(),
    "callTool only in readOnce, callWrite, discovery and startSession");
  const reads = [...page.matchAll(/readOnce\("(\w+)"/g)].map((m) => m[1]);
  assert.ok(!reads.some((t) => ["issue_write", "create_session"].includes(t)), "no write through readOnce");
  // create_session, explicitly: one call site, its inputs fixed to the card's command, title, repo and the chosen environment.
  const sessions = [...page.matchAll(/callTool\(REMOTE, "create_session", \{([^]*?)\n\s*\}, /g)].map((m) => m[1]);
  assert.equal(sessions.length, 1, "one create_session call site");
  const input = Object.fromEntries(sessions[0].split(/,\n/).map((kv) => kv.trim()).filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf(":")), kv.slice(kv.indexOf(":") + 1).trim().replace(/,$/, "")]));
  assert.deepEqual(Object.keys(input), ["prompt", "title", "source_url", "environment_id"]);
  assert.equal(input.prompt, "skill.command");
  // The title is built from trusted parts only: the card's title is anyone's text on GitHub.
  assert.equal(input.title, "`${skill.command} · ${target.project}`");
  assert.equal(input.source_url, "`https://github.com/${target.project}`");
  assert.equal(input.environment_id, "env.environment_id");
  const writes = [...page.matchAll(/callWrite\(([^)]*?)\{ method: "(\w+)"([^}]*)\}/g)].map((m) => [m[1].trim(), m[2], m[3]]);
  assert.equal(writes.length, [...page.matchAll(/await callWrite\(/g)].length, "every callWrite call names its method inline");
  assert.deepEqual(writes.map(([tool, method]) => `${tool} ${method}`), ['"issue_write", update']);
  const issue = writes[0][2];
  assert.deepEqual(issue.split(",").map((k) => k.split(":")[0].trim()).filter(Boolean), ["owner", "repo", "issue_number", "labels"]);
  // No workflow runs: Land is a session start, through skillAction's one startSession, like a card's skill button.
  assert.doesNotMatch(page, /actions_run_trigger|actions_list|run_workflow/);
  const starts = [...page.matchAll(/(?<!function )startSession\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(starts, ["target, skill, env"], "one startSession call, from skillAction");
  const land = page.match(/function renderLand\([^]*?\n  \}\n/)?.[0];
  assert.ok(land, "renderLand is found");
  assert.match(land, /skillAction\(target, land\)/, "Confirm starts the session landFor maps");
  assert.match(land, /landFor\(cardsOf\(full\)/);
  assert.match(land, /if \(!sessionsOn\(\)\) return \[\];/, "hidden without Claude Code Remote's session tools");
  assert.doesNotMatch(land, /callTool|callWrite/);
  assert.match(page, /const landTarget = \(full\) => \(\{ project: full,/, "Land's session is on the project's own repo");
});

test("skillAction enters the single-flight picker gate and leaves it in a finally", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const body = page.match(/function skillAction\([^]*?\n  \}\n/)?.[0];
  assert.ok(body, "skillAction is found");
  assert.match(body, /choosing\.tryEnter\(key\)/);
  assert.match(body, /finally \{[^}]*choosing\.leave\(key\)[^}]*\}/);
  assert.doesNotMatch(page, /choosingFor/);
});

test("the built page's scripts parse", () => {
  const out = join(mkdtempSync(join(tmpdir(), "dashboard-")), "dashboard.html");
  execFileSync("node", [script, out]);
  const scripts = [...readFileSync(out, "utf8").matchAll(/<script>([^]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2);
  // Both run in one global scope, as the page runs them: a name declared twice fails here.
  assert.doesNotThrow(() => new Function(scripts.join("\n;\n")));
});

test("Your move rows make no connector call of their own: Approve is the card's renderLabelAction, under a move- data-key", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const section = page.match(/\/\/ ---- Your move: the main column\.[^]*?\/\/ ---- Phone:/)?.[0];
  assert.ok(section, "the Your move section is found");
  assert.doesNotMatch(section, /callTool|callWrite|startSession|readOnce/);
  assert.match(section, /review: \(row, cardOf\) => renderLabelAction\(\{ \.\.\.row, bucket: [^}]*\}, "move-act"\)/);
  assert.match(page, /function renderLabelAction\(card, prefix = "act"\)/);
  assert.match(page, /runAction\(`pr:\$\{card\.project\}#\$\{card\.number\}`/, "one action state per PR, shared by its card and its row");
});

test("Continue and Start are the card's renderSkill under move- data-keys; Unblock links the PR; the conflict read is the checks' own get", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const section = page.match(/\/\/ ---- Your move: the main column\.[^]*?\/\/ ---- Phone:/)?.[0];
  assert.match(section, /finish: \(row, cardOf\) => runSkill\(row, cardOf, "Continue", "Open spec"\)/);
  assert.match(section, /turn: \(row, cardOf\) => runSkill\(row, cardOf, "Start", "Open design issue"\)/);
  assert.match(section, /unblock: \(row\) => \[moveLink\(`move-open:/);
  assert.match(section, /renderSkill\(card, \{ prefix: "move-", label \}\)/);
  assert.match(page, /function renderSkill\(card, \{ prefix = "", label \} = \{\}\) \{\n\s*const skill = skillFor\(card\);\n\s*if \(!skill \|\| !sessionsOn\(\)\) return \[\];/,
    "the command is skillFor's, and the button hides without the session tools");
  assert.match(page, /key: `skill:\$\{card\.project\}#\$\{card\.number\}`,/, "one action key per item, shared by its card and its row");
  const checks = page.match(/function readChecks\([^]*?\n  \}\n/)?.[0];
  assert.ok(checks, "readChecks is found");
  assert.deepEqual([...checks.matchAll(/one\("(\w+)"\)/g)].map((m) => m[1]), ["get_check_runs", "get_status", "get"]);
  assert.match(checks, /readOnce\("pull_request_read", \{ method, owner, repo, pullNumber: p\.number \}/);
});

test("the page reads the database once, in readSnapshot, and never writes it; its GitHub writes are the ones above", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const read = page.match(/async function readSnapshot\(\) \{[^]*?\n  \}\n/)?.[0];
  assert.ok(read, "readSnapshot is found");
  // The database is reached in one place: readSnapshot's use("db"), which never leaves the function.
  assert.deepEqual([...page.matchAll(/use\("db"\)/g)].length, 1, "one use(\"db\")");
  assert.match(read, /const db = await use\("db"\);/);
  assert.deepEqual([...read.matchAll(/\bdb\.(\w+)\(([^)]*)\)\.(\w+)\(\)/g)].map((m) => m.slice(1).join(" ")), ["doc SHIFT_DOC get"], "one read: get on the snapshot");
  // The variable db (not the "db" name or a { db: false } key): declared, tested, read once; never returned or stored.
  assert.equal([...read.matchAll(/(?<!["\w])db(?![":\w])/g)].length, 3);
  assert.doesNotMatch(read, /\.(set|update|delete|add|acquire|collection|onSnapshot)\(/);
  // Nowhere else on the page: no other way into the database, no subscription, no write.
  assert.doesNotMatch(page, /use\(["'](?!db")\w*["']\)[^;]*\.doc\(/);
  assert.equal([...page.matchAll(/\.doc\(/g)].length, 1, "one .doc( on the page");
  assert.doesNotMatch(page, /onSnapshot|\.acquire\(|\.collection\(|claude\.use\("db"\)/);
  // readSnapshot is called only from loadShift, which load, Refresh and the 5-minute timer call.
  assert.deepEqual([...page.matchAll(/(?<!function )readSnapshot\(\)/g)].length, 1);
  assert.deepEqual([...page.matchAll(/(?<!function )loadShift\(\)/g)].length, 3, "boot, refresh, the REFETCH timer");
  assert.equal(board.match(/export const SHIFT_DOC = "([^"]+)";/)?.[1], "shift/snapshot");
});
