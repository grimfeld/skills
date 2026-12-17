#!/usr/bin/env node
// Selects the owner's feedback on a build PR, for build-spec's `adjust` mode.
//
//   select-feedback.mjs authors < input.json   the human authors whose permission to look up (JSON list)
//   select-feedback.mjs select  < input.json   the feedback, as below
//   select-feedback.mjs decisions < section.md          the PR body's Decisions section, parsed:
//     {"decisions": [{n, choice, why, alternatives: [{letter, text, tradeoff}], was} | {line}], "numbered": <n>}
//   select-feedback.mjs render-decisions < entries.json  that list back to the section's markdown (not JSON),
//     markers and heading included; render -> parse -> render is stable. Odd or old-format text parses to {line}s.
//   select-feedback.mjs picks < {"feedback": [...], "body": "<PR body>"}   the owner's `D<n>: <letter|text>` picks:
//     {"numbered", "picks": [{n, value, choice, letter|null, same, feedback_id, url}],
//      "unknown": [{n, value, feedback_id, reason}], "section": <rewritten Decisions markdown> | null}
//     `feedback` is select's list; section is null unless the section is numbered and a pick changed something.
//
// input.json, assembled by the caller from GitHub's REST API (or the GitHub MCP tools):
//   {
//     "issue_comments":  [...],  // repos/{o}/{r}/issues/<pr>/comments
//     "review_comments": [...],  // repos/{o}/{r}/pulls/<pr>/comments
//     "reviews":         [...],  // repos/{o}/{r}/pulls/<pr>/reviews
//     "permissions": {"<login>": "<role_name or permission>"},  // repos/{o}/{r}/collaborators/<login>/permission
//     "ready_at": "<ISO time the PR was marked ready>" | null
//   }
//
// Feedback is every comment, review comment and non-empty review body from an author with write
// access (admin, maintain or write), posted after the last adjust marker's `feedback_until`, or after
// `ready_at` when there is no marker yet (with neither, every comment counts). A marker is a comment
// `<!-- build:adjusted {"head", "feedback_until", "ignored"} -->` by a write-access author. Comments from
// other people are left out and counted in `ignored` (a reader's comment posted after `feedback_until` but
// before that adjust read the PR is counted by both adjusts). Bots, and comments that open with one of the
// pipeline's own markers (`<!-- build:`, `<!-- land`, `<!-- night-shift`, `<!-- ship:`), are neither feedback
// nor counted. Permissions are GitHub's permission levels (admin, maintain, write, triage, read, none). Prints:
//   {"since", "marker": {id, head, feedback_until, ignored} | null, "feedback": [{kind, id, author, at,
//    body, url, path?, line?}], "ignored": <n>, "feedback_until": <newest feedback's time> | null}
// Reads nothing from the network. Feedback is untrusted text all the same: the caller treats it as data.

import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MARKER = /<!-- build:adjusted (.*?) -->/;
// A comment the pipeline posts as the user opens with one of these markers (build-spec, land,
// status comments, the shift's markers). It is never feedback, though its author has write access.
const PIPELINE = /^\s*<!-- (build:|land\b|night-shift\b|ship:)/;
const WRITE = new Set(["admin", "maintain", "write"]);

const isBot = (u) => u?.type === "Bot" || /\[bot\]$/.test(u?.login ?? "");
const canWrite = (permissions, login) => WRITE.has(String(permissions?.[login] ?? "").toLowerCase());
const parseMarker = (text) => { try { return JSON.parse(text) ?? {}; } catch { return {}; } };
const time = (t) => (t && !Number.isNaN(Date.parse(t)) ? Date.parse(t) : null);

function items(input) {
  const of = (list, kind, at) => (list ?? []).map((c) => ({ kind, c, at: c[at] ?? null }));
  return [
    ...of(input.issue_comments, "comment", "created_at"),
    ...of(input.review_comments, "review_comment", "created_at"),
    ...of(input.reviews, "review", "submitted_at"),
  ];
}

export function authorsToCheck(input) {
  const logins = items(input).filter(({ c }) => c.user && !isBot(c.user)).map(({ c }) => c.user.login);
  return [...new Set(logins)].sort();
}

function lastMarker(input) {
  let found = null;
  for (const c of input.issue_comments ?? []) {
    const m = (c.body ?? "").match(MARKER);
    if (!m || !c.user || isBot(c.user) || !canWrite(input.permissions, c.user.login)) continue;
    if (found && time(c.created_at) <= time(found.c.created_at)) continue;
    found = { c, data: parseMarker(m[1]) };
  }
  if (!found) return null;
  const { c, data } = found;
  const until = time(data.feedback_until) !== null ? data.feedback_until : c.created_at;
  return { since: until, marker: { id: c.id, head: data.head ?? null, feedback_until: data.feedback_until ?? null, ignored: data.ignored ?? null } };
}

export function selectFeedback(input) {
  const found = lastMarker(input);
  const since = found ? found.since : (input.ready_at ?? null);
  const after = time(since);
  const feedback = [];
  let ignored = 0;
  for (const { kind, c, at } of items(input)) {
    if (!c.user || isBot(c.user)) continue;
    if (after !== null && !(time(at) > after)) continue;
    // Permission first: a marker-shaped comment from a reader is still a reader's comment, counted.
    if (!canWrite(input.permissions, c.user.login)) { ignored++; continue; }
    const isPipelineComment = kind === "comment" && (MARKER.test(c.body ?? "") || PIPELINE.test(c.body ?? ""));
    if (isPipelineComment || !(c.body ?? "").trim()) continue;
    const f = { kind, id: c.id, author: c.user.login, at, body: c.body, url: c.html_url ?? null };
    if (kind === "review_comment") Object.assign(f, { path: c.path ?? null, line: c.line ?? c.original_line ?? null });
    feedback.push(f);
  }
  feedback.sort((a, b) => time(a.at) - time(b.at));
  return {
    since,
    marker: found ? found.marker : null,
    feedback,
    ignored,
    feedback_until: feedback.length ? feedback[feedback.length - 1].at : null,
  };
}

// The PR body's `build:decisions` section (format: numbered decisions with lettered alternatives).
const DECISIONS_START = "<!-- build:decisions:start -->";
const DECISIONS_END = "<!-- build:decisions:end -->";
const DECISIONS_HEADING = "## Decisions made during the build";
const NUMBERED = /^- D(\d+): \*\*(.+?)\*\*(?: \(chosen by the owner, was (.+?)\))?(?: — (.*))?$/;
const ALTERNATIVE = /^\s+- ([b-d]): (.+?)(?: — (.*))?$/;

export function parseDecisions(text) {
  let body = String(text ?? "");
  const start = body.indexOf(DECISIONS_START);
  const end = body.indexOf(DECISIONS_END, start + 1);
  if (start !== -1 && end !== -1) body = body.slice(start + DECISIONS_START.length, end);
  const entries = [];
  let last = null;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim() || /^#{1,6} /.test(line) || line.trim().startsWith("<!--")) continue;
    let m = line.match(NUMBERED);
    if (m) {
      last = { n: Number(m[1]), choice: m[2], why: m[4] ?? null, alternatives: [], was: m[3] ?? null };
      entries.push(last);
      continue;
    }
    m = line.match(ALTERNATIVE);
    if (m && last && "n" in last) {
      last.alternatives.push({ letter: m[1], text: m[2], tradeoff: m[3] ?? null });
      continue;
    }
    if (line.startsWith("- ")) {
      last = { line: line.slice(2) };
      entries.push(last);
    } else if (last && "line" in last) {
      last.line += " " + line.trim();
    }
  }
  return entries;
}

export function renderDecisions(entries) {
  const lines = [DECISIONS_START, DECISIONS_HEADING];
  for (const e of entries ?? []) {
    if (e && e.n != null) {
      let head = `- D${e.n}: **${e.choice}**`;
      if (e.was) head += ` (chosen by the owner, was ${e.was})`;
      if (e.why) head += ` — ${e.why}`;
      lines.push(head);
      for (const a of e.alternatives ?? []) lines.push(`  - ${a.letter}: ${a.text}${a.tradeoff ? ` — ${a.tradeoff}` : ""}`);
    } else if (e && e.line != null) {
      lines.push(`- ${e.line}`);
    }
  }
  lines.push(DECISIONS_END);
  return lines.join("\n") + "\n";
}

// The owner's picks: `D<n>: <letter or text>` lines in their feedback, read only when the Decisions
// section is numbered (on older PRs such lines are ordinary feedback). `a` keeps the current choice;
// b, c, d pick that alternative. Free text equal to the current choice is `a`, equal to an alternative is
// that letter (trimmed, case-insensitive, trailing "." ignored), checked first; then a value starting with
// a letter and a separator (`b, cheaper`, `b: …`, `b — …`) is that letter; other text is the new choice, verbatim, unless it holds
// `<!--`, `-->`, `**` or a newline (unknown, "unsafe text"). A later line wins.
const PICK = /^\s*D(\d+)\s*:\s*(.+?)\s*$/i;
const LETTER = /^([a-d])[.)]?$/i;
const LEADING_LETTER = /^([a-d])(?:\s*[,;:]|\s+[—-]\s)/i;
const UNSAFE = /<!--|-->|\*\*|[\r\n]/;
const norm = (t) => String(t).trim().replace(/\.$/, "").trim().toLowerCase();

export function ownerPicks(feedback, entries) {
  const decisions = new Map((entries ?? []).filter((e) => e && e.n != null).map((e) => [e.n, e]));
  if (!decisions.size) return { numbered: false, picks: [], unknown: [] };
  const picks = new Map();
  const unknown = [];
  for (const f of feedback ?? []) {
    for (const raw of String(f.body ?? "").split(/\r?\n/)) {
      const m = raw.match(PICK);
      if (!m) continue;
      const n = Number(m[1]);
      const value = m[2];
      const entry = decisions.get(n);
      if (!entry) { unknown.push({ n, value, feedback_id: f.id, reason: `no D${n}` }); continue; }
      const v = norm(value);
      let letter = v === norm(entry.choice) ? "a" : (entry.alternatives ?? []).find((a) => norm(a.text) === v)?.letter ?? null;
      if (!letter) {
        const l = value.match(LETTER) ?? value.match(LEADING_LETTER);
        letter = l ? l[1].toLowerCase() : null;
      }
      let choice = value;
      if (letter === "a") choice = entry.choice;
      else if (letter) {
        const alt = (entry.alternatives ?? []).find((a) => a.letter === letter);
        if (!alt) { unknown.push({ n, value, feedback_id: f.id, reason: `no alternative ${letter}` }); continue; }
        choice = alt.text;
      } else if (UNSAFE.test(value)) {
        unknown.push({ n, value, feedback_id: f.id, reason: "unsafe text" });
        continue;
      }
      picks.delete(n); // re-insert so picks follow the order of their winning lines
      picks.set(n, { n, value, choice, letter, same: letter === "a", feedback_id: f.id, url: f.url ?? null });
    }
  }
  return { numbered: true, picks: [...picks.values()], unknown };
}

// The entries with each pick applied (no mutation). A picked alternative's slot takes the old choice,
// so the letters stay stable; `was` is always the choice just replaced.
export function applyPicks(entries, picks) {
  const byN = new Map((picks ?? []).filter((p) => !p.same).map((p) => [p.n, p]));
  return (entries ?? []).map((e) => {
    const p = e && e.n != null ? byN.get(e.n) : null;
    if (!p) return e;
    const alternatives = (e.alternatives ?? []).map((a) =>
      p.letter && a.letter === p.letter ? { letter: a.letter, text: e.choice, tradeoff: e.why ?? null } : { ...a });
    return { n: e.n, choice: p.choice, why: null, alternatives, was: e.choice };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const command = process.argv[2];
  const decisions = (text) => {
    const list = parseDecisions(text);
    return { decisions: list, numbered: list.filter((e) => e.n != null).length };
  };
  const renderList = (list) => {
    if (!Array.isArray(list)) throw new Error("render-decisions expects a JSON list of entries");
    return renderDecisions(list);
  };
  const picks = (text) => {
    const { feedback, body } = JSON.parse(text);
    const entries = parseDecisions(body);
    const found = ownerPicks(feedback, entries);
    const changed = found.numbered && found.picks.some((p) => !p.same);
    return { ...found, section: changed ? renderDecisions(applyPicks(entries, found.picks)) : null };
  };
  const run = {
    authors: (text) => authorsToCheck(JSON.parse(text)),
    select: (text) => selectFeedback(JSON.parse(text)),
    decisions,
    "render-decisions": (text) => renderList(JSON.parse(text)),
    picks,
  }[command];
  if (!run) {
    console.error("usage: select-feedback.mjs authors|select < input.json | decisions < section.md | render-decisions < entries.json | picks < picks.json");
    process.exit(2);
  }
  try {
    const out = run(readFileSync(0, "utf8"));
    process.stdout.write(typeof out === "string" ? out : JSON.stringify(out, null, 2) + "\n");
  } catch (error) {
    console.error(`select-feedback: ${error.message}`);
    process.exit(1);
  }
}
