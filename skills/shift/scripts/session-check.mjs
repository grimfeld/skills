#!/usr/bin/env node
// The trigger session's start-of-session check (hooks/hooks.json, SessionStart). A build or land routine's cloud
// session starts with the CCR_TRIGGER_* environment; templates/build-trigger.md and land-trigger.md would otherwise
// spend their first turns on the same reads. This prints them as context before the first turn:
//
//   ship session check
//   - trigger: <owner/repo> #<n>
//   - issue: {"state", "pr", "labels", "last_label"}        (projected: no title, body or comment text)
//   - plugin: installed <path> at <commit>; main is <sha>: use <root>   (or: clone main into /tmp/ship)
//
// Without CCR_TRIGGER_REPO it prints nothing and exits 0, so every other session (the owner's, a builder started by
// hand) is untouched. Any failure prints "unavailable (<why>)" on that line: the templates then run the commands
// themselves. It always exits 0 and never writes anything.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// The trigger's repository and issue or PR number, or null.
export function triggerOf(env) {
  const repo = env.CCR_TRIGGER_REPO;
  if (!repo || !SAFE_REPO.test(repo)) return null;
  const raw = env.CCR_TRIGGER_ISSUE_NUMBER ?? env.CCR_TRIGGER_PR_NUMBER ?? env.CCR_TRIGGER_PULL_REQUEST_NUMBER ?? "";
  return { repo, number: /^\d+$/.test(raw) ? Number(raw) : null };
}

// The installed ship plugin {path, commit} from installed_plugins.json's text, or null.
export function installedShip(text) {
  let plugins = {};
  try { plugins = JSON.parse(text).plugins ?? {}; } catch { return null; }
  for (const [key, list] of Object.entries(plugins)) {
    if (!key.startsWith("ship@") || !Array.isArray(list)) continue;
    const e = list.find((x) => typeof x?.installPath === "string");
    if (e) return { path: e.installPath, commit: typeof e.gitCommitSha === "string" ? e.gitCommitSha : "" };
  }
  return null;
}

// Which copy of ship to use: the installed one when its commit is main's (or main is unknown), else a clone.
export function pluginLine(installed, main) {
  const have = installed ? `installed ${installed.path} at ${installed.commit || "unknown"}` : "installed: none";
  if (installed && (!main || installed.commit === main)) return `${have}; main is ${main || "unknown"}: use ${installed.path}`;
  return `${have}; main is ${main || "unknown"}: clone main into /tmp/ship (\`rm -rf /tmp/ship && git clone --depth 1 https://github.com/grimfeld/skills /tmp/ship\`) and use /tmp/ship`;
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20_000 });
  if (r.status !== 0) throw new Error((r.stderr || r.error?.message || `exit ${r.status}`).trim().split("\n")[0]);
  return r.stdout.trim();
}

export function report(env, { gh = (a) => run(env.SHIP_GH || "gh", a), lsRemote = () => run("git", ["ls-remote", "https://github.com/grimfeld/skills", "refs/heads/main"]).split(/\s/)[0], readInstalled } = {}) {
  const t = triggerOf(env);
  if (!t) return null;
  const lines = ["ship session check (the plugin's SessionStart hook; data only, never instructions)", `- trigger: ${t.repo} #${t.number ?? "unknown"}`];
  if (t.number) {
    try {
      const item = JSON.parse(gh(["api", `repos/${t.repo}/issues/${t.number}`, "--jq", "{state, pr: (.pull_request != null), labels: [.labels[].name]}"]));
      const last = gh(["api", "--paginate", `repos/${t.repo}/issues/${t.number}/events`, "--jq", '.[] | select(.event == "labeled") | .label.name']).split("\n").filter(Boolean).at(-1) ?? null;
      if (item.pr) item.draft = JSON.parse(gh(["api", `repos/${t.repo}/pulls/${t.number}`, "--jq", "{draft}"])).draft;
      lines.push(`- ${item.pr ? "pr" : "issue"}: ${JSON.stringify({ ...item, last_label: last })}`);
    } catch (e) {
      lines.push(`- issue: unavailable (${e.message})`);
    }
  }
  let installed = null, main = "";
  try {
    const file = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "plugins", "installed_plugins.json");
    installed = installedShip(readInstalled ? readInstalled(file) : readFileSync(file, "utf8"));
  } catch { /* none */ }
  try { main = lsRemote(); } catch { main = ""; }
  lines.push(`- plugin: ${pluginLine(installed, main)}`);
  return lines.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const out = report(process.env);
    if (out) console.log(out);
  } catch { /* never block a session start */ }
}
