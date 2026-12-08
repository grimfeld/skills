#!/usr/bin/env node
// The Mac runner: builds a shift's Mac queue on the owner's Mac (spec #307).
//
//   start --repo <owner/name> --shift night|day|shift [--remote <url>] [--no-run] < builds.json
//     Queues the builds (one record each) and returns at once. Prints {dir, records:
//     [<path>...], ids: [<id>...], runner}. With --no-run the records are "held": no runner
//     builds them until `launch` releases them (runner null), so the caller can post its
//     dispatch comments first. Without it, start launches them itself.
//   launch --repo <owner/name> --records <id,id...> [--remote <url>]
//     Releases held records (state "queued") and starts the detached runner for the repo
//     unless one is already running, which then picks them up. Prints {records, runner:
//     {pid, log, started}}.
//   run --repo <owner/name> [--for <id,id...>] [--remote <url>]
//     The runner itself, in the foreground (what launch spawns). It builds the queued records
//     it was started for (--for) and those released since it took the lock (less 10 minutes);
//     any other queued record is a dead runner's leftover, and ends unbuilt with error
//     "runner gone before start".
//
// builds.json is an array, in build order. Each entry is one headless session:
//   {"specs": [303, 305]}                 a chain, built in order in one session and worktree
//   {"specs": [310], "resume": true}      finish stuck specs' open PRs
//   {"adjust": 412, "spec": 307}          change PR #412 from its feedback
//   {"bugs": [{"number": 20, "base": "spec/303-x"}, 21]}   bugs, after the specs if any
//
// Everything lives under ~/.ship ($SHIP_HOME overrides it), never in the user's checkout:
//   clones/<owner>-<repo>/                   ship's own clone, cloned or fetched
//   worktrees/<owner>-<repo>/<id>/           one worktree per build, detached at origin/HEAD;
//                                            removed when the build exits 0, kept otherwise
//   builds/<owner>-<repo>/<id>.json, .log    the build's record and its claude output
//   builds/<owner>-<repo>/runner.lock, .log  the running runner's pid, and its own log
//
// Each build runs `claude -p <builder prompt> --allowedTools <routines' tools> --permission-mode
// dontAsk --session-id <uuid>` in its worktree, with night-shift's builder template filled and
// host `mac`. At most "Mac builds at once" (the clone's default-branch shipping.md) run
// together. `caffeinate -is -w <runner pid>` holds while any build runs. A build is not
// sandboxed: it runs as the owner, so claude and git get only BUILDER_ENV's variables. A build
// still running after $SHIP_MAC_BUILD_HOURS (default 5) is stopped, its record saying so.
// $SHIP_CLAUDE and $SHIP_CAFFEINATE name stand-ins for those two commands.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LAUNCH_GRACE_MS, parseBuildEnvironment, SHIFTS, specNumber } from "./day-shift.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, "..", "..", "night-shift", "templates", "builder-prompt.md");

// night-shift's builder routines' allowed_tools (night-shift SKILL.md, Builder routines): a Mac
// build may do what a cloud build may, no more.
export const BUILDER_ALLOWED_TOOLS = Object.freeze(["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Skill", "Agent", "ToolSearch", "WebFetch"]);
export const RECORD_VERSION = 1;
const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
// A branch name a shell may see: untrusted-input.md rule 4. The shift's prepared copies use it too.
export const SAFE_BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
// A Mac build runs unsandboxed on the owner's Mac, as the owner, so it gets only the variables a
// build needs, never the rest of the owner's environment (other services' keys, the parent Claude
// session's own variables: a build is its own session). Exact names, then prefixes.
export const BUILDER_ENV = Object.freeze([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "LANG", "TZ",
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", // Claude's auth and its installed plugins
  "GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", // GitHub: gh, and git over SSH
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
  "SHIP_BUILDER_MARKERS", // build-spec's builder guard
]);
export const BUILDER_ENV_PREFIXES = Object.freeze(["LC_", "ANTHROPIC_"]);

export function builderEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) =>
    v !== undefined && (BUILDER_ENV.includes(k) || BUILDER_ENV_PREFIXES.some((p) => k.startsWith(p)))));
}

function checkRepo(repo) {
  if (typeof repo !== "string" || !REPO.test(repo) || repo.includes("..")) throw new Error(`not a repo (owner/name): ${repo}`);
  return repo;
}

export function shipDirs(repo, env = process.env) {
  const slug = checkRepo(repo).replace("/", "-");
  const home = env.SHIP_HOME || join(homedir(), ".ship");
  return { home, clone: join(home, "clones", slug), worktrees: join(home, "worktrees", slug), builds: join(home, "builds", slug) };
}

const number = (v, what) => {
  try { return specNumber(v); } catch { throw new Error(`not a ${what} number: ${v}`); }
};

export function normalizeBuilds(builds) {
  if (!Array.isArray(builds)) throw new Error("builds must be an array");
  return builds.map((b) => {
    const specs = (b.specs ?? []).map((s) => number(s, "spec"));
    const bugs = (b.bugs ?? []).map((bug) => {
      const { number: n, base = null } = typeof bug === "object" && bug !== null ? bug : { number: bug };
      if (base !== null && (typeof base !== "string" || !SAFE_BRANCH.test(base))) throw new Error(`not a branch name: ${base}`);
      return { number: number(n, "bug"), base };
    });
    if (b.adjust !== undefined) {
      if (b.spec === undefined) throw new Error("an adjust build needs its spec");
      return { mode: "adjust", specs: [number(b.spec, "spec")], bugs: [], pr: number(b.adjust, "PR") };
    }
    if (!specs.length && !bugs.length) throw new Error("a build with no specs or bugs");
    return { mode: b.resume ? "resume" : "build", specs, bugs, pr: null };
  });
}

// night-shift's templates/builder-prompt.md, filled as night-shift's Builder routines step fills
// it, with host mac.
export function fillBuilderPrompt(template, { repo, build, host = "mac" }) {
  const hashes = (ns) => ns.map((n) => `#${n}`).join(" ");
  const specs = build.mode === "adjust" ? `#${build.pr} adjust` : hashes(build.specs);
  const values = {
    REPO: checkRepo(repo),
    HOST: host,
    SPECS: specs,
    SPEC: build.mode === "adjust" ? `#${build.specs[0]}` : specs,
    RESUME: build.mode === "resume" ? " resume" : "",
    BUGS: build.bugs.map((b) => `#${b.number}: /ship:fix-me #${b.number} unattended${b.base ? ` base=${b.base}` : ""}`).join("; "),
    BUG_NUMBERS: hashes(build.bugs.map((b) => b.number)),
  };
  const paragraphs = template.split("\n\n").filter((p) =>
    !(p.startsWith("Build these specs") && !build.specs.length) && !(p.startsWith("Fix these bugs") && !build.bugs.length));
  const out = paragraphs.join("\n\n").replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in values ? values[k] : m));
  const left = out.match(/\{\{[A-Z_]+\}\}/);
  if (left) throw new Error(`builder template placeholder left unfilled: ${left[0]}`);
  return out;
}

// How long one build may run before the runner stops it: $SHIP_MAC_BUILD_HOURS, else 5 hours,
// a cloud session's own limit. A stuck builder would otherwise hold a slot, and the Mac awake, for good.
export const DEFAULT_BUILD_HOURS = 5;
export function buildTimeLimitMs(env = process.env) {
  const raw = env.SHIP_MAC_BUILD_HOURS;
  if (raw === undefined || raw === "") return DEFAULT_BUILD_HOURS * 3600_000;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error(`SHIP_MAC_BUILD_HOURS must be a number of hours above 0, not ${raw}`);
  return Math.round(hours * 3600_000);
}
const KILL_GRACE_MS = 30_000;

export const claudeArgs = (prompt, session) =>
  ["-p", prompt, "--allowedTools", BUILDER_ALLOWED_TOOLS.join(","), "--permission-mode", "dontAsk", "--session-id", session];

// --- records

// Logs hold a build's whole output and the clone its code: folders 0700, files 0600, so no other
// user of the Mac reads them. An existing folder is narrowed too.
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
function privateDir(dir, home) {
  for (const d of home ? [home, dir] : [dir]) {
    mkdirSync(d, { recursive: true, mode: PRIVATE_DIR });
    chmodSync(d, PRIVATE_DIR);
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, file);
}

// A new file, never an existing one (wx): null when the name is taken.
function createFile(file, text) {
  let fd;
  try {
    fd = openSync(file, "wx", PRIVATE_FILE);
  } catch (e) {
    if (e.code === "EEXIST") return null;
    throw e;
  }
  try { writeFileSync(fd, text); } finally { closeSync(fd); }
  return file;
}

// git, run with `pre` before its arguments (config such as -c core.hooksPath=…), only `env`'s
// variables, and from `cwd` unless the call names its own folder. A failure throws its last
// stderr line, passed through `clean` (the shift scrubs tokens from it).
export function makeGit({ env, bin = "git", pre = [], cwd: home, clean = (s) => s }) {
  return (args, cwd = home) => {
    const r = spawnSync(bin, [...pre, ...args], { cwd, encoding: "utf8", env });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${clean((r.stderr || r.error?.message || "").trim().split("\n").at(-1) ?? "")}`);
    return r.stdout;
  };
}

// Ship's clone of a repo (shipDirs' `clone`), cloned from `remote` when missing (folder 0700),
// else fetched: all of origin, pruned, with origin/HEAD re-read; or, with `refspecs`, those alone
// and no FETCH_HEAD written, so it never races another fetch's. → "cloned" or "fetched".
export function cloneOrFetch(clone, { git, remote, refspecs = null, log = () => {} }) {
  let how = "fetched";
  if (!existsSync(join(clone, ".git"))) {
    privateDir(dirname(clone));
    git(["clone", "--quiet", "--", remote, clone]);
    how = "cloned";
  }
  chmodSync(clone, PRIVATE_DIR);
  if (refspecs) git(["fetch", "--quiet", "--no-write-fetch-head", "origin", ...refspecs], clone);
  else if (how === "fetched") {
    git(["fetch", "--prune", "--quiet", "origin"], clone);
    try { git(["remote", "set-head", "origin", "--auto"], clone); } catch (e) { log(`${e.message}; keeping origin/HEAD`); }
  }
  return how;
}

const stamp = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export function queueBuilds(repo, shift, builds, { env = process.env, now = new Date(), hold = false } = {}) {
  if (!SHIFTS.includes(shift)) throw new Error(`--shift must be ${SHIFTS.join(", ")}, not ${shift}`);
  const dirs = shipDirs(repo, env);
  const normal = normalizeBuilds(builds);
  privateDir(dirs.builds, dirs.home);
  return normal.map((build, seq) => {
    const base = [stamp(now), seq, ...build.specs, ...build.bugs.map((b) => b.number)].join("-");
    // Two starts in the same second: the later record takes a suffix, never the earlier one's file.
    for (let n = 0; ; n++) {
      const id = n ? `${base}-${n}` : base;
      const record = {
        version: RECORD_VERSION, id, repo, shift, host: "mac", ...build, seq,
        state: "queued", queued_at: now.toISOString(), started_at: null, ended_at: null,
        pid: null, runner_pid: null, session: null, log: join(dirs.builds, `${id}.log`), worktree: null,
        exit_code: null, signal: null, error: null,
      };
      if (hold) record.state = "held";
      const file = createFile(join(dirs.builds, `${id}.json`), JSON.stringify(record, null, 2) + "\n");
      if (file) return file;
    }
  });
}

// Every record of the repo, in build order (queued time, then place in its queue).
export function readRecords(repo, env = process.env) {
  const { builds } = shipDirs(repo, env);
  if (!existsSync(builds)) return [];
  const out = [];
  for (const name of readdirSync(builds)) {
    if (!name.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(builds, name), "utf8"));
      if (r && r.version === RECORD_VERSION && typeof r.id === "string") out.push(r);
    } catch { /* a half-written or foreign file: skip it */ }
  }
  return out.sort((a, b) => Date.parse(a.queued_at) - Date.parse(b.queued_at) || a.seq - b.seq || a.id.localeCompare(b.id));
}

const recordFile = (dirs, id) => join(dirs.builds, `${id}.json`);
function updateRecord(dirs, id, patch) {
  const file = recordFile(dirs, id);
  const r = { ...JSON.parse(readFileSync(file, "utf8")), ...patch };
  writeJson(file, r);
  return r;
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

// --- the runner

function lockRunner(dirs) {
  const lock = join(dirs.builds, "runner.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lock, "wx", PRIVATE_FILE);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + "\n");
      closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (pidAlive(runnerPid(dirs))) return false;
      try { unlinkSync(lock); } catch { /* another runner took it first */ }
    }
  }
  return false;
}

export function runnerPid(dirs) {
  try { return JSON.parse(readFileSync(join(dirs.builds, "runner.lock"), "utf8")).pid ?? null; } catch { return null; }
}

function unlock(dirs) {
  if (runnerPid(dirs) === process.pid) try { unlinkSync(join(dirs.builds, "runner.lock")); } catch { /* gone */ }
}

// Runs the repo's queued builds to the end. Resolves with {ran} (builds started and ended,
// whatever their outcome) or {skipped}.
export async function runQueue(repo, opts = {}) {
  const env = opts.env ?? process.env;
  const dirs = shipDirs(repo, env);
  const gitBin = "git";
  const claudeBin = opts.claude ?? env.SHIP_CLAUDE ?? "claude";
  const caffeinateBin = opts.caffeinate ?? env.SHIP_CAFFEINATE ?? "caffeinate";
  const template = opts.template ?? readFileSync(TEMPLATE, "utf8");
  const log = opts.log ?? ((line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`));
  const childEnv = builderEnv(opts.childEnv ?? process.env);
  const remote = opts.remote ?? `https://github.com/${repo}.git`;
  let timeLimitMs = opts.timeLimitMs;
  if (timeLimitMs === undefined) {
    try { timeLimitMs = buildTimeLimitMs(env); } catch (e) {
      timeLimitMs = DEFAULT_BUILD_HOURS * 3600_000;
      log(`${e.message}; using ${DEFAULT_BUILD_HOURS} h`);
    }
  }

  privateDir(dirs.builds, dirs.home);
  if (!lockRunner(dirs)) return { skipped: "another runner is building this repo" };
  // Its own: the records it was started for, and those released since it first took the lock
  // (a later lock, after handing it back, keeps this time), less a few minutes for a launch
  // whose own runner lost the lock to this one. Any other queued record waited for a runner
  // that died before starting it: the morning reads it as crashed, so it never runs.
  const since = Date.now() - LAUNCH_GRACE_MS;
  const startedFor = new Set(opts.for ?? []);
  const own = (r) => startedFor.has(r.id) || Date.parse(r.released_at ?? r.queued_at) >= since;

  const git = makeGit({ env: childEnv, bin: gitBin });
  const fetch = () => cloneOrFetch(dirs.clone, { git, remote, log });

  let atOnce = 1;
  let awake = null;
  const running = new Map();
  let ran = 0;
  // caffeinate -w also lets go if this runner dies.
  const keepAwake = () => {
    if (awake) return;
    const held = spawn(caffeinateBin, ["-is", "-w", String(process.pid)], { stdio: "ignore" });
    held.on("error", (e) => { log(`caffeinate: ${e.message}; the Mac may sleep`); if (awake === held) awake = null; });
    awake = held;
  };
  const release = () => {
    if (awake) { awake.kill("SIGTERM"); awake = null; }
  };
  try {
    fetch();
    try {
      atOnce = parseBuildEnvironment(git(["show", "origin/HEAD:docs/agents/shipping.md"], dirs.clone)).macBuildsAtOnce;
    } catch (e) {
      log(`${e.message}; building 1 at a time`);
    }
    log(`runner ${process.pid} for ${repo}: ${atOnce} at once`);

    const startBuild = (record) => new Promise((resolve) => {
      const session = randomUUID();
      const worktree = join(dirs.worktrees, record.id);
      const end = (patch) => {
        updateRecord(dirs, record.id, { state: "ended", ended_at: new Date().toISOString(), ...patch });
        resolve();
      };
      let fd;
      try {
        updateRecord(dirs, record.id, { state: "running", runner_pid: process.pid, session, worktree, started_at: new Date().toISOString() });
        try { fetch(); } catch (e) { log(`${e.message}; building from the last fetch`); }
        privateDir(dirs.worktrees);
        git(["worktree", "prune"], dirs.clone);
        git(["worktree", "add", "--detach", "--quiet", worktree, "origin/HEAD"], dirs.clone);
        const prompt = fillBuilderPrompt(template, { repo, build: record });
        fd = openSync(record.log, "a", PRIVATE_FILE);
        keepAwake();
        // Its own process group, so the time limit stops claude and whatever it started.
        const child = spawn(claudeBin, claudeArgs(prompt, session), { cwd: worktree, stdio: ["ignore", fd, fd], env: childEnv, detached: true });
        closeSync(fd);
        fd = undefined;
        let failed = null;
        let timedOut = false;
        let killer = null;
        const stop = (signal) => {
          try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
        };
        const limit = child.pid ? setTimeout(() => {
          timedOut = true;
          log(`${record.id}: time limit (${timeLimitMs / 3600_000} h) reached; stopping it`);
          stop("SIGTERM");
          killer = setTimeout(() => stop("SIGKILL"), KILL_GRACE_MS);
        }, timeLimitMs) : null;
        child.on("error", (e) => { failed = e; });
        child.on("close", (code, signal) => {
          clearTimeout(limit);
          clearTimeout(killer);
          if (failed) return end({ error: `${claudeBin}: ${failed.code ?? failed.message}` });
          if (code === 0) try { git(["worktree", "remove", "--force", worktree], dirs.clone); } catch (e) { log(e.message); }
          end({ exit_code: code, signal, error: timedOut ? `stopped at the time limit (${timeLimitMs / 3600_000} h)` : null });
        });
        if (child.pid) updateRecord(dirs, record.id, { pid: child.pid });
        log(`started ${record.id} (pid ${child.pid ?? "none"})`);
      } catch (e) {
        if (fd !== undefined) closeSync(fd);
        log(`${record.id}: ${e.message}`);
        end({ error: e.message });
      }
    });

    const queuedNow = () => readRecords(repo, env).filter((r) => {
      if (r.state !== "queued" || running.has(r.id)) return false;
      if (own(r)) return true;
      updateRecord(dirs, r.id, { state: "ended", ended_at: new Date().toISOString(), error: "runner gone before start" });
      log(`${r.id}: queued before this runner, by one gone before starting it; ended unbuilt`);
      return false;
    });
    for (;;) {
      const queued = queuedNow();
      while (running.size < atOnce && queued.length) {
        const record = queued.shift();
        const done = startBuild(record).then(() => { running.delete(record.id); ran++; });
        running.set(record.id, done);
      }
      if (running.size) {
        await Promise.race(running.values());
        continue;
      }
      // Nothing running and nothing queued: hand the lock back, then look once more, so a
      // build queued meanwhile is either seen here or starts a runner of its own.
      release();
      unlock(dirs);
      if (!readRecords(repo, env).some((r) => r.state === "queued" && own(r)) || !lockRunner(dirs)) break;
    }
  } finally {
    release();
    unlock(dirs);
  }
  log(`runner ${process.pid} done: ${ran} ran`);
  return { ran };
}

// --- start: queue; launch: release, then the detached runner

const RECORD_ID = /^[0-9]{8}T[0-9]{6}Z(-[0-9]+)+$/;

export function start(repo, shift, builds, { env = process.env, remote, run = true } = {}) {
  const dirs = shipDirs(repo, env);
  const records = queueBuilds(repo, shift, builds, { env, hold: true });
  const ids = records.map((f) => JSON.parse(readFileSync(f, "utf8")).id);
  const runner = run ? launch(repo, ids, { env, remote }).runner : null;
  return { dir: dirs.builds, records, ids, runner };
}

export function launch(repo, ids, { env = process.env, remote } = {}) {
  const dirs = shipDirs(repo, env);
  if (!Array.isArray(ids) || !ids.length) throw new Error("launch needs --records <id,id...>");
  for (const id of ids) {
    if (typeof id !== "string" || !RECORD_ID.test(id)) throw new Error(`not a record id: ${id}`);
    if (!existsSync(recordFile(dirs, id))) throw new Error(`no record ${id} for ${repo}`);
    if (JSON.parse(readFileSync(recordFile(dirs, id), "utf8")).state !== "held") throw new Error(`record ${id} is not held`);
  }
  const released_at = new Date().toISOString();
  const records = ids.map((id) => { updateRecord(dirs, id, { state: "queued", released_at }); return recordFile(dirs, id); });
  const live = runnerPid(dirs);
  const runnerLog = join(dirs.builds, "runner.log");
  if (pidAlive(live)) return { records, runner: { pid: live, log: runnerLog, started: false } };
  const fd = openSync(runnerLog, "a", PRIVATE_FILE);
  const args = [fileURLToPath(import.meta.url), "run", "--repo", repo, "--for", ids.join(","), ...(remote ? ["--remote", remote] : [])];
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", fd, fd], env });
  closeSync(fd);
  child.unref();
  return { records, runner: { pid: child.pid, log: runnerLog, started: true } };
}

const FLAGS = new Set(["no-run"]);
function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument: ${argv[i]}`);
    const name = argv[i].slice(2);
    opts[name] = FLAGS.has(name) ? true : argv[++i];
  }
  return opts;
}
const list = (v) => String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const opts = parseArgs(rest);
  const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");
  switch (cmd) {
    case "start":
      return print(start(opts.repo, opts.shift, JSON.parse(readFileSync(0, "utf8")), { remote: opts.remote, run: !opts["no-run"] }));
    case "launch":
      return print(launch(opts.repo, list(opts.records), { remote: opts.remote }));
    case "run":
      return print(await runQueue(checkRepo(opts.repo), { remote: opts.remote, for: list(opts.for) }));
    default:
      throw new Error("usage: mac-runner.mjs start|launch|run --repo <owner/name> …");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`mac-runner: ${e.message}\n`);
    process.exit(1);
  });
}
