// The shift's snapshot for the Ship dashboard (spec #319, ticket #342; on GitHub since spec #403):
// each pass writes one snapshot, in the shape the dashboard's validSnapshot
// (skills/dashboard/scripts/board.mjs) reads, #291's Data section, as one comment on the home
// repo's "Ship shift" issue. shift.mjs hands this command line here.
//
//   snapshot < pass.json
//     Builds the snapshot from what the pass gathered (pass.json, as classify and notify read it)
//     and the shift's own files: last-pass.json, the config, notified.json, shift.log, the Mac
//     runner's records and the copies' records. For each crucial decision waiting (notify.mjs's
//     decisionWaits) it reads its PR's body itself with `gh api` and parses the question from its
//     Stuck section (stuckQuestion). It refuses to write on a public home repo while a managed repo is
//     private or of unknown visibility (exposesPrivate). It then writes it with `gh api` itself (writeSnapshot): the
//     config's home repo's issue marked `<!-- ship:shift-home -->` by the token's login, created
//     when missing, and on it the one comment by that login starting
//     `<!-- ship:shift-snapshot {json} -->` (snapshotComment), edited in place. No PR, issue or
//     comment text reaches the pass. Prints one line and exits 0: `Snapshot written to
//     <home>#<issue> (...)`, the no-home-repo line (NO_HOME), or `Snapshot not written: <why>`.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { INTERVAL, readConfig, sameRepo, shiftDirs } from "./config.mjs";
import { logEvents, readLog } from "./log.mjs";
import { decisionWaits, readNotified, tokenFailing } from "./notify.mjs";
import { RECOVERY_VERBS, buildPr, gathered } from "./supervise.mjs";
import { readCopies } from "./copies.mjs";
import { SHIFT_HOME_MARK, SNAPSHOT_PREFIX, sameLogin } from "../../dashboard/scripts/board.mjs";

const WEEK = 7 * 24 * 3600_000;
const SHOWN = ["running", "stalled", "limit"]; // the build states the dashboard shows
const clip = (s, n = 500) => scrub(String(s ?? "")).replace(/\s+/g, " ").trim().slice(0, n);
const categoryIn = (text) => text.match(/crucial \(([^)]+)\)/i)?.[1] ?? "";
const label = (name) => new RegExp(`^\\W*${name}\\W*:\\**\\s*(.*)$`, "i");
const ITEM = /^\s*(?:[-*]|(\d+)[.)])\s+(.*)$/;

// A PR body's Stuck section (from a `Stuck` heading to the next heading of the same or a higher
// level, or a `<!--` marker) → {question, category, options: [{key, text, recommended}]}, or null
// with no such section. build-spec names the question, its category ("crucial (<category>)" or a
// Category line) and the options, recommendation first: a `Question:` line, else the first line
// with a `?`, else the first line; options are the list items after an `Options:` line, keyed by
// their bold or letter label (`**A**`, `A)`), else their place; `(recommended)` marks one, else the
// first is. A section it can't read gives a question with no options; it never throws.
export function stuckQuestion(body) {
  const lines = String(body ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s+Stuck\s*$/i.test(l));
  if (start < 0) return null;
  const level = lines[start].match(/^#+/)[0].length;
  const end = lines.findIndex((l, i) => i > start && (/^<!--/.test(l.trim()) || (/^#{1,6}\s/.test(l) && l.match(/^#+/)[0].length <= level)));
  const section = lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.trim());
  if (!section.length) return null;
  const labelled = (name) => section.map((l) => l.match(label(name))?.[1]).find((v) => v);
  const prose = section.filter((l) => !ITEM.test(l));
  const question = clip(labelled("question") ?? prose.find((l) => l.includes("?")) ?? prose[0] ?? section[0]);
  const category = clip(labelled("category") ?? categoryIn(section.join("\n")), 100);
  const at = section.findIndex((l) => /^\W*options\W*:?\W*$/i.test(l));
  const items = [];
  for (const l of at < 0 ? [] : section.slice(at + 1)) {
    const m = l.match(ITEM);
    if (!m) break;
    let text = m[2];
    const key = text.match(/^(?:\*\*([A-Za-z0-9]{1,3})\*\*|\(?([A-Za-z])\))\s+/);
    if (key) text = text.slice(key[0].length);
    const recommended = /\(recommended\)/i.test(text);
    items.push({ key: (key?.[1] ?? key?.[2] ?? m[1] ?? String(items.length + 1)).toLowerCase(), text: clip(text.replace(/\s*\(recommended\)/i, ""), 300), recommended });
  }
  const rec = Math.max(0, items.findIndex((o) => o.recommended));
  return { question, category, options: items.map((o, i) => ({ ...o, recommended: i === rec })) };
}

// The snapshot document from the pass's state: now, lastPass ({at}), config, notified (the token's
// last check), repos (pass.json's: titles, and which repos this pass reached), builds (classify's),
// events (shift.log's), capNow (the cap in force now: shift.mjs's capFor, handed over, since this
// module never imports shift.mjs), decisions ([{repo, number, at, why, pr, body}]: decisionWaits' with the PR
// and its body, null when unread), copies (the copies' records).
export function snapshotDoc({ now, capNow, lastPass, config, notified, repos = [], builds = [], events = [], decisions = [], copies = [] }) {
  const passMs = Number.isNaN(Date.parse(lastPass?.at)) ? now.getTime() : Date.parse(lastPass.at);
  const titles = new Map(repos.flatMap((r) => [...(r.issues ?? []), ...(r.stuck ?? [])].map((i) => [`${r.repo.toLowerCase()}#${i.number}`, i.title])));
  const hour = (hhmm) => Number(hhmm.slice(0, 2));
  return {
    passAt: new Date(passMs).toISOString(),
    nextPassAt: new Date(passMs + INTERVAL * 1000).toISOString(),
    cap: { now: capNow, day: config.caps.day, night: config.caps.night, dayHours: [hour(config.hours.dayStart), hour(config.hours.dayEnd)] },
    token: { ok: !tokenFailing(notified), expiresAt: null, unreachable: config.repos.filter((c) => !repos.some((r) => sameRepo(r.repo, c))) },
    builds: builds.filter((b) => SHOWN.includes(b.state)).map((b) => ({
      repo: b.repo, spec: b.number, title: clip(titles.get(`${b.repo.toLowerCase()}#${b.number}`), 200), host: b.host, startedAt: b.since, state: b.state,
      ...(b.state === "limit" && b.reset ? { resumesAt: b.reset } : {}),
    })),
    recoveries: events.filter((e) => e.event === "recovery" && now - Date.parse(e.at) <= WEEK && Number.isInteger(e.number)).map((e) => ({
      repo: e.repo, spec: e.number, at: e.at, cause: String(e.cause ?? ""), action: RECOVERY_VERBS[e.did] ?? String(e.did ?? ""), outcome: clip(e.why, 200),
    })),
    decisions: decisions.map((d) => {
      const q = stuckQuestion(d.body);
      return { repo: d.repo, spec: d.number, pr: d.pr ?? null, question: q?.question || clip(d.why), category: q?.category || clip(categoryIn(d.why), 100), options: q?.options ?? [], since: d.at };
    }),
    tryCopies: copies.filter((c) => c.state === "ready").map((c) => ({ repo: c.repo, pr: c.pr, command: `/ship:shift try ${c.repo}#${c.pr}` })),
  };
}

// The snapshot comment's body: the document in its marker, `<!-- ship:shift-snapshot {json} -->`,
// then one readable line. The JSON is JSON.stringify's with every `--` written `-\u002d` (as the
// night-shift status comments write theirs), so no text in it can close the HTML comment, and
// JSON.parse reads it back unchanged. Over GitHub's comment limit (`limit` characters), the oldest
// recoveries are dropped first; null when it is still over with none left.
export const COMMENT_LIMIT = 65536;
export function snapshotComment(doc, limit = COMMENT_LIMIT) {
  const recoveries = [...(doc.recoveries ?? [])];
  for (;;) {
    const json = JSON.stringify({ ...doc, recoveries }).replace(/--/g, "-\\u002d");
    const body = `${SNAPSHOT_PREFIX}${json} -->\nThe shift's latest pass (${doc.passAt}), for the Ship dashboard's Shift panel. Each pass edits this comment.\n`;
    if (body.length <= limit) return body;
    if (!recoveries.length) return null;
    const times = recoveries.map((r) => Date.parse(r.at));
    recoveries.splice(times.indexOf(Math.min(...times)), 1);
  }
}

// The home repo's "Ship shift" issue: found by the dashboard's SHIFT_HOME_MARK in its body and its
// author being the token's login, never by its title; created by the first pass. The marker, the
// snapshot comment's prefix and the login comparison are board.mjs's, so both sides read the same.
const ISSUE_BODY = `${SHIFT_HOME_MARK}
The ship plugin's shift (\`/ship:shift\`) keeps this issue. Each pass edits its one snapshot comment below: the builds it is watching, the decisions waiting for the owner, its recent recoveries and the copies ready to try. The Ship dashboard reads that comment for its Shift panel.

Leave the issue open: the shift finds it by the marker above and its author, and makes a new one when it can't.
`;
const lines = (stdout) => String(stdout ?? "").split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });

// Writes the snapshot comment (snapshotComment's body) on home's Ship shift issue with
// gh(args, input) → {status, stdout} (`gh api`'s arguments): the token's login (`gh api user`), its
// open issue marked SHIFT_HOME_MARK (the lowest number when there are several; created when
// none), then its comment by that login starting with the snapshot marker, edited in place, else
// posted. Anyone else's issue or comment is left. → {issue, comment, edited}, or {why} (a fixed
// sentence, never GitHub's text).
export function writeSnapshot(home, body, gh) {
  const user = gh(["user", "--jq", ".login"]);
  const login = user.stdout?.trim();
  if (user.status !== 0 || !login) return { why: "couldn't read the token's login" };
  const listed = gh(["--paginate", `repos/${home}/issues?state=open&creator=${encodeURIComponent(login)}&per_page=100`, "--jq", ".[] | {number, user: .user.login, body, pr: (.pull_request != null)}"]);
  if (listed.status !== 0) return { why: `couldn't list ${home}'s issues` };
  let issue = lines(listed.stdout)
    .filter((i) => !i.pr && sameLogin(i.user, login) && String(i.body ?? "").includes(SHIFT_HOME_MARK))
    .map((i) => i.number).sort((a, b) => a - b)[0];
  if (issue == null) {
    const made = gh([`repos/${home}/issues`, "--input", "-", "--jq", ".number"], JSON.stringify({ title: "Ship shift", body: ISSUE_BODY }));
    issue = Number(made.stdout?.trim());
    if (made.status !== 0 || !Number.isInteger(issue)) return { why: `couldn't create the Ship shift issue in ${home}` };
  }
  const listedComments = gh(["--paginate", `repos/${home}/issues/${issue}/comments?per_page=100`, "--jq", ".[] | {id, user: .user.login, body}"]);
  if (listedComments.status !== 0) return { why: "couldn't read the Ship shift issue's comments" };
  const mine = lines(listedComments.stdout).find((c) => sameLogin(c.user, login) && String(c.body ?? "").startsWith(SNAPSHOT_PREFIX));
  if (mine) {
    const edited = gh(["-X", "PATCH", `repos/${home}/issues/comments/${mine.id}`, "--input", "-", "--jq", ".id"], JSON.stringify({ body }));
    return edited.status === 0 ? { issue, comment: mine.id, edited: true } : { why: "couldn't edit the snapshot comment" };
  }
  const posted = gh([`repos/${home}/issues/${issue}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body }));
  const id = Number(posted.stdout?.trim());
  return posted.status === 0 && Number.isInteger(id) ? { issue, comment: id, edited: false } : { why: "couldn't post the snapshot comment" };
}

// Whether writing on home would show private repos' builds to people who can't see them: everyone who
// can read home reads the snapshot, and it covers every managed repo. With gh(args) → {status, stdout}:
// home's `private`, then, when home is public, each other managed repo's. → null when home is private or
// every managed repo is public, else why (a fixed sentence). A visibility it can't read counts as private.
export function exposesPrivate(home, repos, gh) {
  const isPrivate = (repo) => {
    const r = gh([`repos/${repo}`, "--jq", ".private"]);
    return r.status === 0 && ["true", "false"].includes(r.stdout.trim()) ? r.stdout.trim() === "true" : null;
  };
  const own = isPrivate(home);
  if (own == null) return `couldn't read ${home}'s visibility`;
  if (own) return null;
  return repos.some((r) => !sameRepo(r, home) && isPrivate(r) !== false) ? `${home} is public and the shift manages private repos` : null;
}

// A PR's body, read with `gh api` (null when there is no PR or it fails): each decision waiting's
// here, and answers.mjs's question for an answer.
export const prBody = (repo, pr) => {
  if (pr == null) return null;
  const r = spawnSync(process.env.SHIP_GH || "gh", ["api", `repos/${repo}/pulls/${pr}`, "--jq", ".body // \"\""], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

const gh = (args, input) => spawnSync(process.env.SHIP_GH || "gh", ["api", ...args], { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
export const NO_HOME = "No home repo in the config (`/ship:shift install` sets it): no snapshot written.";

function snapshotFromPass(input, config, capFor) {
  const now = new Date();
  const repos = (input.repos ?? []).filter((r) => typeof r?.repo === "string");
  const dirs = shiftDirs();
  const lines = readLog(dirs);
  let lastPass = null;
  try { lastPass = JSON.parse(readFileSync(dirs.lastPass, "utf8")); } catch {}
  const decisions = decisionWaits(repos).map((w) => {
    const pr = buildPr("spec", w.number, repos.find((r) => r.repo === w.repo)?.prs)?.number ?? null;
    return { ...w, pr, body: prBody(w.repo, pr) };
  });
  return snapshotDoc({ now, capNow: capFor(now, config), lastPass, config, notified: readNotified(), repos, builds: gathered(input, now, lines), events: logEvents(lines), decisions, copies: readCopies() });
}

// The one line the command prints: written, no home repo, or `Snapshot not written: <why>` (a fixed
// sentence: no GitHub or pass text in it).
function snapshotLine(capFor) {
  const notWritten = (why) => `Snapshot not written: ${why}`;
  let config;
  try { config = readConfig(); } catch { return notWritten("couldn't read the shift's config"); }
  if (!config.home) return NO_HOME;
  let body;
  try {
    body = snapshotComment(snapshotFromPass(JSON.parse(readFileSync(0, "utf8") || "{}"), config, capFor));
  } catch { return notWritten("couldn't build it from the pass's state"); }
  if (body == null) return notWritten("it is over GitHub's comment limit even with no recoveries");
  const exposed = exposesPrivate(config.home, config.repos, gh);
  if (exposed) return notWritten(exposed);
  const r = writeSnapshot(config.home, body, gh);
  return r.why ? notWritten(r.why) : `Snapshot written to ${config.home}#${r.issue} (comment ${r.comment}, ${r.edited ? "edited" : "posted"}).`;
}

// Prints snapshotLine's line and exits 0 whatever happens, so the pass goes on.
export function main({ capFor }) {
  let line;
  try { line = snapshotLine(capFor); } catch { line = "Snapshot not written: couldn't read the shift's config"; }
  process.stdout.write(line + "\n");
}
