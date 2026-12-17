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
//     config file is false.
//
//   queue [--now <iso>] < pass.json
//     One pass's dispatches, by passPlan and queue below. pass.json is what the skill gathered:
//     {"repos": [{"repo", "shipping": "<shipping.md text>"|null,
//     "issues": [open spec:ready and spec:building issues: {number, title, labels, created_at,
//     ready_at, comments: [{body, created_at, author_association}]}]}]}. Reads the config (caps,
//     hours, repo order) and shift.log. Prints {now, cap, limitReset, after, inFlight, free,
//     dispatch: [{repo, number, title, kind: spec|bug}], uncommented: [{repo, number, session}],
//     skipped: [{repo, number, why: paused|uncertain, reason}]}. While a usage-limit stop's reset
//     is ahead (limitReset), dispatch is empty. A build in flight counts against the cap: a trusted
//     dispatch comment no build status has ended (statuses.mjs's shiftInFlight), or a start
//     shift.log has and GitHub doesn't, newer than the issue's latest status: `uncommented` (its
//     dispatched comment is due) or a timed-out start (`uncertain`), held for one pass while the
//     issue is spec:ready and for as long as it is spec:building.
//
//   routine-body --repo <owner/repo> --kind build|land --shipping <file>
//   webhook-body --repo <owner/repo> --kind build|land --routine <id>
//     The RemoteTrigger bodies that set up the repo's GitHub-triggered build and land routines
//     (routines.mjs; SKILL.md, "setup"), as JSON.
//
//   comment < {"reason", "session"}
//     The dispatched comment to post (Markdown): <!-- night-shift {"status":"dispatched",
//     "shift":"shift","host":"cloud","reason":…,"session":…} --> and a line.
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
//     recover and copies start nothing (their dispatch, prepare and refresh are empty, and
//     `token` names the failure).
//
//   log < {"event": "<name>", …}
//     Appends the event to ~/.ship/shift/shift.log (0600), with its time, and prints it. Events
//     the shift reads: dispatched {repo, number, session}, uncertain
//     {repo, number} and usage-limit {message} (its reset read from the
//     message: see resetFrom).
//
// The shift's directory, ~/.ship/shift/, is created 0700 and its files 0600, outside every
// repo. Errors print `shift: <message>` on stderr and exit 1.
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { shiftInFlight, trustedStatuses } from "./statuses.mjs";
import { DEFAULT_CONFIG, INTERVAL, PRIVATE_FILE, addRepo, checkRepo, editRoutines, isDashboardUrl, readShipping, routinesFor, isManaged, isRepo, labelNames, parseConfig, pidAlive, privateDirs, readConfig, removeRepo, sameRepo, shiftDirs, shiftPaused, writeConfig } from "./config.mjs";
import { STARTS, readNotified, refuseWhileFailing } from "./notify.mjs";
import { RESET_GUESS_MS, appendLog, isUsageLimit, lastDispatchedRepo, limitReset, logEvent, loggedStarts, readLog, resetFrom } from "./log.mjs";

// The config and repo helpers live in config.mjs, which copies.mjs shares; they are part of this
// script's interface too.
export { DEFAULT_CONFIG, INTERVAL, addRepo, checkRepo, isManaged, isRepo, parseConfig, readConfig, removeRepo, sameRepo, shiftDirs, shiftPaused, writeConfig };
// shift.log's helpers live in log.mjs, which supervise.mjs and recover.mjs share.
export { RESET_GUESS_MS, appendLog, isUsageLimit, lastDispatchedRepo, limitReset, logEvent, loggedStarts, readLog, resetFrom };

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
// The marker is built with JSON.stringify and every `--` escaped, so no text in it can close the comment.
export function dispatchedComment({ reason = "", session }) {
  if (typeof session !== "string" || !session) throw new Error("a dispatch needs its session id");
  const json = { status: "dispatched", shift: "shift", host: "cloud", reason: String(reason), session };
  const marker = JSON.stringify(json).replace(/--/g, "-\\u002d");
  const why = String(reason).replace(/\s+/g, " ").replace(/<!--/g, "<!- -").replace(/--(?=!?>)/g, "- -").trim();
  return `<!-- night-shift ${marker} -->\nshift: building in the cloud, session ${session}${why ? ` (${why})` : ""}.\n`;
}

// --- dispatch: the queue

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
  if (shiftInFlight(issue)) return { by: "comment" };
  if (!logged) return null;
  const last = trustedStatuses(issue).at(-1);
  if (last && Date.parse(last.created_at) >= Date.parse(logged.at)) return null;
  if (logged.event === "dispatched") return { by: "logged" };
  const held = labelNames(issue).includes("spec:building") || now.getTime() - Date.parse(logged.at) < INTERVAL * 1000;
  return held ? { by: "uncertain" } : null;
}

// One pass's dispatches. repos: [{repo, shipping (its shipping.md text or null; its
// `Shift: paused` line pauses the repo), issues: [open spec:ready and spec:building issues,
// {number, title, labels, created_at, ready_at?, comments}]}], in the config's order. Builds in
// flight (flightOf above: a trusted dispatch comment no build status has ended, or a start only the
// log has) count against `cap` across every repo, paused ones too; the free slots go to spec:ready
// issues not in flight, by allocate below. logged: loggedStarts' map; now: the pass's time.
// → {inFlight, free, dispatch: [{repo, number, title, kind: spec|bug}],
//    uncommented: [{repo, number, session}], skipped: [{repo, number, why: paused|uncertain, reason?}]}
export function queue(repos, { cap, after = null, logged = new Map(), now = new Date() } = {}) {
  const skipped = [];
  const uncommented = [];
  let flying = 0;
  const tiers = Object.fromEntries(TIERS.map((t) => [t, []]));
  for (const r of repos ?? []) {
    checkRepo(r.repo);
    const ready = [];
    for (const issue of r.issues ?? []) {
      const log = logged.get(issueKey(r.repo, issue.number));
      const f = flightOf(issue, log, now);
      if (f) {
        flying++;
        if (f.by === "logged") uncommented.push({ repo: r.repo, number: issue.number, session: String(log.session ?? "") });
        if (f.by === "uncertain") skipped.push({ repo: r.repo, number: issue.number, why: "uncertain", reason: `its start at ${log.at} timed out: held ${labelNames(issue).includes("spec:building") ? "while spec:building" : "for one pass"}` });
      } else if (labelNames(issue).includes("spec:ready")) ready.push(issue);
    }
    if (shiftPaused(r.shipping)) {
      skipped.push({ repo: r.repo, number: null, why: "paused" });
      continue;
    }
    const age = (i) => Date.parse(i.ready_at ?? i.created_at);
    const lists = Object.fromEntries(TIERS.map((t) => [t, []]));
    for (const issue of ready.sort((a, b) => age(a) - age(b) || a.number - b.number)) {
      const labels = labelNames(issue);
      const kind = labels.includes("bug") && !labels.includes("bug:specced") ? "bug" : "spec";
      lists[labels.includes("priority:high") ? "priority" : "rest"].push({ repo: r.repo, number: issue.number, title: issue.title ?? "", kind });
    }
    for (const t of TIERS) tiers[t].push({ repo: r.repo, items: lists[t] });
  }

  const free = Math.max(0, cap - flying);
  return { inFlight: flying, free, dispatch: allocate(tiers, { free, after }), uncommented, skipped };
}

// The free slots, given out tier by tier (TIERS), each round-robin across repos from the repo after
// `after`, a repo's oldest first. → the dispatches, in order.
function allocate(tiers, { free, after }) {
  const out = [];
  for (const t of TIERS) {
    const lists = rotate(tiers[t], after);
    for (let round = 0; free > 0 && lists.some((l) => l.items.length > round); round++) {
      for (const l of lists) {
        const item = l.items[round];
        if (!item || free === 0) continue;
        out.push(item);
        free--;
      }
    }
  }
  return out;
}

// The pass's plan, from what the skill gathered ({repos: [as queue takes them]}), the config
// (caps, hours, repo order) and the log: the cap for `now`, the usage-limit reset still ahead
// (then nothing is dispatched), and queue's dispatches, rotating after the log's last dispatch,
// with the log's starts GitHub doesn't show yet (loggedStarts).
export function passPlan(input, { config = DEFAULT_CONFIG, lines = [], now = new Date() } = {}) {
  const cap = capFor(now, config);
  const reset = limitReset(lines, now);
  const after = lastDispatchedRepo(lines);
  const order = (r) => {
    const i = config.repos.findIndex((c) => sameRepo(c, r.repo));
    return i < 0 ? config.repos.length : i;
  };
  const repos = [...(input?.repos ?? [])].sort((a, b) => order(a) - order(b));
  const plan = queue(repos, { cap: reset ? 0 : cap, after, logged: loggedStarts(lines), now });
  return { now: now.toISOString(), cap, limitReset: reset, after, ...plan };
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
  const p = passPlan({ repos: repos.map((r) => ({ ...r, issues: r.issues ?? [] })) }, { config: readConfig(), lines, now });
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
      const plan = passPlan(input, { config: readConfig(), lines: readLog(shiftDirs()), now });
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
    case "routine-body": {
      // The RemoteTrigger `create` body of the repo's build or land routine (routines.mjs).
      const shippingFile = flag(rest, "--shipping");
      if (!shippingFile) throw new Error("routine-body takes --repo <owner/repo> --kind build|land --shipping <file>");
      return import("./routines.mjs").then((r) => print(r.routineBody({ repo: flag(rest, "--repo"), kind: flag(rest, "--kind"), shipping: readFileSync(shippingFile, "utf8") })));
    }
    case "webhook-body":
      // The RemoteTrigger `create_webhook_trigger` body that fires that routine (routines.mjs).
      return import("./routines.mjs").then((r) => print(r.webhookBody({ repo: flag(rest, "--repo"), kind: flag(rest, "--kind"), routine: flag(rest, "--routine") })));
    case "shipping": {
      const text = readShipping(rest[0]);
      if (text === null) throw new Error(`${rest[0]} has no docs/agents/shipping.md on its default branch`);
      return process.stdout.write(text);
    }
    default:
      throw new Error("usage: shift.mjs config|add <owner/repo>|dashboard --url <url>|--none|routines <owner/repo> [--add|--remove <id>]|routine-body --repo <r> --kind build|land --shipping <file>|webhook-body --repo <r> --kind build|land --routine <id>|snapshot|answers --dir <dir> [--taken <k>]|remove <owner/repo>|list [--status <file>]|managed <owner/repo>|shipping <owner/repo>|lock --pid <pid>|unlock --pid <pid>|queue [--now <iso>]|log|comment|copies [--plan-only] [--remote <url>]|prepare-copy --repo <owner/repo> --pr <n> [--remote <url>]|try <owner/repo>#<pr>|classify|status --status <file>|token|notify|recover|recovered|recovery-status|recovery-section|guidance");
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
