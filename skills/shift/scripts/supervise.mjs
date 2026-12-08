#!/usr/bin/env node
// Supervising the builds in flight (spec #316): each pass classifies every build it, night-shift
// or day-shift dispatched, and `/ship:shift status` shows them. shift.mjs hands these command
// lines here. Recovering a build (#328) builds on classifyBuild and renderStatus below; notifying
// the owner is notify.mjs's.
//
//   classify < pass.json
//     Every build in flight or just reported, by classifyBuilds below, from what the pass gathered
//     per repo ({repo, issues: [spec:ready and spec:building issues, as queue takes them],
//     stuck: [spec:stuck issues, the same fields], prs: [open PRs: {number, head, sha, draft,
//     labels, updated_at, checks?}]}, and optionally a top-level `sessions`: {"<cloud session id>": {state,
//     updatedAt, reset?}}), shift.log, and the Mac runner's records, which it reads itself
//     (gatherMac). Prints {now, builds: [{repo, number, kind, shift, host, since, source,
//     session|record, pr, state, phase?, why, reset?, reportedAt?, checked}]}.
//
//   status --status <file>
//     The text of /ship:shift status, by renderStatus below. <file> holds what the skill gathered,
//     as classify's input, with each repo's `reachable`. Reads the config, the job's plist (is it
//     installed), the last pass's time (last-pass.json, written by `shift.mjs lock`), the token's
//     last check (notified.json, written by `shift.mjs token`), shift.log and the Mac runner's records.
//
// Errors print `shift: <message>` on stderr and exit 1.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { macBuildStates, SHIFT_ENDING_STATUSES, trustedStatuses } from "../../day-shift/scripts/day-shift.mjs";
import { pidAlive, readRecords, runnerPid, shipDirs } from "../../day-shift/scripts/mac-runner.mjs";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { INTERVAL, isObject, isRepo, labelNames, readConfig, sameRepo, shiftDirs } from "./config.mjs";
import { isClaudeUsageLimit, logEvents, loggedStarts, readLog, resetFrom } from "./log.mjs";
import { FAILING, readNotified } from "./notify.mjs";

// A build whose output hasn't grown for this long, and that isn't waiting on CI, is stalled.
export const STALL_MS = 45 * 60_000;
// A cloud build whose spec is still spec:ready this long after its dispatch never relabelled it:
// its session may never have started building.
export const START_GRACE_MS = 30 * 60_000;
// A spec:building cloud build with no status and no push to its PR for this long is stalled: the
// bounded fallback for a session the pass can't see, which may have crashed or stalled.
export const CLOUD_QUIET_MS = 4 * 3600_000;
// The states a build is classified in. The first four are in flight; the last three, its report.
export const BUILD_STATES = Object.freeze(["running", "stalled", "limit", "crashed", "ready", "stuck", "environment"]);
export const IN_FLIGHT = Object.freeze(["running", "stalled", "limit", "crashed"]);

const kindOf = (issue) => (labelNames(issue).includes("bug") && !labelNames(issue).includes("bug:specced") ? "bug" : "spec");
const issueKey = (repo, number) => `${repo.toLowerCase()}#${Number(number)}`;
const minutesSince = (iso, now) => Math.floor((now.getTime() - Date.parse(iso)) / 60_000);
// Text from a status comment or a log, for a comment or the terminal: one line, tokens redacted,
// and no `<` or `>` (it can't open a comment or a tag where it is pasted next), at most 200
// characters. recover.mjs uses it too.
export const oneLine = (text) => scrub(String(text ?? "")).replace(/[\r\n\t]+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/ {2,}/g, " ").trim().slice(0, 200);
// The checks that never mean a build waits on CI: ship.yml's gate, the ship status, dependabot.
const SHIP_CHECKS = new Set(["ship", "gate", "dependabot"]);

// The open PR a build pushes to: build-spec's spec/<n>-…, fix-me's fix/<n>-…. → the PR or null.
export function buildPr(kind, number, prs) {
  const prefix = `${kind === "bug" ? "fix" : "spec"}/${Number(number)}-`;
  return (prs ?? []).find((p) => typeof p?.head === "string" && p.head.startsWith(prefix)) ?? null;
}

// Whether a PR's head has a check still queued or running (the pass gathers `checks` as the green
// step does: each check's latest run). A build waiting on it makes no output, and isn't stalled.
export const waitingOnCi = (pr) => (pr?.checks ?? []).some((c) => !SHIP_CHECKS.has(c?.name) && c?.status !== "completed");

// The dispatch a build runs under: the latest trusted dispatched comment, or a start shift.log has
// and GitHub doesn't show yet (newer than the issue's latest status). → {status index, …} or null.
function dispatchOf(statuses, logged) {
  const last = statuses.at(-1);
  if (logged?.event === "dispatched" && (!last || Date.parse(last.created_at) < Date.parse(logged.at))) {
    const host = logged.host === "mac" ? "mac" : "cloud";
    const record = isObject(logged.record) ? String(logged.record.id ?? "") : String(logged.record ?? "");
    return { source: "log", shift: "shift", host, since: logged.at, session: host === "cloud" ? String(logged.session ?? "") : null, record: host === "mac" ? record : null, after: [] };
  }
  const i = statuses.findLastIndex((s) => s.status === "dispatched");
  if (i < 0) return null;
  const d = statuses[i];
  return { source: "comment", shift: d.shift, host: d.host, since: d.created_at, session: d.session, record: d.record, after: statuses.slice(i + 1) };
}

// One build's state. issue: {number, labels, comments} (trusted night-shift comments count);
// logged: shift.log's latest start for it (loggedStarts); pr: its open PR, with `checks`;
// mac: gatherMac's entry for its record (null: no such record on this Mac); session: the cloud
// session's {state: running|idle|ended|limit, updatedAt, reset?} when the pass has a route to it
// (none today: see the skill); limits: shift.log's usage-limit events; recoveredAt: its latest
// recovery in shift.log (recover.mjs: a stop before it was recovered); now: the pass's time.
//   ready / stuck / environment: a later status comment reported it (no-feedback reads ready),
//     or a label set since says so (spec:in-review, spec:stuck; but spec:stuck on a dispatch after a
//     stuck status is a resume not relabelled yet: running, then stalled after START_GRACE_MS);
//   limit:   stopped at the account's usage limit, with its `reset` and `limitFrom`: `output` (a Mac
//     build's output ends on claude's message), `session` (its session's state says so) or `log` (a
//     cloud build dispatched before a usage-limit stop in shift.log, with no report since: a guess,
//     its session may still run);
//   crashed: its session or Mac process ended without a report;
//   stalled: its output hasn't grown for STALL_MS and its PR isn't waiting on CI; or, in the cloud
//     with no session state, it is still spec:ready START_GRACE_MS after its dispatch, or
//     spec:building with no status and no PR update for CLOUD_QUIET_MS (its PR not waiting on CI);
//   running: none of these (phase `queued` on the Mac runner, `ci` waiting on its PR's checks).
// `checked` false: nothing showed the build alive (a cloud session the pass can't see, quiet for
// less than CLOUD_QUIET_MS; a Mac record not on this Mac): running is then a guess, and #328
// never recovers on it.
// → null when the issue has no build (no dispatch, a night-shift `not-started`, an uncertain start).
export function classifyBuild({ repo, issue, kind = kindOf(issue), logged = null, pr = null, mac, session = null, limits = [], recoveredAt = null, now = new Date() }) {
  const statuses = trustedStatuses(issue);
  const d = dispatchOf(statuses, logged);
  if (!d) return null;
  const ending = d.after.filter((s) => SHIFT_ENDING_STATUSES.includes(s.status)).at(-1);
  if (ending?.status === "not-started") return null;
  const out = {
    repo, number: Number(issue.number), kind, shift: d.shift, host: d.host, since: d.since, source: d.source,
    ...(d.host === "mac" ? { record: d.record } : { session: d.session }),
    pr: pr?.number ?? [...d.after].reverse().find((s) => Number.isInteger(s.pr))?.pr ?? null,
    state: "running", why: "", checked: true,
  };
  if (ending) {
    const state = ending.status === "no-feedback" ? "ready" : ending.status;
    return { ...out, state, why: oneLine(ending.reason), reportedAt: ending.created_at };
  }
  const labels = labelNames(issue);
  // A dispatch after a stuck status is a resume, which runs under spec:stuck until its builder
  // relabels it spec:building: the label is the resume's start, not a report. Still spec:stuck
  // START_GRACE_MS after it, its session may never have started.
  const stuckBefore = statuses.some((s) => s.status === "stuck" && Date.parse(s.created_at) <= Date.parse(d.since));
  if (labels.includes("spec:stuck") && stuckBefore) {
    if (now.getTime() - Date.parse(d.since) > START_GRACE_MS) return { ...out, state: "stalled", why: `still spec:stuck ${minutesSince(d.since, now)} min after its resume's dispatch: its session may not have started` };
    return { ...out, why: "resumed, not relabelled yet" };
  }
  if (labels.includes("spec:stuck")) return { ...out, state: "stuck", why: "labelled spec:stuck with no status after its dispatch" };
  if (labels.includes("spec:in-review")) return { ...out, state: "ready", why: "labelled spec:in-review with no status after its dispatch" };
  const ci = waitingOnCi(pr);
  const quiet = (at, what) => {
    if (at && now.getTime() - Date.parse(at) <= STALL_MS) return out;
    if (ci) return { ...out, phase: "ci", why: "waiting on CI" };
    return { ...out, state: "stalled", why: at ? `no ${what} for ${minutesSince(at, now)} min` : `no ${what} yet` };
  };

  if (d.host === "mac") {
    if (!mac) return { ...out, checked: false, why: `no record ${d.record || "(none)"} on this Mac` };
    if (mac.state === "queued") return { ...out, phase: "queued" };
    if (mac.state === "running") return quiet(mac.activityAt, "output");
    if (mac.limit) return { ...out, state: "limit", limitFrom: "output", reset: mac.limit.reset, why: "its output ends on the usage limit" };
    return { ...out, state: "crashed", why: mac.error ? oneLine(mac.error) : "its process ended without a report" };
  }

  if (isObject(session)) {
    if (session.state === "limit") return { ...out, state: "limit", limitFrom: "session", reset: session.reset ?? null, why: "its session stopped at the usage limit" };
    if (session.state !== "running") return { ...out, state: "crashed", why: `its session ${oneLine(session.state) || "ended"} without a report` };
    return quiet(session.updatedAt, "session activity");
  }
  const after = Math.max(Date.parse(d.since), Date.parse(recoveredAt ?? "") || -Infinity);
  const stop = (limits ?? []).filter((e) => e?.event === "usage-limit" && Date.parse(e.at) > after).at(-1);
  if (stop) return { ...out, state: "limit", limitFrom: "log", reset: stop.reset ?? null, why: `the account hit its usage limit at ${stop.at} (shift.log)` };
  if (labels.includes("spec:ready") && now.getTime() - Date.parse(d.since) > START_GRACE_MS) {
    return { ...out, state: "stalled", why: `still spec:ready ${minutesSince(d.since, now)} min after its dispatch: its session may not have started` };
  }
  if (labels.includes("spec:building")) {
    // Its last sign of life: the dispatch or the shift's latest recovery of it, a status since, or
    // its PR's last update (a push
    // updates it; so do a comment or a label, so this only ever reads a build as alive longer).
    const seen = Math.max(after, ...d.after.map((s) => Date.parse(s.created_at) || -Infinity), Date.parse(pr?.updated_at ?? "") || -Infinity);
    if (now.getTime() - seen > CLOUD_QUIET_MS) {
      if (ci) return { ...out, phase: "ci", why: "waiting on CI" };
      return { ...out, state: "stalled", why: `no status and no push for ${Math.floor((now.getTime() - seen) / 3600_000)} h: its session may have crashed or stalled` };
    }
  }
  return { ...out, checked: false, why: "session not checked" };
}

// Every build of every repo the pass gathered (input: classify's pass.json), oldest issue first
// per repo. mac: gatherMac's entries by repo; sessions: cloud session states by session id.
export function classifyBuilds(input, { now = new Date(), lines = [], mac = {}, sessions = {} } = {}) {
  const logged = loggedStarts(lines);
  const limits = logEvents(lines).filter((e) => e.event === "usage-limit");
  const recovered = new Map();
  // A recovery that acted (a report sent nothing) restarts the build's clock.
  for (const e of logEvents(lines)) if (e.event === "recovery" && e.did !== "report" && isRepo(e.repo) && Number.isInteger(e.number)) recovered.set(issueKey(e.repo, e.number), e.at);
  const out = [];
  for (const r of input?.repos ?? []) {
    if (!isRepo(r?.repo)) continue;
    const byNumber = new Map();
    for (const issue of [...(r.issues ?? []), ...(r.stuck ?? [])]) if (Number.isInteger(issue?.number)) byNumber.set(issue.number, issue);
    const records = Object.entries(mac ?? {}).find(([k]) => sameRepo(k, r.repo))?.[1] ?? {};
    for (const issue of [...byNumber.values()].sort((a, b) => a.number - b.number)) {
      const kind = kindOf(issue);
      const statuses = trustedStatuses(issue);
      const d = dispatchOf(statuses, logged.get(issueKey(r.repo, issue.number)));
      const b = classifyBuild({
        repo: r.repo, issue, kind, logged: logged.get(issueKey(r.repo, issue.number)) ?? null, pr: buildPr(kind, issue.number, r.prs), now, limits,
        recoveredAt: recovered.get(issueKey(r.repo, issue.number)) ?? null,
        mac: d?.record ? records[d.record] ?? null : null,
        session: d?.session ? sessions?.[d.session] ?? null : null,
      });
      if (b) out.push(b);
    }
  }
  return out;
}

// What waits for the owner in one repo: each spec:stuck issue (`stuck`, with its latest
// stuck status's reason), then each ready build PR awaiting review (open, not a draft, on a
// spec/<n>- or fix/<n>- branch, carrying neither `ship`, which the owner gave already, nor
// `changes-requested`, which waits for an adjust, not the owner).
// → [{number, what: "stuck", why} | {number, pr: true, spec, what: "review"}].
export function ownerWaits({ stuck = [], prs = [] } = {}) {
  const out = [];
  for (const issue of stuck ?? []) {
    const last = trustedStatuses(issue).filter((s) => s.status === "stuck").at(-1);
    out.push({ number: Number(issue.number), what: "stuck", why: oneLine(last?.reason ?? "") });
  }
  for (const p of prs ?? []) {
    const m = typeof p?.head === "string" ? p.head.match(/^(?:spec|fix)\/(\d+)-/) : null;
    const labels = labelNames(p);
    if (!m || p.draft || labels.includes("ship") || labels.includes("changes-requested")) continue;
    out.push({ number: Number(p.number), pr: true, spec: Number(m[1]), what: "review" });
  }
  return out;
}

// When the next pass runs: launchd runs the job every `interval` seconds, so about one interval
// after the last pass started. overdue: more than one interval later than that (the Mac asleep,
// or the job not loaded). → {at, overdue} or null with no pass recorded.
export function nextPass(lastPass, now = new Date(), interval = INTERVAL) {
  const last = Date.parse(lastPass?.at);
  if (Number.isNaN(last)) return null;
  const at = last + interval * 1000;
  return { at: new Date(at).toISOString(), overdue: now.getTime() - at > interval * 1000 };
}

// --- rendering status

const pad = (n) => String(n).padStart(2, "0");
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// A time on the Mac's clock: HH:MM today, else with its date.
export function clock(iso, now = new Date()) {
  const d = new Date(iso);
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return dayOf(d) === dayOf(now) ? hhmm : `${dayOf(d)} ${hhmm}`;
}
function age(iso, now) {
  const m = Math.max(0, minutesSince(iso, now));
  if (m < 60) return `${m}m`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}
const WHERE = { cloud: "in the cloud", mac: "on the Mac" };

function stateText(b, now) {
  const why = b.why ? ` (${b.why})` : "";
  switch (b.state) {
    case "running":
      if (b.phase === "queued") return "queued";
      if (b.phase === "ci") return "running (waiting on CI)";
      return b.checked === false ? `running${why}` : "running";
    case "limit": return `stopped at the usage limit${b.reset ? ` (resets ${clock(b.reset, now)})` : ""}`;
    default: return `${b.state}${why}`;
  }
}

const buildLine = (b, now) => `    #${b.number}${b.kind === "bug" ? " (bug)" : ""} ${WHERE[b.host] ?? b.host} since ${clock(b.since, now)} (${age(b.since, now)}): ${stateText(b, now)}`;
const waitLine = (w) => (w.pr ? `    PR #${w.number} (#${w.spec}): ready for your review` : `    #${w.number}: ${w.what}${w.why ? ` (${w.why})` : ""}`);

// What each recovery did, in a line: status's recoveries here, the Stuck section's in recover.mjs.
export const RECOVERY_VERBS = Object.freeze({ resume: "resumed", rebuild: "rebuilt", redispatch: "re-dispatched", "try-again": "sent Try again", nudge: "nudged", "gave-up": "gave up", report: "reported (its message didn't reach the session)" });

// status's lines for a repo: its recoveries in shift.log in the 24 hours before now, with causes.
export function recoveryLines(repo, events, now = new Date()) {
  const since = now.getTime() - 24 * 3600_000;
  const mine = (events ?? []).filter((e) => isObject(e) && e.event === "recovery" && typeof e.repo === "string" && sameRepo(e.repo, repo) && Date.parse(e.at) > since && Date.parse(e.at) <= now.getTime());
  if (!mine.length) return [];
  return [`  Recovered in the last 24 hours (${mine.length}):`, ...mine.map((e) => `    #${Number(e.number)} ${clock(e.at, now)}: ${RECOVERY_VERBS[e.did] ?? oneLine(e.did)} (${oneLine(e.cause)}${e.why ? `: ${oneLine(e.why)}` : ""})`)];
}

// A failing token goes first: no pass starts anything until it works (token: notified.json's,
// recorded by the last pass's `shift.mjs token`; null when none ran).
export function tokenLines(token, now = new Date()) {
  if (!FAILING.includes(token?.state)) return [];
  const at = typeof token.since === "string" && !Number.isNaN(Date.parse(token.since)) ? ` at ${clock(token.since, now)}` : "";
  const fix = token.state === "missing"
    ? "Run `/ship:shift install` to store one."
    : "Make a new one (https://github.com/settings/personal-access-tokens) and store it in your own terminal: `security add-generic-password -U -s ship-shift -a github -w`.";
  return [`The shift's token failed${at} (${token.state}${token.why ? `: ${oneLine(token.why)}` : ""}): no pass dispatches until it works. ${fix}`];
}

function passLine({ installed, lastPass, now, interval }) {
  const next = nextPass(lastPass, now, interval);
  if (!installed) return next ? [`Last pass ${clock(lastPass.at, now)}; none is scheduled until it is installed.`] : [];
  if (!next) return ["No pass has run yet: the first runs when the job loads."];
  const last = `Last pass ${clock(lastPass.at, now)}`;
  if (next.overdue) return [`${last}; a pass is overdue: is the Mac awake and the job loaded?`];
  if (Date.parse(next.at) <= now.getTime()) return [`${last}; next pass due now.`];
  return [`${last}; next pass about ${clock(next.at, now)}.`];
}

// The text of /ship:shift status. repos: one per managed repo, in the config's order:
// {repo, reachable?, read?, builds (classifyBuilds'), waits (ownerWaits')}. With no repos: the
// line saying to add one, alone. The job not installed: that first. Then the last and next pass,
// and per repo the builds in flight (host, since when, state), what waits for the owner and its
// recoveries in the last 24 hours (recoveries: shift.log's events; recoveryLines above).
export function renderStatus({ repos = [], installed = true, lastPass = null, now = new Date(), interval = INTERVAL, token = null, recoveries = [] } = {}) {
  if (!repos.length) return "No repos yet: run `/ship:shift add <owner/repo>`\n";
  const head = [...tokenLines(token, now)];
  if (!installed) head.push("The shift isn't installed: run `/ship:shift install` on your Mac.");
  head.push(...passLine({ installed, lastPass, now, interval }));
  const blocks = repos.map((r) => {
    if (r.reachable === false) return [`${r.repo}: the shift's token can't reach it`];
    if (r.read === false) return [`${r.repo}: not read`];
    const building = (r.builds ?? []).filter((b) => IN_FLIGHT.includes(b.state));
    const waits = r.waits ?? [];
    const recovered = recoveryLines(r.repo, recoveries, now);
    if (!building.length && !waits.length && !recovered.length) return [`${r.repo}: nothing building, nothing waits for you.`];
    return [
      r.repo,
      ...(building.length ? [`  Building (${building.length}):`, ...building.map((b) => buildLine(b, now))] : []),
      ...(waits.length ? [`  Waits for you (${waits.length}):`, ...waits.map(waitLine)] : []),
      ...recovered,
    ];
  });
  return [...head, ...blocks.flatMap((b) => ["", ...b])].join("\n").replace(/^\n/, "") + "\n";
}

// --- the Mac's side: records, processes, output

// The last `bytes` of a file, or "" when it can't be read.
function tail(file, bytes = 8192) {
  let fd;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(bytes, size));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString("utf8");
  } catch { return ""; } finally { if (fd !== undefined) closeSync(fd); }
}
const mtime = (file) => { try { return statSync(file).mtime.toISOString(); } catch { return null; } };

// The session's transcript, which grows with every turn (a `claude -p` build writes its log only
// when it ends): ~/.claude/projects/<its folder>/<session>.jsonl. projects: those folders, listed
// once per pass (projectDirs).
function projectDirs(env) {
  const projects = join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"), "projects");
  try { return readdirSync(projects).map((d) => join(projects, d)); } catch { return []; }
}
function transcriptTime(session, projects) {
  if (typeof session !== "string" || !/^[A-Za-z0-9-]+$/.test(session)) return null;
  return projects.map((d) => mtime(join(d, `${session}.jsonl`))).filter(Boolean).sort().at(-1) ?? null;
}

// Each Mac build record's side of the classification (ids: those records, macRecordIds' for a
// pass; null: all of them):
// {state: running|queued|crashed (day-shift's macBuildStates: does its process live), activityAt
// (its log's or session transcript's last write), limit: {reset} when its output's last line is claude's own usage
// limit, error (the record's, scrubbed)}, by id. Its output is untrusted: only matched, never shown.
export function gatherMac(repo, ids = null, { env = process.env, now = new Date(), issues = [] } = {}) {
  const wanted = ids ? new Set(ids) : null;
  const records = readRecords(repo, env).filter((r) => !wanted || wanted.has(r.id));
  if (!records.length) return {};
  const runner = runnerPid(shipDirs(repo, env));
  const live = [...records.flatMap((r) => [r.pid, r.runner_pid]), runner].filter((p) => pidAlive(p));
  const byId = new Map(records.map((r) => [r.id, r]));
  const projects = projectDirs(env);
  const out = {};
  for (const s of macBuildStates(records, issues, live, { runner, ids, now: now.getTime() })) {
    const r = byId.get(s.id);
    const state = s.state === "reported" ? "crashed" : s.state;
    const times = [mtime(r.log), transcriptTime(r.session, projects)].filter(Boolean).sort();
    let limit = null;
    if (state === "crashed") {
      const line = [tail(r.log).split(/\r?\n/).filter((l) => l.trim()).at(-1)].find(isClaudeUsageLimit);
      if (line) limit = { reset: resetFrom(line, new Date(r.ended_at ?? now)).reset };
    }
    out[s.id] = { state, activityAt: times.at(-1) ?? null, limit, error: s.error };
  }
  return out;
}

// --- the command line

const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

function flag(rest, name) {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
}

// The Mac records the pass's builds run under, by repo: each gathered issue's dispatch on the Mac
// (dispatchOf: its comment, or a start only shift.log has). → {"<owner/repo>": [<record id>…]}.
export function macRecordIds(input, lines = []) {
  const logged = loggedStarts(lines);
  const out = {};
  for (const r of input?.repos ?? []) {
    if (!isRepo(r?.repo)) continue;
    const ids = new Set();
    for (const issue of [...(r.issues ?? []), ...(r.stuck ?? [])]) {
      if (!Number.isInteger(issue?.number)) continue;
      const d = dispatchOf(trustedStatuses(issue), logged.get(issueKey(r.repo, issue.number)));
      if (d?.host === "mac" && d.record) ids.add(String(isObject(d.record) ? d.record.id ?? "" : d.record));
    }
    out[r.repo] = [...ids].filter(Boolean);
  }
  return out;
}

// gatherMac for every repo of the pass, only the records its builds run under.
export function gatherPassMac(input, lines, now) {
  const ids = macRecordIds(input, lines);
  return Object.fromEntries(Object.entries(ids).map(([repo, list]) => [repo, gatherMac(repo, list, { now })]));
}

// classify's builds, for the snapshot too (snapshot.mjs).
export function gathered(input, now, lines = readLog(shiftDirs())) {
  const mac = gatherPassMac(input, lines, now);
  return classifyBuilds(input, { now, lines, mac, sessions: isObject(input?.sessions) ? input.sessions : {} });
}

function readLastPass(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  const now = new Date();
  switch (cmd) {
    case "classify": {
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      return print({ now: now.toISOString(), builds: gathered(input, now) });
    }
    case "status": {
      const file = flag(rest, "--status");
      if (!file) throw new Error("status takes --status <file>");
      const input = JSON.parse(readFileSync(file, "utf8") || "{}");
      const config = readConfig();
      const dirs = shiftDirs();
      const lines = readLog(dirs);
      const builds = gathered(input, now, lines);
      const repos = config.repos.map((repo) => {
        const g = (input?.repos ?? []).find((r) => typeof r?.repo === "string" && sameRepo(r.repo, repo));
        if (!g) return { repo, read: false };
        return { repo, reachable: g.reachable, builds: builds.filter((b) => sameRepo(b.repo, repo)), waits: ownerWaits(g) };
      });
      return process.stdout.write(renderStatus({ repos, installed: existsSync(dirs.plist), lastPass: readLastPass(dirs.lastPass), now, token: readNotified().token ?? null, recoveries: logEvents(lines) }));
    }
    default:
      throw new Error("usage: supervise.mjs classify < pass.json|status --status <file>");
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
