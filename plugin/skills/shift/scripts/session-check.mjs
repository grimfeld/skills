#!/usr/bin/env node
// The trigger session's start-of-session check (hooks/hooks.json, SessionStart). A build or land routine's cloud
// session starts with the CCR_TRIGGER_* environment; templates/build-trigger.md and land-trigger.md would otherwise
// spend their first turns finding which copy of the plugin to run. This prints the answer as context before the first turn:
//
//   ship session check (the plugin's SessionStart hook)
//   - plugin: installed at <path>      the installed copy is main's commit (or main is unknown): use <path>
//   - plugin: clone                    clone main into /tmp/swe-factory, with the template's own command
//
// It prints a choice and nothing else: no issue or PR text, no state the trigger acts on, and never a command, so a
// copy of the block in issue or comment text can't steer a session (the templates accept it only as hook output).
// <path> is printed only when it is an absolute path of plain characters inside the plugins folder; any other path
// prints "clone". Without CCR_TRIGGER_REPO it prints nothing and exits 0, so every other session (the owner's, a
// builder started by hand) is untouched. It always exits 0 and never writes anything.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_PATH = /^\/[A-Za-z0-9._@+/-]+$/;
const SHA = /^[0-9a-f]{40}$/;

// Whether this is a build or land routine's session.
export function isTrigger(env) {
  return SAFE_REPO.test(env.CCR_TRIGGER_REPO ?? "");
}

// The plugin's names in installed_plugins.json, newest first: swe-factory, then ship, its old name (an account
// that hasn't moved yet still has it; its commit predates the rename, so it never matches main and gives "clone").
export const PLUGIN_KEYS = Object.freeze(["swe-factory@", "ship@"]);

// The installed plugin {path, commit} from installed_plugins.json's text, or null.
export function installedShip(text) {
  let plugins = {};
  try { plugins = JSON.parse(text).plugins ?? {}; } catch { return null; }
  for (const prefix of PLUGIN_KEYS) {
    for (const [key, list] of Object.entries(plugins)) {
      if (!key.startsWith(prefix) || !Array.isArray(list)) continue;
      const e = list.find((x) => typeof x?.installPath === "string");
      if (e) return { path: e.installPath, commit: typeof e.gitCommitSha === "string" ? e.gitCommitSha : "" };
    }
  }
  return null;
}

// The plugin line: "installed at <path>" when the installed copy is main's (or main is unknown) and its path is a
// plain absolute path inside pluginsDir, else "clone".
export function pluginLine(installed, main, pluginsDir) {
  const path = installed?.path ?? "";
  const inside = SAFE_PATH.test(path) && SAFE_PATH.test(pluginsDir) && path.startsWith(`${pluginsDir}/`) &&
    !path.split("/").includes("..");
  const current = !SHA.test(main ?? "") || installed?.commit === main;
  return inside && current ? `installed at ${path}` : "clone";
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20_000 });
  if (r.status !== 0) throw new Error(`exit ${r.status}`);
  return r.stdout.trim();
}

export function report(env, { lsRemote = () => run("git", ["ls-remote", "https://github.com/grimfeld/swe-factory", "refs/heads/main"]).split(/\s/)[0], readInstalled } = {}) {
  if (!isTrigger(env)) return null;
  const pluginsDir = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "plugins");
  let installed = null, main = "";
  try {
    const file = join(pluginsDir, "installed_plugins.json");
    installed = installedShip(readInstalled ? readInstalled(file) : readFileSync(file, "utf8"));
  } catch { /* none */ }
  try { main = lsRemote(); } catch { main = ""; }
  return `ship session check (the plugin's SessionStart hook)\n- plugin: ${pluginLine(installed, main, pluginsDir)}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const out = report(process.env);
    if (out) console.log(out);
  } catch { /* never block a session start */ }
}
