#!/usr/bin/env node
// Supervising the builds in flight (spec #316): each pass classifies every build in flight, and
// `/swe-factory:shift status` shows them. shift.mjs hands these command
// lines here. Recovering a build (#328) builds on classifyBuild and renderStatus below; notifying
// the owner is notify.mjs's.
//
//   classify < pass.json
//     Every build in flight or just reported, by classifyBuilds below, from what the pass gathered
//     per repo ({repo, issues: [spec:ready and spec:building issues, as queue takes them],
//     stuck: [spec:stuck issues, the same fields], prs: [open PRs: {number, head, sha, draft,
//     labels, updated_at, checks?}]}, and optionally a top-level `sessions`: {"<cloud session id>": {state,
//     updatedAt, reset?}}) and shift.log. Prints {now, builds: [{repo, number, kind, host, since,
//     source, session, pr, state, phase?, why, reset?, reportedAt?, checked}]}.
//
//   status --status <file>
//     The text of /swe-factory:shift status, by renderStatus below. <file> holds what the skill gathered,
//     as classify's input, with each repo's `reachable`. Reads the config, the last pass's time (last-pass.json, written by `shift.mjs lock`), the token's
//     last check (notified.json, written by `shift.mjs token`) and shift.log.
//
// Errors print `shift: <message>` on stderr and exit 1.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SHIFT_ENDING_STATUSES, latestStuck, trustedStatuses } from "./statuses.mjs";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { INTERVAL, isObject, isRepo, labelNames, readConfig, sameRepo, shiftDirs } from "./config.mjs";
import { logEvents, loggedStarts, readLog } from "./log.mjs";
import { FAILING, readNotified } from "./notify.mjs";

// A build whose output hasn't grown for this long, and that isn't waiting on CI, is stalled.
export const STALL_MS = 45 * 60_000;
// A cloud build whose spec is still spec:ready this long after its dispatch never relabelled it:
// its session may never have started building.
export const START_GRACE_MS = 30 * 60_000;
// A spec:building cloud build with no status and no push to its PR for this long is stalled: the
// bounded fallback for a session the pass can't see, which may have crashed or stalled.
export const CLOUD_QUIET_MS = 4 * 3600_000;
// A cloud build whose heartbeat (build-spec's heartbeat.mjs refreshes it about every 20 minutes in its
// dispatched comment) is older than this, with no push and no status since, and not waiting on CI, is crashed.
export const HEARTBEAT_DEAD_MS = 60 * 60_000;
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

// Whether a PR's head has a check still queued or running (the pass gathers `checks` as SKILL.md's Supervise
// step does: each check's latest run). A build waiting on it makes no output, and isn't stalled.
export const waitingOnCi = (pr) => (pr?.checks ?? []).some((c) => !SHIP_CHECKS.has(c?.name) && c?.status !== "completed");

// The dispatch a build runs under: the latest trusted dispatched comment, or a start shift.log has
// and GitHub doesn't show yet (newer than the issue's latest status). → {status index, …} or null.
function dispatchOf(statuses, logged) {
  const last = statuses.at(-1);
  if (logged?.event === "dispatched" && (!last || Date.parse(last.created_at) < Date.parse(logged.at))) {
    return { source: "log", host: "cloud", since: logged.at, session: String(logged.session ?? "") || null, after: [] };
  }
  const i = statuses.findLastIndex((s) => s.status === "dispatched");
  if (i < 0) return null;
  const d = statuses[i];
  return { source: "comment", host: d.host, since: d.created_at, session: d.session, heartbeat: d.heartbeat, login: d.login, after: statuses.slice(i + 1) };
}

// One build's state. issue: {number, labels, comments} (trusted night-shift comments count);
// logged: shift.log's latest start for it (loggedStarts); pr: its open PR, with `checks`;
// session: the cloud session's {state: running|idle|ended|limit, updatedAt, reset?} when the pass has a route to it
// (none today: see the skill); limits: shift.log's usage-limit events; recoveredAt: its latest
// recovery in shift.log (recover.mjs: a stop before it was recovered); now: the pass's time.
//   ready / stuck / environment: a later status comment reported it (no-feedback reads ready),
//     or a label set since says so (spec:in-review, spec:stuck; but spec:stuck on a dispatch after a
//     stuck status is a resume not relabelled yet: running, then stalled after START_GRACE_MS);
//   limit:   stopped at the account's usage limit, with its `reset` and `limitFrom`: `session` (its
//     session's state says so) or `log` (dispatched before a usage-limit stop in shift.log, with no
//     report since: a guess, its session may still run);
//   crashed: its session ended without a report; or, in the cloud with a heartbeat in its dispatched
//     comment, no heartbeat, push or status for HEARTBEAT_DEAD_MS and its PR not waiting on CI;
//   stalled: its output hasn't grown for STALL_MS and its PR isn't waiting on CI; or, in the cloud
//     with no session state, it is still spec:ready START_GRACE_MS after its dispatch, or
//     spec:building with no status and no PR update for CLOUD_QUIET_MS (its PR not waiting on CI);
//   running: none of these (phase `ci`: waiting on its PR's checks).
// `checked` false: nothing showed the build alive (a session the pass can't see and no heartbeat, quiet
// for less than CLOUD_QUIET_MS): running is then a guess, and #328 never recovers on it. A dispatch
// without a heartbeat field (an older builder) keeps the CLOUD_QUIET_MS rule alone, and so does one whose
// author isn't `login`, the build session's own login: the routines post as the owner, the same `gh` login
// the shift reads with, so a heartbeat counts only on a comment GitHub says that login wrote. Another
// collaborator's dispatched comment can't fake a crash. login: a string, or a function giving it (null: none count).
// → null when the issue has no build (no dispatch, a night-shift `not-started`, an uncertain start).
export function classifyBuild({ repo, issue, kind = kindOf(issue), logged = null, pr = null, session = null, limits = [], recoveredAt = null, login = null, now = new Date() }) {
  const statuses = trustedStatuses(issue);
  const d = dispatchOf(statuses, logged);
  if (!d) return null;
  const ending = d.after.filter((s) => SHIFT_ENDING_STATUSES.includes(s.status)).at(-1);
  if (ending?.status === "not-started") return null;
  const out = {
    repo, number: Number(issue.number), kind, host: d.host, since: d.since, source: d.source, session: d.session,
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

  if (isObject(session)) {
    if (session.state === "limit") return { ...out, state: "limit", limitFrom: "session", reset: session.reset ?? null, why: "its session stopped at the usage limit" };
    if (session.state !== "running") return { ...out, state: "crashed", why: `its session ${oneLine(session.state) || "ended"} without a report` };
    return quiet(session.updatedAt, "session activity");
  }
  const after = Math.max(Date.parse(d.since), Date.parse(recoveredAt ?? "") || -Infinity);
  const stop = (limits ?? []).filter((e) => e?.event === "usage-limit" && Date.parse(e.at) > after).at(-1);
  if (stop) return { ...out, state: "limit", limitFrom: "log", reset: stop.reset ?? null, why: `the account hit its usage limit at ${stop.at} (shift.log)` };
  // A dispatch with a heartbeat (heartbeat.mjs, in the builder's dispatched comment): its last sign of
  // life is the newest of that heartbeat, the shift's latest recovery of it, a status since, and its
  // PR's last update (a push).
  const heartbeat = d.heartbeat && d.login && d.login === (typeof login === "function" ? login() : login) ? d.heartbeat : null;
  const beat = heartbeat ? Math.max(after, Date.parse(heartbeat), ...d.after.map((s) => Date.parse(s.created_at) || -Infinity), Date.parse(pr?.updated_at ?? "") || -Infinity) : null;
  if (beat !== null && now.getTime() - beat > HEARTBEAT_DEAD_MS) {
    if (ci) return { ...out, phase: "ci", why: "waiting on CI" };
    return { ...out, state: "crashed", why: `no heartbeat for ${minutesSince(new Date(beat).toISOString(), now)} min: its session ended without a report` };
  }
  // A heartbeat shows its session started, whatever the label says.
  if (labels.includes("spec:ready") && beat === null && now.getTime() - Date.parse(d.since) > START_GRACE_MS) {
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
  // A heartbeat in the last HEARTBEAT_DEAD_MS shows its session alive: checked.
  if (beat !== null) return { ...out, why: `heartbeat ${minutesSince(heartbeat, now)} min ago` };
  return { ...out, checked: false, why: "session not checked" };
}

// Every build of every repo the pass gathered (input: classify's pass.json), oldest issue first
// per repo. sessions: cloud session states by session id.
export function classifyBuilds(input, { now = new Date(), lines = [], sessions = {}, login = null } = {}) {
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
    for (const issue of [...byNumber.values()].sort((a, b) => a.number - b.number)) {
      const kind = kindOf(issue);
      const statuses = trustedStatuses(issue);
      const d = dispatchOf(statuses, logged.get(issueKey(r.repo, issue.number)));
      const b = classifyBuild({
        repo: r.repo, issue, kind, logged: logged.get(issueKey(r.repo, issue.number)) ?? null, pr: buildPr(kind, issue.number, r.prs), now, limits,
        recoveredAt: recovered.get(issueKey(r.repo, issue.number)) ?? null, login,
        session: d?.session ? sessions?.[d.session] ?? null : null,
      });
      if (b) out.push(b);
    }
  }
  return out;
}

// What waits for the owner in one repo: each spec:stuck issue (`stuck`, with its latest
// stuck or environment status's reason), then each ready build PR awaiting review (open, not a draft, on a
// spec/<n>- or fix/<n>- branch, carrying neither `ship`, which the owner gave already, nor
// `changes-requested`, which waits for an adjust, not the owner).
// → [{number, what: "stuck", why} | {number, pr: true, spec, what: "review"}].
export function ownerWaits({ stuck = [], prs = [] } = {}) {
  const out = [];
  for (const issue of stuck ?? []) {
    const last = latestStuck(issue);
    const why = last?.status === "environment" ? `environment failure: ${last.reason}` : last?.reason ?? "";
    out.push({ number: Number(issue.number), what: "stuck", why: oneLine(why) });
  }
  for (const p of prs ?? []) {
    const m = typeof p?.head === "string" ? p.head.match(/^(?:spec|fix)\/(\d+)-/) : null;
    const labels = labelNames(p);
    if (!m || p.draft || labels.includes("ship") || labels.includes("changes-requested")) continue;
    out.push({ number: Number(p.number), pr: true, spec: Number(m[1]), what: "review" });
  }
  return out;
}

// When the next pass runs: the `/loop /swe-factory:shift` session wakes about every `interval` seconds,
// so about one interval after the last pass started. overdue: more than one interval later than
// that (the session stopped, or the Mac asleep). → {at, overdue} or null with no pass recorded.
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
const WHERE = { cloud: "in the cloud", mac: "on the Mac (an older build)" };

function stateText(b, now) {
  const why = b.why ? ` (${b.why})` : "";
  switch (b.state) {
    case "running":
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
  const fix = "Run `gh auth login` on the Mac.";
  return [`The shift's GitHub login failed${at} (${token.state}${token.why ? `: ${oneLine(token.why)}` : ""}): no pass dispatches until it works. ${fix}`];
}

function passLine({ lastPass, now, interval }) {
  const next = nextPass(lastPass, now, interval);
  if (!next) return ["No pass has run yet: start the shift with `/loop /swe-factory:shift` in a session of its own."];
  const last = `Last pass ${clock(lastPass.at, now)}`;
  if (next.overdue) return [`${last}; a pass is overdue: is the \`/loop /swe-factory:shift\` session still running, and the Mac awake?`];
  if (Date.parse(next.at) <= now.getTime()) return [`${last}; next pass due now.`];
  return [`${last}; next pass about ${clock(next.at, now)}.`];
}

// The specs a repo's Build cap holds back (its open spec:queued issues, as the pass gathers them), in the order
// queue.mjs promotes them: priority:high first, then the oldest. → "  Queued (n): #a, #b" or none.
export function queuedLines(queued) {
  const list = (queued ?? []).filter((i) => Number.isInteger(i?.number));
  if (!list.length) return [];
  const high = (i) => Number(!labelNames(i).includes("priority:high"));
  const order = [...list].sort((a, b) => high(a) - high(b) || a.number - b.number);
  return [`  Queued (${list.length}), over the build cap: ${order.map((i) => `#${i.number}`).join(", ")}`];
}

// The text of /swe-factory:shift status. repos: one per managed repo, in the config's order:
// {repo, reachable?, read?, builds (classifyBuilds'), waits (ownerWaits'), queued (the pass's spec:queued issues)}. With no repos: the
// line saying to add one, alone. Then the last and next pass,
// and per repo the builds in flight (host, since when, state), what waits for the owner and its
// recoveries in the last 24 hours (recoveries: shift.log's events; recoveryLines above).
export function renderStatus({ repos = [], lastPass = null, now = new Date(), interval = INTERVAL, token = null, recoveries = [] } = {}) {
  if (!repos.length) return "No repos yet: run `/swe-factory:shift add <owner/repo>`\n";
  const head = [...tokenLines(token, now)];
  head.push(...passLine({ lastPass, now, interval }));
  const blocks = repos.map((r) => {
    if (r.reachable === false) return [`${r.repo}: your gh login can't reach it`];
    if (r.read === false) return [`${r.repo}: not read`];
    const building = (r.builds ?? []).filter((b) => IN_FLIGHT.includes(b.state));
    const waits = r.waits ?? [];
    const recovered = recoveryLines(r.repo, recoveries, now);
    const queued = queuedLines(r.queued);
    if (!building.length && !waits.length && !recovered.length && !queued.length) return [`${r.repo}: nothing building, nothing waits for you.`];
    return [
      r.repo,
      ...(building.length ? [`  Building (${building.length}):`, ...building.map((b) => buildLine(b, now))] : []),
      ...queued,
      ...(waits.length ? [`  Waits for you (${waits.length}):`, ...waits.map(waitLine)] : []),
      ...recovered,
    ];
  });
  return [...head, ...blocks.flatMap((b) => ["", ...b])].join("\n").replace(/^\n/, "") + "\n";
}

// --- the command line

const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

function flag(rest, name) {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
}

// The login whose dispatched comments' heartbeats count: pass.json's `login` when the pass wrote one, else the
// shift's own `gh api user` (the owner's login, which the build routines post as), asked once and only when a
// heartbeat needs it. null when gh can't say: then no heartbeat counts.
export function readerLogin(input, env = process.env) {
  if (typeof input?.login === "string" && input.login) return () => input.login;
  let cached;
  return () => {
    if (cached === undefined) {
      const r = spawnSync(env.SHIP_GH || "gh", ["api", "user", "--jq", ".login"], { env, encoding: "utf8", timeout: 30_000 });
      cached = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
    }
    return cached;
  };
}

// classify's builds, for the snapshot too (snapshot.mjs).
export function gathered(input, now, lines = readLog(shiftDirs())) {
  return classifyBuilds(input, { now, lines, sessions: isObject(input?.sessions) ? input.sessions : {}, login: readerLogin(input) });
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
        return { repo, reachable: g.reachable, builds: builds.filter((b) => sameRepo(b.repo, repo)), waits: ownerWaits(g), queued: g.queued ?? [] };
      });
      return process.stdout.write(renderStatus({ repos, lastPass: readLastPass(dirs.lastPass), now, token: readNotified().token ?? null, recoveries: logEvents(lines) }));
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
