#!/usr/bin/env node
// The deterministic rules behind /ship:shift. The skill makes every GitHub call and keeps
// the dialogue; this script reads and writes the shift's own files and never calls GitHub.
//
//   config
//     The shift's config, from ~/.ship/shift/config.json ($SHIP_HOME moves ~/.ship), read by
//     parseConfig below. Prints {file, version, repos, caps: {day, night},
//     hours: {dayStart, dayEnd}, warnings}. A missing file or key takes its default (no repos;
//     1 build from 08:00 to 20:00, 4 otherwise); a malformed value too, with a warning.
//
//   add <owner/repo>
//     Records the repo in the config (the skill has checked its default branch has
//     docs/agents/shipping.md). A repo already there, in any letter case, isn't added twice.
//     Prints {added, repo, repos}.
//
//   remove <owner/repo>
//     Drops the repo from the config, in any letter case. Prints {removed, repo, repos}.
//
//   list [--status <file>]
//     One line per managed repo, as text, by listLines below; "No repos yet: …" with none.
//     <file> is what the skill gathered per repo: {"<owner/repo>": {"reachable": true|false,
//     "shipping": "<shipping.md text>"|null}}. A repo the token can't reach, or whose
//     shipping.md says `Shift: paused`, is flagged on its line. Without --status, no flags.
//
//   lock --pid <pid> / unlock --pid <pid>
//     The pass lock, ~/.ship/shift/pass.lock: a file created with O_EXCL holding the running
//     pass's pid (the skill passes its claude process's pid). lock prints {acquired, pid}:
//     acquired false, with the holder's pid, while a live pass holds it, and the pass exits at
//     once; a lock whose pid is dead is taken over. unlock removes it only for the pid that holds
//     it, and prints {released, pid}. Both exit 0; read the JSON.
//
//   install-files --claude <absolute path to claude>
//     Writes the job's two files and prints {label, dir, plist, wrapper, launchdLog}:
//     ~/.ship/shift/pass.sh (0700), the wrapper launchd runs, which reads the token from the
//     Keychain (service ship-shift, account github) into GH_TOKEN and runs one pass,
//     `claude -p /ship:shift --permission-mode dontAsk --allowedTools …`, never --bare; and
//     ~/Library/LaunchAgents/ship.shift.plist, from templates/launchd.plist, running the wrapper
//     every 600 seconds and at load, with this process's PATH and HOME, its output in
//     ~/.ship/shift/launchd.log. Loading and unloading the job (launchctl) and the Keychain are
//     the skill's steps: this script never runs launchctl or security.
//
//   plist
//     The job's plist, as install-files writes it, on stdout.
//
//   paths
//     {label, dir, plist, wrapper, launchdLog}, for uninstall.
//
//   managed <owner/repo>
//     Whether the config lists the repo, in any letter case. Prints {managed, repo}; no
//     config file is false. /ship:night-shift and /ship:day-shift run it first and refuse to
//     dispatch for a managed repo.
//
// The shift's directory, ~/.ship/shift/, is created 0700 and its files 0600, outside every
// repo. Errors print `shift: <message>` on stderr and exit 1.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  repos: Object.freeze([]),
  caps: Object.freeze({ day: 1, night: 4 }),
  hours: Object.freeze({ dayStart: "08:00", dayEnd: "20:00" }),
});

const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const isRepo = (repo) => typeof repo === "string" && REPO.test(repo) && !repo.includes("..");

export function checkRepo(repo) {
  if (!isRepo(repo)) throw new Error(`not a repo (owner/name): ${repo}`);
  return repo;
}

const sameRepo = (a, b) => a.toLowerCase() === b.toLowerCase();

// The config file's text (undefined or "" for none) → the config with its defaults filled in.
export function parseConfig(text) {
  const warnings = [];
  let raw = {};
  if (text !== undefined && text.trim() !== "") {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("config.json is not JSON: fix or delete it");
    }
    if (!isObject(raw)) throw new Error("config.json is not a JSON object: fix or delete it");
  }

  const repos = [];
  if (raw.repos !== undefined && !Array.isArray(raw.repos)) warnings.push("repos is not a list: no repos");
  for (const repo of Array.isArray(raw.repos) ? raw.repos : []) {
    if (!isRepo(repo)) warnings.push(`repos: ignoring ${JSON.stringify(repo)}, not a repo (owner/name)`);
    else if (!repos.some((r) => sameRepo(r, repo))) repos.push(repo);
  }

  const pick = (group, key, ok, what) => {
    const v = isObject(raw[group]) ? raw[group][key] : undefined;
    if (v === undefined) return DEFAULT_CONFIG[group][key];
    if (ok(v)) return v;
    warnings.push(`${group}.${key} is not ${what}: using ${JSON.stringify(DEFAULT_CONFIG[group][key])}`);
    return DEFAULT_CONFIG[group][key];
  };
  const count = (v) => Number.isInteger(v) && v >= 0;
  const time = (v) => typeof v === "string" && HHMM.test(v);
  return {
    version: 1,
    repos,
    caps: { day: pick("caps", "day", count, "a whole number ≥ 0"), night: pick("caps", "night", count, "a whole number ≥ 0") },
    hours: { dayStart: pick("hours", "dayStart", time, "HH:MM"), dayEnd: pick("hours", "dayEnd", time, "HH:MM") },
    warnings,
  };
}

// The config with the repo added, and whether it was new (GitHub names ignore letter case).
export function addRepo(config, repo) {
  checkRepo(repo);
  if (config.repos.some((r) => sameRepo(r, repo))) return { added: false, config };
  return { added: true, config: { ...config, repos: [...config.repos, repo] } };
}

// The config with the repo dropped, and whether it was there.
export function removeRepo(config, repo) {
  checkRepo(repo);
  const repos = config.repos.filter((r) => !sameRepo(r, repo));
  return { removed: repos.length !== config.repos.length, config: { ...config, repos } };
}

// Whether the shift manages the repo (GitHub names ignore letter case). night-shift and
// day-shift refuse to dispatch for a managed repo.
export function isManaged(config, repo) {
  checkRepo(repo);
  return config.repos.some((r) => sameRepo(r, repo));
}

// Whether a repo's shipping.md pauses the shift: its line `- **Shift:** paused` (version 9's
// Shift section), bold or not, any letter case. Absent, or anything but `paused`: running.
export function shiftPaused(shippingMd) {
  const m = String(shippingMd ?? "").match(/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?shift:(?:\*\*)?[ \t]*(.*?)[ \t]*$/im);
  return !!m && m[1].toLowerCase() === "paused";
}

// The list's text: one line per repo, flagged from what the skill gathered for it
// ({reachable, shipping}, keyed by owner/repo in any letter case).
export function listLines(config, status = {}) {
  if (!config.repos.length) return "No repos yet: run `/ship:shift add <owner/repo>`\n";
  const of = (repo) => Object.entries(status ?? {}).find(([k]) => sameRepo(k, repo))?.[1];
  return config.repos.map((repo) => {
    const s = of(repo);
    if (s?.reachable === false) return `${repo}: the shift's token can't reach it`;
    if (s && shiftPaused(s.shipping)) return `${repo}: paused (its shipping.md says \`Shift: paused\`)`;
    return repo;
  }).join("\n") + "\n";
}

// --- the pass's command line

// What a pass may run without asking: dontAsk denies everything else. Dispatch (#346) adds its own.
export const PASS_TOOLS = Object.freeze([
  "Bash(node:*)", "Bash(gh api:*)", "Bash(security find-generic-password:*)", "Bash(mktemp:*)", "Read", "Write",
]);

// claude's arguments for one headless pass. Never --bare: it skips hooks and the Keychain login.
export function passArgv(extra = []) {
  if (extra.some((a) => /^--bare(=|$)/.test(a))) throw new Error("a pass never runs with --bare");
  return ["-p", "/ship:shift", "--permission-mode", "dontAsk", "--allowedTools", PASS_TOOLS.join(","), ...extra];
}

// --- the launchd job

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLIST_TEMPLATE = join(HERE, "..", "templates", "launchd.plist");
export const LABEL = "ship.shift";
export const INTERVAL = 600;

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

// The job's plist from the template's text: launchd runs programArgs every `interval` seconds
// (and once when loaded), from workingDirectory, with only `env`, both outputs to `log`.
export function renderPlist({ label = LABEL, programArgs, workingDirectory, log, env = {}, interval = INTERVAL }, template = readFileSync(PLIST_TEMPLATE, "utf8")) {
  if (typeof label !== "string" || !/^[A-Za-z0-9.-]+$/.test(label)) throw new Error(`not a launchd label: ${JSON.stringify(label)}`);
  if (!Array.isArray(programArgs) || !programArgs.length) throw new Error("programArgs: the command to run");
  for (const [what, path] of [["programArgs[0]", programArgs[0]], ["workingDirectory", workingDirectory], ["log", log]]) {
    if (typeof path !== "string" || !path.startsWith("/")) throw new Error(`${what} must be an absolute path: ${JSON.stringify(path)}`);
  }
  if (!Number.isInteger(interval) || interval < 60) throw new Error(`interval must be whole seconds ≥ 60: ${interval}`);
  const values = {
    __LABEL__: xml(label),
    __PROGRAM_ARGS__: programArgs.map((a) => `    <string>${xml(a)}</string>`).join("\n"),
    __WORKING_DIRECTORY__: xml(workingDirectory),
    __INTERVAL__: String(interval),
    __LOG__: xml(log),
    __ENV__: Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join("\n"),
  };
  return template.replace(/__[A-Z_]+__/g, (m) => {
    if (!(m in values)) throw new Error(`launchd.plist: unknown placeholder ${m}`);
    return values[m];
  });
}

// --- the wrapper the job runs

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// The script launchd runs: the token goes from the Keychain into GH_TOKEN and nowhere else,
// then claude runs one pass from the shift's directory. No token: it says so and starts nothing.
export function renderWrapper({ claude, dir }) {
  for (const [what, path] of [["claude", claude], ["dir", dir]]) {
    if (typeof path !== "string" || !path.startsWith("/")) throw new Error(`${what} must be an absolute path: ${JSON.stringify(path)}`);
  }
  return [
    "#!/bin/sh",
    "# Written by /ship:shift install: launchd runs this about every 10 minutes. Holds no secret.",
    'GH_TOKEN="$(/usr/bin/security find-generic-password -s ship-shift -a github -w)" || {',
    '  echo "shift: no shift token in the Keychain (service ship-shift, account github): run /ship:shift install" >&2',
    "  exit 1",
    "}",
    "export GH_TOKEN",
    `cd ${shq(dir)} || exit 1`,
    `exec ${[claude, ...passArgv()].map(shq).join(" ")}`,
    "",
  ].join("\n");
}

// --- files, under ~/.ship/shift ($SHIP_HOME overrides ~/.ship, as the Mac runner's shipDirs)

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;

export function shiftDirs(env = process.env) {
  const home = env.SHIP_HOME || join(homedir(), ".ship");
  const dir = join(home, "shift");
  return {
    home, dir, config: join(dir, "config.json"), log: join(dir, "shift.log"), lock: join(dir, "pass.lock"),
    wrapper: join(dir, "pass.sh"), launchdLog: join(dir, "launchd.log"),
    plist: join(env.HOME || homedir(), "Library", "LaunchAgents", `${LABEL}.plist`),
  };
}

// ~/.ship and ~/.ship/shift, created readable by the owner alone.
function privateDirs(dirs) {
  for (const d of [dirs.home, dirs.dir]) {
    mkdirSync(d, { recursive: true, mode: PRIVATE_DIR });
    chmodSync(d, PRIVATE_DIR);
  }
  return dirs;
}

export function readConfig(env = process.env) {
  const { config } = shiftDirs(env);
  try {
    return parseConfig(existsSync(config) ? readFileSync(config, "utf8") : "");
  } catch (e) {
    throw new Error(`${config}: ${e.message}`);
  }
}

export function writeConfig(config, env = process.env) {
  const dirs = privateDirs(shiftDirs(env));
  const { warnings, ...stored } = config;
  const tmp = `${dirs.config}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(stored, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, dirs.config);
}

// --- the pass lock: pass.lock holds the running pass's pid, created with O_EXCL

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function lockHolder(dirs) {
  try {
    const pid = JSON.parse(readFileSync(dirs.lock, "utf8")).pid;
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

const checkPid = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a pid: ${pid}`);
  return pid;
};

// Takes the lock for the pass `pid`. Held by a live pass: {acquired: false, pid: its pid}, and
// this pass exits at once. Held by a dead one (or unreadable): taken over.
export function acquireLock(dirs, pid) {
  checkPid(pid);
  privateDirs(dirs);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(dirs.lock, "wx", PRIVATE_FILE);
      try {
        writeFileSync(fd, JSON.stringify({ pid, started_at: new Date().toISOString() }) + "\n");
      } finally {
        closeSync(fd);
      }
      return { acquired: true, pid };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const holder = lockHolder(dirs);
      if (pidAlive(holder)) return { acquired: false, pid: holder };
      try { unlinkSync(dirs.lock); } catch { /* another pass took it over first */ }
    }
  }
  return { acquired: false, pid: lockHolder(dirs) };
}

// Releases the lock if the pass `pid` holds it. Prints who held it (null: nobody).
export function releaseLock(dirs, pid) {
  checkPid(pid);
  const holder = lockHolder(dirs);
  if (holder !== pid) return { released: false, pid: holder };
  unlinkSync(dirs.lock);
  return { released: true, pid };
}

// The job for these dirs: /bin/sh runs the wrapper, with the installing session's PATH (so
// launchd finds claude's helpers, gh and node) and HOME.
export function jobFor(dirs, env = process.env) {
  return {
    label: LABEL, programArgs: ["/bin/sh", dirs.wrapper], workingDirectory: dirs.dir, log: dirs.launchdLog,
    env: { PATH: env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: env.HOME || homedir() },
  };
}

// Writes the wrapper (0700, in the shift's directory) and the job's plist (in LaunchAgents).
// Loading the job is the skill's step (launchctl), not this script's.
export function installFiles(claude, env = process.env) {
  if (typeof claude !== "string" || !claude.startsWith("/") || !existsSync(claude)) {
    throw new Error(`install-files takes --claude <absolute path to claude>: ${JSON.stringify(claude ?? null)}`);
  }
  const dirs = privateDirs(shiftDirs(env));
  const wrapperTmp = `${dirs.wrapper}.${process.pid}.tmp`;
  writeFileSync(wrapperTmp, renderWrapper({ claude, dir: dirs.dir }), { mode: PRIVATE_DIR });
  renameSync(wrapperTmp, dirs.wrapper);
  mkdirSync(dirname(dirs.plist), { recursive: true });
  const plistTmp = `${dirs.plist}.${process.pid}.tmp`;
  writeFileSync(plistTmp, renderPlist(jobFor(dirs, env)), { mode: 0o644 });
  renameSync(plistTmp, dirs.plist);
  return paths(dirs);
}

const paths = (dirs) => ({ label: LABEL, dir: dirs.dir, plist: dirs.plist, wrapper: dirs.wrapper, launchdLog: dirs.launchdLog });

const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

function flag(rest, name) {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
}

function pidFlag(cmd, rest) {
  const v = flag(rest, "--pid");
  if (!v || !/^\d+$/.test(v)) throw new Error(`${cmd} takes --pid <the pass's pid>`);
  return Number(v);
}

function main(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "config":
      return print({ file: shiftDirs().config, ...readConfig() });
    case "add": {
      const repo = rest[0];
      const { added, config } = addRepo(readConfig(), repo);
      if (added) writeConfig(config);
      return print({ added, repo, repos: config.repos });
    }
    case "remove": {
      const repo = rest[0];
      const { removed, config } = removeRepo(readConfig(), repo);
      if (removed) writeConfig(config);
      return print({ removed, repo, repos: config.repos });
    }
    case "managed": {
      const repo = rest[0];
      return print({ managed: isManaged(readConfig(), repo), repo });
    }
    case "list": {
      const i = rest.indexOf("--status");
      if (i !== -1 && !rest[i + 1]) throw new Error("--status takes a file");
      const status = i === -1 ? {} : JSON.parse(readFileSync(rest[i + 1], "utf8"));
      return process.stdout.write(listLines(readConfig(), status));
    }
    case "lock":
      return print(acquireLock(shiftDirs(), pidFlag(cmd, rest)));
    case "unlock":
      return print(releaseLock(shiftDirs(), pidFlag(cmd, rest)));
    case "install-files":
      return print(installFiles(flag(rest, "--claude")));
    case "plist":
      return process.stdout.write(renderPlist(jobFor(shiftDirs())));
    case "paths":
      return print(paths(shiftDirs()));
    default:
      throw new Error("usage: shift.mjs config|add <owner/repo>|remove <owner/repo>|list [--status <file>]|managed <owner/repo>|lock --pid <pid>|unlock --pid <pid>|install-files --claude <path>|plist|paths");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`shift: ${e.message}\n`);
    process.exit(1);
  }
}
