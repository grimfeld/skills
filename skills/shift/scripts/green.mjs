#!/usr/bin/env node
// Keeping ready PRs green (spec #317): the PR-green choice, the shift's marked PR comments, and
// the job that merges the default branch in or runs a fix round, then the confirming review.
// shift.mjs hands these command lines here; this script never imports shift.mjs.
//
//   green-choice [--shift <file>] < {"repo": "<owner/repo>", "defaultBranch", "defaultSha", "now", "pr": {…}}
//     The PR-green choice for one ready PR (spec #317), by greenChoice below: {action:
//     merge|rerun|fix|none, why, reason}, with the failing `checks` ([{name, id, run}]) for rerun and
//     fix, and the workflow `runs` for rerun. pr: {number, state, draft, head (branch), sha, headRepo,
//     base, labels, mergeableState, behindBy, checks: [{id, name, status, conclusion, completed_at,
//     app, run, attempt (its workflow run's run_attempt)}], shift: [{marker (a shift comment's
//     first line), created_at, author_association}]}. --shift <file> reads `shift` from the file
//     instead (JSON lines or an array: the job's marker read, which the job never reads itself).
//     now (an ISO time, default the clock) sets the UTC day of the fix-round cap. `ship` and
//     `changes-requested` are always none.
//
//   green-plan < pass.json
//     The pass's green plan, by greenPlan below: pass.json's repos each with `defaultBranch`,
//     `defaultSha` and `green` (their open PRs, as green-choice takes one). Reads the job records,
//     and shift.log through shift.mjs (no job starts before a usage limit's reset). Prints {limitReset, start, rerun, running, waiting, none}:
//     `rerun` lists the workflow runs the pass re-runs itself.
//
//   green-start --repo <owner/repo> --pr <n> --branch <head branch> --head <sha> --action merge|fix [--default <sha>]
//     Starts one job: the PR's branch in its worktree (~/.ship/green/worktrees/<owner>-<repo>/green-pr-<n>,
//     a worktree of the green jobs' own clone)
//     when still at <sha>, then `claude -p "/ship:shift green <owner/repo>#<n>" --permission-mode
//     dontAsk --allowedTools <GREEN_TOOLS>` there, detached, recorded in
//     ~/.ship/shift/green/<owner>-<repo>-<n>.json (its action, head, default tip, and every start
//     of the last two days) with its output in .log. Prints {started: true, pid, path, log} or
//     {started: false, why: "moved", sha}.
//
//   green-marker < {fields} / green-comment < {fields, defaultBranch} / green-section < comments
//     The shift's PR comment marker (<!-- ship:shift {…} -->), the comment posted after a push and
//     its confirming review, and the PR body's shift section (ship:shift markers, one line per
//     push), by greenMarker, greenComment and greenSection below. green-section prints nothing
//     when the shift never pushed.
//
// Errors print `shift: <message>` on stderr and exit 1.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { builderEnv, pidAlive, SAFE_BRANCH } from "../../day-shift/scripts/mac-runner.mjs";
import { sideDirs, sideGit, syncSideClone } from "./copies.mjs";
import { checkRepo, isObject, isRepo, labelNames, PRIVATE_DIR, PRIVATE_FILE, privateDirs, sameRepo, shiftDirs, shiftPaused } from "./config.mjs";

const SHA40 = /^[0-9a-f]{40}$/;
const PR_NUMBER = /^[1-9]\d{0,8}$/;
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
// A check's name in comment text: in backticks, none inside it.
const tick = (name) => `\`${checkName(name).replace(/`/g, "'")}\``;
const ticks = (names) => names.map(tick).join(", ");

// A PR number, checked; or a throw naming it.
function checkPr(pr) {
  if (!PR_NUMBER.test(String(pr))) throw new Error(`pr must be a PR number: ${JSON.stringify(pr)}`);
  return Number(pr);
}

// An ISO time as given, when it parses; else the clock's.
const validNow = (now) => (typeof now === "string" && !Number.isNaN(Date.parse(now)) ? now : new Date().toISOString());

// The PR-green choice's `none`: nothing to do, and why.
const none = (why, reason) => ({ action: "none", why, reason });

// Whether the PR is behind the default branch: the compare API's behind_by when it gave one, else
// GitHub's mergeable_state `behind`; null when neither says (GitHub hasn't computed it yet).
function behindOf(pr) {
  if (Number.isInteger(pr.behindBy)) return pr.behindBy > 0;
  return pr.mergeableState === "behind" ? true : null;
}

// How many fix rounds the shift ran on a PR on the UTC day of `now`, pushed or stopped: a round that
// stopped cost a session too. From greenNotes, so only comments by someone with write access count.
export function fixRoundsToday(comments, now = new Date().toISOString()) {
  return greenNotes(comments).filter((n) => n.green === "fix" && sameUtcDay(n.at, now)).length;
}

const sameUtcDay = (at, now) => /^\d{4}-\d\d-\d\dT/.test(String(at ?? "")) && !Number.isNaN(Date.parse(at)) && new Date(at).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10);

// How many fix jobs the shift started on a PR on the UTC day of `now`, from its job record's
// `starts`: a job killed or stopped at a usage limit before it commented still cost a round.
export const fixStartsToday = (job, now = new Date().toISOString()) =>
  (Array.isArray(job?.starts) ? job.starts : []).filter((x) => isObject(x) && x.action === "fix" && sameUtcDay(x.started_at, now)).length;

// Whether the PR's last job ended (its pid gone) without the comment it owes: it was started for
// `action` at the PR's head (and, for a merge, at this default tip), and no shift comment for that
// action at that head was posted after it started. Starting it again would fail the same way.
function endedSilently(job, pr, action, defaultSha, alive) {
  if (!isObject(job) || alive(job.pid) || job.action !== action || job.head !== pr.sha) return false;
  if (action === "merge" && job.default && defaultSha && job.default !== defaultSha) return false;
  const since = Date.parse(job.started_at);
  return !greenNotes(pr.shift).some((n) => n.green === action && n.head === job.head && !(Date.parse(n.at) < since));
}

// The PR's check runs that the shift looks at: each check's latest run, as the pass reads them
// ({id, name, status, conclusion, completed_at, app, run}), without the `ship` status and ship.yml's
// `gate` and `dependabot` jobs. `run` is the GitHub Actions workflow run (from details_url), or null.
function prChecks(pr) {
  return (Array.isArray(pr.checks) ? pr.checks : []).filter((c) => isObject(c) && typeof c.name === "string" && !SHIP_CHECKS.has(c.name))
    .map((c) => ({ ...c, run: /^\d{1,20}$/.test(String(c.run ?? "")) ? Number(c.run) : null, id: Number.isInteger(c.id) ? c.id : null, attempt: Number.isInteger(c.attempt) ? c.attempt : 1 }));
}

// The PR-green choice for one PR of `repo`. pr: {number, state, draft, head (branch), sha,
// headRepo, base (its base branch), labels, mergeableState (GitHub's mergeable_state), behindBy
// (the compare API's behind_by, default...head, or null), checks (its check runs, as prChecks reads
// them, a failed one with its workflow run's `attempt`), shift (its shift comments, as greenNotes
// reads)}; defaultBranch and defaultSha: the default branch's name and tip; now: the time, and
// fixStarts: the fix jobs started today, for the daily fix-round cap.
// → {action: "merge"|"rerun"|"fix"|"none", why, reason}, and for rerun and fix the failing
// `checks` ([{name, id, run}]), for rerun the workflow `runs` to re-run.
// A PR the owner approved (`ship`) or sent back (`changes-requested`) is never anything but none.
// Merging the default branch in comes before a re-run or a fix: the merge's push runs every check
// again on the new head, and a check fixed on a stale head may be red again once merged.
export function greenChoice(repo, pr, { defaultBranch = null, defaultSha = null, now = new Date().toISOString(), fixStarts = 0 } = {}) {
  if (!isObject(pr) || pr.state !== "open") return none("closed", "the PR is merged or closed");
  const labels = labelNames(pr);
  if (labels.includes("ship")) return none("approved", "it carries `ship`: the owner approved this head");
  if (labels.includes("changes-requested")) return none("changes-requested", "it carries `changes-requested`: it waits for an adjust");
  if (pr.draft) return none("draft", "the PR is a draft: its build isn't done");
  if (!isRepo(pr.headRepo) || !sameRepo(pr.headRepo, repo)) return none("fork", "the PR's branch isn't in the repo itself (a fork)");
  if (typeof pr.head !== "string" || !SAFE_BRANCH.test(pr.head) || !SHA40.test(String(pr.sha))) return none("branch", "the PR's branch name or head isn't shell-safe");
  if (!BUILD_BRANCH.test(pr.head)) return none("not-build", "ship didn't build it (its branch isn't spec/<n>-… or fix/<n>-…)");
  if (defaultBranch && pr.base !== undefined && pr.base !== defaultBranch) return none("stacked", `it is based on \`${oneLine(pr.base)}\`, not the default branch: \`/ship:land\` brings it up to date after its parent`);
  const conflicting = pr.mergeableState === "dirty";
  const behind = behindOf(pr);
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
  return checksChoice(pr, notes, now, fixStarts) ?? none("up-to-date", "it contains the default branch, doesn't conflict, and no check failed");
}

// Red and flaky checks on an up-to-date PR: a failed check is re-run once per head, a check still
// red after that gets a fix round, at most FIX_ROUNDS_PER_DAY per PR per UTC day (the more of its
// comments and its job starts: fixStarts). null: no check failed.
function checksChoice(pr, notes, now, fixStarts) {
  const checks = prChecks(pr);
  if (checks.some((c) => c.status !== "completed")) return none("checks-running", "its checks are still running: the next pass looks again");
  const failed = checks.filter((c) => FAILED.has(c.conclusion));
  if (!failed.length) return null;
  const actions = failed.filter((c) => c.run !== null && c.app === "github-actions");
  const names = (cs) => ticks(cs.map((c) => c.name));
  if (!actions.length) return none("not-actions", `${names(failed)} failed and isn't a GitHub Actions job: the shift can't re-run or read it`);
  const atHead = notes.filter((n) => n.head === pr.sha);
  const rerunOf = (c) => atHead.filter((n) => n.green === "rerun" && (n.checks ?? []).includes(checkName(c.name))).at(-1);
  const out = (c) => ({ name: c.name, id: c.id, run: c.run });
  // A workflow run past its first attempt was re-run already: by the pass, even one that stopped
  // before its comment, or by a person. Its latest check run is the re-run's.
  const retried = (c) => c.attempt > 1;
  const fresh = actions.filter((c) => !rerunOf(c) && !retried(c));
  if (fresh.length) {
    return { action: "rerun", why: "failed", reason: `${names(fresh)} failed: re-run once, in case it is flaky`, checks: fresh.map(out), runs: [...new Set(fresh.map((c) => c.run))] };
  }
  if (actions.some((c) => !retried(c) && !(String(c.completed_at ?? "") > rerunOf(c).at))) return none("rerun-pending", "the shift re-ran its failed checks and they haven't reported since: the next pass looks again");
  const red = actions.filter((c) => c.conclusion === "failure");
  if (!red.length) return none("not-code", `${names(actions)} ended ${[...new Set(actions.map((c) => c.conclusion))].join(", ")} again after a re-run: not a code failure, so the owner's to look at`);
  const stop = atHead.filter((n) => n.green === "fix" && n.status === "stopped").at(-1);
  if (stop) return none("fix-stopped", `a fix round stopped at this head already (${stop.reason}): the shift tries again once the branch moves`);
  if (Math.max(fixRoundsToday(pr.shift, now), fixStarts) >= FIX_ROUNDS_PER_DAY) return none("fix-cap", `the shift ran ${FIX_ROUNDS_PER_DAY} fix rounds on this PR today (UTC): it tries again tomorrow`);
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
  const list = (cs) => `${cs.length === 1 ? "check" : "checks"} ${ticks(cs)}`;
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
  if (typeof defaultBranch !== "string" || !SAFE_BRANCH.test(defaultBranch)) throw new Error(`defaultBranch: not a shell-safe branch name: ${JSON.stringify(defaultBranch)}`);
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
  const what = (n) => (n.green === "fix" ? `fixed the failing check${(n.checks ?? []).length === 1 ? "" : "s"} ${ticks(n.checks ?? [])}` : "merged the default branch in");
  return [
    "<!-- ship:shift:start -->",
    "**Kept up to date by the shift.** The review above is the confirming review of its latest push.",
    ...pushes.map((n) => `- ${when(n.at)}: ${what(n)}${n.why ? ` (${n.why})` : ""}, pushed ${short(n.pushed)}; confirming review: ${n.review || "ran"}.`),
    "<!-- ship:shift:end -->",
    "",
  ].join("\n");
}

// The job's worktree: a worktree of the green jobs' own clone (copies.mjs's sideDirs, under
// ~/.ship/green), apart from the Mac runner's clone and the prepared copies'.
export const greenPath = (repo, pr, env = process.env) => join(sideDirs(repo, "green", env).worktrees, `green-pr-${Number(pr)}`);

// One pass's green plan. input: pass.json, each repo with `defaultBranch`, `defaultSha` and `green` (its open PRs
// as greenChoice reads them); jobs: the job records ({repo, pr, action, head, default, pid, started_at,
// log, starts}); alive(pid);
// limitReset: a usage limit's reset still ahead, or null; now: input.now, else the time. One job per
// repo at a time, lowest PR first: a job is a headless claude session, and two on one repo would race
// on its clone. A re-run is no job: the pass asks GitHub for it, so it holds no slot and needs no
// usage, but a paused repo waits. A PR's fix jobs started today count toward its daily cap, and a
// PR whose last job ended without its comment isn't started again for the same action at the same
// head (none, `job-failed`, naming the job's log).
// → {start: [{repo, pr, action, branch, head, default, why, path, checks (a fix's)}], rerun: [{repo, pr, head, runs, checks}],
//    running: [<job>], waiting: [{repo, pr, why: busy|usage-limit|paused}], none: [{repo, pr, why, reason}]}
export function greenPlan(input, { jobs = [], alive = pidAlive, limitReset: reset = null, env = process.env } = {}) {
  const out = { start: [], rerun: [], running: [], waiting: [], none: [] };
  const now = validNow(input?.now);
  for (const r of (input?.repos ?? []).filter((x) => isRepo(x?.repo))) {
    const live = jobs.filter((j) => isRepo(j?.repo) && sameRepo(j.repo, r.repo) && alive(j.pid));
    out.running.push(...live);
    let busy = live.length > 0;
    const paused = shiftPaused(r.shipping);
    for (const pr of [...(r.green ?? [])].filter(isObject).sort((a, b) => a.number - b.number)) {
      const n = Number(pr.number);
      const job = jobs.find((j) => isRepo(j?.repo) && sameRepo(j.repo, r.repo) && j.pr === n);
      const c = greenChoice(r.repo, pr, { defaultBranch: r.defaultBranch ?? null, defaultSha: r.defaultSha ?? null, now, fixStarts: fixStartsToday(job, now) });
      if (c.action === "none") { out.none.push({ repo: r.repo, pr: n, why: c.why, reason: c.reason }); continue; }
      if (c.action === "rerun") {
        if (paused) out.waiting.push({ repo: r.repo, pr: n, why: "paused" });
        else out.rerun.push({ repo: r.repo, pr: n, head: pr.sha, runs: c.runs, checks: c.checks.map((x) => checkName(x.name)) });
        continue;
      }
      if (endedSilently(job, pr, c.action, r.defaultSha ?? null, alive)) {
        out.none.push({ repo: r.repo, pr: n, why: "job-failed", reason: `the shift's last ${c.action} job at this head ended without its comment (its log: ${job.log ?? "none"}): it tries again once the branch moves` });
        continue;
      }
      const why = reset ? "usage-limit" : paused ? "paused" : busy ? "busy" : null;
      if (why) { out.waiting.push({ repo: r.repo, pr: n, why }); continue; }
      busy = true;
      out.start.push({ repo: r.repo, pr: n, action: c.action, branch: pr.head, head: pr.sha, default: r.defaultSha ?? null, why: c.why, path: greenPath(r.repo, n, env), ...(c.action === "fix" ? { checks: c.checks.map((x) => checkName(x.name)) } : {}) });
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
  return ["-p", `/ship:shift green ${repo}#${checkPr(pr)}`, "--permission-mode", "dontAsk", "--allowedTools", GREEN_TOOLS.join(",")];
}

// The job records: ~/.ship/shift/green/<owner>-<repo>-<pr>.json, one per PR (its latest job, with
// `starts`: every job started on it in the last two days), and the job's output beside it (.log).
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

// Starts one job: fetches the PR's branch into the green jobs' own clone under a private ref
// (refs/ship/green/<pr>, no FETCH_HEAD), checks it is still at `head` (the head the pass read), puts
// it in the job's worktree, made afresh, then starts `claude <greenArgv>` there, detached, with the
// Mac runner's variables (the shift's token included: the job pushes and comments, and runs the
// PR's local checks). Those checks can write the clone's config through the worktree, so ship's git
// treats the clone as copies.mjs treats the copies': it is checked before the fetch and cloned again
// when it holds config, hooks or attributes ship didn't write (syncSideClone); the clone and the
// fetch are the only calls with the token; every call runs from the clone, never the worktree, with
// hooks and fsmonitor off. The worktree is never reused: its folder and the clone's admin folder for
// it are the PR's to write, so a leftover one is deleted and the clone forgets it.
// → {started: true, pid, path, log} or {started: false, why: "moved", sha}.
// $SHIP_CLAUDE stands in for claude, $SHIP_COPY_REMOTE for the repo's URL (tests).
export function startGreen({ repo, pr, action, branch, head, default: defaultSha = null }, env = process.env) {
  checkRepo(repo);
  checkPr(pr);
  if (typeof branch !== "string" || !SAFE_BRANCH.test(branch)) throw new Error(`not a shell-safe branch name: ${JSON.stringify(branch)}`);
  if (!SHA40.test(String(head))) throw new Error(`head must be a full commit SHA: ${JSON.stringify(head)}`);
  if (action !== "merge" && action !== "fix") throw new Error(`action must be merge or fix: ${JSON.stringify(action)}`);
  if (defaultSha !== null && !SHA40.test(String(defaultSha))) throw new Error(`default must be a full commit SHA: ${JSON.stringify(defaultSha)}`);
  const path = greenPath(repo, pr, env);
  const { clone } = sideDirs(repo, "green", env);
  const git = sideGit(repo, "green", env);
  const ref = `refs/ship/green/${Number(pr)}`;
  syncSideClone(repo, "green", { env, remote: env.SHIP_COPY_REMOTE || `https://github.com/${repo}.git`, refspecs: [`+refs/heads/${branch}:${ref}`] });
  const sha = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], clone).trim();
  if (sha !== head) return { started: false, why: "moved", sha };
  rmSync(path, { recursive: true, force: true });
  git(["worktree", "prune"], clone);
  mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR });
  git(["worktree", "add", "--quiet", "--detach", path, sha], clone);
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
  const started_at = new Date().toISOString();
  // Every start of the last two days, carried over from the PR's previous record: the daily cap counts them.
  const since = Date.now() - 2 * 86400_000;
  const before = readGreenJobs(env).find((j) => sameRepo(j.repo, repo) && j.pr === Number(pr));
  const starts = (Array.isArray(before?.starts) ? before.starts : []).filter((x) => isObject(x) && Date.parse(x.started_at) >= since);
  const record = { repo, pr: Number(pr), action, branch, head, default: defaultSha, path, pid: child.pid ?? null, started_at, log, starts: [...starts, { action, head, started_at }] };
  const tmp = `${file}.json.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, `${file}.json`);
  return { started: true, pid: record.pid, path, log };
}

// --- the command line

// The shift's marked comments as the job's read hands them over: a JSON array, or JSON lines (gh's
// --jq output, one object per line, written to a file the job never reads).
export function readNotes(text) {
  const t = String(text ?? "").trim();
  if (!t) return [];
  if (t.startsWith("[")) return JSON.parse(t);
  return t.split("\n").filter((l) => l.trim()).map((l, i) => {
    try { return JSON.parse(l); } catch { throw new Error(`shift comments: line ${i + 1} isn't JSON`); }
  });
}

const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");
function flag(rest, name) {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
}

// limitReset: () => the log's usage-limit reset still ahead, or null (shift.mjs reads its log);
// hold: (plan) => the plan as the pass may run it (shift.mjs empties start and rerun while the token fails).
export function main(argv, { limitReset = () => null, hold = (plan) => plan } = {}) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "green-choice": {
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      if (rest.includes("--shift")) {
        if (!flag(rest, "--shift")) throw new Error("--shift takes a file");
        if (isObject(input.pr)) input.pr.shift = readNotes(readFileSync(flag(rest, "--shift"), "utf8"));
      }
      return print(greenChoice(checkRepo(input.repo), input.pr ?? null, { defaultBranch: input.defaultBranch ?? null, defaultSha: input.defaultSha ?? null, now: validNow(input.now) }));
    }
    case "green-plan": {
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      const reset = limitReset();
      const plan = greenPlan(input, { jobs: readGreenJobs(), limitReset: reset });
      return print(hold({ limitReset: reset, ...plan }));
    }
    case "green-start": {
      if (!rest.includes("--pr") || !rest.includes("--action")) throw new Error("green-start takes --repo <owner/repo> --pr <n> --branch <head branch> --head <sha> --action merge|fix [--default <sha>]");
      return print(startGreen({ repo: checkRepo(flag(rest, "--repo")), pr: checkPr(flag(rest, "--pr")), action: flag(rest, "--action"), branch: flag(rest, "--branch"), head: flag(rest, "--head"), default: flag(rest, "--default") ?? null }));
    }
    case "green-marker":
      return process.stdout.write(greenMarker(JSON.parse(readFileSync(0, "utf8") || "null")) + "\n");
    case "green-comment":
      return process.stdout.write(greenComment(JSON.parse(readFileSync(0, "utf8") || "null")));
    case "green-section": {
      const section = greenSection(readNotes(readFileSync(0, "utf8")));
      return process.stdout.write(section ?? "");
    }
    default:
      throw new Error("usage: shift.mjs green-choice [--shift <file>]|green-plan|green-start --repo <owner/repo> --pr <n> --branch <branch> --head <sha> --action merge|fix [--default <sha>]|green-marker|green-comment|green-section");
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
