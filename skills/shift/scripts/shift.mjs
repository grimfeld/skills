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
//   managed <owner/repo>
//     Whether the config lists the repo, in any letter case. Prints {managed, repo}; no
//     config file is false. /ship:night-shift and /ship:day-shift run it first and refuse to
//     dispatch for a managed repo.
//
// The shift's directory, ~/.ship/shift/, is created 0700 and its files 0600, outside every
// repo. Errors print `shift: <message>` on stderr and exit 1.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

// --- files, under ~/.ship/shift ($SHIP_HOME overrides ~/.ship, as the Mac runner's shipDirs)

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;

export function shiftDirs(env = process.env) {
  const home = env.SHIP_HOME || join(homedir(), ".ship");
  const dir = join(home, "shift");
  return { home, dir, config: join(dir, "config.json"), log: join(dir, "shift.log"), lock: join(dir, "pass.lock") };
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
  const dirs = shiftDirs(env);
  for (const d of [dirs.home, dirs.dir]) {
    mkdirSync(d, { recursive: true, mode: PRIVATE_DIR });
    chmodSync(d, PRIVATE_DIR);
  }
  const { warnings, ...stored } = config;
  const tmp = `${dirs.config}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(stored, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, dirs.config);
}

const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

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
    default:
      throw new Error("usage: shift.mjs config|add <owner/repo>|remove <owner/repo>|list [--status <file>]|managed <owner/repo>");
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
