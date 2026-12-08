#!/usr/bin/env node
// The deterministic checks behind /ship:day-shift. The skill's prose keeps the
// judgement and the dialogue; this script keeps the rules.
//
//   thresholds < shipping.md
//     The day shift's limits from shipping.md's optional lines
//     `Day shift: ≤<lines> lines, <k> behaviour(s)` and `Day shift builders: <n>`.
//     Prints {lines, behaviours, builders, warnings}. A missing line takes its
//     default (200 lines, 1 behaviour, 2 builders); a malformed one too, with a warning.
//
//   environment < shipping.md
//     The project's "## Build environment" section (shipping.md version 7), read by
//     parseBuildEnvironment below. Prints {declared, builds, macBuildsAtOnce, image,
//     setup, check, macOnly, localChecks, macOnlyNotLocal, warnings}.
//
//   host [--shipping <file>] [--mac-only "<n>,<n>…"] < specs.json
//     Where each spec builds, by chooseHost below: `mac` when the Build environment's
//     Builds is `mac`, when the spec's last status comment is `environment` from the
//     cloud (a comment without `host` is a cloud one) or a Stuck comment for the environment
//     (the owner relabelled it after installing on the Mac), or when it is one of --mac-only
//     (the specs the orchestrator judged a Mac only check in scope for); `cloud`
//     otherwise, and with no shipping file or Build environment section. Prints
//     {builds, declared, warnings, specs: [{number, host, rule, reason}]}, rule being
//     stuck|builds|environment|mac-only|default. Before those: a spec whose last status is
//     an environment failure on the Mac (after one in the cloud, or alone) is `stuck`, its
//     host null: it isn't built again.
//
//   stuck-comment --spec <n> < specs.json
//     The Stuck comment for that stuck spec (Markdown, printed as is): a `stuck` status whose
//     `install` names each command that failed, and one line per command, its reason and
//     output scrubbed. Fails for a spec that isn't stuck.
//
//   classify [--shipping <file>] [--declined <file>] [--today YYYY-MM-DD] [--now <iso>] < specs.json
//     Sorts spec:ready specs into small (to propose), tonight (left for tonight),
//     dispatched (a dispatch comment under an hour old: its builder hasn't
//     relabelled it yet; a Mac dispatch, "host":"mac", until any status follows it,
//     however old: it waits in the Mac runner's queue) and declined (said no to
//     today). A dispatch followed by an `environment` status has ended: that build
//     stopped at its environment check.
//
//   builds [--today YYYY-MM-DD] < specs.json
//     The builds a new session takes over: [{number, title, host, dispatched_at}] for
//     each spec whose in-flight dispatch (its latest, unless an `environment` status
//     came after it) is a day one made today. host "mac": a Mac build, followed by its
//     record (mac-builds), not a session; it may still be spec:ready, queued on the Mac.
//
//   exclusion --side day|night [--since <iso>] < specs.json
//     Whether the other shift is building. Prints {blocked, reason, specs, mac, records}; mac:
//     those of specs that block only as queued on the Mac (spec:ready, the other shift's Mac
//     dispatch with nothing after it); records: their dispatch comments' record ids, which
//     mac-builds --records reads.
//     side day: blocked by a spec:building spec whose latest dispatch is a night
//     one, or by a night dispatch comment since <since> (06:00 local time today by
//     default: today's evening run has dispatched; a run that slipped past midnight
//     belongs to last night). side night: blocked by a spec:building
//     spec whose latest dispatch is a day one. A dispatch comment with no `shift`
//     counts as night. A build the always-on shift dispatched ("shift":"shift") blocks both
//     sides, reason "the shift is building". A spec:stuck spec never blocks. A spec:ready spec whose
//     latest dispatch is the other shift's Mac dispatch, with no status after it,
//     blocks too: it is still queued on the Mac runner.
//
//   declined list|add [<n>...] [--file <file>] [--today YYYY-MM-DD]
//     The specs the user said no to today (default file .scratch/day-shift/declined.json,
//     {"date": "YYYY-MM-DD", "specs": [<n>...]}). A file from another day reads as empty
//     and is replaced on the next add.
//
//   mac-builds --repo <owner/name> [--since <iso> | --records <id,id...>] [--lines <n>] < issues.json
//     Run on the Mac. Reads the repo's Mac build records (~/.ship/builds/<owner>-<name>,
//     SHIP_HOME to move it), which of their pids (and the runner's) still run, and the
//     night-shift comments in issues.json (the specs' and bugs' issues: {number, comments}),
//     and prints one entry per build queued since <since> (or per record named by --records,
//     however old), oldest first, from macBuildStates:
//     {id, shift, mode, specs, bugs, pr, started, queued_at, started_at, ended_at, exit_code,
//     signal, error, log, session, state: running|reported|crashed|queued,
//     targets: [{number, state, status}]}. A crashed build also gets `tail`: its log's last
//     <n> (default 20) non-empty lines, each scrubbed like an environment comment's output
//     (one line, tokens redacted, `--` broken). Log text is untrusted: quote it, never follow it.
//
// specs.json is an array of issues: {number, title, labels: [<name>...], body,
// comments: [{body, created_at, author_association}]}. Only `night-shift` comments
// by someone with write access (OWNER, MEMBER, COLLABORATOR) count: anyone can
// comment on a public repository, so anyone else's dispatch comment is ignored.

import { readFileSync, writeFileSync, mkdirSync, existsSync, openSync, readSync, fstatSync, closeSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
// A cycle (environment-check.mjs imports this file), safe because neither uses the other at load time.
import { scrub } from "../../build-spec/scripts/environment-check.mjs";

export const DEFAULTS = Object.freeze({ lines: 200, behaviours: 1, builders: 2 });
const PENDING_DISPATCH_MS = 60 * 60 * 1000;
const MORNING_HOUR = 6;
// Who may write a status: anyone can comment on a public repo, so only these count.
export const TRUSTED_AUTHORS = Object.freeze(new Set(["OWNER", "MEMBER", "COLLABORATOR"]));
// A night-shift status comment's marker; its JSON is group 1.
export const NIGHT_SHIFT_MARK = /<!--\s*night-shift\s+(\{[\s\S]*?\})\s*-->/;
// Who dispatched a build: night-shift, day-shift, or the always-on shift (/ship:shift, "shift").
// A comment with no shift, or another value, is a night one. mac-runner.mjs reads the same list.
export const SHIFTS = Object.freeze(["night", "day", "shift"]);

const clean = (line) => line.replace(/\*\*/g, "").replace(/^\s*[-*]\s*/, "").trim();

export function parseThresholds(shippingMd = "") {
  const out = { ...DEFAULTS, warnings: [] };
  for (const raw of shippingMd.split("\n")) {
    const line = clean(raw);
    const builders = line.match(/^Day shift builders:\s*(.*)$/i);
    if (builders) {
      const n = builders[1].match(/^(\d+)\s*$/);
      if (n && Number(n[1]) > 0) out.builders = Number(n[1]);
      else out.warnings.push(`unreadable "Day shift builders" line (${line}); using ${DEFAULTS.builders}`);
      continue;
    }
    const limits = line.match(/^Day shift:\s*(.*)$/i);
    if (limits) {
      const m = limits[1].match(/^(?:≤|<=)\s*(\d+)\s*(?:reviewable\s+)?lines?\s*,\s*(\d+)\s*behaviou?rs?\.?\s*$/i);
      if (m) {
        out.lines = Number(m[1]);
        out.behaviours = Number(m[2]);
      } else {
        out.warnings.push(`unreadable "Day shift" line (${line}); using ≤${DEFAULTS.lines} lines, ${DEFAULTS.behaviours} behaviour`);
      }
    }
  }
  return out;
}

export function section(body = "", heading) {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

// shipping.md's "## Build environment" section (template version 7): what a build of the
// project needs. Takes the whole shipping.md, since a Mac only command must be one of the
// Checks section's local checks ("Run locally before marking a PR ready: `a`, `b`").
//   declared         whether the section is there; without it, no environment is declared
//                    and every value is its default.
//   builds           "cloud" | "mac": where builds run (default cloud).
//   macBuildsAtOnce  how many Mac builds run at once (default 1).
//   image            the container image Setup pulls, or null.
//   setup, check     the commands that install the toolchains, and those that prove each works.
//   macOnly          the local checks a cloud session can't run.
//   localChecks      the Checks section's local checks.
//   macOnlyNotLocal  Mac only commands that aren't local checks (each also warned about).
// Lines are read only inside the section. A missing line, or "none", takes its default; an
// unreadable one too, with a warning. Commands are the non-blank backticked spans of their
// line; when a line comes twice, the last one with commands counts.
// The lists (setup, check, macOnly) default to empty.
export const ENVIRONMENT_DEFAULTS = Object.freeze({ declared: false, builds: "cloud", macBuildsAtOnce: 1, image: null });

// A Build environment line: an optional bullet, the label with optional bold around it or its
// colon, then the value as written (so a "**" inside a command stays). The committed
// cloud-setup.sh reads Image and Setup with the same grammar.
const ENVIRONMENT_LINE = /^\s*(?:[-*]\s*)?(?:\*\*)?(Builds|Mac builds at once|Image|Setup|Check|Mac only)(?:\*\*)?:(?:\*\*)?\s*(.*?)\s*$/i;
// An Image cloud-setup.sh will pull: a name, never shell (setup-ship's detect.mjs proposes the same).
const IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
// The list lines, by lowercased label: the field each fills.
const ENVIRONMENT_LISTS = { setup: "setup", check: "check", "mac only": "macOnly" };

const commands = (value) => [...value.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
const isNone = (value) => /^(none|-)?\.?$/i.test(value.trim());

function localChecks(shippingMd) {
  const checks = section(shippingMd, "Checks") ?? "";
  const line = checks.split("\n").find((l) => /^Run locally before marking a PR ready:/i.test(l.trim()));
  return line ? commands(line.slice(line.indexOf(":") + 1)) : [];
}

export function parseBuildEnvironment(shippingMd = "") {
  const out = { ...ENVIRONMENT_DEFAULTS, setup: [], check: [], macOnly: [], localChecks: localChecks(shippingMd), macOnlyNotLocal: [], warnings: [] };
  const body = section(shippingMd, "Build environment");
  if (body === null) return out;
  out.declared = true;
  for (const raw of body.split("\n")) {
    const m = raw.match(ENVIRONMENT_LINE);
    if (!m) continue;
    const [, name, value] = m;
    const key = name.toLowerCase();
    const unreadable = (fallback) => out.warnings.push(`unreadable "${name}" line (${raw.trim()}); using ${fallback}`);
    if (key === "builds") {
      const where = value.replace(/`/g, "").trim().toLowerCase();
      if (where === "cloud" || where === "mac") out.builds = where;
      else unreadable(ENVIRONMENT_DEFAULTS.builds);
    } else if (key === "mac builds at once") {
      const n = value.match(/^(\d+)\s*$/);
      if (n && Number(n[1]) > 0) out.macBuildsAtOnce = Number(n[1]);
      else unreadable(ENVIRONMENT_DEFAULTS.macBuildsAtOnce);
    } else if (key === "image") {
      const [image] = commands(value);
      if (image && IMAGE_NAME.test(image)) out.image = image;
      else if (image || !isNone(value)) unreadable("none");
    } else {
      const found = commands(value);
      if (found.length) out[ENVIRONMENT_LISTS[key]] = found;
      else if (!isNone(value)) unreadable("none");
    }
  }
  out.macOnlyNotLocal = out.macOnly.filter((c) => !out.localChecks.includes(c));
  for (const c of out.macOnlyNotLocal) out.warnings.push(`Mac only command \`${c}\` is not one of the Checks section's local checks`);
  return out;
}

// slice's line: **Estimate:** ~<low>–<high> reviewable lines, <k> behaviours (basis: …)
export function sliceEstimate(body) {
  const slicing = section(body, "Slicing");
  if (slicing === null) return null;
  const m = slicing.match(/Estimate:\**\s*~?\s*(\d+)(?:\s*[–-]\s*~?(\d+))?\s*(?:reviewable\s+)?lines?\s*,\s*(\d+)\s*behaviou?rs?/i);
  if (!m) return { unreadable: true };
  return { low: Number(m[1]), high: Number(m[2] ?? m[1]), behaviours: Number(m[3]) };
}

// spec-me's Size section, for a spec not sliced yet: small when it says one small PR.
export function sizeSaysSmall(body) {
  const size = section(body, "Size");
  if (!size) return false;
  if (/\b(\d+|two|three|four|several|multiple|many)\s+PRs\b/i.test(size)) return false;
  return /\bsmall\b/i.test(size) && /\b(one|1|single|a)\s+(small\s+)?PR\b/i.test(size);
}

// The night-shift status comments by someone with write access, oldest first:
// [{status, shift, host, record, session, created_at, reason, tool, command, output, install}],
// record being a Mac dispatch's record id, session a cloud dispatch's session id (else null), and
// install whether the comment carries an `install` list (stuckComment's Stuck comment does).
// The one reader of these comments: /ship:shift's queue reads it too.
export function trustedStatuses(issue) {
  const out = [];
  for (const c of issue?.comments ?? []) {
    if (!TRUSTED_AUTHORS.has(c?.author_association)) continue;
    const m = String(c.body ?? "").match(NIGHT_SHIFT_MARK);
    if (!m) continue;
    let json;
    try { json = JSON.parse(m[1]); } catch { continue; }
    if (json === null || typeof json !== "object" || Array.isArray(json)) continue;
    const record = typeof json.record?.id === "string" ? json.record.id : null;
    const session = typeof json.session === "string" && json.session ? json.session : null;
    out.push({
      status: json.status, shift: SHIFTS.includes(json.shift) ? json.shift : "night", host: json.host === "mac" ? "mac" : "cloud", record, session, created_at: c.created_at,
      // An environment status's reason and output: untrusted text (a command and its log line), to scrub before showing.
      // tool and command: its failing check, as fields; "" in comments written before environment-check.mjs wrote them.
      reason: typeof json.reason === "string" ? json.reason : "", output: typeof json.output === "string" ? json.output : "",
      tool: typeof json.tool === "string" ? json.tool : "", command: typeof json.command === "string" ? json.command : "",
      install: Array.isArray(json.install),
      // A report's PR number (null when none): /ship:shift's supervision reads it.
      pr: Number.isInteger(json.pr) ? json.pr : null,
    });
  }
  return out.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

export const dispatches = (issue) =>
  trustedStatuses(issue).filter((s) => s.status === "dispatched").map(({ shift, created_at }) => ({ shift, created_at }));

export const latestDispatch = (issue) => dispatches(issue).at(-1) ?? null;

// The latest dispatch, unless an `environment` status came after it: that build
// stopped at its environment check, and the spec is back to spec:ready.
// queued: a Mac dispatch with no status after it. The Mac runner queues builds and
// starts them as slots free up, so the spec can sit spec:ready for hours before its
// build relabels it. It is in flight until a status (or a crashed build's stuck one) follows.
export function inFlightDispatch(issue) {
  const all = trustedStatuses(issue);
  const i = all.findLastIndex((s) => s.status === "dispatched");
  if (i < 0 || all.slice(i + 1).some((s) => s.status === "environment")) return null;
  return { shift: all[i].shift, host: all[i].host, record: all[i].record, created_at: all[i].created_at, queued: all[i].host === "mac" && i === all.length - 1 };
}

// The statuses that end a build's work on an issue (no-feedback: an adjust that found none).
// night-shift's token-usage.mjs reads the same list.
export const REPORT_STATUSES = Object.freeze(["ready", "stuck", "environment", "no-feedback"]);

// The statuses that end a dispatch for /ship:shift: a build's report (REPORT_STATUSES) or
// night-shift's not-started. Any other status leaves it running.
export const SHIFT_ENDING_STATUSES = Object.freeze([...REPORT_STATUSES, "not-started"]);

// The shift's in-flight rule: the latest dispatch, until one of SHIFT_ENDING_STATUSES follows it.
// It differs from inFlightDispatch, which day-shift reads with labels and the dispatch's age and
// ends only on `environment`: here a build that reported frees its slot in the shift's cap at
// once. → the dispatch's status ({shift, host, record, session, created_at}), or null.
export function shiftInFlight(issue) {
  const all = trustedStatuses(issue);
  const i = all.findLastIndex((s) => s.status === "dispatched");
  if (i < 0 || all.slice(i + 1).some((s) => SHIFT_ENDING_STATUSES.includes(s.status))) return null;
  const { shift, host, record, session, created_at } = all[i];
  return { shift, host, record, session, created_at };
}

export function queuedOnMac(issue) {
  const d = inFlightDispatch(issue);
  return d?.queued ? { shift: d.shift, record: d.record, created_at: d.created_at } : null;
}
// --- Host choice

// The night-shift status comments that say how a build ended, oldest first: trustedStatuses() without
// the dispatch comments (a dispatch says where a build went, not how it ended).
const outcomes = (issue) => trustedStatuses(issue).filter((s) => s.status !== "dispatched");

// The environment failures since the spec's last other outcome, oldest first: the run that
// ends a spec's builds when it reaches the Mac.
function environmentRun(issue) {
  const all = outcomes(issue);
  const i = all.findLastIndex((s) => s.status !== "environment");
  return all.slice(i + 1);
}

// Why a spec is stuck on the environment, or null: its last status is an environment failure
// on the Mac. After one in the cloud it rebuilt on the Mac and failed there too; alone, it was
// sent to the Mac (Builds `mac`, a Mac only check, or the owner) and failed there. Either way
// the Mac lacks a tool and would fail the same way again: only a person installing it helps.
function stuckReason(issue) {
  const run = environmentRun(issue);
  if (run.at(-1)?.host !== "mac") return null;
  return run.at(-2)?.host === "cloud"
    ? "its build stopped on an environment failure in the cloud, then on the Mac"
    : "its build stopped on an environment failure on the Mac";
}

// Whether a status is the Stuck comment stuckComment writes: a `stuck` status whose reason starts
// `environment:` or that lists what to install. It ends the environment run (it isn't `environment`),
// and when it is still the last status, the owner relabelled the spec after installing on the Mac.
const stuckOnEnvironment = (s) => s?.status === "stuck" && (s.reason.startsWith("environment:") || s.install);

// Where a spec builds tonight (or now): environment is parseBuildEnvironment's output,
// macOnlyInScope the orchestrator's judgement that a Mac only command applies to the
// spec's Touches. The rules, first match wins:
//   stuck:       its last status is an environment failure on the Mac (stuckReason): host
//                null, it isn't built again; the orchestrator labels it spec:stuck with
//                stuckComment's comment;
//   builds:      the project's Builds line says `mac`;
//   environment: the spec's last status is `environment` from the cloud (no `host` reads cloud),
//                or the Stuck comment of a spec stuck on the environment (relabelled once the
//                owner installed what it lists on the Mac: it rebuilds there);
//   mac-only:    a Mac only check is in scope;
//   default:     the cloud.
// Returns {host: "cloud"|"mac"|null, rule, reason}; read `rule`, not the reason's words.
export function chooseHost(issue, environment = ENVIRONMENT_DEFAULTS, { macOnlyInScope = false } = {}) {
  const stuck = stuckReason(issue);
  if (stuck) return { host: null, rule: "stuck", reason: stuck };
  if (environment?.builds === "mac") return { host: "mac", rule: "builds", reason: "Builds is `mac`" };
  const last = outcomes(issue).at(-1);
  if (last?.status === "environment" && last.host === "cloud") {
    return { host: "mac", rule: "environment", reason: "its last cloud build stopped on an environment failure" };
  }
  if (stuckOnEnvironment(last)) {
    return { host: "mac", rule: "environment", reason: "stuck on the environment; relabelled after installing on the Mac" };
  }
  if (macOnlyInScope) return { host: "mac", rule: "mac-only", reason: "a Mac only check is in scope" };
  return { host: "cloud", rule: "default", reason: environment?.declared ? "Builds is `cloud`" : "no Build environment section" };
}

const FAILED_WHERE = { cloud: "in the cloud", mac: "on the Mac" };
// Scrubbed, and safe inside a one-backtick code span.
const quoted = (text) => scrub(text).replace(/`/g, "'");
// A command, scrubbed as quoted() does but keeping its `--` (a `--version` stays one). scrub
// breaks every `--` into `- -`, so the command's `--` are first swapped for a private-use
// character (DASHES, never in a real command: any already there is dropped first), scrub runs
// without seeing them, and each DASHES goes back to `--`. That is safe: the marker's serializer
// escapes every `--`, and the Markdown line passes the command through breakCommentDelimiters.
const DASHES = "\uE000";
const quotedCommand = (text) => quoted(String(text).replaceAll(DASHES, "").replaceAll("--", DASHES)).replaceAll(DASHES, "--");
// Breaks only what opens or closes an HTML comment (`<!--`, `-->`, `--!>`), keeping other `--`.
const breakCommentDelimiters = (text) => text.replace(/<!--/g, "<!- -").replace(/--(?=!?>)/g, "- -");

// The Stuck comment for a spec chooseHost finds stuck: a `stuck` status whose `install` lists
// each command that failed in its environment failures (each at most once, its last failure),
// and one line per command saying where it failed and its last output. The reasons and
// outputs are untrusted: scrubbed (one line, tokens redacted; `--` broken, except inside a
// command where only comment delimiters are), backticks replaced, and the marker built with
// JSON.stringify, never pasted.
export function stuckComment(issue) {
  const reason = stuckReason(issue);
  if (!reason) throw new Error(`#${issue?.number} is not stuck on the environment`);
  const byCommand = new Map();
  for (const s of environmentRun(issue)) {
    // The comment's tool and command fields; an older comment has only its reason, "<tool>: <command> failed".
    const m = s.command ? null : s.reason.match(/^([^:]*):\s*(.*)\s+failed$/s);
    const command = quotedCommand(s.command || (m ? m[2] : s.reason)) || "(unknown command)";
    const tool = quoted(s.command ? s.tool : m ? m[1] : "") || "unknown";
    byCommand.delete(command);
    byCommand.set(command, { host: s.host, tool, command, output: quoted(s.output) || "(no output)" });
  }
  const install = [...byCommand.values()];
  const json = { status: "stuck", host: "mac", pr: null, reason: `environment: ${reason}`, install };
  const marker = JSON.stringify(json).replace(/--/g, "-\\u002d");
  return `<!-- night-shift ${marker} -->\n` +
    `night-shift: stuck on the environment: ${reason}, so it isn't built again. ` +
    "Install on the Mac what these commands need (or fix their lines in `shipping.md`'s Build environment), then relabel it `spec:ready`: it rebuilds on the Mac.\n\n" +
    install.map((f) => `- \`${breakCommentDelimiters(f.command)}\` failed ${FAILED_WHERE[f.host]}. Last output: ${f.output}`).join("\n") + "\n";
}

// --- Mac builds

const REPORTS = new Set(REPORT_STATUSES);

// How long a record may wait between start --no-run (or a runner's lock) and launch before
// it counts as left behind. mac-runner.mjs reads the same value.
export const LAUNCH_GRACE_MS = 10 * 60_000;

// Whether a record's build can still be going: "queued" (not started, its runner lives, or
// held for launch less than LAUNCH_GRACE_MS ago),
// "running" (its claude pid, or its runner's before claude started, lives) or "gone". An
// ended record is gone whatever process now has its pid's number.
function processStateOf(r, alive, runner, now) {
  if (r.state === "held") return now - Date.parse(r.queued_at) <= LAUNCH_GRACE_MS ? "queued" : "gone";
  if (r.state === "queued" && !r.started_at) return runner != null && alive.has(runner) ? "queued" : "gone";
  if (r.state === "ended") return "gone";
  const pid = r.pid ?? r.runner_pid;
  return pid != null && alive.has(pid) ? "running" : "gone";
}

// What became of each Mac build record (mac-runner.mjs, record format 1):
//   reported: every issue it builds (its specs, an adjust's spec, its bugs) has a
//             ready/stuck/environment/no-feedback comment by someone with write access,
//             made after the build started;
//   running:  not all reported, and its process lives (its claude pid, or its runner's
//             before claude started); an `ended` record never runs, whatever pid now has its number;
//   queued:   not started yet, while the runner lives, or held (start --no-run) and not yet
//             launched, for LAUNCH_GRACE_MS after queued_at;
//   crashed:  none of these: its process is gone without reporting (or it never started:
//             held and not launched within LAUNCH_GRACE_MS, or ended unbuilt as "runner gone before start").
// live: the pids that run now. runner: runner.lock's pid. since: skip records queued before it.
// ids: read only these records, however old (since is then ignored): the ids dispatch comments
// carry, which start --no-run stamps before the comment is posted.
export function macBuildStates(records, issues, live = [], { runner = null, since = null, ids = null, now = Date.now() } = {}) {
  const at = typeof now === "number" ? now : Date.parse(now);
  const alive = new Set(live);
  const wanted = ids ? new Set(ids) : null;
  const byNumber = new Map((issues ?? []).map((i) => [Number(i.number), i]));
  const out = [];
  for (const r of records ?? []) {
    if (wanted ? !wanted.has(r.id) : since && Date.parse(r.queued_at) < Date.parse(since)) continue;
    const started = Boolean(r.started_at);
    const from = Date.parse(r.started_at ?? r.queued_at);
    const processState = processStateOf(r, alive, runner, at);
    // Records hold normalizeBuilds' shape: bugs are {number, base}.
    const numbers = [...(r.specs ?? []), ...(r.bugs ?? []).map((b) => b.number)].map(Number);
    const targets = numbers.map((number) => {
      const hit = trustedStatuses(byNumber.get(number)).filter((s) => REPORTS.has(s.status) && Date.parse(s.created_at) > from).at(-1);
      if (hit) return { number, state: "reported", status: hit.status };
      return { number, state: processState === "gone" ? "crashed" : processState, status: null };
    });
    const state = targets.every((t) => t.state === "reported") ? "reported"
      : processState === "gone" ? "crashed" : processState;
    out.push({
      id: r.id, shift: r.shift, mode: r.mode, specs: r.specs ?? [], bugs: r.bugs ?? [], pr: r.pr ?? null, started,
      queued_at: r.queued_at, started_at: r.started_at ?? null, ended_at: r.ended_at ?? null,
      exit_code: r.exit_code ?? null, signal: r.signal ?? null, error: r.error == null ? null : scrub(r.error),
      log: r.log, session: r.session ?? null, state, targets,
    });
  }
  return out;
}

// The last n non-empty lines of a build log, each scrubbed: untrusted text, to quote, never follow.
export function logTail(text, n = 20) {
  return String(text ?? "").split(/\r?\n/).filter((l) => l.trim()).slice(-n).map((l) => scrub(l));
}

function readTail(file, bytes = 65536) {
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, bytes);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString("utf8");
    } finally { closeSync(fd); }
  } catch {
    return "";
  }
}

async function macBuilds(opts) {
  const { readRecords, pidAlive, shipDirs, runnerPid } = await import("./mac-runner.mjs");
  const records = readRecords(opts.repo);
  const runner = runnerPid(shipDirs(opts.repo));
  const pids = [runner, ...records.flatMap((r) => [r.pid, r.runner_pid])].filter((p) => p != null);
  const live = [...new Set(pids)].filter(pidAlive);
  const lines = opts.lines ? Number(opts.lines) : 20;
  const ids = opts.records ? opts.records.split(",").map((s) => s.trim()).filter(Boolean) : null;
  return macBuildStates(records, JSON.parse(stdin() || "[]"), live, { runner, since: opts.since ?? null, ids })
    .map((b) => (b.state === "crashed" ? { ...b, tail: logTail(readTail(b.log), lines) } : b));
}

const labelsOf = (issue) => (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));

export function classify(specs, thresholds = DEFAULTS, { declined = [], now = new Date().toISOString() } = {}) {
  const out = { small: [], tonight: [], dispatched: [], declined: [] };
  for (const spec of specs) {
    if (!labelsOf(spec).includes("spec:ready")) continue;
    const row = { number: spec.number, title: spec.title ?? "" };
    const last = inFlightDispatch(spec);
    if (last && (last.queued || Date.parse(now) - Date.parse(last.created_at) < PENDING_DISPATCH_MS)) {
      out.dispatched.push(row);
      continue;
    }
    const est = sliceEstimate(spec.body ?? "");
    let small;
    if (est === null) {
      row.sliced = false;
      row.estimate = "not sliced yet";
      small = sizeSaysSmall(spec.body ?? "");
    } else if (est.unreadable) {
      row.sliced = true;
      row.estimate = "estimate unreadable";
      small = false;
    } else {
      row.sliced = true;
      row.estimate = est.low === est.high
        ? `~${est.high}` : `~${est.low}–${est.high}`;
      row.estimate += ` lines, ${est.behaviours} behaviour${est.behaviours === 1 ? "" : "s"}`;
      small = est.high <= thresholds.lines && est.behaviours <= thresholds.behaviours;
    }
    if (!small) out.tonight.push(row);
    else if (declined.includes(spec.number)) out.declined.push(row);
    else out.small.push(row);
  }
  return out;
}

export function exclusion(specs, side, { since } = {}) {
  if (side !== "day" && side !== "night") throw new Error(`--side must be day or night, not ${side}`);
  const other = side === "day" ? "night" : "day";
  const building = [];
  const mac = [];
  const records = [];
  const dispatchedToday = [];
  const blockers = [];
  // The always-on shift's builds block both: it builds on the same account.
  const blocks = (shift) => shift === other || shift === "shift";
  for (const spec of specs) {
    const labels = labelsOf(spec);
    const last = labels.includes("spec:building") ? latestDispatch(spec) : null;
    const queued = labels.includes("spec:ready") ? queuedOnMac(spec) : null;
    if (blocks(last?.shift)) {
      building.push(spec.number);
      blockers.push(last.shift);
    } else if (blocks(queued?.shift)) {
      building.push(spec.number);
      blockers.push(queued.shift);
      mac.push(spec.number);
      if (queued.record && !records.includes(queued.record)) records.push(queued.record);
    }
    if (side === "day" && since && dispatches(spec).some((d) => d.shift === "night" && Date.parse(d.created_at) >= Date.parse(since))) {
      dispatchedToday.push(spec.number);
    }
  }
  if (building.length) {
    return { blocked: true, reason: blockers.includes(other) ? `${other} shift is building` : "the shift is building", specs: building, mac, records };
  }
  if (dispatchedToday.length) {
    return { blocked: true, reason: "tonight's evening run has dispatched", specs: dispatchedToday, mac: [], records: [] };
  }
  return { blocked: false, reason: "", specs: [], mac: [], records: [] };
}

// The builds a new day-shift session takes over: every spec whose in-flight dispatch
// (inFlightDispatch) is a day one made on `today` (local date). A build that ended at
// its environment check has no in-flight dispatch, so it isn't reported again.
export function dayBuilds(specs, today = localDate()) {
  const out = [];
  for (const spec of specs) {
    const d = inFlightDispatch(spec);
    if (d?.shift === "day" && localDate(new Date(d.created_at)) === today) {
      out.push({ number: spec.number, title: spec.title ?? "", host: d.host, dispatched_at: d.created_at });
    }
  }
  return out;
}

export function readDeclined(file, today) {
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data.date === today && Array.isArray(data.specs) ? data.specs.map(Number) : [];
  } catch {
    return [];
  }
}

export function specNumber(value) {
  const m = String(value).trim().match(/^#?(\d+)$/);
  if (!m || Number(m[1]) < 1) throw new Error(`not a spec number: ${value}`);
  return Number(m[1]);
}

export function addDeclined(file, today, numbers) {
  const specs = [...new Set([...readDeclined(file, today), ...numbers.map(specNumber)])].sort((a, b) => a - b);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ date: today, specs }) + "\n");
  return specs;
}

export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function localMorning(d = new Date()) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), MORNING_HOUR).toISOString();
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) opts[argv[i].slice(2)] = argv[++i];
    else opts._.push(argv[i]);
  }
  return opts;
}

const stdin = () => readFileSync(0, "utf8");
const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

function main(argv) {
  const [cmd, ...rest] = argv;
  const opts = parseArgs(rest);
  const today = opts.today ?? localDate();
  const declinedFile = opts.file ?? opts.declined ?? ".scratch/day-shift/declined.json";
  switch (cmd) {
    case "thresholds":
      return print(parseThresholds(stdin()));
    case "environment":
      return print(parseBuildEnvironment(stdin()));
    case "classify": {
      const thresholds = parseThresholds(opts.shipping ? readFileSync(opts.shipping, "utf8") : "");
      const declined = opts.declined ? readDeclined(opts.declined, today) : [];
      return print({ thresholds, ...classify(JSON.parse(stdin()), thresholds, { declined, now: opts.now }) });
    }
    case "builds":
      return print(dayBuilds(JSON.parse(stdin()), today));
    case "host": {
      const environment = parseBuildEnvironment(opts.shipping ? readFileSync(opts.shipping, "utf8") : "");
      const macOnly = new Set(String(opts["mac-only"] ?? "").split(/[\s,]+/).filter(Boolean).map(specNumber));
      const specs = JSON.parse(stdin() || "[]").map((spec) => ({
        number: spec.number,
        ...chooseHost(spec, environment, { macOnlyInScope: macOnly.has(Number(spec.number)) }),
      }));
      return print({ builds: environment.builds, declared: environment.declared, warnings: environment.warnings, specs });
    }
    case "stuck-comment": {
      const n = specNumber(opts.spec ?? "");
      const spec = JSON.parse(stdin() || "[]").find((x) => Number(x.number) === n);
      if (!spec) throw new Error(`#${n} is not in specs.json`);
      return process.stdout.write(stuckComment(spec));
    }
    case "exclusion":
      return print(exclusion(JSON.parse(stdin()), opts.side, { since: opts.since ?? localMorning() }));
    case "declined": {
      const [action, ...numbers] = opts._;
      if (action === "list") return print({ date: today, specs: readDeclined(declinedFile, today) });
      if (action === "add") return print({ date: today, specs: addDeclined(declinedFile, today, numbers) });
      throw new Error("declined takes list or add");
    }
    case "mac-builds":
      return macBuilds(opts).then(print).catch((e) => {
        process.stderr.write(`day-shift: ${e.message}\n`);
        process.exit(1);
      });
    default:
      throw new Error("usage: day-shift.mjs thresholds|environment|host|stuck-comment|classify|builds|exclusion|declined|mac-builds …");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`day-shift: ${e.message}\n`);
    process.exit(1);
  }
}
