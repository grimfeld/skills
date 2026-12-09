#!/usr/bin/env node
// The deterministic rules behind /ship:shift. The skill makes dispatch's GitHub calls and keeps
// the dialogue; this script reads and writes the shift's own files and makes no GitHub API call,
// except through copies.mjs (copies, prepare-copy, try), which reads PRs and specs itself with
// `gh api` and fetches PR branches into the copies' own clone with git; answers.mjs (answers), which
// reads and edits the bodies of specs the owner answered on the Ship dashboard, reads their comments
// and comments on them; and snapshot.mjs (snapshot), which reads the bodies of PRs stuck on a
// decision. Each calls `gh api` itself, so no spec or PR text reaches the pass.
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
//   dashboard --url <claude.ai artifact link> | --none
//     Stores the Ship dashboard's link in the config (`dashboard`; a pass finds it by title when
//     the config has none), or clears it. Prints {dashboard}.
//
//   routines <owner/repo> [--add <trig_id> | --remove <trig_id>]
//     The repo's builder routines recorded in the config (`routines`), after adding or dropping
//     one. Prints {repo, routines}. A pass checks and runs only these, never listing every routine.
//
//   snapshot < pass.json
//     The dashboard's `shift/snapshot` document, as JSON: see snapshot.mjs, which holds its rules.
//
//   answers --dir <dir> [--taken <k>] < pass.json
//     Copies the owner's answers from the dashboard into their specs' Owner decisions: see
//     answers.mjs, which reads and edits the spec bodies and comments itself with `gh api`.
//
//   remove <owner/repo>
//     Drops the repo from the config, in any letter case. Prints {removed, repo, repos}.
//
//   list [--status <file>]
//     One line per managed repo, as text, by listLines below; "No repos yet: …" with none.
//     <file> is what the skill gathered per repo: {"<owner/repo>": {"reachable": true|false,
//     "shipping": "<shipping.md text>"|null}}. A repo your gh login can't reach, or whose
//     shipping.md says `Shift: paused`, is flagged on its line. Without --status, no flags.
//
//   lock --pid <pid> / unlock --pid <pid>
//     The pass lock, ~/.ship/shift/pass.lock: a file holding the running pass's pid (the skill
//     passes its claude process's pid), created whole by a hard link that fails if one is there.
//     lock prints {acquired, pid}: acquired false, with the holder's pid, while a live pass holds
//     it (or a lock under 5 seconds old has no pid yet: pid null), and the pass exits at once; a
//     lock whose pid is dead is taken over atomically (rename). Acquired, it also prints `tmp`,
//     ~/.ship/shift/tmp (0700), emptied for each pass: the only folder a pass may write files in, and records the pass's start in ~/.ship/shift/last-pass.json ({at, pid}). unlock removes it only for the pid that holds
//     it, and prints {released, pid}. Both exit 0; read the JSON.
//
//   shipping <owner/repo>
//     The repo's docs/agents/shipping.md on its default branch, as text (config.mjs's readShipping:
//     GraphQL, not the contents endpoint). Exits 1 when it has none or GitHub fails.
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
//   land-prompt --repo <owner/repo>
//     The prompt of a cloud session that runs /ship:land with no arguments for the repo
//     (templates/land-prompt.md), printed raw.
//
//   landable --repo <owner/repo>
//     The approved PRs a land session would take, and those waiting on their last stop: see land.mjs.
//
//   cloud-prompt --repo <owner/repo> --spec <n> [--resume] | --bug <n>
//     The prompt one cloud build starts with (the session check, then night-shift's builder
//     prompt for that one issue, host cloud), as text. The pass puts it into a builder routine
//     and runs it (SKILL.md, Dispatch): `claude --cloud` needs an interactive terminal, so no
//     script can start a cloud session.
//
//   comment < {"host": "cloud"|"mac", "reason", "session"|"record": {id, log}}
//     The dispatched comment to post (Markdown): <!-- night-shift {"status":"dispatched",
//     "shift":"shift","host":…,"reason":…,"session"|"record":…} --> and a line.
//
//   copies, prepare-copy, try
//     Prepared copies of flagged PRs (spec #318): see copies.mjs, which holds their rules; this
//     script only dispatches their command lines.
//
//   classify < pass.json / status --status <file>
//     Supervision (spec #316): every build in flight or just reported, classified, and the text of
//     /ship:shift status. See supervise.mjs, which holds their rules; this script only dispatches
//     their command lines. `lock` records when each pass started (last-pass.json) for status.
//
//   token / notify < pass.json
//     Telling the owner (spec #316): the owner's gh login's check and the notifications for a failing login
//     and a crucial decision waiting. See notify.mjs. While the last check failed, queue,
//     recover and copies start nothing (their dispatch, relaunch, prepare and
//     refresh are empty, and `token` names the failure).
//
//   log < {"event": "<name>", …}
//     Appends the event to ~/.ship/shift/shift.log (0600), with its time, and prints it. Events
//     the shift reads: dispatched {repo, number, host, session|record: {id, log}}, uncertain
//     {repo, number} and usage-limit {message} (its reset read from the
//     message: see resetFrom).
//
// The shift's directory, ~/.ship/shift/, is created 0700 and its files 0600, outside every
// repo. Errors print `shift: <message>` on stderr and exit 1.
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chooseHost, parseBuildEnvironment, shiftInFlight, trustedStatuses } from "../../day-shift/scripts/day-shift.mjs";
import { BUILDER_ALLOWED_TOOLS, fillBuilderPrompt, normalizeBuilds, pidAlive, readRecords } from "../../day-shift/scripts/mac-runner.mjs";
import { randomUUID } from "node:crypto";
import { DEFAULT_CONFIG, INTERVAL, PRIVATE_FILE, addRepo, checkRepo, editRoutines, isDashboardUrl, readShipping, routinesFor, isManaged, isObject, isRepo, labelNames, parseConfig, privateDirs, readConfig, removeRepo, sameRepo, shiftDirs, shiftPaused, writeConfig } from "./config.mjs";
import { STARTS, readNotified, refuseWhileFailing } from "./notify.mjs";
import { RESET_GUESS_MS, appendLog, isUsageLimit, lastDispatchedRepo, limitReset, logEvent, loggedStarts, readLog, resetFrom } from "./log.mjs";

// The config and repo helpers live in config.mjs, which copies.mjs shares; they are part of this
// script's interface too.
export { DEFAULT_CONFIG, INTERVAL, addRepo, checkRepo, isManaged, isRepo, parseConfig, readConfig, removeRepo, sameRepo, shiftDirs, shiftPaused, writeConfig };
// shift.log's helpers live in log.mjs, which supervise.mjs and recover.mjs share.
export { RESET_GUESS_MS, appendLog, isUsageLimit, lastDispatchedRepo, limitReset, logEvent, loggedStarts, readLog, resetFrom };

const HERE = dirname(fileURLToPath(import.meta.url));

// The list's text: one line per repo, flagged from what the skill gathered for it
// ({reachable, shipping}, keyed by owner/repo in any letter case).
export function listLines(config, status = {}) {
  if (!config.repos.length) return "No repos yet: run `/ship:shift add <owner/repo>`\n";
  const of = (repo) => Object.entries(status ?? {}).find(([k]) => sameRepo(k, repo))?.[1];
  return config.repos.map((repo) => {
    const s = of(repo);
    if (s?.reachable === false) return `${repo}: your gh login can't reach it`;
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

// --- dispatch: starting a cloud build

const BUILDER_TEMPLATE = join(HERE, "..", "..", "night-shift", "templates", "builder-prompt.md");
const SESSION_CHECK_TEMPLATE = join(HERE, "..", "templates", "session-check.md");
const LAND_TEMPLATE = join(HERE, "..", "templates", "land-prompt.md");

// The prompt of a cloud session that runs /ship:land for the repo (SKILL.md, "Land").
export const landPrompt = (repo, template = readFileSync(LAND_TEMPLATE, "utf8")) => template.replaceAll("{{REPO}}", checkRepo(repo));

const buildOf = ({ kind, number, resume = false }) => normalizeBuilds([kind === "bug" ? { bugs: [number] } : { specs: [number], resume: Boolean(resume) }])[0];

// What a cloud build is started with: the session check (templates/session-check.md: the
// session itself checks it has the ship plugin and no connectors, and stops stuck if not), then
// night-shift's builder prompt for the one spec or bug, filled as the Mac runner fills it, host cloud;
// with resume (a spec only: a recovery, recover.mjs), `build-spec #<n> unattended resume`.
// The model cloud builds run on, unless shipping.md names another (a `Model:` line).
export const BUILDER_MODEL = "claude-opus-5-5";

// The body of the RemoteTrigger `update` that starts a build (or a land session) on a builder routine,
// built whole from the repo and its shipping.md, so a pass never reads a routine (its answer carries the
// routine's whole prompt) and never reuses a body an earlier pass saved. It is the configuration
// night-shift's step 4.2 creates a routine with: the shipping.md "Cloud environment", the builders'
// allowed tools, the model, the repo as its one source, no connectors; and one user message, the prompt.
// → the body; throws when shipping.md has no Cloud environment.
export function cloudUpdate({ repo, prompt, shipping, uuid = randomUUID() }) {
  checkRepo(repo);
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("cloud-update needs a prompt");
  const env = String(shipping ?? "").match(/\*\*Cloud environment:\*\*\s*`(env_[A-Za-z0-9]+)`/);
  if (!env) throw new Error(`${repo} has no Cloud environment in shipping.md: run /ship:setup-ship there`);
  const model = String(shipping).match(/\*\*Model:\*\*\s*`(claude-[a-z0-9.-]+)`/)?.[1] ?? BUILDER_MODEL;
  return {
    clear_mcp_connections: true,
    job_config: {
      ccr: {
        environment_id: env[1],
        session_context: { allowed_tools: [...BUILDER_ALLOWED_TOOLS], model, sources: [{ git_repository: { url: `https://github.com/${repo}` } }] },
        events: [{ data: { message: { content: prompt, role: "user" }, parent_tool_use_id: null, session_id: "", type: "user", uuid } }],
      },
    },
  };
}

export function cloudPrompt({ repo, kind = "spec", number, resume = false }, { builder = readFileSync(BUILDER_TEMPLATE, "utf8"), check = readFileSync(SESSION_CHECK_TEMPLATE, "utf8") } = {}) {
  checkRepo(repo);
  if (resume && kind !== "spec") throw new Error("only a spec resumes");
  const build = buildOf({ kind, number, resume });
  return check.replaceAll("{{ISSUES}}", `#${Number(number)}`) + fillBuilderPrompt(builder, { repo, build, host: "cloud" });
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

// The build slots left after this pass's dispatch, and the usage-limit reset still ahead, for
// recover.mjs and answers.mjs (which never import this script).
function slots({ repos }, lines, now) {
  const records = Object.fromEntries(repos.map((r) => [r.repo, readRecords(r.repo)]));
  const p = passPlan({ repos: repos.map((r) => ({ ...r, issues: r.issues ?? [] })) }, { config: readConfig(), lines, now, records });
  return { free: p.free - p.dispatch.length, limitReset: p.limitReset };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  // A command that starts something refuses while the token fails (notify.mjs's STARTS), as the
  // plans that would name it are held.
  if (STARTS.includes(cmd)) refuseWhileFailing(cmd, readNotified());
  return route(cmd, rest);
}

function route(cmd, rest) {
  switch (cmd) {
    case "config":
      return print({ file: shiftDirs().config, ...readConfig() });
    case "add": {
      const repo = rest[0];
      const { added, config } = addRepo(readConfig(), repo);
      if (added) writeConfig(config);
      return print({ added, repo, repos: config.repos });
    }
    case "dashboard": {
      // The Ship dashboard's link, found by title by a pass (--none: no dashboard found).
      const url = rest.includes("--none") ? null : flag(rest, "--url");
      if (url !== null && !isDashboardUrl(url)) throw new Error("dashboard takes --url <a claude.ai artifact link> or --none");
      writeConfig({ ...readConfig(), dashboard: url });
      return print({ dashboard: url });
    }
    case "routines": {
      // The repo's builder routines, recorded so a pass checks only these (SKILL.md, Dispatch).
      const repo = checkRepo(rest[0]);
      const add = flag(rest, "--add");
      const remove = flag(rest, "--remove");
      if (add !== undefined || remove !== undefined) writeConfig(editRoutines(readConfig(), repo, { add, remove }));
      return print({ repo, routines: routinesFor(readConfig(), repo) });
    }
    case "snapshot":
      return import("./snapshot.mjs").then((snapshot) => snapshot.main({ capFor }));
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
      if (!got.acquired) return print(got);
      // When this pass started: status reads it for the next pass's time.
      writeFileSync(dirs.lastPass, JSON.stringify({ at: new Date().toISOString(), pid: got.pid }) + "\n", { mode: PRIVATE_FILE });
      // A fresh tmp for every pass: no script or file an earlier pass wrote (one naming an older
      // plugin's path, say) is ever run or read again.
      rmSync(dirs.tmp, { recursive: true, force: true });
      mkdirSync(dirs.tmp, { recursive: true, mode: 0o700 });
      return print({ ...got, tmp: dirs.tmp });
    }
    case "unlock":
      return print(releaseLock(shiftDirs(), pidFlag(cmd, rest)));
    case "queue": {
      const now = flag(rest, "--now") ? new Date(flag(rest, "--now")) : new Date();
      if (Number.isNaN(now.getTime())) throw new Error("--now takes an ISO time");
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      const records = Object.fromEntries((input?.repos ?? []).filter((r) => isRepo(r?.repo)).map((r) => [r.repo, readRecords(r.repo)]));
      const plan = passPlan(input, { config: readConfig(), lines: readLog(shiftDirs()), now, records });
      return import("./notify.mjs").then((notify) => print(notify.holdForToken(plan, notify.readNotified())));
    }
    case "log":
      return print(appendLog(shiftDirs(), JSON.parse(readFileSync(0, "utf8") || "null")));
    case "token":
    case "notify":
      return import("./notify.mjs").then((notify) => notify.main([cmd, ...rest]));
    case "copies":
      return import("./notify.mjs").then((notify) => {
        const notified = notify.readNotified();
        if (notify.tokenFailing(notified)) return print(notify.holdForToken({ prepare: [], refresh: [], remove: [], keep: [], waiting: [] }, notified));
        return import("./copies.mjs").then((copies) => copies.main([cmd, ...rest]));
      });
    case "prepare-copy":
    case "try":
      return import("./copies.mjs").then((copies) => copies.main([cmd, ...rest]));
    case "classify":
    case "status":
      return import("./supervise.mjs").then((supervise) => supervise.main([cmd, ...rest]));
    case "recover":
      // recover.mjs never imports this script: the slots left after this pass's dispatch, and the
      // usage-limit reset, are handed over.
      return Promise.all([import("./recover.mjs"), import("./notify.mjs")]).then(([recover, notify]) => recover.main([cmd, ...rest], {
        hold: (plan) => notify.holdForToken(plan, notify.readNotified()),
        slots,
      }));
    case "answers":
      return import("./answers.mjs").then((answers) => answers.main(rest, { slots }));
    case "recovered":
    case "recovery-status":
    case "recovery-section":
    case "guidance":
      return import("./recover.mjs").then((recover) => recover.main([cmd, ...rest]));
    case "comment":
      return process.stdout.write(dispatchedComment(JSON.parse(readFileSync(0, "utf8"))));
    case "land-prompt": {
      const i = rest.indexOf("--repo");
      return process.stdout.write(landPrompt(i < 0 ? undefined : rest[i + 1]));
    }
    case "landable":
      return import("./land.mjs").then((land) => land.main([cmd, ...rest]));
    case "cloud-prompt": {
      // The prompt a cloud build starts with, for the builder routine the pass runs (SKILL.md, Dispatch).
      const spec = flag(rest, "--spec");
      const bug = flag(rest, "--bug");
      if (!spec === !bug || !/^\d+$/.test(spec ?? bug)) throw new Error("cloud-prompt takes --repo <owner/repo> and --spec <n> or --bug <n>, with --resume for a spec's resume");
      return process.stdout.write(cloudPrompt({ repo: checkRepo(flag(rest, "--repo")), kind: spec ? "spec" : "bug", number: Number(spec ?? bug), resume: rest.includes("--resume") }));
    }
    case "cloud-update": {
      // The whole `update` body for a builder routine (cloudUpdate): the pass passes it to RemoteTrigger as is.
      const repo = checkRepo(flag(rest, "--repo"));
      const promptFile = flag(rest, "--prompt");
      const shippingFile = flag(rest, "--shipping");
      if (!promptFile || !shippingFile) throw new Error("cloud-update takes --repo <owner/repo> --prompt <file> --shipping <file>");
      return print(cloudUpdate({ repo, prompt: readFileSync(promptFile, "utf8"), shipping: readFileSync(shippingFile, "utf8") }));
    }
    case "shipping": {
      const text = readShipping(rest[0]);
      if (text === null) throw new Error(`${rest[0]} has no docs/agents/shipping.md on its default branch`);
      return process.stdout.write(text);
    }
    default:
      throw new Error("usage: shift.mjs config|add <owner/repo>|dashboard --url <url>|--none|routines <owner/repo> [--add|--remove <id>]|land-prompt --repo <r>|landable --repo <r>|snapshot|answers --dir <dir> [--taken <k>]|remove <owner/repo>|list [--status <file>]|managed <owner/repo>|shipping <owner/repo>|lock --pid <pid>|unlock --pid <pid>|queue [--now <iso>]|log|comment|cloud-prompt --repo <owner/repo> --spec <n> [--resume]|--bug <n>|cloud-update --repo <r> --prompt <file> --shipping <file>|copies [--plan-only] [--remote <url>]|prepare-copy --repo <owner/repo> --pr <n> [--remote <url>]|try <owner/repo>#<pr>|classify|status --status <file>|token|notify|recover|recovered|recovery-status|recovery-section|guidance");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fail = (e) => {
    process.stderr.write(`shift: ${e.message}\n`);
    process.exit(1);
  };
  try {
    Promise.resolve(main(process.argv.slice(2))).catch(fail);
  } catch (e) {
    fail(e);
  }
}
