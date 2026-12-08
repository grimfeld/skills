// shift.log, the shift's own log under ~/.ship/shift: reading it, appending to it, and what a pass
// reads from it (the usage limit, the starts GitHub doesn't show yet). Shared by shift.mjs,
// supervise.mjs and recover.mjs, so none imports another's command line. No command line of its own.
import { appendFileSync, chmodSync, readFileSync } from "node:fs";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { PRIVATE_FILE, isObject, isRepo, privateDirs } from "./config.mjs";

const issueKey = (repo, number) => `${repo.toLowerCase()}#${Number(number)}`;

// shift.log, one JSON object per line, appended by `shift.mjs log`. Events:
//   {"at", "event": "dispatched", "repo", "number", "host", "session"|"record": {id, log}}  one per
//     dispatch, logged before its comment is posted; the latest one's repo starts the next pass's
//     round-robin after it, and one newer than its issue's latest status is in flight (loggedStarts).
//   {"at", "event": "uncertain", "repo", "number"}  a cloud start that timed out: it may have
//     started, so the next pass holds the spec.
//   {"at", "event": "usage-limit", "reset", "parsed", "message"}  a `claude --cloud` start that
//     failed on the account's usage limit: nothing is dispatched before `reset`. parsed false: the
//     message had no readable reset time, so the shift waits an hour (RESET_GUESS_MS) and tries again.
// Other events are allowed; readers skip what they don't know, and any line that isn't JSON.
export const RESET_GUESS_MS = 3600_000;

export const isUsageLimit = (text) => /usage limit|hit your limit|limit reached|limit will reset/i.test(String(text ?? ""));

// Whether one line of a build's output is claude's own usage-limit message, the whole line:
// "Claude AI usage limit reached|<epoch>", "Claude usage limit reached. …", "You've hit your
// limit · resets 3pm", "5-hour limit reached ∙ resets 1:30am". Text a build quoted (a test's
// expectation, another tool's rate limit) isn't. Untrusted output: only matched, never shown.
const CLAUDE_LIMIT = /^(?:Claude(?: AI)? usage limit reached\b.*|You(?:'|’)ve hit your (?:usage )?limit\b.*|(?:\d+-hour|weekly|Opus weekly|session) limit reached\b.*)$/i;
export const isClaudeUsageLimit = (line) => CLAUDE_LIMIT.test(String(line ?? "").trim());

// The reset time a usage-limit message gives, as the next such time after `now`:
// "…|<epoch seconds>" (claude's machine-readable form), an ISO time, or a clock time
// ("resets 3pm", "resets at 1:30am", "resets 15:00"), read in the Mac's local time.
// → {reset: ISO string, parsed}; none readable: an hour from now, parsed false.
export function resetFrom(message, now = new Date()) {
  const text = String(message ?? "");
  const epoch = text.match(/\|\s*(\d{10})\b/);
  if (epoch) return { reset: new Date(Number(epoch[1]) * 1000).toISOString(), parsed: true };
  const iso = text.match(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})\b/);
  if (iso && !Number.isNaN(Date.parse(iso[0]))) return { reset: new Date(iso[0]).toISOString(), parsed: true };
  const clock = text.match(/\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (clock) {
    let h = Number(clock[1]);
    const m = Number(clock[2] ?? 0);
    const ampm = clock[3]?.toLowerCase();
    if (ampm) h = (h % 12) + (ampm === "pm" ? 12 : 0);
    if (h < 24 && m < 60 && (ampm || clock[2] !== undefined)) {
      const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
      if (at <= now) at.setDate(at.getDate() + 1);
      return { reset: at.toISOString(), parsed: true };
    }
  }
  return { reset: new Date(now.getTime() + RESET_GUESS_MS).toISOString(), parsed: false };
}

export const logEvents = (lines) => (lines ?? []).flatMap((l) => {
  try {
    const e = JSON.parse(l);
    return isObject(e) ? [e] : [];
  } catch { return []; }
});

// The reset time of the log's latest usage-limit stop, while it is still ahead of `now`; else null.
export function limitReset(lines, now = new Date()) {
  const last = logEvents(lines).filter((e) => e.event === "usage-limit").at(-1);
  return last && Date.parse(last.reset) > now.getTime() ? last.reset : null;
}

// The repo of the log's latest dispatch, or null.
export const lastDispatchedRepo = (lines) => logEvents(lines).filter((e) => e.event === "dispatched" && typeof e.repo === "string").at(-1)?.repo ?? null;

// The line `log` appends: the event with its time; a usage-limit one with its reset (from its
// message unless given) and its message scrubbed to one line (claude's output is untrusted).
export function logEvent(event, now = new Date()) {
  if (!isObject(event) || typeof event.event !== "string" || !event.event) throw new Error("log takes a JSON object with an `event` name");
  const out = { at: now.toISOString(), ...event };
  if (event.message !== undefined) out.message = scrub(String(event.message));
  if (event.event === "usage-limit" && typeof event.reset !== "string") Object.assign(out, resetFrom(event.message, now));
  return out;
}

export function readLog(dirs) {
  try {
    return readFileSync(dirs.log, "utf8").split("\n").filter((l) => l.trim());
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

export function appendLog(dirs, event, now = new Date()) {
  const line = logEvent(event, now);
  privateDirs(dirs);
  appendFileSync(dirs.log, JSON.stringify(line) + "\n", { mode: PRIVATE_FILE });
  chmodSync(dirs.log, PRIVATE_FILE);
  return line;
}

// The log's word on a spec GitHub may not show yet: its latest `dispatched` or `uncertain` event,
// by issueKey. A pass logs a cloud start before posting its comment, and an uncertain start (one
// that timed out) has none at all.
export function loggedStarts(lines) {
  const out = new Map();
  for (const e of logEvents(lines)) {
    if ((e.event === "dispatched" || e.event === "uncertain") && isRepo(e.repo) && Number.isInteger(e.number)) {
      out.set(issueKey(e.repo, e.number), e);
    }
  }
  return out;
}
