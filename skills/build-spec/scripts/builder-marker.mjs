#!/usr/bin/env node
// The builder marker: the file that makes a Claude Code session a builder session, so the plugin's builder hooks
// (hooks/hooks.json: builder-guard.mjs and builder-stop.mjs) act in it. Without it they do nothing, so the owner's
// other sessions are untouched. The plugin's owner-session hooks act the other way round: only in a session with no
// marker (and no CCR_TRIGGER_REPO).
// build-spec writes it only in unattended runs.
//
//   builder-marker.mjs write --specs "<n> <n> …" [--mode build|resume|adjust] [--pr <n>] [--default <branch>]
//       Run by build-spec as the first thing an unattended run does. Writes <dir>/<session id>.json:
//         {"session", "specs": [<n>, …], "mode", "pr": <n>|null, "default_branch": <branch>|null,
//          "cwd": <where it was written>, "written_at": <ISO time>}
//       and prints {"marker": <path>}. --default defaults to origin/HEAD of the current checkout. A marker already
//       there (a subagent shares its parent's session id) is merged into, not replaced: its specs gain the new ones
//       and everything else it holds stays.
//       The session id is CLAUDE_CODE_SESSION_ID (what the hooks get as session_id). Without one, or when <dir> isn't
//       safe (below), it writes nothing, prints {"marker": null, "reason": …} and still exits 0: the hooks are off.
//   builder-marker.mjs handback --specs "<n> …"
//       Adds the specs to the marker's "handed_back" list: build-spec without the Agent tool ends them at step 3
//       with a hand-back and posts no status comment, so the Stop hook (builder-stop.mjs) doesn't wait for one.
//       Only the marker's own specs are recorded; others are printed as "ignored".
//   builder-marker.mjs wait [--minutes <n>]      (default 45, at most 180)
//       Records an open wait ("waiting_until"): while it is open the Stop hook lets a turn end without the status
//       comment, so the builder can end its turn to wait for CI or a long command. It expires on its own, so a
//       forgotten wait can't switch the hook off for good.
//   builder-marker.mjs unwait
//       Clears the open wait (on waking up).
//   builder-marker.mjs clear
//       Removes this session's marker, if any. The guard denies it inside a builder session: run it yourself.
//
// <dir> is $SHIP_BUILDER_MARKERS, else /tmp/ship-builder-<uid> (os.tmpdir()\ship-builder on Windows). It is /tmp
// rather than os.tmpdir() on macOS too, because the Bash tool and the hooks can see different TMPDIRs. Outside every
// repo, so never committed; per user, created 0700 and refused (no marker, hooks off) when it is a symlink, isn't a
// folder or belongs to another user, so nobody else can plant, read or delete markers. Keyed by session id, so one
// session's marker never marks another. A marker left by a session that crashed marks nobody else; the OS clears /tmp.

import { mkdirSync, readFileSync, rmSync, writeFileSync, renameSync, existsSync, lstatSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
export const DEFAULT_WAIT_MINUTES = 45;
export const MAX_WAIT_MINUTES = 180;

export function markerDir(env = process.env) {
  if (env.SHIP_BUILDER_MARKERS) return env.SHIP_BUILDER_MARKERS;
  if (process.platform === "win32") return join(tmpdir(), "ship-builder");
  return `/tmp/ship-builder-${process.getuid()}`;
}

// Why the folder can't hold this user's files safely, or null once it exists as this user's own 0700 folder (made
// 0700 when it is theirs and looser). Also build-spec.mjs's /tmp/build-spec-<n>/ folders.
export function privateDirProblem(dir, { create }) {
  try {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    else if (!existsSync(dir)) return `${dir} doesn't exist`;
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) return `${dir} is a symlink`;
    if (!st.isDirectory()) return `${dir} is not a folder`;
    if (typeof process.getuid === "function") {
      if (st.uid !== process.getuid()) return `${dir} is owned by uid ${st.uid}, not this user (${process.getuid()})`;
      if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    }
    return null;
  } catch (error) {
    return `${dir}: ${error.message}`;
  }
}

// Why markers can't be written (making the folder if needed), or null.
export function markerDirProblem(env = process.env) {
  return privateDirProblem(markerDir(env), { create: true });
}

// The marker file for a session, or null for an id that can't name one safely.
export function markerPath(session, env = process.env) {
  return typeof session === "string" && SESSION.test(session) ? join(markerDir(env), `${session}.json`) : null;
}

// The marker's content, {} for a marker that isn't JSON (its presence is what counts), or null when there is none
// (or its folder isn't this user's).
export function readMarker(session, env = process.env) {
  const path = markerPath(session, env);
  if (!path || !existsSync(path) || privateDirProblem(markerDir(env), { create: false })) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Writes the marker through a temp file and a rename, so a crash never leaves half a marker.
function save(path, marker) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(marker, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

// Reads the session's marker, lets change(marker) edit it, and saves it; null when there is none.
export function updateMarker(session, change, env = process.env) {
  const marker = readMarker(session, env);
  if (!marker) return null;
  change(marker);
  return save(markerPath(session, env), marker);
}

const numbers = (list) => (Array.isArray(list) ? list.map(Number).filter(Number.isInteger) : []);

export function writeMarker({ session, specs = [], mode = "build", pr = null, defaultBranch = null, cwd = process.cwd(), now = new Date().toISOString() }, env = process.env) {
  const path = markerPath(session, env);
  if (!path || markerDirProblem(env)) return null;
  const old = readMarker(session, env);
  if (old && Array.isArray(old.specs)) {
    const known = numbers(old.specs);
    return save(path, { ...old, specs: [...known, ...specs.filter((n) => !known.includes(n))] });
  }
  return save(path, { session, specs, mode, pr, default_branch: defaultBranch, cwd, written_at: now });
}

// Records specs handed back at build-spec's step 3 (only the marker's own); returns the marker's path, or null
// when there is no marker.
export function handBack(session, specs, env = process.env) {
  return updateMarker(session, (marker) => {
    const own = numbers(marker.specs);
    const handed = numbers(marker.handed_back);
    marker.handed_back = [...handed, ...specs.filter((n) => own.includes(n) && !handed.includes(n))];
  }, env);
}

// Opens a wait of `minutes` (1 to MAX_WAIT_MINUTES) from now; returns the path, or null without a marker.
export function recordWait(session, minutes = DEFAULT_WAIT_MINUTES, env = process.env, now = Date.now()) {
  const m = Math.min(Math.max(Number(minutes) || DEFAULT_WAIT_MINUTES, 1), MAX_WAIT_MINUTES);
  return updateMarker(session, (marker) => { marker.waiting_until = new Date(now + m * 60_000).toISOString(); }, env);
}

export function clearWait(session, env = process.env) {
  return updateMarker(session, (marker) => { delete marker.waiting_until; }, env);
}

export function clearMarker(session, env = process.env) {
  const path = markerPath(session, env);
  if (path) rmSync(path, { force: true });
}

// "#303 #305,304" -> [303, 305, 304]
export function parseSpecs(text = "") {
  return [...String(text).matchAll(/\d+/g)].map((m) => Number(m[0]));
}

// The default branch origin/HEAD names in a checkout, or null.
export function originHead(dir = process.cwd()) {
  const r = spawnSync("git", ["-C", dir, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { encoding: "utf8" });
  const ref = r.status === 0 ? r.stdout.trim() : "";
  return ref.startsWith("origin/") ? ref.slice("origin/".length) : null;
}

function option(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const off = (reason) => JSON.stringify({ marker: null, reason: `${reason}: the builder hooks are off for this run` });

function main(argv) {
  const [command] = argv;
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  if (command === "write") {
    if (!markerPath(session)) {
      console.log(off("no session id (CLAUDE_CODE_SESSION_ID unset)"));
      return 0;
    }
    const problem = markerDirProblem();
    if (problem) {
      console.log(off(`unsafe marker folder (${problem})`));
      return 0;
    }
    const pr = option(argv, "--pr");
    const path = writeMarker({
      session,
      specs: parseSpecs(option(argv, "--specs")),
      mode: option(argv, "--mode") ?? "build",
      pr: pr ? parseSpecs(pr)[0] ?? null : null,
      defaultBranch: option(argv, "--default") ?? originHead(),
    });
    console.log(JSON.stringify({ marker: path }));
    return 0;
  }
  if (command === "handback") {
    const specs = parseSpecs(option(argv, "--specs"));
    const path = handBack(session, specs);
    const own = numbers(readMarker(session)?.specs);
    console.log(JSON.stringify({ marker: path, ignored: path ? specs.filter((n) => !own.includes(n)) : specs }));
    return 0;
  }
  if (command === "wait") {
    const path = recordWait(session, option(argv, "--minutes") ?? DEFAULT_WAIT_MINUTES);
    console.log(JSON.stringify({ marker: path, waiting_until: path ? readMarker(session).waiting_until : null }));
    return 0;
  }
  if (command === "unwait") {
    console.log(JSON.stringify({ marker: clearWait(session) }));
    return 0;
  }
  if (command === "clear") {
    clearMarker(session);
    return 0;
  }
  console.error("usage: builder-marker.mjs write --specs \"<n> …\" [--mode build|resume|adjust] [--pr <n>] [--default <branch>] | handback --specs \"<n> …\" | wait [--minutes <n>] | unwait | clear");
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
