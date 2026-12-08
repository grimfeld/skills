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
//   lock --pid <pid> / unlock --pid <pid>
//     The pass lock, ~/.ship/shift/pass.lock: a file holding the running pass's pid (the skill
//     passes its claude process's pid), created whole by a hard link that fails if one is there.
//     lock prints {acquired, pid}: acquired false, with the holder's pid, while a live pass holds
//     it (or a lock under 5 seconds old has no pid yet: pid null), and the pass exits at once; a
//     lock whose pid is dead is taken over atomically (rename). Acquired, it also prints `tmp`,
//     ~/.ship/shift/tmp (0700): the only folder a pass may write files in. unlock removes it only for the pid that holds
//     it, and prints {released, pid}. Both exit 0; read the JSON.
//
//   install-files --claude <absolute path to claude>
//     Writes the job's two files and prints {label, dir, plist, wrapper, launchdLog}:
//     ~/.ship/shift/pass.sh (0700), the wrapper launchd runs, which reads the token from the
//     Keychain (service ship-shift, account github) into GH_TOKEN and runs one pass,
//     `claude -p /ship:shift --permission-mode dontAsk --allowedTools …` (passTools: this plugin's
//     scripts by their absolute paths, so run install again after a plugin update), never --bare; and
//     ~/Library/LaunchAgents/ship.shift.plist, from templates/launchd.plist, running the wrapper
//     every 600 seconds and at load, with this process's PATH and HOME, its output in
//     ~/.ship/shift/launchd.log. Loading and unloading the job (launchctl) and the Keychain are
//     the skill's steps: this script never runs launchctl or security.
//
//   paths
//     {label, dir, plist, wrapper, launchdLog}, for uninstall.
//
//   managed <owner/repo>
//     Whether the config lists the repo, in any letter case. Prints {managed, repo}; no
//     config file is false. /ship:night-shift and /ship:day-shift run it first and refuse to
//     dispatch for a managed repo.
//
//   queue [--now <iso>] < pass.json
//     One pass's dispatches, by passPlan and queue below. pass.json is what the skill gathered:
//     {"repos": [{"repo", "shipping": "<shipping.md text>"|null, "macOnly": [<n>…],
//     "issues": [open spec:ready and spec:building issues: {number, title, labels, created_at,
//     ready_at, comments: [{body, created_at, author_association}]}]}]}. Reads the config (caps,
//     hours, repo order) and shift.log. Prints {now, cap, limitReset, after, inFlight, free,
//     dispatch: [{repo, number, title, kind: spec|bug, host: cloud|mac, rule, reason}],
//     uncommented: [{repo, number, host, session|record}], relaunch: [{repo, number, record: <id>}],
//     skipped: [{repo, number, why: paused|stuck|uncertain|mac-full, reason}]}. While a usage-limit
//     stop's reset is ahead (limitReset), dispatch and relaunch are empty. A build in flight counts against the
//     cap: a trusted dispatch comment no build status has ended (day-shift.mjs's shiftInFlight), or
//     a start shift.log has and GitHub doesn't, newer than the issue's latest status: `uncommented`
//     (its dispatched comment is due) or a timed-out start (`uncertain`), held for one pass while
//     the issue is spec:ready and for as long as it is spec:building.
//     An `uncommented` Mac entry is a start logged by a pass that stopped before posting its
//     comment or before `mac-runner.mjs launch`. `relaunch` lists every Mac build in flight (by its
//     comment or the log) whose record, read from the Mac runner's records (readRecords), is still
//     `held`, never launched: the pass launches it.
//
//   start-cloud --repo <owner/repo> --spec <n> | --bug <n>
//     Starts one cloud build: `claude --cloud "<session check + builder prompt>" --output-format
//     json` from ship's clone of the repo (~/.ship/clones/<owner>-<repo>, cloned if missing).
//     Prints {started: true, session} and logs the dispatch; or {started: false, usageLimit: true,
//     reset} and logs the stop (queue then waits for reset); or {started: false, uncertain: true,
//     error} when claude didn't return in time, logged `uncertain` (queue holds the spec: see queue);
//     or {started: false, error}.
//     $SHIP_CLAUDE stands in for claude, $SHIP_CLOUD_CWD for the clone (tests).
//
//   comment < {"host": "cloud"|"mac", "reason", "session"|"record": {id, log}}
//     The dispatched comment to post (Markdown): <!-- night-shift {"status":"dispatched",
//     "shift":"shift","host":…,"reason":…,"session"|"record":…} --> and a line.
//
//   manual-testing < <spec body>
//     The spec's Manual testing flag, by manualTesting below: prints {needed, reason}. A spec
//     without the line under its UI states reads as not needed. /ship:build-spec reads it for
//     the PR's Try it section.
//
//   copies [--plan-only] < pass.json
//     Prepared copies of ready PRs (spec #318), by copyPlan below, after the pass's dispatch.
//     pass.json is queue's, each repo also with `prs`: its open PRs, {number, state, draft,
//     head (branch), sha, headRepo (owner/repo), body, specBody (the body of the spec its
//     spec/<n>- branch names, or null)}. A PR gets a copy when it is open, not a draft, from the
//     repo itself, its branch shell-safe, its spec flagged Manual testing: needed (read from the
//     spec, never the PR body) and its Try it section shows no preview. Reads the config, the
//     Mac runner's records and the copies. Prints {prepare, refresh, remove, keep, waiting}, then
//     removes what `remove` names and starts a detached, low-priority preparer (prepare-copy) for
//     each prepare and refresh. --plan-only prints the plan and changes nothing.
//
//   prepare-copy --repo <owner/repo> --pr <n>
//     The preparer `copies` starts: fetches the PR's branch into ship's clone, makes or moves the
//     copy's worktree (~/.ship/worktrees/<owner>-<repo>/try-pr-<n>) to it, then runs the default
//     branch's Build environment Setup commands and the Run a branch command's build steps in it,
//     without the shift's token. Records the copy `ready`, or `failed` with why; its output goes to
//     ~/.ship/shift/copies/<owner>-<repo>-<n>.log.
//
//   try <owner/repo>#<pr> < {"pr": <the PR as `copies` takes it, or null>, "shipping": "<text>"}
//     The answer for /ship:shift try, by tryAnswer below: {ready: true, path, command, stale,
//     message} (the copy's folder and the Run a branch command to start there), or {ready: false,
//     why: unmanaged|closed|not-ready|fork|branch|no-spec|unflagged|previewed|not-prepared|
//     preparing|failed, message}.
//
//   green-choice < {"repo": "<owner/repo>", "defaultBranch", "defaultSha", "now", "pr": {…}}
//     The PR-green choice for one ready PR (spec #317), by greenChoice below: {action:
//     merge|rerun|fix|none, why, reason}, with the failing `checks` ([{name, id, run}]) for rerun and
//     fix, and the workflow `runs` for rerun. pr: {number, state, draft, head (branch), sha, headRepo,
//     base, labels, mergeableState, behindBy, checks: [{id, name, status, conclusion, completed_at,
//     app, run}], shift: [{marker (a shift comment's first line), created_at, author_association}]}.
//     now (an ISO time, default the clock) sets the UTC day of the fix-round cap. `ship` and
//     `changes-requested` are always none.
//
//   green-plan < pass.json
//     The pass's green plan, by greenPlan below: pass.json's repos each with `defaultBranch`, `defaultSha` and
//     `green` (their open PRs, as green-choice takes one). Reads the job records and shift.log (no
//     job starts before a usage limit's reset). Prints {limitReset, start, rerun, running, waiting, none}:
//     `rerun` lists the workflow runs the pass re-runs itself.
//
//   green-start --repo <owner/repo> --pr <n> --branch <head branch> --head <sha>
//     Starts one job: the PR's branch in its worktree (~/.ship/worktrees/<owner>-<repo>/green-pr-<n>)
//     when still at <sha>, then `claude -p "/ship:shift green <owner/repo>#<n>" --permission-mode
//     dontAsk --allowedTools <GREEN_TOOLS>` there, detached, recorded in
//     ~/.ship/shift/green/<owner>-<repo>-<n>.json with its output in .log. Prints {started: true,
//     pid, path, log} or {started: false, why: "moved", sha}.
//
//   green-marker < {fields} / green-comment < {fields, defaultBranch} / green-section < [comments]
//     The shift's PR comment marker (<!-- ship:shift {…} -->), the comment posted after a push and
//     its confirming review, and the PR body's shift section (ship:shift markers, one line per
//     push), by greenMarker, greenComment and greenSection below. green-section prints nothing
//     when the shift never pushed.
//
//   log < {"event": "<name>", …}
//     Appends the event to ~/.ship/shift/shift.log (0600), with its time, and prints it. Events
//     the shift reads: dispatched {repo, number, host, session|record: {id, log}}, uncertain
//     {repo, number} (start-cloud logs it) and usage-limit {message} (its reset read from the
//     message: see resetFrom).
//
// The shift's directory, ~/.ship/shift/, is created 0700 and its files 0600, outside every
// repo. Errors print `shift: <message>` on stderr and exit 1.
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, setPriority } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { chooseHost, parseBuildEnvironment, section, shiftInFlight, trustedStatuses } from "../../day-shift/scripts/day-shift.mjs";
import { builderEnv, fillBuilderPrompt, normalizeBuilds, pidAlive, readRecords, shipDirs } from "../../day-shift/scripts/mac-runner.mjs";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  repos: Object.freeze([]),
  caps: Object.freeze({ day: 1, night: 4 }),
  hours: Object.freeze({ dayStart: "08:00", dayEnd: "20:00" }),
});

const HERE = dirname(fileURLToPath(import.meta.url));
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

// The spec's Manual testing flag: the `Manual testing: needed (<reason>)` line under its
// `## UI states` heading (bold or not, in a list or not, any letter case), as spec-me writes
// it. Absent, outside UI states, or anything but `needed`: not needed. The reason is the
// text in brackets after the answer, or "".
export function manualTesting(specBody) {
  const lines = String(specBody ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^##[ \t]+UI states[ \t]*$/i.test(l));
  if (start === -1) return { needed: false, reason: "" };
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}[ \t]/.test(line)) break;
    const m = line.replace(/\*\*/g, "").match(/^[ \t]*(?:[-*][ \t]+)?manual testing[ \t]*:[ \t]*(.*?)[ \t]*$/i);
    if (!m) continue;
    const [, answer, reason = ""] = m[1].match(/^(.*?)[ \t]*(?:\((.*)\))?[ \t]*\.?$/);
    return { needed: answer.toLowerCase() === "needed", reason: reason.trim() };
  }
  return { needed: false, reason: "" };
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

// --- dispatch: the cap for a time of day

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// The global cap in force at `date`'s local time: caps.day from hours.dayStart (included) to
// hours.dayEnd (excluded), caps.night otherwise. A day that ends before it starts wraps midnight.
export function capFor(date, config = DEFAULT_CONFIG) {
  const t = date.getHours() * 60 + date.getMinutes();
  const start = minutes(config.hours.dayStart);
  const end = minutes(config.hours.dayEnd);
  const day = start <= end ? t >= start && t < end : t >= start || t < end;
  return day ? config.caps.day : config.caps.night;
}

// --- dispatch: the dispatched comment

// The comment the shift posts on a spec (or bug) it dispatched:
//   <!-- night-shift {"status":"dispatched","shift":"shift","host":"cloud","reason":…,"session":…} -->
// or, for a Mac build, "record":{id, log} (mac-runner's record) in place of "session". host is
// the one place-it-runs field (#304): `cloud` or `mac`; there is no `via`. The marker is built
// with JSON.stringify and every `--` escaped, as day-shift's stuck comment does, so no text in
// it can close the comment.
export function dispatchedComment({ host, reason = "", session, record }) {
  if (host !== "cloud" && host !== "mac") throw new Error(`host must be cloud or mac, not ${JSON.stringify(host)}`);
  const json = { status: "dispatched", shift: "shift", host, reason: String(reason) };
  if (host === "cloud") {
    if (typeof session !== "string" || !session) throw new Error("a cloud dispatch needs its session id");
    json.session = session;
  } else {
    if (typeof record?.id !== "string" || !record.id) throw new Error("a Mac dispatch needs its runner record {id, log}");
    json.record = { id: record.id, log: String(record.log ?? "") };
  }
  const marker = JSON.stringify(json).replace(/--/g, "-\\u002d");
  const why = String(reason).replace(/\s+/g, " ").replace(/<!--/g, "<!- -").replace(/--(?=!?>)/g, "- -").trim();
  const where = host === "cloud" ? `building in the cloud, session ${session}` : `queued on the Mac (record ${record.id})`;
  return `<!-- night-shift ${marker} -->\nshift: ${where}${why ? ` (${why})` : ""}.\n`;
}

// --- dispatch: the queue

const labelNames = (issue) => (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name));

// Where a spec builds and why: a build:mac or build:cloud label beats everything (the owner's
// choice, a stuck spec too); otherwise day-shift's chooseHost, whose host null means stuck.
export function hostFor(issue, environment, macOnlyInScope = false) {
  const labels = labelNames(issue);
  for (const host of ["mac", "cloud"]) {
    if (labels.includes(`build:${host}`)) return { host, rule: "label", reason: `label build:${host}` };
  }
  return chooseHost(issue, environment, { macOnlyInScope });
}

// The repo after `after` in the list starts the rotation, so a cap of 1 doesn't always pick
// the first repo.
function rotate(list, after) {
  const i = after ? list.findIndex((r) => sameRepo(r.repo, after)) : -1;
  return [...list.slice(i + 1), ...list.slice(0, i + 1)];
}

// The two tiers the free slots go to, in order: priority:high specs, then the rest.
const TIERS = Object.freeze(["priority", "rest"]);
const issueKey = (repo, number) => `${repo.toLowerCase()}#${Number(number)}`;

// The log's word on a spec GitHub may not show yet: its latest `dispatched` or `uncertain` event,
// by issueKey. A pass logs a cloud start before posting its comment, and an uncertain start (one
// that timed out) has none at all.
export function loggedStarts(lines) {
  const out = new Map();
  for (const e of events(lines)) {
    if ((e.event === "dispatched" || e.event === "uncertain") && isRepo(e.repo) && Number.isInteger(e.number)) {
      out.set(issueKey(e.repo, e.number), e);
    }
  }
  return out;
}

// How one issue stands for the queue: in flight from its comment (`comment`), in flight from the
// log alone (`logged`: started, its dispatched comment not posted yet), held after a start that
// timed out (`uncertain`: for one pass, INTERVAL seconds after it, while the issue is still
// spec:ready; for as long as it is spec:building, the build having started), or not in flight (null).
// A log event counts only when it is newer than the issue's latest trusted status: a build's
// report, or the dispatched comment itself, settles it.
function flightOf(issue, logged, now) {
  const d = shiftInFlight(issue);
  if (d) return { by: "comment", host: d.host, record: recordId(d.record) };
  if (!logged) return null;
  const last = trustedStatuses(issue).at(-1);
  if (last && Date.parse(last.created_at) >= Date.parse(logged.at)) return null;
  if (logged.event === "dispatched") return { by: "logged", host: logged.host === "mac" ? "mac" : "cloud", record: recordId(logged.record) };
  const held = labelNames(issue).includes("spec:building") || now.getTime() - Date.parse(logged.at) < INTERVAL * 1000;
  return held ? { by: "uncertain", host: "cloud" } : null;
}

// A Mac record's id, from a dispatch's `record` ({id, log}, or the id alone); "" for none.
const recordId = (record) => String((isObject(record) ? record.id : record) ?? "");

// The comment a pass posts for a start its log has and GitHub doesn't: the log event's host and
// session (cloud) or record (Mac).
function uncommentedOf(repo, number, e) {
  const out = { repo, number, host: e.host === "mac" ? "mac" : "cloud" };
  if (out.host === "mac") out.record = isObject(e.record) ? { id: String(e.record.id ?? ""), log: String(e.record.log ?? "") } : { id: String(e.record ?? ""), log: "" };
  else out.session = String(e.session ?? "");
  return out;
}

// One pass's dispatches. repos: [{repo, shipping (its shipping.md text or null; its
// `Shift: paused` line pauses the repo), macOnly: [<n>…] (specs a Mac only check is in scope for),
// issues: [open spec:ready and spec:building issues, {number, title, labels, created_at, ready_at?,
// comments}]}], in the config's order. Builds in flight (flightOf above: a trusted dispatch comment
// no build status has ended, day-shift.mjs's shiftInFlight, or a start only the log has) count
// against `cap` across every repo, paused ones too; the free slots go to spec:ready issues not in
// flight, by allocate below. logged: loggedStarts' map; now: the pass's time; records: the Mac
// runner's records by repo ({"<owner/repo>": [{id, state}…]}, mac-runner.mjs's readRecords).
// A Mac build in flight whose record is still `held` was never launched (its pass stopped between
// `start --no-run` and `launch`): it is due a launch (`relaunch`).
// → {inFlight, free, dispatch: [{repo, number, title, kind: spec|bug, host, rule, reason}],
//    uncommented: [{repo, number, host, session|record}], relaunch: [{repo, number, record: <id>}],
//    skipped: [{repo, number, why: paused|stuck|uncertain|mac-full, reason?}]}
export function queue(repos, { cap, after = null, logged = new Map(), now = new Date(), records = {} } = {}) {
  const skipped = [];
  const uncommented = [];
  const relaunch = [];
  let flying = 0;
  const tiers = Object.fromEntries(TIERS.map((t) => [t, []]));
  const macFree = new Map();
  for (const r of repos ?? []) {
    checkRepo(r.repo);
    const environment = parseBuildEnvironment(r.shipping ?? "");
    let macFlying = 0;
    const ready = [];
    const own = Object.entries(records ?? {}).find(([k]) => sameRepo(k, r.repo))?.[1] ?? [];
    const heldIds = new Set(own.filter((x) => x?.state === "held").map((x) => String(x.id)));
    for (const issue of r.issues ?? []) {
      const log = logged.get(issueKey(r.repo, issue.number));
      const f = flightOf(issue, log, now);
      if (f) {
        flying++;
        if (f.host === "mac") macFlying++;
        if (f.host === "mac" && heldIds.has(f.record)) relaunch.push({ repo: r.repo, number: issue.number, record: f.record });
        if (f.by === "logged") uncommented.push(uncommentedOf(r.repo, issue.number, log));
        if (f.by === "uncertain") skipped.push({ repo: r.repo, number: issue.number, why: "uncertain", reason: `its start at ${log.at} timed out: held ${labelNames(issue).includes("spec:building") ? "while spec:building" : "for one pass"}` });
      } else if (labelNames(issue).includes("spec:ready")) ready.push(issue);
    }
    macFree.set(r.repo, { free: environment.macBuildsAtOnce - macFlying, atOnce: environment.macBuildsAtOnce });
    if (shiftPaused(r.shipping)) {
      skipped.push({ repo: r.repo, number: null, why: "paused" });
      continue;
    }
    const macOnly = new Set((r.macOnly ?? []).map(Number));
    const age = (i) => Date.parse(i.ready_at ?? i.created_at);
    const lists = Object.fromEntries(TIERS.map((t) => [t, []]));
    for (const issue of ready.sort((a, b) => age(a) - age(b) || a.number - b.number)) {
      const host = hostFor(issue, environment, macOnly.has(Number(issue.number)));
      if (!host.host) {
        skipped.push({ repo: r.repo, number: issue.number, why: "stuck", reason: host.reason });
        continue;
      }
      const labels = labelNames(issue);
      const kind = labels.includes("bug") && !labels.includes("bug:specced") ? "bug" : "spec";
      lists[labels.includes("priority:high") ? "priority" : "rest"].push({ repo: r.repo, number: issue.number, title: issue.title ?? "", kind, ...host });
    }
    for (const t of TIERS) tiers[t].push({ repo: r.repo, items: lists[t] });
  }

  const free = Math.max(0, cap - flying);
  const dispatch = allocate(tiers, { free, after, macFree, skipped });
  return { inFlight: flying, free, dispatch, uncommented, relaunch, skipped };
}

// The free slots, given out tier by tier (TIERS), each round-robin across repos from the repo after
// `after`, a repo's oldest first. A Mac build also needs a free Mac slot in its repo (macFree: its
// Build environment's Mac builds at once, less its Mac builds in flight); one without is skipped
// as mac-full (into `skipped`) and the next goes. → the dispatches, in order.
function allocate(tiers, { free, after, macFree, skipped }) {
  const out = [];
  for (const t of TIERS) {
    const lists = rotate(tiers[t], after);
    for (let round = 0; free > 0 && lists.some((l) => l.items.length > round); round++) {
      for (const l of lists) {
        const item = l.items[round];
        if (!item || free === 0) continue;
        if (item.host === "mac") {
          const mac = macFree.get(item.repo);
          if (mac.free <= 0) {
            skipped.push({ repo: item.repo, number: item.number, why: "mac-full", reason: `${mac.atOnce} Mac build${mac.atOnce === 1 ? "" : "s"} at once` });
            continue;
          }
          mac.free--;
        }
        out.push(item);
        free--;
      }
    }
  }
  return out;
}

// The pass's plan, from what the skill gathered ({repos: [as queue takes them]}), the config
// (caps, hours, repo order) and the log: the cap for `now`, the usage-limit reset still ahead
// (then nothing is dispatched or relaunched), and queue's dispatches, rotating after the log's last dispatch,
// with the log's starts GitHub doesn't show yet (loggedStarts).
export function passPlan(input, { config = DEFAULT_CONFIG, lines = [], now = new Date(), records = {} } = {}) {
  const cap = capFor(now, config);
  const reset = limitReset(lines, now);
  const after = lastDispatchedRepo(lines);
  const order = (r) => {
    const i = config.repos.findIndex((c) => sameRepo(c, r.repo));
    return i < 0 ? config.repos.length : i;
  };
  const repos = [...(input?.repos ?? [])].sort((a, b) => order(a) - order(b));
  const plan = queue(repos, { cap: reset ? 0 : cap, after, logged: loggedStarts(lines), now, records });
  // A held Mac build launched now would run against an account out of quota: its record stays
  // held, and the first pass after the reset launches it.
  if (reset) plan.relaunch = [];
  return { now: now.toISOString(), cap, limitReset: reset, after, ...plan };
}

// --- dispatch: the usage limit and the log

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

const events = (lines) => (lines ?? []).flatMap((l) => {
  try {
    const e = JSON.parse(l);
    return isObject(e) ? [e] : [];
  } catch { return []; }
});

// The reset time of the log's latest usage-limit stop, while it is still ahead of `now`; else null.
export function limitReset(lines, now = new Date()) {
  const last = events(lines).filter((e) => e.event === "usage-limit").at(-1);
  return last && Date.parse(last.reset) > now.getTime() ? last.reset : null;
}

// The repo of the log's latest dispatch, or null.
export const lastDispatchedRepo = (lines) => events(lines).filter((e) => e.event === "dispatched" && typeof e.repo === "string").at(-1)?.repo ?? null;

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

// --- dispatch: starting a cloud build

const BUILDER_TEMPLATE = join(HERE, "..", "..", "night-shift", "templates", "builder-prompt.md");
const SESSION_CHECK_TEMPLATE = join(HERE, "..", "templates", "session-check.md");
export const START_TIMEOUT_MS = 5 * 60_000;

const buildOf = ({ kind, number }) => normalizeBuilds([kind === "bug" ? { bugs: [number] } : { specs: [number] }])[0];

// What a cloud build is started with: the session check (templates/session-check.md: the
// session itself checks it has the ship plugin and no connectors, and stops stuck if not), then
// night-shift's builder prompt for the one spec or bug, filled as the Mac runner fills it, host cloud.
export function cloudPrompt({ repo, kind = "spec", number }, { builder = readFileSync(BUILDER_TEMPLATE, "utf8"), check = readFileSync(SESSION_CHECK_TEMPLATE, "utf8") } = {}) {
  checkRepo(repo);
  const build = buildOf({ kind, number });
  return check.replaceAll("{{ISSUES}}", `#${Number(number)}`) + fillBuilderPrompt(builder, { repo, build, host: "cloud" });
}

// The session id in `claude --cloud … --output-format json`'s output: its last JSON object that
// names one (session_id or session.id), or null. An object with is_error true is a failed start,
// whatever id it names: null, and startCloud reads its text for a usage limit or an error.
export function startedSession(stdout) {
  for (const line of String(stdout ?? "").trim().split("\n").reverse()) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (!isObject(j)) continue;
    if (j.is_error === true) return null;
    const id = j.session_id ?? j.session?.id;
    if (typeof id === "string" && id) return id;
  }
  return null;
}

// The repo context `claude --cloud` starts from: ship's own clone (the Mac runner's,
// ~/.ship/clones/<owner>-<repo>), cloned when missing. $SHIP_CLOUD_CWD stands in for it in tests.
function cloudCwd(repo, env) {
  if (env.SHIP_CLOUD_CWD) return env.SHIP_CLOUD_CWD;
  const { clone } = shipDirs(repo, env);
  if (!existsSync(join(clone, ".git"))) {
    mkdirSync(dirname(clone), { recursive: true, mode: PRIVATE_DIR });
    const r = spawnSync("git", ["clone", "--quiet", `https://github.com/${repo}.git`, clone], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git clone ${repo} failed: ${scrub((r.stderr || r.error?.message || "").trim().split("\n").at(-1))}`);
  }
  return clone;
}

// Starts one cloud build: `claude --cloud <cloudPrompt> --output-format json` from the repo's
// clone ($SHIP_CLAUDE stands in for claude, $SHIP_START_TIMEOUT_MS for START_TIMEOUT_MS in tests).
// → {started: true, session}, the dispatch logged; {started: false, usageLimit: true, reset}, the
// stop logged (queue then dispatches nothing before reset); {started: false, uncertain: true,
// error}: claude didn't return in time, so the build may have started: logged `uncertain`, which
// holds the spec for one pass; or {started: false, error}, scrubbed, nothing logged.
export function startCloud(repo, item, env = process.env, now = () => new Date()) {
  const prompt = cloudPrompt({ repo, ...item });
  const timeout = Number(env.SHIP_START_TIMEOUT_MS) > 0 ? Number(env.SHIP_START_TIMEOUT_MS) : START_TIMEOUT_MS;
  const r = spawnSync(env.SHIP_CLAUDE || "claude", ["--cloud", prompt, "--output-format", "json"],
    { cwd: cloudCwd(repo, env), encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
  const dirs = shiftDirs(env);
  const number = Number(item.number);
  const session = r.status === 0 ? startedSession(r.stdout) : null;
  if (session) {
    appendLog(dirs, { event: "dispatched", repo, number, host: "cloud", session }, now());
    return { started: true, session };
  }
  const text = `${r.stderr ?? ""}\n${r.stdout ?? ""}`;
  if (isUsageLimit(text)) {
    const line = text.split("\n").find((l) => isUsageLimit(l)) ?? text;
    const e = appendLog(dirs, { event: "usage-limit", message: line }, now());
    return { started: false, usageLimit: true, reset: e.reset };
  }
  if (r.error?.code === "ETIMEDOUT") {
    appendLog(dirs, { event: "uncertain", repo, number }, now());
    return { started: false, uncertain: true, error: `claude --cloud didn't return in ${Math.round(timeout / 1000)} seconds` };
  }
  return { started: false, error: scrub(startFailure(r, text)) };
}

// Why a start that isn't a usage limit or a timeout failed, in one line.
function startFailure(r, text) {
  if (r.error) return r.error.message;
  const last = text.trim().split("\n").filter(Boolean).at(-1);
  if (r.status === 0) return last ? `no session in claude's output: ${last}` : "no session id in claude's output";
  return last ?? `claude exited ${r.status}`;
}


// --- prepared copies (spec #318): a testable copy of a flagged PR on the Mac, and `try`

const BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/; // untrusted-input.md rule 4
const PR_NUMBER = /^[1-9]\d{0,8}$/;

// The spec a build PR is for: the <n> of its spec/<n>-<slug> head branch, or null.
export function specFromBranch(ref) {
  const m = String(ref ?? "").match(/^spec\/(\d+)-/);
  return m ? Number(m[1]) : null;
}

// The preview build-spec found for the PR: an https URL, not on localhost, on the Preview line of
// the PR body's Try it section (build:try-it markers); else null. The PR body only ever withholds a
// copy this way: the Manual testing flag that grants one is read from the spec.
export function previewUrl(prBody) {
  const m = String(prBody ?? "").match(/<!-- build:try-it:start -->([\s\S]*?)<!-- build:try-it:end -->/);
  if (!m) return null;
  const line = m[1].split(/\r?\n/).find((l) => /^[ \t]*[-*]?[ \t]*(?:\*\*)?preview:/i.test(l));
  const url = line?.match(/https:\/\/[^\s)>`]+/)?.[0];
  if (!url) return null;
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" ? null : url;
  } catch { return null; }
}

// Whether a PR gets a prepared copy. pr: {number, state, draft, head, sha, headRepo, body,
// specBody}. → {eligible: true, spec} or {eligible: false, why, reason}.
export function copyEligibility(repo, pr) {
  const no = (why, reason) => ({ eligible: false, why, reason });
  if (!pr || pr.state !== "open") return no("closed", "the PR is merged or closed");
  if (pr.draft) return no("not-ready", "the PR is still a draft: it isn't ready yet");
  if (!isRepo(pr.headRepo) || !sameRepo(pr.headRepo, repo)) return no("fork", "the PR's branch isn't in the repo itself (a fork)");
  if (typeof pr.head !== "string" || !BRANCH.test(pr.head)) return no("branch", "the PR's branch name isn't shell-safe");
  const spec = specFromBranch(pr.head);
  if (spec === null) return no("no-spec", "the PR isn't a spec's build (its branch isn't spec/<n>-…)");
  if (!manualTesting(pr.specBody).needed) return no("unflagged", `spec #${spec} doesn't say Manual testing: needed`);
  const preview = previewUrl(pr.body);
  if (preview) return no("previewed", `it has a preview: ${preview}`);
  return { eligible: true, spec };
}

// Where a PR's copy lives: a worktree of ship's clone, beside the Mac runner's build worktrees.
export const copyPath = (repo, pr, env = process.env) => join(shipDirs(repo, env).worktrees, `try-pr-${Number(pr)}`);

// The Mac runner's records that hold a Mac slot: held (this pass's dispatch, about to launch),
// queued and running.
const SLOT_STATES = new Set(["held", "queued", "running"]);

// One pass's copy plan, after its dispatch. input: pass.json ({repos: [{repo, shipping, prs}]});
// managed: the config's repos; copies: the copy records ({repo, pr, branch, headSha, path, state:
// preparing|ready|failed, pid}); records: the Mac runner's records by repo; alive(pid): whether a
// preparer still runs. Builds come first: a prepare or refresh takes a Mac slot (its repo's Mac
// builds at once) only when no build record and no live preparer holds it; the rest wait.
// → {prepare, refresh: [{repo, pr, branch, headSha, path}], remove: [{repo, pr, path, why}],
//    keep: [<copy>], waiting: [{repo, pr, why: "mac-full"}]}
export function copyPlan(input, { managed = [], copies = [], records = {}, alive = pidAlive, env = process.env } = {}) {
  const out = { prepare: [], refresh: [], remove: [], keep: [], waiting: [] };
  const repos = (input?.repos ?? []).filter((r) => isRepo(r?.repo));
  const live = (c) => c.state === "preparing" && alive(c.pid);
  for (const c of copies) {
    if (!isRepo(c?.repo) || !Number.isInteger(c.pr)) continue;
    const gathered = repos.find((r) => sameRepo(r.repo, c.repo));
    if (gathered) continue;
    if (live(c) || managed.some((m) => sameRepo(m, c.repo))) out.keep.push(c);
    else out.remove.push({ repo: c.repo, pr: c.pr, path: copyPath(c.repo, c.pr, env), why: "unmanaged" });
  }
  for (const r of repos) {
    const environment = parseBuildEnvironment(r.shipping ?? "");
    const mine = copies.filter((c) => isRepo(c?.repo) && sameRepo(c.repo, r.repo) && Number.isInteger(c.pr));
    const own = Object.entries(records ?? {}).find(([k]) => sameRepo(k, r.repo))?.[1] ?? [];
    let free = environment.macBuildsAtOnce - own.filter((x) => SLOT_STATES.has(x?.state)).length - mine.filter(live).length;
    const prs = new Map((r.prs ?? []).map((pr) => [Number(pr.number), pr]));
    const due = { refresh: [], prepare: [] };
    for (const c of mine) {
      const pr = prs.get(c.pr);
      const e = copyEligibility(r.repo, pr);
      if (live(c)) out.keep.push(c);
      else if (!e.eligible) out.remove.push({ repo: r.repo, pr: c.pr, path: copyPath(r.repo, c.pr, env), why: e.why });
      else if (c.headSha !== pr.sha || c.state === "preparing") due.refresh.push(pr);
      else out.keep.push(c);
    }
    const paused = shiftPaused(r.shipping);
    for (const pr of [...prs.values()].sort((a, b) => a.number - b.number)) {
      if (!mine.some((c) => c.pr === Number(pr.number)) && copyEligibility(r.repo, pr).eligible && !paused) due.prepare.push(pr);
    }
    for (const kind of ["refresh", "prepare"]) {
      for (const pr of due[kind]) {
        const n = Number(pr.number);
        if (free <= 0) { out.waiting.push({ repo: r.repo, pr: n, why: "mac-full" }); continue; }
        free--;
        out[kind].push({ repo: r.repo, pr: n, branch: pr.head, headSha: pr.sha, path: copyPath(r.repo, n, env) });
      }
    }
  }
  return out;
}

// shipping.md's "Run a branch" command (its Try it section), or null for none.
export function runBranch(shippingMd) {
  const body = section(String(shippingMd ?? ""), "Try it") ?? "";
  const line = body.split("\n").find((l) => /^\s*(?:[-*]\s*)?(?:\*\*)?Run a branch:/i.test(l));
  return line?.match(/`([^`]+)`/)?.[1].trim() || null;
}

// The Run a branch command, run in a prepared copy instead of a worktree of its own: <branch>
// filled in, the steps up to the `git worktree add <dir>` that makes its worktree dropped (the
// copy is that worktree), `cd <dir>` steps dropped and <dir> read as the copy (`.`). The last step
// left starts the app; the ones before it are the project's build, which preparing runs.
// A command with no worktree step runs whole. → {build: [...], start} or null for none.
export function runBranchSteps(command, branch) {
  if (!command) return null;
  if (typeof branch !== "string" || !BRANCH.test(branch)) throw new Error(`not a shell-safe branch name: ${JSON.stringify(branch)}`);
  const filled = command.replaceAll("<branch>", branch);
  const steps = filled.split(/\s*&&\s*/).map((x) => x.trim()).filter(Boolean);
  const at = steps.findIndex((x) => /^git\s+worktree\s+add\s/.test(x));
  if (at === -1) return { build: [], start: filled };
  const dir = steps[at].replace(/^git\s+worktree\s+add\s+/, "").split(/\s+/).find((w) => !w.startsWith("-"));
  const rest = steps.slice(at + 1).filter((x) => x !== `cd ${dir}`).map((x) => x.split(dir).join("."));
  if (!rest.length) return { build: [], start: null };
  return { build: rest.slice(0, -1), start: rest.at(-1) };
}

// A preparer runs the PR's own code (its install and build scripts), so it gets builderEnv's
// variables without any credential: no GitHub token (the pass's is the shift's), no SSH agent, no
// Claude login.
const COPY_DROPS = new Set(["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "CLAUDE_CODE_OAUTH_TOKEN", "SHIP_BUILDER_MARKERS"]);
export function copyEnv(env = process.env) {
  return Object.fromEntries(Object.entries(builderEnv(env)).filter(([k]) => !COPY_DROPS.has(k) && !k.startsWith("ANTHROPIC_")));
}

// `/ship:shift try`'s argument: <owner/repo>#<pr>.
export function parseTryTarget(arg) {
  const m = String(arg ?? "").match(/^([^#\s]+)#(\d+)$/);
  if (!m || !isRepo(m[1]) || !PR_NUMBER.test(m[2])) throw new Error(`try takes <owner/repo>#<pr>: ${JSON.stringify(arg ?? null)}`);
  return { repo: m[1], pr: Number(m[2]) };
}

// The answer to `/ship:shift try <repo>#<pr>`. gathered: the PR as copyPlan takes it (null: no such
// open PR); copy: its record or null; shipping: the default branch's shipping.md; managed: whether
// the shift looks after the repo. → {ready: true, path, command (the Run a branch command to start
// in the copy, or null for none), stale, message} or {ready: false, why, message}.
export function tryAnswer({ repo, pr, gathered, copy, shipping, managed = true, alive = pidAlive }) {
  const no = (why, message) => ({ ready: false, why, message: `${repo}#${pr}: no prepared copy: ${message}` });
  if (!managed) return no("unmanaged", `the shift doesn't look after ${repo} (\`/ship:shift add ${repo}\`)`);
  if (!gathered) return no("closed", "it isn't an open PR");
  const e = copyEligibility(repo, gathered);
  if (!e.eligible) {
    const tail = { unflagged: ": its PR is tried from the Try it section instead", previewed: ": try that instead", "not-ready": ": a copy is prepared once it is ready", closed: "" }[e.why] ?? "";
    return no(e.why, `${e.reason}${tail}.`);
  }
  if (!copy) return no("not-prepared", "not prepared yet: a pass prepares it in a free Mac slot, after the builds. Try again in a few minutes.");
  if (copy.state === "preparing") {
    if (alive(copy.pid)) return no("preparing", `it is being prepared (since ${copy.started_at ?? "a moment ago"}; output in ${copy.log ?? "its log"}).`);
    return no("not-prepared", "its preparer stopped before finishing: the next pass prepares it again.");
  }
  if (copy.state === "failed") return no("failed", `preparing it failed: ${copy.error ?? "unknown error"} (output in ${copy.log ?? "its log"}). It is prepared again when the branch moves.`);
  const steps = runBranchSteps(runBranch(shipping), gathered.head);
  const stale = copy.headSha !== gathered.sha;
  return {
    ready: true, path: copy.path, command: steps?.start ?? null, stale,
    message: `${repo}#${pr}: prepared copy at ${copy.path}${stale ? " (the branch has moved since: a pass refreshes it)" : ""}.`,
  };
}

// --- prepared copies: the records (~/.ship/shift/copies/<owner>-<repo>-<pr>.json, one per copy,
// so a preparer and a pass never write the same file) and the side effects

const copiesDir = (env) => join(shiftDirs(env).dir, "copies");
const copyFile = (repo, pr, env) => join(copiesDir(env), `${checkRepo(repo).replace("/", "-")}-${Number(pr)}`);

export function readCopies(env = process.env) {
  const dir = copiesDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((n) => {
    try {
      const c = JSON.parse(readFileSync(join(dir, n), "utf8"));
      return isObject(c) && isRepo(c.repo) && Number.isInteger(c.pr) ? [c] : [];
    } catch { return []; }
  }).sort((a, b) => a.repo.localeCompare(b.repo) || a.pr - b.pr);
}

export function writeCopy(copy, env = process.env) {
  const dirs = privateDirs(shiftDirs(env));
  mkdirSync(copiesDir(env), { recursive: true, mode: PRIVATE_DIR });
  chmodSync(copiesDir(env), PRIVATE_DIR);
  const file = `${copyFile(copy.repo, copy.pr, env)}.json`;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(copy, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, file);
  return dirs;
}

// git itself gets the Mac runner's variables (a private repo's fetch needs the credentials); only
// the PR's own code, Setup and the build steps, runs with copyEnv.
const git = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: builderEnv(process.env) });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${scrub((r.stderr || r.error?.message || "").trim().split("\n").at(-1) ?? "")}`);
  return r.stdout;
};

// Removes a copy: its worktree from ship's clone (or the folder, the clone gone), then its record.
function removeCopy({ repo, pr }, env) {
  const path = copyPath(repo, pr, env);
  const { clone } = shipDirs(repo, env);
  if (existsSync(join(clone, ".git"))) {
    try { git(["worktree", "remove", "--force", path], clone); } catch { /* not a worktree any more */ }
    try { git(["worktree", "prune"], clone); } catch { /* nothing to prune */ }
  }
  try { unlinkSync(`${copyFile(repo, pr, env)}.json`); } catch { /* gone */ }
}

// Starts a detached preparer for the copy, recorded `preparing` with its pid.
function startPreparer(item, env) {
  const log = `${copyFile(item.repo, item.pr, env)}.log`;
  writeCopy({ ...item, state: "preparing", pid: null, started_at: new Date().toISOString(), ended_at: null, error: null, log }, env);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "prepare-copy", "--repo", item.repo, "--pr", String(item.pr)],
    { detached: true, stdio: "ignore", env: { ...builderEnv(env), ...(env.SHIP_HOME ? { SHIP_HOME: env.SHIP_HOME } : {}) } });
  child.unref();
  writeCopy({ ...item, state: "preparing", pid: child.pid ?? null, started_at: new Date().toISOString(), ended_at: null, error: null, log }, env);
}

// The pass's copies step: the plan, then its removes and preparers.
export function applyCopies(input, { env = process.env, planOnly = false } = {}) {
  const config = readConfig(env);
  const records = Object.fromEntries((input?.repos ?? []).filter((r) => isRepo(r?.repo)).map((r) => [r.repo, readRecords(r.repo, env)]));
  const plan = copyPlan(input, { managed: config.repos, copies: readCopies(env), records, env });
  if (planOnly) return plan;
  for (const c of plan.remove) removeCopy(c, env);
  for (const c of [...plan.refresh, ...plan.prepare]) startPreparer(c, env);
  return plan;
}

// How long one Setup or build command of a preparer may run.
export const COPY_STEP_TIMEOUT_MS = 60 * 60_000;

// The preparer: at low priority, the PR's branch into the copy's worktree, then Setup and the
// build steps, each in the copy with copyEnv. Records the copy ready or failed.
export function prepareCopy(repo, pr, env = process.env) {
  try { setPriority(10); } catch { /* keeps the default priority */ }
  const file = `${copyFile(repo, pr, env)}.json`;
  const copy = JSON.parse(readFileSync(file, "utf8"));
  const finish = (patch) => writeCopy({ ...copy, pid: process.pid, ended_at: new Date().toISOString(), ...patch }, env);
  const fd = openSync(copy.log, "a", PRIVATE_FILE);
  const say = (line) => writeFileSync(fd, `${new Date().toISOString()} ${line}\n`);
  try {
    if (!BRANCH.test(copy.branch)) throw new Error(`not a shell-safe branch name: ${copy.branch}`);
    const path = copyPath(repo, pr, env);
    const { clone } = shipDirs(repo, env);
    if (!existsSync(join(clone, ".git"))) {
      mkdirSync(dirname(clone), { recursive: true, mode: PRIVATE_DIR });
      git(["clone", "--quiet", "--", env.SHIP_COPY_REMOTE || `https://github.com/${repo}.git`, clone]);
    }
    git(["fetch", "--quiet", "--prune", "origin"], clone);
    git(["fetch", "--quiet", "origin", `refs/heads/${copy.branch}`], clone);
    const sha = git(["rev-parse", "FETCH_HEAD"], clone).trim();
    if (existsSync(join(path, ".git"))) git(["checkout", "--quiet", "--detach", "--force", sha], path);
    else {
      mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR });
      git(["worktree", "prune"], clone);
      git(["worktree", "add", "--quiet", "--detach", path, sha], clone);
    }
    say(`${repo}#${pr}: ${copy.branch} at ${sha} in ${path}`);
    // The rules come from the default branch, never the PR's copy (untrusted-input.md rule 5).
    const shipping = git(["show", "origin/HEAD:docs/agents/shipping.md"], clone);
    const steps = [...parseBuildEnvironment(shipping).setup, ...(runBranchSteps(runBranch(shipping), copy.branch)?.build ?? [])];
    for (const step of steps) {
      say(`$ ${step}`);
      const r = spawnSync("/bin/sh", ["-c", step], { cwd: path, env: copyEnv(env), stdio: ["ignore", fd, fd], timeout: COPY_STEP_TIMEOUT_MS });
      if (r.status !== 0) throw new Error(`\`${step}\` ${r.error?.code === "ETIMEDOUT" ? "ran over an hour" : `exited ${r.status ?? r.signal}`}`);
    }
    finish({ state: "ready", headSha: sha, error: null });
    say("ready");
  } catch (e) {
    say(`failed: ${e.message}`);
    finish({ state: "failed", error: scrub(e.message) });
  } finally {
    closeSync(fd);
  }
}

// --- keeping ready PRs green (spec #317): the PR-green choice, the shift's marked PR comments,
// and the job that merges the default branch in and runs the confirming review

const SHA40 = /^[0-9a-f]{40}$/;
const BUILD_BRANCH = /^(?:spec|fix)\/\d+-/; // build-spec's spec/<n>-…, fix-me's fix/<n>-…
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const GREEN_ACTIONS = Object.freeze(["merge", "rerun", "fix"]);
// Each action's statuses, and its stops' reasons: merge-default-in.md's for a merge, the fix round's
// (the shift's "green" job) for a fix. A re-run pushes nothing and never stops: the pass asks GitHub.
const GREEN_STATUSES = Object.freeze({ merge: ["pushed", "resolved", "stopped"], rerun: ["requested"], fix: ["pushed", "stopped"] });
const GREEN_REASONS = Object.freeze({
  merge: ["push-rejected", "contradiction", "conflict"],
  fix: ["default-red", "outside-pr", "unfixable", "push-rejected"],
  rerun: [],
});
// Check runs that are never re-run or fixed: the `ship` status (when it shows as a check) and ship.yml's jobs.
const SHIP_CHECKS = new Set(["ship", "gate", "dependabot"]);
const FAILED = new Set(["failure", "timed_out", "cancelled"]);
export const FIX_ROUNDS_PER_DAY = 2;

// One line of text, safe inside the marker's HTML comment and a Markdown list: no newline, no `<`
// or `>` (so no `-->`), at most 200 characters.
const oneLine = (s) => String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/ {2,}/g, " ").trim().slice(0, 200);

// The shift's marker on a PR comment: <!-- ship:shift {json} -->. Every value is checked, so what
// the next pass reads back (greenChoice, greenSection, the daily fix-round count) is only ever the
// shift's own fields. fields: {green: merge|rerun|fix, status (merge: pushed|resolved|stopped;
// rerun: requested; fix: pushed|stopped), reason (a stop's: merge-default-in.md's for a merge, the
// fix round's for a fix), why, head (the PR's head before the push, or the head re-run), pushed (the
// SHA pushed), default (the default branch's tip merged), checks (a rerun's and a fix's: the check
// names, each one line), review (the confirming review's verdict, one line)}.
export function greenMarker(fields) {
  const f = isObject(fields) ? fields : {};
  if (!GREEN_ACTIONS.includes(f.green)) throw new Error(`green must be one of ${GREEN_ACTIONS.join(", ")}: ${JSON.stringify(f.green)}`);
  const statuses = GREEN_STATUSES[f.green], reasons = GREEN_REASONS[f.green];
  if (!statuses.includes(f.status)) throw new Error(`status of a ${f.green} must be one of ${statuses.join(", ")}: ${JSON.stringify(f.status)}`);
  if (f.status === "stopped" ? !reasons.includes(f.reason) : f.reason !== undefined) throw new Error(`reason: a ${f.green} stop's is one of ${reasons.join(", ")}, and only a stop has one: ${JSON.stringify(f.reason)}`);
  const wantsChecks = f.green !== "merge";
  if (wantsChecks ? !(Array.isArray(f.checks) && f.checks.length > 0 && f.checks.length <= 20) : f.checks !== undefined) throw new Error(`checks: a rerun's and a fix's check names (1 to 20), and only theirs: ${JSON.stringify(f.checks)}`);
  if (f.why !== undefined && !/^[a-z-]{1,32}$/.test(f.why)) throw new Error(`why: ${JSON.stringify(f.why)}`);
  for (const k of ["head", "pushed", "default"]) {
    if (f[k] !== undefined && !SHA40.test(f[k])) throw new Error(`${k} must be a full commit SHA: ${JSON.stringify(f[k])}`);
  }
  if (!f.head) throw new Error("head: the PR's head before the push");
  const out = { green: f.green, status: f.status };
  for (const k of ["reason", "why", "head", "pushed", "default"]) if (f[k] !== undefined) out[k] = f[k];
  if (wantsChecks) out.checks = f.checks.map(checkName);
  if (f.review !== undefined) out.review = oneLine(f.review);
  return `<!-- ship:shift ${JSON.stringify(out)} -->`;
}

// A marker line back to its fields, or null.
export function parseGreen(marker) {
  const m = String(marker ?? "").match(/^<!-- ship:shift (\{.*\}) -->/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    return isObject(j) && GREEN_ACTIONS.includes(j.green) && GREEN_STATUSES[j.green].includes(j.status) ? j : null;
  } catch { return null; }
}

// The shift's own marked comments on a PR, oldest first: {marker (the comment's first line),
// created_at, author_association}, only from someone with write access, as {…fields, at}.
export function greenNotes(comments) {
  return (comments ?? []).filter((c) => isObject(c) && TRUSTED.has(c.author_association))
    .map((c) => ({ ...parseGreen(c.marker), at: String(c.created_at ?? "") }))
    .filter((n) => n.green).sort((a, b) => a.at.localeCompare(b.at));
}

// A check's name as the marker keeps it: one line, at most 100 characters.
const checkName = (name) => oneLine(name).slice(0, 100);

// How many fix rounds the shift ran on a PR on the UTC day of `now`, pushed or stopped: a round that
// stopped cost a session too. From greenNotes, so only comments by someone with write access count.
export function fixRoundsToday(comments, now = new Date().toISOString()) {
  const day = new Date(now).toISOString().slice(0, 10);
  return greenNotes(comments).filter((n) => n.green === "fix" && /^\d{4}-\d\d-\d\dT/.test(n.at) && new Date(n.at).toISOString().slice(0, 10) === day).length;
}

// The PR's check runs that the shift looks at: each check's latest run, as the pass reads them
// ({id, name, status, conclusion, completed_at, app, run}), without the `ship` status and ship.yml's
// `gate` and `dependabot` jobs. `run` is the GitHub Actions workflow run (from details_url), or null.
function prChecks(pr) {
  return (Array.isArray(pr.checks) ? pr.checks : []).filter((c) => isObject(c) && typeof c.name === "string" && !SHIP_CHECKS.has(c.name))
    .map((c) => ({ ...c, run: /^\d{1,20}$/.test(String(c.run ?? "")) ? Number(c.run) : null, id: Number.isInteger(c.id) ? c.id : null }));
}

// The PR-green choice for one PR of `repo`. pr: {number, state, draft, head (branch), sha,
// headRepo, base (its base branch), labels, mergeableState (GitHub's mergeable_state), behindBy
// (the compare API's behind_by, default...head, or null), checks (its check runs, as prChecks reads
// them), shift (its shift comments, as greenNotes reads)}; defaultBranch and defaultSha: the default
// branch's name and tip; now: the time, for the daily fix-round cap.
// → {action: "merge"|"rerun"|"fix"|"none", why, reason}, and for rerun and fix the failing
// `checks` ([{name, id, run}]), for rerun the workflow `runs` to re-run.
// A PR the owner approved (`ship`) or sent back (`changes-requested`) is never anything but none.
// Merging the default branch in comes before a re-run or a fix: the merge's push runs every check
// again on the new head, and a check fixed on a stale head may be red again once merged.
export function greenChoice(repo, pr, { defaultBranch = null, defaultSha = null, now = new Date().toISOString() } = {}) {
  const none = (why, reason) => ({ action: "none", why, reason });
  if (!isObject(pr) || pr.state !== "open") return none("closed", "the PR is merged or closed");
  const labels = labelNames(pr);
  if (labels.includes("ship")) return none("approved", "it carries `ship`: the owner approved this head");
  if (labels.includes("changes-requested")) return none("changes-requested", "it carries `changes-requested`: it waits for an adjust");
  if (pr.draft) return none("draft", "the PR is a draft: its build isn't done");
  if (!isRepo(pr.headRepo) || !sameRepo(pr.headRepo, repo)) return none("fork", "the PR's branch isn't in the repo itself (a fork)");
  if (typeof pr.head !== "string" || !BRANCH.test(pr.head) || !SHA40.test(String(pr.sha))) return none("branch", "the PR's branch name or head isn't shell-safe");
  if (!BUILD_BRANCH.test(pr.head)) return none("not-build", "ship didn't build it (its branch isn't spec/<n>-… or fix/<n>-…)");
  if (defaultBranch && pr.base !== undefined && pr.base !== defaultBranch) return none("stacked", `it is based on \`${oneLine(pr.base)}\`, not the default branch: \`/ship:land\` brings it up to date after its parent`);
  const conflicting = pr.mergeableState === "dirty";
  const behind = Number.isInteger(pr.behindBy) ? pr.behindBy > 0 : pr.mergeableState === "behind" ? true : null;
  if (!conflicting && behind === null) return none("unknown", "GitHub didn't say whether it is behind: the next pass looks again");
  const notes = greenNotes(pr.shift);
  if (conflicting || behind) {
    const last = notes.filter((n) => n.green === "merge").at(-1);
    if (last?.status === "stopped" && last.head === pr.sha && (!defaultSha || last.default === defaultSha)) {
      return none("stopped", `the shift stopped at this head and this default branch tip already (${last.reason}): it tries again once either moves`);
    }
    if (conflicting) return { action: "merge", why: "conflicting", reason: "it conflicts with the default branch" };
    return { action: "merge", why: "behind", reason: Number.isInteger(pr.behindBy) ? `${pr.behindBy} commit${pr.behindBy === 1 ? "" : "s"} behind the default branch` : "behind the default branch" };
  }
  return checksChoice(pr, notes, now) ?? none("up-to-date", "it contains the default branch, doesn't conflict, and no check failed");
}

// Red and flaky checks on an up-to-date PR: a failed check is re-run once per head, a check still
// red after that gets a fix round, at most FIX_ROUNDS_PER_DAY per PR per UTC day. null: no check failed.
function checksChoice(pr, notes, now) {
  const none = (why, reason) => ({ action: "none", why, reason });
  const checks = prChecks(pr);
  if (checks.some((c) => c.status !== "completed")) return none("checks-running", "its checks are still running: the next pass looks again");
  const failed = checks.filter((c) => FAILED.has(c.conclusion));
  if (!failed.length) return null;
  const actions = failed.filter((c) => c.run !== null && c.app === "github-actions");
  const names = (cs) => cs.map((c) => `\`${checkName(c.name).replace(/`/g, "'")}\``).join(", ");
  if (!actions.length) return none("not-actions", `${names(failed)} failed and isn't a GitHub Actions job: the shift can't re-run or read it`);
  const atHead = notes.filter((n) => n.head === pr.sha);
  const rerunOf = (c) => atHead.filter((n) => n.green === "rerun" && (n.checks ?? []).includes(checkName(c.name))).at(-1);
  const out = (c) => ({ name: c.name, id: c.id, run: c.run });
  const fresh = actions.filter((c) => !rerunOf(c));
  if (fresh.length) {
    return { action: "rerun", why: "failed", reason: `${names(fresh)} failed: re-run once, in case it is flaky`, checks: fresh.map(out), runs: [...new Set(fresh.map((c) => c.run))] };
  }
  if (actions.some((c) => !(String(c.completed_at ?? "") > rerunOf(c).at))) return none("rerun-pending", "the shift re-ran its failed checks and they haven't reported since: the next pass looks again");
  const red = actions.filter((c) => c.conclusion === "failure");
  if (!red.length) return none("not-code", `${names(actions)} ended ${[...new Set(actions.map((c) => c.conclusion))].join(", ")} again after a re-run: not a code failure, so the owner's to look at`);
  const stop = atHead.filter((n) => n.green === "fix" && n.status === "stopped").at(-1);
  if (stop) return none("fix-stopped", `a fix round stopped at this head already (${stop.reason}): the shift tries again once the branch moves`);
  if (fixRoundsToday(pr.shift, now) >= FIX_ROUNDS_PER_DAY) return none("fix-cap", `the shift ran ${FIX_ROUNDS_PER_DAY} fix rounds on this PR today (UTC): it tries again tomorrow`);
  return { action: "fix", why: "red", reason: `${names(red)} failed again after a re-run: a fix round`, checks: red.map(out) };
}

const short = (sha) => String(sha).slice(0, 7);

// The comment posted after a shift push and its confirming review (merge, fix), or after the pass
// re-ran failed checks (rerun): the marker, then one line. fields: greenMarker's, with, for a merge,
// status pushed, `pushed` set and defaultBranch (its name); for a fix, status pushed, `pushed` set
// and summary (what the fix changed, one line); for a rerun, status requested.
export function greenComment(fields) {
  const f = isObject(fields) ? fields : {};
  const { defaultBranch, summary, ...marker } = f;
  const tick = (c) => `\`${checkName(c).replace(/`/g, "'")}\``;
  const list = (cs) => `${cs.length === 1 ? "check" : "checks"} ${cs.map(tick).join(", ")}`;
  if (f.green === "rerun") {
    const text = greenMarker(marker);
    const they = f.checks.length === 1 ? "it fails" : "they fail";
    return `${text}\nshift: re-ran the failed ${list(f.checks)} on ${short(f.head)} once. If ${they} again, a fix round follows (at most ${FIX_ROUNDS_PER_DAY} per PR per day).\n`;
  }
  if (f.status !== "pushed" || !f.pushed) throw new Error("a push comment has status pushed and the SHA pushed");
  const review = f.review ? `: ${oneLine(f.review)}` : " ran";
  if (f.green === "fix") {
    if (typeof summary !== "string" || !summary.trim()) throw new Error("summary: what the fix changed, in one line");
    const text = greenMarker(marker);
    const what = oneLine(summary).replace(/`/g, "'").replace(/\.$/, "");
    return `${text}\nshift: the ${list(f.checks)} failed on ${short(f.head)} and again after a re-run. Fixed in ${short(f.pushed)}: ${what}. Confirming review on ${short(f.pushed)}${review}.\n`;
  }
  if (typeof defaultBranch !== "string" || !BRANCH.test(defaultBranch)) throw new Error(`defaultBranch: not a shell-safe branch name: ${JSON.stringify(defaultBranch)}`);
  const how = { behind: ", which was behind it", conflicting: ", which conflicted with it (the resolution is in the comment above)" }[f.why] ?? "";
  return `${greenMarker(marker)}\nshift: merged \`${defaultBranch}\` into this PR${how}, and pushed ${short(f.pushed)}. Confirming review on ${short(f.pushed)}${review}.\n`;
}

// The PR body's shift section, spliced just below the review section (update-pr-body.py
// --markers ship:shift): one line per shift push, oldest first, from the shift's own comments.
// The review section itself is pr-review's: its next render would drop a line added inside it.
// → the section's text, or null when the shift never pushed.
export function greenSection(comments) {
  const pushes = greenNotes(comments).filter((n) => n.status === "pushed" && n.pushed);
  if (!pushes.length) return null;
  const when = (at) => (/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(at) ? `${at.slice(0, 10)} ${at.slice(11, 16)} UTC` : "at an unknown time");
  const checks = (n) => (n.checks ?? []).map((c) => `\`${String(c).replace(/`/g, "'")}\``).join(", ");
  const what = (n) => (n.green === "fix" ? `fixed the failing check${(n.checks ?? []).length === 1 ? "" : "s"} ${checks(n)}` : "merged the default branch in");
  return [
    "<!-- ship:shift:start -->",
    "**Kept up to date by the shift.** The review above is the confirming review of its latest push.",
    ...pushes.map((n) => `- ${when(n.at)}: ${what(n)}${n.why ? ` (${n.why})` : ""}, pushed ${short(n.pushed)}; confirming review: ${n.review || "ran"}.`),
    "<!-- ship:shift:end -->",
    "",
  ].join("\n");
}

// The job's worktree: beside the Mac runner's build worktrees and the prepared copies.
export const greenPath = (repo, pr, env = process.env) => join(shipDirs(repo, env).worktrees, `green-pr-${Number(pr)}`);

// One pass's green plan. input: pass.json, each repo with `defaultBranch`, `defaultSha` and `green` (its open PRs
// as greenChoice reads them); jobs: the job records ({repo, pr, head, pid, path}); alive(pid);
// limitReset: a usage limit's reset still ahead, or null; now: input.now, else the time. One job per
// repo at a time, lowest PR first: a job is a headless claude session, and two on one repo would race
// on its clone. A re-run is no job: the pass asks GitHub for it, so it holds no slot and needs no
// usage, but a paused repo waits.
// → {start: [{repo, pr, branch, head, why, path, checks (a fix's)}], rerun: [{repo, pr, head, runs, checks}],
//    running: [<job>], waiting: [{repo, pr, why: busy|usage-limit|paused}], none: [{repo, pr, why, reason}]}
export function greenPlan(input, { jobs = [], alive = pidAlive, limitReset: reset = null, env = process.env } = {}) {
  const out = { start: [], rerun: [], running: [], waiting: [], none: [] };
  const now = typeof input?.now === "string" && !Number.isNaN(Date.parse(input.now)) ? input.now : new Date().toISOString();
  for (const r of (input?.repos ?? []).filter((x) => isRepo(x?.repo))) {
    const live = jobs.filter((j) => isRepo(j?.repo) && sameRepo(j.repo, r.repo) && alive(j.pid));
    out.running.push(...live);
    let busy = live.length > 0;
    const paused = shiftPaused(r.shipping);
    for (const pr of [...(r.green ?? [])].filter(isObject).sort((a, b) => a.number - b.number)) {
      const n = Number(pr.number);
      const c = greenChoice(r.repo, pr, { defaultBranch: r.defaultBranch ?? null, defaultSha: r.defaultSha ?? null, now });
      if (c.action === "none") { out.none.push({ repo: r.repo, pr: n, why: c.why, reason: c.reason }); continue; }
      if (c.action === "rerun") {
        if (paused) out.waiting.push({ repo: r.repo, pr: n, why: "paused" });
        else out.rerun.push({ repo: r.repo, pr: n, head: pr.sha, runs: c.runs, checks: c.checks.map((x) => checkName(x.name)) });
        continue;
      }
      const why = reset ? "usage-limit" : paused ? "paused" : busy ? "busy" : null;
      if (why) { out.waiting.push({ repo: r.repo, pr: n, why }); continue; }
      busy = true;
      out.start.push({ repo: r.repo, pr: n, branch: pr.head, head: pr.sha, why: c.why, path: greenPath(r.repo, n, env), ...(c.action === "fix" ? { checks: c.checks.map((x) => checkName(x.name)) } : {}) });
    }
  }
  return out;
}

// What the job may run without asking: a merge and its resolution need git and the project's local
// checks (any command), and the confirming review needs Agent for its lenses and Write for its
// scratch files. No web: the job's code lands without review (untrusted-input.md).
export const GREEN_TOOLS = Object.freeze(["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Agent"]);

// claude's arguments for one job: `/ship:shift green <owner/repo>#<pr>`, headless. Never --bare.
export function greenArgv(repo, pr) {
  checkRepo(repo);
  if (!PR_NUMBER.test(String(pr))) throw new Error(`pr must be a PR number: ${JSON.stringify(pr)}`);
  return ["-p", `/ship:shift green ${repo}#${Number(pr)}`, "--permission-mode", "dontAsk", "--allowedTools", GREEN_TOOLS.join(",")];
}

// The job records: ~/.ship/shift/green/<owner>-<repo>-<pr>.json, one per PR, and the job's output
// beside it (.log).
const greenDir = (env) => join(shiftDirs(env).dir, "green");
const greenFile = (repo, pr, env) => join(greenDir(env), `${checkRepo(repo).replace("/", "-")}-${Number(pr)}`);

export function readGreenJobs(env = process.env) {
  const dir = greenDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((n) => {
    try {
      const j = JSON.parse(readFileSync(join(dir, n), "utf8"));
      return isObject(j) && isRepo(j.repo) && Number.isInteger(j.pr) ? [j] : [];
    } catch { return []; }
  }).sort((a, b) => a.repo.localeCompare(b.repo) || a.pr - b.pr);
}

// Starts one job: fetches the PR's branch into ship's clone, puts it in the job's worktree, checks
// it is still at `head` (the head the pass read), then starts `claude <greenArgv>` there, detached,
// with the Mac runner's variables (the shift's token included: the job pushes and comments).
// → {started: true, pid, path, log} or {started: false, why: "moved", sha}. $SHIP_CLAUDE stands in
// for claude, $SHIP_COPY_REMOTE for the repo's URL (tests).
export function startGreen({ repo, pr, branch, head }, env = process.env) {
  checkRepo(repo);
  if (!PR_NUMBER.test(String(pr))) throw new Error(`pr must be a PR number: ${JSON.stringify(pr)}`);
  if (typeof branch !== "string" || !BRANCH.test(branch)) throw new Error(`not a shell-safe branch name: ${JSON.stringify(branch)}`);
  if (!SHA40.test(String(head))) throw new Error(`head must be a full commit SHA: ${JSON.stringify(head)}`);
  const path = greenPath(repo, pr, env);
  const { clone } = shipDirs(repo, env);
  if (!existsSync(join(clone, ".git"))) {
    mkdirSync(dirname(clone), { recursive: true, mode: PRIVATE_DIR });
    git(["clone", "--quiet", "--", env.SHIP_COPY_REMOTE || `https://github.com/${repo}.git`, clone]);
  }
  git(["fetch", "--quiet", "origin", `refs/heads/${branch}`], clone);
  const sha = git(["rev-parse", "FETCH_HEAD"], clone).trim();
  if (sha !== head) return { started: false, why: "moved", sha };
  if (existsSync(join(path, ".git"))) {
    try { git(["merge", "--abort"], path); } catch { /* no merge in progress */ }
    git(["checkout", "--quiet", "--detach", "--force", sha], path);
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR });
    git(["worktree", "prune"], clone);
    git(["worktree", "add", "--quiet", "--detach", path, sha], clone);
  }
  privateDirs(shiftDirs(env));
  mkdirSync(greenDir(env), { recursive: true, mode: PRIVATE_DIR });
  chmodSync(greenDir(env), PRIVATE_DIR);
  const file = greenFile(repo, pr, env);
  const log = `${file}.log`;
  const fd = openSync(log, "a", PRIVATE_FILE);
  const child = spawn(env.SHIP_CLAUDE || "claude", greenArgv(repo, pr), { cwd: path, detached: true, stdio: ["ignore", fd, fd], env: builderEnv(env) });
  child.on("error", () => { /* recorded with no pid: the next pass reads it as ended */ });
  child.unref();
  closeSync(fd);
  const record = { repo, pr: Number(pr), branch, head, path, pid: child.pid ?? null, started_at: new Date().toISOString(), log };
  const tmp = `${file}.json.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, `${file}.json`);
  return { started: true, pid: record.pid, path, log };
}

// --- the pass's command line

// The plugin's root, three folders up from this script: install renders the pass's tools from it.
export const PLUGIN_ROOT = resolve(HERE, "..", "..", "..");
// The scripts a pass runs, under the plugin's root.
const PASS_SCRIPTS = Object.freeze(["skills/shift/scripts/shift.mjs", "skills/day-shift/scripts/mac-runner.mjs", "skills/day-shift/scripts/day-shift.mjs"]);
// A path an --allowedTools rule can hold, matched as a prefix of the command the pass writes:
// absolute, with no space, comma, parenthesis or quote.
const RULE_PATH = /^\/[^\s,()'"`\\]*$/;

// What a pass may run without asking: dontAsk denies everything else. node runs only the plugin's
// three scripts the pass uses (shift.mjs, mac-runner.mjs, day-shift.mjs), by their absolute paths
// at `root`, so a plugin update (a new install path) needs `/ship:shift install` again; gh api;
// Read; and file edits only in the shift's tmp folder. `claude --cloud` is spawned by
// `shift.mjs start-cloud` with a fixed argument list, so the pass itself is never allowed claude,
// and it never reads the Keychain: the wrapper does, before claude starts.
export function passTools({ root = PLUGIN_ROOT, tmp = shiftDirs().tmp } = {}) {
  for (const [what, path] of [["plugin root", root], ["tmp folder", tmp]]) {
    if (typeof path !== "string" || !RULE_PATH.test(path)) {
      throw new Error(`the ${what} must be an absolute path with no space, comma, parenthesis or quote for the pass's tool rules: ${JSON.stringify(path)}`);
    }
  }
  return [
    ...PASS_SCRIPTS.map((script) => `Bash(node ${join(root, script)}:*)`),
    "Bash(gh api:*)", "Read", `Edit(/${join(tmp, "**")})`,
  ];
}

// claude's arguments for one headless pass. Never --bare: it skips hooks and the Keychain login.
export function passArgv(extra = [], tools = passTools()) {
  if (extra.some((a) => /^--bare(=|$)/.test(a))) throw new Error("a pass never runs with --bare");
  return ["-p", "/ship:shift", "--permission-mode", "dontAsk", "--allowedTools", tools.join(","), ...extra];
}

// --- the launchd job

export const PLIST_TEMPLATE = join(HERE, "..", "templates", "launchd.plist");
export const LABEL = "ship.shift";
export const INTERVAL = 600;

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

// The job's plist from the template's text: launchd runs programArgs every `interval` seconds
// (and once when loaded), from workingDirectory, with only `env`, both outputs to `log`.
export function renderPlist({ label = LABEL, programArgs, workingDirectory, log, env = {}, interval = INTERVAL }, template = readFileSync(PLIST_TEMPLATE, "utf8")) {
  if (typeof label !== "string" || !/^[A-Za-z0-9.-]+$/.test(label)) throw new Error(`not a launchd label: ${JSON.stringify(label)}`);
  if (!Array.isArray(programArgs) || !programArgs.length) throw new Error("programArgs: the command to run");
  for (const [what, path] of [["programArgs[0]", programArgs[0]], ["workingDirectory", workingDirectory], ["log", log]]) {
    if (typeof path !== "string" || !path.startsWith("/")) throw new Error(`${what} must be an absolute path: ${JSON.stringify(path)}`);
  }
  if (!Number.isInteger(interval) || interval < 60) throw new Error(`interval must be whole seconds ≥ 60: ${interval}`);
  const values = {
    __LABEL__: xml(label),
    __PROGRAM_ARGS__: programArgs.map((a) => `    <string>${xml(a)}</string>`).join("\n"),
    __WORKING_DIRECTORY__: xml(workingDirectory),
    __INTERVAL__: String(interval),
    __LOG__: xml(log),
    __ENV__: Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join("\n"),
  };
  return template.replace(/__[A-Z_]+__/g, (m) => {
    if (!(m in values)) throw new Error(`launchd.plist: unknown placeholder ${m}`);
    return values[m];
  });
}

// --- the wrapper the job runs

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// The script launchd runs: the token goes from the Keychain into GH_TOKEN and nowhere else,
// then claude runs one pass from the shift's directory. No token: it says so and starts nothing.
export function renderWrapper({ claude, dir, tools = passTools() }) {
  for (const [what, path] of [["claude", claude], ["dir", dir]]) {
    if (typeof path !== "string" || !path.startsWith("/")) throw new Error(`${what} must be an absolute path: ${JSON.stringify(path)}`);
  }
  return [
    "#!/bin/sh",
    "# Written by /ship:shift install: launchd runs this about every 10 minutes. Holds no secret.",
    'GH_TOKEN="$(/usr/bin/security find-generic-password -s ship-shift -a github -w)" || {',
    '  echo "shift: no shift token in the Keychain (service ship-shift, account github): run /ship:shift install" >&2',
    "  exit 1",
    "}",
    "export GH_TOKEN",
    `cd ${shq(dir)} || exit 1`,
    `exec ${[claude, ...passArgv([], tools)].map(shq).join(" ")}`,
    "",
  ].join("\n");
}

// --- files, under ~/.ship/shift ($SHIP_HOME overrides ~/.ship, as the Mac runner's shipDirs)

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const PRIVATE_EXECUTABLE = 0o700;

export function shiftDirs(env = process.env) {
  const home = env.SHIP_HOME || join(homedir(), ".ship");
  const dir = join(home, "shift");
  return {
    home, dir, config: join(dir, "config.json"), log: join(dir, "shift.log"), lock: join(dir, "pass.lock"),
    wrapper: join(dir, "pass.sh"), launchdLog: join(dir, "launchd.log"), tmp: join(dir, "tmp"),
    plist: join(env.HOME || homedir(), "Library", "LaunchAgents", `${LABEL}.plist`),
  };
}

// ~/.ship, ~/.ship/shift and its tmp folder (a pass's working files), created readable by the owner alone.
function privateDirs(dirs) {
  for (const d of [dirs.home, dirs.dir, dirs.tmp]) {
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

// --- the pass lock: pass.lock holds the running pass's pid, created whole (hard link) or not at all

// A lock this fresh with no readable pid may be a pass (of an older version) still writing it: held.
export const FRESH_LOCK_MS = 5000;

function lockHolder(dirs) {
  try {
    const pid = JSON.parse(readFileSync(dirs.lock, "utf8")).pid;
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

const checkPid = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a pid: ${pid}`);
  return pid;
};

// The same lock file: its inode and its write time (a rename or link changes its ctime, not these).
const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev && a.mtimeMs === b.mtimeMs;

// Moves a stale lock aside, atomically (rename), only if pass.lock is still the file `seen` (its
// stat when judged stale). Two passes taking it over at once: one rename finds nothing; and one
// that would move a lock another pass made since puts it back. → whether the stale lock is gone.
export function takeOverLock(dirs, seen) {
  const aside = `${dirs.lock}.${process.pid}.stale`;
  try { renameSync(dirs.lock, aside); } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
  if (sameFile(statSync(aside), seen)) {
    unlinkSync(aside);
    return true;
  }
  try { linkSync(aside, dirs.lock); } catch (e) { if (e.code !== "EEXIST") throw e; }
  unlinkSync(aside);
  return false;
}

// Takes the lock for the pass `pid`. The lock is written to a private file first, then linked to
// pass.lock, which fails if one is there: a lock is never seen empty. Held by a live pass, or
// fresh (FRESH_LOCK_MS) with no readable pid: {acquired: false, pid: its pid or null}, and this
// pass exits at once. Held by a dead pass, or old and unreadable: taken over (takeOverLock).
export function acquireLock(dirs, pid) {
  checkPid(pid);
  privateDirs(dirs);
  const mine = `${dirs.lock}.${pid}.new`;
  writeFileSync(mine, JSON.stringify({ pid, started_at: new Date().toISOString() }) + "\n", { mode: PRIVATE_FILE });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(mine, dirs.lock);
        return { acquired: true, pid };
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      let seen;
      try { seen = statSync(dirs.lock); } catch (e) {
        if (e.code === "ENOENT") continue;
        throw e;
      }
      const holder = lockHolder(dirs);
      if (pidAlive(holder)) return { acquired: false, pid: holder };
      if (holder === null && Date.now() - seen.mtimeMs < FRESH_LOCK_MS) return { acquired: false, pid: null };
      takeOverLock(dirs, seen);
    }
    return { acquired: false, pid: lockHolder(dirs) };
  } finally {
    try { unlinkSync(mine); } catch { /* already gone */ }
  }
}

// Releases the lock if the pass `pid` holds it. Prints who held it (null: nobody).
export function releaseLock(dirs, pid) {
  checkPid(pid);
  const holder = lockHolder(dirs);
  if (holder !== pid) return { released: false, pid: holder };
  unlinkSync(dirs.lock);
  return { released: true, pid };
}

// The job for these dirs: /bin/sh runs the wrapper, with the installing session's PATH (so
// launchd finds claude's helpers, gh and node) and HOME.
export function jobFor(dirs, env = process.env) {
  return {
    label: LABEL, programArgs: ["/bin/sh", dirs.wrapper], workingDirectory: dirs.dir, log: dirs.launchdLog,
    env: { PATH: env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: env.HOME || homedir() },
  };
}

// Writes the wrapper (0700, in the shift's directory) and the job's plist (in LaunchAgents).
// Loading the job is the skill's step (launchctl), not this script's.
export function installFiles(claude, env = process.env) {
  if (typeof claude !== "string" || !claude.startsWith("/") || !existsSync(claude)) {
    throw new Error(`install-files takes --claude <absolute path to claude>: ${JSON.stringify(claude ?? null)}`);
  }
  const dirs = privateDirs(shiftDirs(env));
  const wrapperTmp = `${dirs.wrapper}.${process.pid}.tmp`;
  writeFileSync(wrapperTmp, renderWrapper({ claude, dir: dirs.dir, tools: passTools({ tmp: dirs.tmp }) }), { mode: PRIVATE_EXECUTABLE });
  renameSync(wrapperTmp, dirs.wrapper);
  mkdirSync(dirname(dirs.plist), { recursive: true });
  const plistTmp = `${dirs.plist}.${process.pid}.tmp`;
  writeFileSync(plistTmp, renderPlist(jobFor(dirs, env)), { mode: 0o644 });
  renameSync(plistTmp, dirs.plist);
  return paths(dirs);
}

const paths = (dirs) => ({ label: LABEL, dir: dirs.dir, plist: dirs.plist, wrapper: dirs.wrapper, launchdLog: dirs.launchdLog });

const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

function flag(rest, name) {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
}

function pidFlag(cmd, rest) {
  const v = flag(rest, "--pid");
  if (!v || !/^\d+$/.test(v)) throw new Error(`${cmd} takes --pid <the pass's pid>`);
  return Number(v);
}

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
    case "lock": {
      const dirs = shiftDirs();
      const got = acquireLock(dirs, pidFlag(cmd, rest));
      return print(got.acquired ? { ...got, tmp: dirs.tmp } : got);
    }
    case "unlock":
      return print(releaseLock(shiftDirs(), pidFlag(cmd, rest)));
    case "install-files":
      return print(installFiles(flag(rest, "--claude")));
    case "paths":
      return print(paths(shiftDirs()));
    case "queue": {
      const now = flag(rest, "--now") ? new Date(flag(rest, "--now")) : new Date();
      if (Number.isNaN(now.getTime())) throw new Error("--now takes an ISO time");
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      const records = Object.fromEntries((input?.repos ?? []).filter((r) => isRepo(r?.repo)).map((r) => [r.repo, readRecords(r.repo)]));
      return print(passPlan(input, { config: readConfig(), lines: readLog(shiftDirs()), now, records }));
    }
    case "log":
      return print(appendLog(shiftDirs(), JSON.parse(readFileSync(0, "utf8") || "null")));
    case "manual-testing":
      return print(manualTesting(readFileSync(0, "utf8")));
    case "copies": {
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      return print(applyCopies(input, { planOnly: rest.includes("--plan-only") }));
    }
    case "prepare-copy": {
      const pr = flag(rest, "--pr");
      if (!PR_NUMBER.test(pr ?? "")) throw new Error("prepare-copy takes --repo <owner/repo> --pr <n>");
      return prepareCopy(checkRepo(flag(rest, "--repo")), Number(pr));
    }
    case "try": {
      const { repo, pr } = parseTryTarget(rest[0]);
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      const copy = readCopies().find((c) => sameRepo(c.repo, repo) && c.pr === pr) ?? null;
      return print(tryAnswer({ repo, pr, gathered: input.pr ?? null, copy, shipping: input.shipping ?? "", managed: isManaged(readConfig(), repo) }));
    }
    case "comment":
      return process.stdout.write(dispatchedComment(JSON.parse(readFileSync(0, "utf8"))));
    case "green-choice": {
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      const now = typeof input.now === "string" && !Number.isNaN(Date.parse(input.now)) ? input.now : undefined;
      return print(greenChoice(checkRepo(input.repo), input.pr ?? null, { defaultBranch: input.defaultBranch ?? null, defaultSha: input.defaultSha ?? null, now }));
    }
    case "green-plan": {
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      const reset = limitReset(readLog(shiftDirs()), new Date());
      const plan = greenPlan(input, { jobs: readGreenJobs(), limitReset: reset });
      return print({ limitReset: reset, ...plan });
    }
    case "green-start": {
      const pr = flag(rest, "--pr");
      if (!PR_NUMBER.test(pr ?? "")) throw new Error("green-start takes --repo <owner/repo> --pr <n> --branch <head branch> --head <sha>");
      return print(startGreen({ repo: checkRepo(flag(rest, "--repo")), pr: Number(pr), branch: flag(rest, "--branch"), head: flag(rest, "--head") }));
    }
    case "green-marker":
      return process.stdout.write(greenMarker(JSON.parse(readFileSync(0, "utf8") || "null")) + "\n");
    case "green-comment":
      return process.stdout.write(greenComment(JSON.parse(readFileSync(0, "utf8") || "null")));
    case "green-section": {
      const section = greenSection(JSON.parse(readFileSync(0, "utf8") || "[]"));
      return process.stdout.write(section ?? "");
    }
    case "start-cloud": {
      const spec = flag(rest, "--spec");
      const bug = flag(rest, "--bug");
      if (!spec === !bug || !/^\d+$/.test(spec ?? bug)) throw new Error("start-cloud takes --repo <owner/repo> and --spec <n> or --bug <n>");
      return print(startCloud(checkRepo(flag(rest, "--repo")), { kind: spec ? "spec" : "bug", number: Number(spec ?? bug) }));
    }
    default:
      throw new Error("usage: shift.mjs config|add <owner/repo>|remove <owner/repo>|list [--status <file>]|managed <owner/repo>|lock --pid <pid>|unlock --pid <pid>|install-files --claude <path>|paths|queue [--now <iso>]|log|comment|manual-testing|copies [--plan-only]|try <owner/repo>#<pr>|start-cloud --repo <owner/repo> --spec <n>|--bug <n>|green-choice|green-plan|green-start --repo <owner/repo> --pr <n> --branch <branch> --head <sha>|green-marker|green-comment|green-section");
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
