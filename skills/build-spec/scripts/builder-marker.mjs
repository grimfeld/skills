#!/usr/bin/env node
// The builder marker: the file that makes a Claude Code session a builder session, so the plugin's hooks
// (hooks/hooks.json) act in it. Without it they do nothing, so the owner's other sessions are untouched.
//
//   builder-marker.mjs write --specs "<n> <n> …" [--mode build|resume|adjust] [--pr <n>] [--default <branch>]
//       Run by build-spec as the first thing it does. Writes <dir>/<session id>.json:
//         {"session", "specs": [<n>, …], "mode", "pr": <n>|null, "default_branch": <branch>|null,
//          "cwd": <where it was written>, "written_at": <ISO time>}
//       and prints {"marker": <path>}. --default defaults to origin/HEAD of the current checkout.
//       The session id is CLAUDE_CODE_SESSION_ID (what the hooks get as session_id). Without one it writes
//       nothing, prints {"marker": null, "reason": …} and still exits 0: the hooks are off for this run.
//   builder-marker.mjs handback --specs "<n> …"
//       Adds the specs to the marker's "handed_back" list: build-spec without the Agent tool ends them at step 3
//       with a hand-back and posts no status comment, so the Stop hook (builder-stop.mjs) doesn't wait for one.
//   builder-marker.mjs clear
//       Removes this session's marker, if any.
//   builder-marker.mjs path
//       Prints this session's marker path (or nothing without a session id).
//
// <dir> is $SHIP_BUILDER_MARKERS, else /tmp/ship-builder (os.tmpdir() on Windows): outside every repo, so it is
// never committed, and keyed by session id, so one session's marker never marks another. A marker left behind by a
// session that crashed marks nobody else; the OS clears /tmp.

import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SESSION = /^[A-Za-z0-9_-]{1,128}$/;

export function markerDir(env = process.env) {
  return env.SHIP_BUILDER_MARKERS || (process.platform === "win32" ? join(tmpdir(), "ship-builder") : "/tmp/ship-builder");
}

// The marker file for a session, or null for an id that can't name one safely.
export function markerPath(session, env = process.env) {
  return typeof session === "string" && SESSION.test(session) ? join(markerDir(env), `${session}.json`) : null;
}

// The marker's content, {} for a marker that isn't JSON (its presence is what counts), or null when there is none.
export function readMarker(session, env = process.env) {
  const path = markerPath(session, env);
  if (!path || !existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeMarker({ session, specs = [], mode = "build", pr = null, defaultBranch = null, cwd = process.cwd(), now = new Date().toISOString() }, env = process.env) {
  const path = markerPath(session, env);
  if (!path) return null;
  mkdirSync(markerDir(env), { recursive: true });
  const marker = { session, specs, mode, pr, default_branch: defaultBranch, cwd, written_at: now };
  writeFileSync(path, JSON.stringify(marker, null, 2) + "\n");
  return path;
}

// Records specs handed back at build-spec's step 3; returns the marker's path, or null when there is no marker.
export function handBack(session, specs, env = process.env) {
  const marker = readMarker(session, env);
  if (!marker) return null;
  const handed = Array.isArray(marker.handed_back) ? marker.handed_back : [];
  marker.handed_back = [...handed, ...specs.filter((n) => !handed.includes(n))];
  const path = markerPath(session, env);
  writeFileSync(path, JSON.stringify(marker, null, 2) + "\n");
  return path;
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

function main(argv) {
  const [command] = argv;
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  if (command === "write") {
    if (!markerPath(session)) {
      console.log(JSON.stringify({ marker: null, reason: "no session id (CLAUDE_CODE_SESSION_ID unset): the builder hooks are off for this run" }));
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
    console.log(JSON.stringify({ marker: handBack(session, parseSpecs(option(argv, "--specs"))) }));
    return 0;
  }
  if (command === "clear") {
    clearMarker(session);
    return 0;
  }
  if (command === "path") {
    const path = markerPath(session);
    if (path) console.log(path);
    return 0;
  }
  console.error("usage: builder-marker.mjs write --specs \"<n> …\" [--mode build|resume|adjust] [--pr <n>] [--default <branch>] | handback --specs \"<n> …\" | clear | path");
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
