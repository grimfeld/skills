// The shift's config and repo helpers, and its private folders under ~/.ship/shift: shared by
// every script of the shift, so none imports another's command line. No command line of its own.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { join } from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  repos: Object.freeze([]),
  caps: Object.freeze({ day: 1, night: 4 }),
  hours: Object.freeze({ dayStart: "08:00", dayEnd: "20:00" }),
  dashboard: null,
});

const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The Ship dashboard's link, which `install` stores and each pass writes its snapshot to: a claude.ai
// artifact URL (claude.ai/artifact/<id> or claude.ai/code/artifact/<id>), nothing else.
const DASHBOARD = /^https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+$/;
export const isDashboardUrl = (url) => typeof url === "string" && DASHBOARD.test(url);

export const isRepo = (repo) => typeof repo === "string" && REPO.test(repo) && !repo.includes("..");

export function checkRepo(repo) {
  if (!isRepo(repo)) throw new Error(`not a repo (owner/name): ${repo}`);
  return repo;
}

export const sameRepo = (a, b) => a.toLowerCase() === b.toLowerCase();

// An issue's or a PR's label names, from GitHub's label objects or plain names.
export const labelNames = (issue) => (issue?.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name));

// ship's git on a clone whose worktree holds the PR's code (a prepared copy's) runs
// with hooks and fsmonitor off, so no hook or fsmonitor command the PR's code planted runs. That is
// all it turns off: config the PR's code writes (a filter, an include) is caught by copies.mjs's
// cloneTampered before the clone's credentialed fetch, and every other call runs without the token.
export const COPY_GIT_CONFIG = Object.freeze(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]);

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
  const dashboard = isDashboardUrl(raw.dashboard) ? raw.dashboard : null;
  const routines = {};
  if (raw.routines !== undefined && !isObject(raw.routines)) warnings.push("routines is not an object: no builder routines");
  for (const [repo, ids] of Object.entries(isObject(raw.routines) ? raw.routines : {})) {
    if (!isRepo(repo) || !Array.isArray(ids)) { warnings.push(`routines: ignoring ${JSON.stringify(repo)}`); continue; }
    const good = ids.filter((id) => isRoutineId(id));
    if (good.length !== ids.length) warnings.push(`routines.${repo}: ignoring ids that aren't routine ids`);
    if (good.length) routines[repo] = [...new Set(good)];
  }
  if (raw.dashboard != null && !dashboard) warnings.push("dashboard is not a claude.ai artifact link: no snapshot is written");
  return {
    version: 1,
    repos,
    caps: { day: pick("caps", "day", count, "a whole number ≥ 0"), night: pick("caps", "night", count, "a whole number ≥ 0") },
    hours: { dayStart: pick("hours", "dayStart", time, "HH:MM"), dayEnd: pick("hours", "dayEnd", time, "HH:MM") },
    dashboard,
    routines,
    warnings,
  };
}

// A builder routine's id (RemoteTrigger's `trig_…`).
export const isRoutineId = (id) => typeof id === "string" && /^trig_[A-Za-z0-9]{8,64}$/.test(id);

// The builder routines recorded for a repo (any letter case): the ids a pass checks and runs, so it
// never lists every routine. [] when none.
export function routinesFor(config, repo) {
  checkRepo(repo);
  const key = Object.keys(config.routines ?? {}).find((k) => sameRepo(k, repo));
  return key ? [...config.routines[key]] : [];
}

// The config with a routine recorded for (add) or dropped from (remove) a repo.
export function editRoutines(config, repo, { add, remove } = {}) {
  checkRepo(repo);
  for (const id of [add, remove]) if (id !== undefined && !isRoutineId(id)) throw new Error(`not a routine id (trig_…): ${JSON.stringify(id)}`);
  const others = Object.fromEntries(Object.entries(config.routines ?? {}).filter(([k]) => !sameRepo(k, repo)));
  let ids = routinesFor(config, repo);
  if (add && !ids.includes(add)) ids = [...ids, add];
  if (remove) ids = ids.filter((id) => id !== remove);
  return { ...config, routines: ids.length ? { ...others, [repo]: ids } : others };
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

// Whether the shift manages the repo (GitHub names ignore letter case).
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

// Whether a process with this pid runs (EPERM: it does, as another user).
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// --- files, under ~/.ship/shift ($SHIP_HOME overrides ~/.ship)

export const PRIVATE_DIR = 0o700;
export const PRIVATE_FILE = 0o600;
// The `/loop /swe-factory:shift` session runs a pass about every INTERVAL seconds.
export const INTERVAL = 600;

export function shiftDirs(env = process.env) {
  const home = env.SHIP_HOME || join(homedir(), ".ship");
  const dir = join(home, "shift");
  return {
    home, dir, config: join(dir, "config.json"), log: join(dir, "shift.log"), lock: join(dir, "pass.lock"),
    tmp: join(dir, "tmp"), lastPass: join(dir, "last-pass.json"),
  };
}

// ~/.ship, ~/.ship/shift and its tmp folder (a pass's working files), and any `more` folders,
// created readable by the owner alone.
export function privateDirs(dirs, ...more) {
  for (const d of [dirs.home, dirs.dir, dirs.tmp, ...more]) {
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

// gh's arguments for reading a repo's docs/agents/shipping.md on its default branch (HEAD), with
// `gh api graphql`: the text, or nothing when the file isn't there. GraphQL, not the contents
// endpoint: some `gh` shims refuse `repos/…/contents` inside Claude sessions.
export function shippingArgs(repo) {
  const [owner, name] = checkRepo(repo).split("/");
  const query = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){object(expression:\"HEAD:docs/agents/shipping.md\"){... on Blob{text}}}}";
  return ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "--jq", ".data.repository.object.text // empty"];
}

// That file's text, or null when it has none; throws when gh fails. $SHIP_GH stands in for gh in tests.
export function readShipping(repo, env = process.env) {
  checkRepo(repo);
  const r = spawnSync(env.SHIP_GH || "gh", shippingArgs(repo), { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`couldn't read ${repo}'s shipping.md: ${scrub((r.stderr || r.error?.message || "").trim().split("\n").at(-1))}`);
  const text = r.stdout.replace(/\n$/, "");
  return text ? text + "\n" : null;
}
