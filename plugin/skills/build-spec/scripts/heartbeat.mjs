#!/usr/bin/env node
// The build's heartbeat: while a cloud build runs, a background loop refreshes a `"heartbeat":"<ISO time>"` field
// in the JSON of this session's own `dispatched` status comment on each spec of the run (the comment the build
// routine posts as it starts: shift/templates/build-trigger.md), edited in place about every BEAT_MS. The shift's
// supervise.mjs reads it: a heartbeat older than HEARTBEAT_DEAD_MS there, with no push or status since and no CI
// running, is a crashed session, which recover.mjs resumes or rebuilds.
//
// Why that comment: the shift already reads it as the build's dispatch, so the heartbeat belongs to that dispatch
// and a later dispatch starts without one; an edit adds no comment and notifies nobody; and only its author (this
// session's login) or someone with write access can edit it, which is whom supervise trusts. One list, one read
// and one edit per spec per beat, all from this script: no model turn is spent on it.
//
//   heartbeat.mjs start --specs "<n> …" [--repo <owner/repo>]
//     Records the run in <marker dir>/<session id>.heartbeat.json (the builder marker's folder: this user's own, and
//     the builder guard refuses commands that touch it) and starts the loop, detached. build-spec.mjs start calls it
//     for an unattended run; fix-me runs it. Prints {heartbeat: <path>|null, reason?}: null without a session id
//     (CLAUDE_CODE_SESSION_ID), with an unsafe folder, or with SHIP_HEARTBEAT=off.
//   heartbeat.mjs ensure
//     Starts the loop again when this session started one that has died and hasn't ended. build-spec.mjs calls it
//     on every command but start and on each ci-wait poll, and token-usage.mjs on every mark. Prints nothing.
//   heartbeat.mjs run
//     The loop, started by start or ensure. It beats at once and then every BEAT_MS ($SHIP_HEARTBEAT_SECONDS in
//     tests), and ends, recording why in the state file's "ended", when no spec of the run has an open dispatch by
//     this login (a report or `not-started` followed it, a later dispatch replaced it, or there is none). It also
//     stops after MAX_LIFE_MS, or when another loop took over the state file (ensure starts a new one then).
// GitHub is reached with `gh api` ($SHIP_GH or gh). A failed call is retried at the next beat; it never ends the loop.

import { spawn, spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { markerDirProblem, markerPath, parseSpecs } from "./builder-marker.mjs";
import { NIGHT_SHIFT_MARK, SHIFT_ENDING_STATUSES, TRUSTED_AUTHORS, statusJson } from "../../shift/scripts/statuses.mjs";

export const BEAT_MS = 20 * 60_000;
export const MAX_LIFE_MS = 24 * 3600_000;
const HERE = dirname(fileURLToPath(import.meta.url));
const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// ---- Pure helpers (tested directly).

// The dispatch this login's heartbeat refreshes on one spec: its latest trusted `dispatched` comment by `me`, when
// no trusted status ends it (a report or `not-started`) and no later dispatch replaces it. comments: [{id,
// created_at, author_association, login, body (the first line is enough)}]. → that comment, or null.
export function openDispatch(comments, me) {
  if (!me) return null;
  const marked = (comments ?? [])
    .filter((c) => TRUSTED_AUTHORS.has(c?.author_association))
    .map((c) => ({ ...c, json: statusJson(c.body) }))
    .filter((c) => c.json)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const i = marked.findLastIndex((c) => c.json.status === "dispatched" && c.login === me);
  if (i < 0) return null;
  const later = marked.slice(i + 1);
  if (later.some((c) => c.json.status === "dispatched" || SHIFT_ENDING_STATUSES.includes(c.json.status))) return null;
  const { json, ...comment } = marked[i];
  return comment;
}

// A dispatched comment's body with its marker's "heartbeat" set to `at`, the rest kept byte for byte; null when
// its first line isn't a dispatched marker.
export function withHeartbeat(body, at) {
  const text = String(body ?? "");
  const nl = text.indexOf("\n");
  const first = nl < 0 ? text : text.slice(0, nl);
  const json = statusJson(first);
  if (!json || json.status !== "dispatched") return null;
  const marker = `<!-- night-shift ${JSON.stringify({ ...json, heartbeat: at }).replace(/--/g, "-\\u002d")} -->`;
  return first.replace(NIGHT_SHIFT_MARK, () => marker) + (nl < 0 ? "" : text.slice(nl));
}

// One beat over the run's specs. api: {comments(n) → [{id, created_at, author_association, login, body}],
// body(id) → the comment's body, patch(id, body)}. → {at, open (specs whose dispatch is still open, or unreadable),
// beat: [specs refreshed], errors: [messages]}.
export function beatOnce({ specs, me, api, now = new Date() }) {
  const at = now.toISOString();
  const out = { at, open: 0, beat: [], errors: [] };
  for (const n of specs) {
    let d;
    try {
      d = openDispatch(api.comments(n), me);
    } catch (e) {
      out.open++; // unread: still open for all we know
      out.errors.push(`#${n}: ${String(e.message).split("\n")[0]}`);
      continue;
    }
    if (!d) continue;
    out.open++;
    try {
      const next = withHeartbeat(api.body(d.id), at);
      if (next !== null) { api.patch(d.id, next); out.beat.push(n); }
    } catch (e) {
      out.errors.push(`#${n}: ${String(e.message).split("\n")[0]}`);
    }
  }
  return out;
}

// ---- The state file.

export function statePath(session, env = process.env) {
  const marker = markerPath(session, env);
  return marker ? marker.replace(/\.json$/, ".heartbeat.json") : null;
}

export function readState(session, env = process.env) {
  const path = statePath(session, env);
  if (!path) return null;
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : null;
  } catch {
    return null;
  }
}

function writeState(session, change, env = process.env) {
  const path = statePath(session, env);
  const state = { ...(readState(session, env) ?? {}) };
  change(state);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  return state;
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// The loop names its repository itself, so it runs from / : a checkout removed meanwhile can't stop it starting.
function spawnLoop(state, env) {
  const child = spawn(process.execPath, [join(HERE, "heartbeat.mjs"), "run"], { cwd: "/", env, detached: true, stdio: "ignore" });
  child.on("error", () => {}); // a loop that can't start is restarted by the next ensure
  child.unref();
  return child.pid ?? null;
}

// Records the run and starts its loop. → {heartbeat: path|null, reason?}.
export function startHeartbeat({ specs, repo, session = process.env.CLAUDE_CODE_SESSION_ID, env = process.env, launch = spawnLoop }) {
  if (env.SHIP_HEARTBEAT === "off") return { heartbeat: null, reason: "SHIP_HEARTBEAT=off" };
  const path = statePath(session, env);
  if (!path) return { heartbeat: null, reason: "no session id (CLAUDE_CODE_SESSION_ID unset)" };
  const problem = markerDirProblem(env);
  if (problem) return { heartbeat: null, reason: `unsafe marker folder (${problem})` };
  if (!SAFE_REPO.test(repo ?? "")) return { heartbeat: null, reason: "no repository" };
  const old = readState(session, env);
  const running = old && !old.ended && alive(old.pid) ? old.pid : null;
  const known = Array.isArray(old?.specs) && !old.ended ? old.specs : [];
  const state = writeState(session, (s) => {
    for (const k of Object.keys(s)) delete s[k];
    Object.assign(s, { session, repo, specs: [...new Set([...known, ...specs])], started_at: new Date().toISOString(), pid: running, beat_at: null, ended: null });
  }, env);
  if (running) return { heartbeat: path }; // the running loop reads the new specs at its next beat
  const pid = launch(state, env);
  writeState(session, (s) => { s.pid = pid; }, env);
  return { heartbeat: path };
}

// Starts the loop again when it died before ending. → whether it started one.
export function ensureHeartbeat({ session = process.env.CLAUDE_CODE_SESSION_ID, env = process.env, launch = spawnLoop } = {}) {
  if (env.SHIP_HEARTBEAT === "off") return false;
  const state = readState(session, env);
  if (!state || state.ended || alive(state.pid)) return false;
  const pid = launch(state, env);
  writeState(session, (s) => { s.pid = pid; }, env);
  return true;
}

// ---- The loop.

function gh(args, input) {
  const r = spawnSync(process.env.SHIP_GH || "gh", args, { encoding: "utf8", input, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh ${args[1] ?? ""}: ${(r.stderr || "").trim().split("\n")[0] || `exit ${r.status}`}`);
  return r.stdout;
}

const ghApi = (repo) => ({
  comments: (n) => gh(["api", "--paginate", `repos/${repo}/issues/${Number(n)}/comments?per_page=100`, "--jq", '.[] | {id, created_at, author_association, login: .user.login, body: (.body | split("\\n") | .[0])} | @json'])
    .split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)),
  body: (id) => JSON.parse(gh(["api", `repos/${repo}/issues/comments/${Number(id)}`, "--jq", "{body}"])).body,
  patch: (id, body) => gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${Number(id)}`, "--input", "-", "--jq", ".id"], JSON.stringify({ body })),
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function run({ session = process.env.CLAUDE_CODE_SESSION_ID, env = process.env, api = null, me = null, interval = null, now = () => new Date(), wait = sleep } = {}) {
  const first = readState(session, env);
  if (!first || first.ended || !SAFE_REPO.test(first.repo ?? "")) return "no state";
  writeState(session, (s) => { s.pid = process.pid; }, env);
  const every = interval ?? (Number(env.SHIP_HEARTBEAT_SECONDS) > 0 ? Number(env.SHIP_HEARTBEAT_SECONDS) * 1000 : BEAT_MS);
  const born = now().getTime();
  const github = api ?? ghApi(first.repo);
  let login = me;
  const end = (why) => { writeState(session, (s) => { s.ended = why; s.ended_at = now().toISOString(); }, env); return why; };
  for (;;) {
    const state = readState(session, env);
    if (!state || state.pid !== process.pid) return "replaced";
    if (state.ended) return state.ended;
    if (now().getTime() - born > MAX_LIFE_MS) return "too old"; // ensure starts a fresh loop if the build still runs
    if (!login) { try { login = JSON.parse(gh(["api", "user", "--jq", "{login}"])).login; } catch { /* next beat */ } }
    if (login) {
      const specs = parseSpecs((state.specs ?? []).join(" "));
      const result = beatOnce({ specs, me: login, api: github, now: now() });
      writeState(session, (s) => { s.checked_at = result.at; if (result.beat.length) s.beat_at = result.at; s.errors = result.errors; }, env);
      if (result.open === 0) return end("no open dispatch: the build reported, or no dispatched comment by this login");
    }
    await wait(every);
  }
}

// ---- CLI

function option(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function repoFromOrigin() {
  const r = spawnSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim().replace(/(\.git)?\/?$/, "").replace(/.*[/:]([^/:]+\/[^/:]+)$/, "$1") : null;
}

async function main(argv) {
  const [command] = argv;
  if (command === "start") {
    console.log(JSON.stringify(startHeartbeat({ specs: parseSpecs(option(argv, "--specs")), repo: option(argv, "--repo") ?? repoFromOrigin() })));
    return 0;
  }
  if (command === "ensure") {
    ensureHeartbeat();
    return 0;
  }
  if (command === "run") {
    await run();
    return 0;
  }
  console.error('usage: heartbeat.mjs start --specs "<n> …" [--repo <owner/repo>] | ensure | run');
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(`heartbeat: ${e?.message ?? e}`); process.exitCode = 1; });
}
