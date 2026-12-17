#!/usr/bin/env node
// ship's owner-session hooks (hooks/hooks.json). They act in the owner's own sessions while a `/swe-factory:` command runs,
// and do nothing in a builder session (one with a builder marker, or started by a GitHub trigger), where the builder
// hooks rule. Neither ever blocks a prompt.
//
//   owner-hooks.mjs prompt < hook-input.json
//       UserPromptSubmit and UserPromptExpansion. Records which command the session is running, in
//       <dir>/<session id>.json: a `/swe-factory:<name>` prompt (or the expansion of `swe-factory:<name>`) makes it
//       `swe-factory:<name>`. The plugin's old prefix, `ship:`, counts the same way. Any other slash command (`/name` or `/plugin:name`, then a space or the end) clears it; plain text, a prompt
//       starting with a path (`/tmp/x is full`) and notifications leave it as it is. When a ship command starts
//       and the session's context is already over the threshold, it prints, once per session, a `systemMessage`
//       suggesting a fresh session. It never blocks, and never adds to Claude's context.
//   owner-hooks.mjs remote-trigger < hook-input.json
//       PreToolUse on RemoteTrigger. While a ship command is the session's current command, it denies the read-only
//       actions whose answers bloat a session (`list`, `get`, `list_runs`, `get_run_log`), with a reason. A stored
//       command that isn't `swe-factory:` or `ship:` and a lowercase name counts as none, so nothing else from the file reaches the reason.
//       `create`, `create_webhook_trigger`, `update` and `run` (what `/swe-factory:shift setup` uses) always go through, and
//       so does everything outside a ship command, e.g. the owner's own `/schedule list`.
//
// Context size: the hooks get no token count, so it is read from the transcript (transcript_path): the last main-thread
// assistant message's usage, input + cache read + cache write + output, which is what the next request re-sends.
// The transcript may lag a turn behind; a suggestion one turn late is fine. Threshold: $SHIP_FRESH_SESSION_TOKENS,
// default 150000.
//
// <dir> is $SHIP_OWNER_STATE, else /tmp/ship-owner-<uid> (os.tmpdir()\ship-owner on Windows), created 0700 (or tightened
// to it), per user, outside every repo, by scripts/private-dir.mjs as for the builder marker; a folder that is a
// symlink or someone else's turns these hooks off. Anything unreadable or unexpected allows: exit 0 with no output.

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readMarker } from "../skills/build-spec/scripts/builder-marker.mjs";
import { privateDirProblem } from "./private-dir.mjs";

export const DEFAULT_THRESHOLD = 150000;
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
// A ship command's name, as stored and as shown in the refusal: `swe-factory:` (or `ship:`, the plugin's old name, still
// installed in some sessions) and a lowercase skill name.
export const SHIP_COMMAND = /^(?:swe-factory|ship):[a-z0-9][a-z0-9-]{0,63}$/;
// A slash command as Claude Code reads one: `/name` or `/plugin:name`, then a space or the end. A path such as
// `/tmp/x is full` isn't one.
const SLASH_COMMAND = /^\/([A-Za-z0-9][\w-]*(?::[A-Za-z0-9][\w-]*)?)(?=\s|$)/;
const READ_ACTIONS = new Set(["list", "get", "list_runs", "get_run_log"]);
const TAIL_BYTES = 2 * 1024 * 1024;

export function stateDir(env = process.env) {
  if (env.SHIP_OWNER_STATE) return env.SHIP_OWNER_STATE;
  if (process.platform === "win32") return join(tmpdir(), "ship-owner");
  return `/tmp/ship-owner-${process.getuid()}`;
}

// The state folder, made or tightened to 0700, or null when it can't be this user's own.
function safeDir(env) {
  const dir = stateDir(env);
  return privateDirProblem(dir, { create: true }) ? null : dir;
}

function statePath(session, env) {
  if (typeof session !== "string" || !SESSION.test(session)) return null;
  const dir = safeDir(env);
  return dir && join(dir, `${session}.json`);
}

export function readState(session, env = process.env) {
  const path = statePath(session, env);
  if (!path || !existsSync(path)) return {};
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
}

function writeState(session, state, env) {
  const path = statePath(session, env);
  if (!path) return;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

// A builder session: the builder hooks rule there, so these do nothing.
export function isBuilder(input, env = process.env) {
  return Boolean(env.CCR_TRIGGER_REPO || readMarker(input.session_id, env));
}

// What the prompt does to the session's current command: {ship: "ship:<name>"}, {other: true}, or null (no change).
export function commandOf(input) {
  if (input.hook_event_name === "UserPromptExpansion") {
    const name = String(input.command_name || "");
    return SHIP_COMMAND.test(name) ? { ship: name } : name ? { other: true } : null;
  }
  const first = String(input.prompt || "").trimStart().split("\n")[0];
  const m = first.match(SLASH_COMMAND);
  if (!m) return null;
  return SHIP_COMMAND.test(m[1]) ? { ship: m[1] } : { other: true };
}

// The context the next request re-sends, from the transcript's last main-thread assistant usage, or null.
export function contextTokens(transcriptPath) {
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"usage"')) continue;
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }
      const u = entry?.message?.usage;
      if (entry?.type !== "assistant" || entry.isSidechain || !u) continue;
      return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function threshold(env = process.env) {
  const n = Number(env.SHIP_FRESH_SESSION_TOKENS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_THRESHOLD;
}

// The prompt hook: the output object to print, or null for none.
export function onPrompt(input, env = process.env) {
  if (!input || isBuilder(input, env)) return null;
  const change = commandOf(input);
  if (!change) return null;
  const state = readState(input.session_id, env);
  if (change.other) {
    if (state.command) writeState(input.session_id, { ...state, command: null }, env);
    return null;
  }
  const next = { ...state, command: change.ship };
  let out = null;
  if (!state.warned) {
    const tokens = contextTokens(input.transcript_path);
    if (tokens !== null && tokens >= threshold(env)) {
      next.warned = true;
      out = {
        systemMessage: `ship: this session already holds about ${Math.round(tokens / 1000)}k tokens of context, and every turn of /${change.ship} re-reads all of it. A fresh session (or /clear first) would cost much less. Only a suggestion: the command runs either way.`,
      };
    }
  }
  if (next.command !== state.command || next.warned !== state.warned) writeState(input.session_id, next, env);
  return out;
}

// The RemoteTrigger guard: the PreToolUse output to print, or null to allow.
export function onRemoteTrigger(input, env = process.env) {
  if (!input || input.tool_name !== "RemoteTrigger" || isBuilder(input, env)) return null;
  const action = input.tool_input?.action;
  if (!READ_ACTIONS.has(action)) return null;
  const { command } = readState(input.session_id, env);
  if (typeof command !== "string" || !SHIP_COMMAND.test(command)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `ship: RemoteTrigger \`${action}\` is refused while /${command} runs. Its answer (routines' whole configs, or a run's log) stays in this session's context and is re-read on every later turn, and no ship step needs it. A repo's routine ids are in \`shift.mjs routines <owner/repo>\` (skills/shift/scripts). If the owner asked to see their routines, tell them to type \`/schedule list\`.`,
    },
  };
}

function main(cmd) {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return;
  }
  const out = cmd === "prompt" ? onPrompt(input) : cmd === "remote-trigger" ? onRemoteTrigger(input) : null;
  if (out) process.stdout.write(JSON.stringify(out) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv[2]);
  } catch {
    // A hook that fails must never get in the owner's way.
  }
}
