// Answers from the Ship dashboard (spec #319, ticket #344; carried as comments since #403): the owner
// answers a stuck spec's crucial question on the dashboard, which posts a comment on the spec starting
// "<!-- ship:answer {json} -->" (the dashboard's board.mjs, answerComment and parseAnswer). Each pass copies
// each answer it can use into the spec body's `## Owner decisions`, in build-spec's Resume format, and
// resumes the build; once the resume has started, it replies on the spec that it did (COPIED_MARK, naming
// the answer comment's id). It never deletes the owner's comment: an answer with such a reply is done, and
// one without is offered again on the next pass when its resume failed, or, when the resume started but
// the reply failed, gets its reply then: from the shift's own record of it (PENDING_FILE, written when the
// answer is applied and marked started by answer-copied, whatever the build's state since), else from the
// spec's statuses (resumedWaits). shift.mjs hands these command lines here.
//
//   answers [--taken <k>] < pass.json
//     --taken: the resumes Recover started this pass, so the free build slots are those left after them.
//     It makes its own `gh api` calls, so no issue, comment or PR text reaches the pass: the token's login
//     (`gh api user`), then the started copied replies not posted yet (retryPending),
//     then, for each spec stuck on a decision (decisionWaits), its comments. Only unedited
//     comments by that login count (ignoring case): anyone can comment on a public repo; an edited newest
//     answer is left (EDITED). For each answer it can use (answerPlan), it writes its line into the spec's
//     body, unless it is already there (applyToSpec), and records the reply it will owe (PENDING_FILE,
//     with its line, not started). It also reads the comments of each spec resumed from a
//     decision (resumedWaits) and posts the copied reply an answer older than the resume lacks, as
//     answer-copied does (postCopied), else leaves it with why. Prints {apply: [{repo, number, host, session|record, pr, comment}], left: [{repo,
//     number, why}]}: nothing of the answer, the spec or the PR but the answer comment's id, and each `why`
//     a fixed sentence. The question and the option's text come from the shift's own parse of the PR's
//     Stuck section (stuckQuestion), never from the comment; free text is the owner's guidance.
//
//   answer-copied --repo <owner/repo> --spec <n> --comment <id> --pr <n>
//     Run by the pass once an `apply` entry's resume has started: first marks the reply answers recorded
//     as started (PENDING_FILE), before any GitHub call, then builds and posts the copied reply on the
//     spec (markCopied), naming the answer comment and the line it wrote, and drops the record once
//     posted. So a failure at any step after the mark is retried by every later pass's `answers`, with the
//     recorded line, whatever the build's state by then. Prints
//     {copied, repo, number, comment} and, when nothing was posted, `why` (a fixed sentence). A reply
//     already there isn't posted again.
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { ANSWER_MAX, TRIED_OPTIONS, parseAnswer, sameLogin, unedited } from "../../dashboard/scripts/board.mjs";
import { PRIVATE_FILE, isObject, isRepo, privateDirs, sameRepo, shiftDirs } from "./config.mjs";
import { readLog } from "./log.mjs";
import { decisionWaits, isDecision } from "./notify.mjs";
import { trustedStatuses } from "../../day-shift/scripts/day-shift.mjs";
import { gathered } from "./supervise.mjs";
import { prBody, stuckQuestion } from "./snapshot.mjs";

// An ISO-8601 UTC time, as the dashboard's answerDoc writes it (Date#toISOString).
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isUtcTime = (v) => typeof v === "string" && UTC_TIME.test(v) && !Number.isNaN(Date.parse(v));
const TRIED = new Set(TRIED_OPTIONS.map((o) => o.key));
export const UNCONFIRMED = "Owner decisions has lines the owner hasn't confirmed on the dashboard";

// The shift's reply on a spec whose answer it copied: the marker naming the answer comment's id, then
// what it did and the line it wrote (applyToSpec reads its own replies' lines back).
export const COPIED_MARK = "ship:answer-copied";
const COPIED_RE = new RegExp(`^<!-- ${COPIED_MARK} (\\{[^\\n]*?\\}) -->(\\n|$)`);
export const copiedComment = (answerId, line, pr) =>
  `<!-- ${COPIED_MARK} ${JSON.stringify({ answer: answerId })} -->\nThe shift copied the owner's answer (comment ${answerId}) into this spec's Owner decisions and resumed the build on #${pr}:\n\n${line}\n`;

// The answer comment id a copied reply names, else null.
export function copiedOf(body) {
  const raw = typeof body === "string" ? body.match(COPIED_RE)?.[1] : null;
  let data = null;
  try { data = raw == null ? null : JSON.parse(raw); } catch {}
  return Number.isInteger(data?.answer) ? data.answer : null;
}

// The comments that count: by login and never edited (board.mjs's unedited: people with write access can
// edit anyone's comment while its author stays the same, and the shift never edits an answer or its reply).
const trusted = (comments, login) => (comments ?? []).filter((c) => sameLogin(c?.login, login) && unedited(c));

// A spec's comments ([{id, login, created_at, updated_at, body}], as main reads them) → the newest answer
// comment by login, when it has no unedited copied reply by login: {id, at (its created_at), doc (the
// marker's JSON)}, or {id, at, edited: true} when someone edited it (never used), else null. An older
// answer than the newest is never used: the owner answered again.
export function pendingAnswer(comments, login) {
  const done = new Set(trusted(comments, login).map((c) => copiedOf(c.body)).filter((id) => id != null));
  let best = null;
  for (const c of comments ?? []) {
    if (!sameLogin(c?.login, login)) continue;
    const doc = parseAnswer(c.body);
    if (!doc || !Number.isInteger(c.id) || Number.isNaN(Date.parse(c.created_at))) continue;
    if (!best || Date.parse(c.created_at) > Date.parse(best.at)) best = { id: c.id, at: c.created_at, ...(unedited(c) ? { doc } : { edited: true }) };
  }
  return best && !done.has(best.id) ? best : null;
}
export const EDITED = "the answer comment was edited: answer again on the dashboard";

// One line of plain text: no markdown, comment marker or token-shaped text.
const plain = (s, n = 500) => scrub(String(s ?? "").replace(/<!--|-->/g, " ").replace(/[`*#>|<[\]\\]/g, "")).trim().slice(0, n).trim();

// An answer document and the shift's own question (stuckQuestion's) → {line} for Owner decisions,
// or {why} it isn't used (never the document's text).
export function decisionEntry(doc, q) {
  if (!isObject(doc) || (doc.option === undefined) === (doc.text === undefined)) return { why: "not an answer: exactly one of option and text, with answeredAt" };
  if (!isUtcTime(doc.answeredAt)) return { why: "not an answer: answeredAt isn't an ISO-8601 UTC time" };
  if (doc.text !== undefined) {
    const text = typeof doc.text === "string" && doc.text.length <= ANSWER_MAX ? plain(doc.text) : "";
    return text ? { line: `- Guidance: ${text}` } : { why: "its guidance is blank or too long" };
  }
  const o = (q?.question && q.options) ? q.options.find((x) => x.key === String(doc.option).toLowerCase()) : null;
  return o ? { line: `- ${plain(q.question)}: ${plain(o.text)}` } : { why: "its option isn't one of the question's in its PR's Stuck section" };
}

// The `## Owner decisions` section of a spec body: its heading's index and the index its section ends
// at (the next heading of level 1 or 2, or a `<!--` line), or null without one.
function ownerSection(lines) {
  const at = lines.findIndex((l) => /^##\s+Owner decisions\s*$/i.test(l.trim()));
  if (at < 0) return null;
  const next = lines.findIndex((l, i) => i > at && (/^#{1,2}\s/.test(l) || l.trim().startsWith("<!--")));
  return { at, end: next < 0 ? lines.length : next };
}

// The non-blank lines of a spec body's `## Owner decisions` section, trimmed.
export function ownerDecisionLines(body) {
  const lines = String(body ?? "").split("\n");
  const s = ownerSection(lines);
  return s ? lines.slice(s.at + 1, s.end).map((l) => l.trim()).filter(Boolean) : [];
}

// The spec body with the line at the end of its `## Owner decisions` section (made, when missing,
// just above slice's `<!-- Below this line` comment, else at the end). Nothing else changes; a line
// already there isn't added again. → {body, added}.
export function withDecision(body, line) {
  const lines = String(body ?? "").split("\n");
  const s = ownerSection(lines);
  if (!s) {
    const below = lines.findIndex((l) => l.startsWith("<!-- Below this line"));
    if (below < 0) return { body: `${lines.join("\n").trimEnd()}\n\n## Owner decisions\n\n${line}\n`, added: true };
    lines.splice(below, 0, "## Owner decisions", "", line, "");
    return { body: lines.join("\n"), added: true };
  }
  if (lines.slice(s.at + 1, s.end).some((l) => l.trim() === line)) return { body, added: false };
  let end = s.end;
  while (end > s.at + 1 && !lines[end - 1].trim()) end--;
  lines.splice(end, 0, line);
  return { body: lines.join("\n"), added: true };
}

// Why one answer isn't used, checked in order, or what to apply it to. a: {repo, number, at, doc};
// ctx: answerPlan's, with waits (decisionWaits'). → {why}, or {build, entry}.
function refusal(a, { builds, questionOf, waits }) {
  if (isObject(a.doc) && TRIED.has(String(a.doc.option).toLowerCase())) return { why: "retry and close answers aren't applied yet" };
  const wait = waits.find((w) => sameRepo(w.repo, a.repo) && w.number === a.number);
  if (!wait) return { why: `#${a.number} isn't spec:stuck on a decision` };
  const build = builds.find((x) => sameRepo(x.repo, a.repo) && x.number === a.number && x.state === "stuck" && x.pr);
  if (!build) return { why: `#${a.number} has no stuck build with a PR to resume` };
  const entry = decisionEntry(a.doc, questionOf(build.repo, build.pr));
  if (entry.why) return { why: entry.why };
  // The stuck status is the question the dashboard shows; an answer posted before it answered an earlier one.
  if (Date.parse(a.at) < Date.parse(wait.at)) return { why: "answered before the current question" };
  return { build, entry };
}

// The pass's answers ([{repo, number, id, at, doc}], pendingAnswer's for each spec) → {apply, left}. Used
// only on a spec whose latest trusted stuck status is a decision (decisionWaits), posted after that status,
// with a stuck build and its PR (builds: classify's) and a free build slot; questionOf(repo, pr) →
// stuckQuestion's, or null. Each apply entry carries the line and the answer comment's id for applyToSpec;
// main prints neither.
export function answerPlan(answers, { repos = [], builds = [], questionOf, free = 0, limitReset = null }) {
  const ctx = { builds, questionOf, waits: decisionWaits(repos) };
  const plan = { apply: [], left: [] };
  for (const a of answers) {
    const r = refusal(a, ctx);
    const why = r.why ?? (limitReset ? `the usage limit, until ${limitReset}` : free <= 0 ? "no free build slot" : null);
    if (why) { plan.left.push({ repo: a.repo, number: a.number, why }); continue; }
    free--;
    const b = r.build;
    plan.apply.push({
      repo: b.repo, number: b.number, host: b.host, ...(b.host === "mac" ? { record: b.record } : { session: b.session }), pr: b.pr,
      comment: a.id, line: r.entry.line,
    });
  }
  return plan;
}

// The lines the shift itself wrote into Owner decisions: the `- ` lines of its own copied replies (by
// login, unedited).
function shiftLines(comments, login) {
  const out = new Set();
  for (const c of trusted(comments, login)) {
    if (copiedOf(c.body) == null) continue;
    for (const l of c.body.split("\n")) if (l.startsWith("- ")) out.add(l.trim());
  }
  return out;
}

// A spec's body with gh, else null.
function specBody(gh, repo, number) {
  const read = gh([`repos/${repo}/issues/${number}`, "--jq", ".body // \"\""]);
  return read.status === 0 ? read.stdout.replace(/\n$/, "") : null;
}

// Writes one apply entry (answerPlan's) into its spec with gh(args, input) → {status, stdout}; comments:
// the spec's, as main read them; login: the token's. Reads the body, leaves it when Owner decisions holds
// a line neither the shift wrote (its copied replies name those) nor this answer adds, then edits the body
// unless the line is already there. It posts no reply: answer-copied does, once the resume has started
// (markCopied). So a failed edit or a failed resume leaves the answer without a reply, and the next pass
// offers it again; the line it wrote last time is this answer's own, so it neither holds the answer nor
// is written twice. Never deletes or edits a comment. → null when done, else why.
export function applyToSpec(a, { gh, comments, login }) {
  const body = specBody(gh, a.repo, a.number);
  if (body == null) return "couldn't read the spec";
  const ours = shiftLines(comments, login);
  if (ownerDecisionLines(body).some((l) => l !== a.line && !ours.has(l))) return UNCONFIRMED;
  const next = withDecision(body, a.line);
  if (next.added && gh(["-X", "PATCH", `repos/${a.repo}/issues/${a.number}`, "--input", "-", "--jq", ".number"], JSON.stringify({ body: next.body })).status !== 0) return "couldn't edit the spec's body";
  return null;
}

// Posts the copied reply for an answer whose resume has started, with gh; m: {repo, number, comment (the
// answer comment's id), pr}; questionOf(repo, pr) as answerPlan's. The answer comment must be an unedited
// answer by the token's login, and its line (decisionEntry's, rebuilt as answers built it) in the spec's
// Owner decisions, so the reply names only a line the shift wrote. A reply already there isn't posted
// again. → null when the reply is there, else why (a fixed sentence).
export function markCopied(m, { gh, questionOf, env = process.env }) {
  const record = { repo: m.repo, number: m.number, comment: m.comment, pr: m.pr };
  // First, before any GitHub call: the resume has started, so the reply answers recorded is now owed.
  const marked = startPending(record, env);
  const user = gh(["user", "--jq", ".login"]);
  const login = user.status === 0 ? user.stdout.trim() : "";
  if (!login) return "couldn't read the token's login";
  const comments = specComments(m.repo, m.number, gh);
  if (!comments) return "couldn't read the spec's comments";
  // Without a record from answers (one written before records were, or a failed state write), the reply
  // is recorded just before the post, as started.
  const remember = marked ? undefined : (line) => { try { savePending([...readPending(env).filter((p) => !samePending(p, record)), { ...record, line, started: true }], env); } catch {} };
  const why = postCopied(m, { gh, questionOf, comments, login, remember });
  if (why == null) dropPending(record, env);
  return why;
}

// --- copied replies owed but not posted yet, in the shift's own state: ~/.ship/shift/copied-pending.json,
// a list of {repo, number, comment (the answer comment's id), pr, line (the Owner decisions line the
// shift wrote), started}. answers adds one, not started, when it writes an answer's line (recordApplied);
// answer-copied marks it started as its first step, once the resume has started (startPending). Only a
// started record is retried, with its line, so it needs no PR to be rebuilt from: a build stuck again on
// a new question before the next pass still gets its reply. A record without `started` (written before
// the field) counts as started.
export const PENDING_FILE = "copied-pending.json";
const pendingPath = (env) => join(shiftDirs(env).dir, PENDING_FILE);
const samePending = (a, b) => sameRepo(a.repo, b.repo) && a.number === b.number && a.comment === b.comment;
const isPending = (p) => isObject(p) && isRepo(p.repo) && [p.number, p.comment, p.pr].every((n) => Number.isInteger(n) && n > 0)
  && typeof p.line === "string" && p.line.startsWith("- ") && !/[\n\r]/.test(p.line)
  && (p.started === undefined || typeof p.started === "boolean");
const isStarted = (p) => p.started !== false;

// The recorded replies (entries of the wrong shape dropped); [] without the file or when it can't be read.
export function readPending(env = process.env) {
  try {
    const list = JSON.parse(readFileSync(pendingPath(env), "utf8"));
    return Array.isArray(list) ? list.filter(isPending) : [];
  } catch { return []; }
}

// Replaces the list, readable by the owner alone; an empty list removes the file.
export function savePending(list, env = process.env) {
  const file = pendingPath(env);
  if (!list.length) { try { if (existsSync(file)) unlinkSync(file); } catch {} return; }
  privateDirs(shiftDirs(env));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, file);
}

// answers applied an answer's line (an apply entry, a): records the reply it will owe, not started. It
// replaces any record for that answer and any not-started one for the same spec (an answer replaced or
// offered again); a started one for an earlier answer keeps its retry.
export function recordApplied(a, env = process.env) {
  const record = { repo: a.repo, number: a.number, comment: a.comment, pr: a.pr, line: a.line, started: false };
  const keep = readPending(env).filter((p) => !samePending(p, record) && !(isStarted(p) === false && sameRepo(p.repo, a.repo) && p.number === a.number));
  savePending([...keep, record], env);
}

// answer-copied's first step: marks the record answers wrote for this answer started. → true when one
// was marked (or already started), false without one or when the state can't be written.
export function startPending(record, env = process.env) {
  try {
    const list = readPending(env);
    const p = list.find((x) => samePending(x, record));
    if (!p) return false;
    if (!isStarted(p)) savePending(list.map((x) => (x === p ? { ...x, started: true } : x)), env);
    return true;
  } catch { return false; }
}

const dropPending = (record, env = process.env) => {
  const list = readPending(env);
  const left = list.filter((p) => !samePending(p, record));
  if (left.length !== list.length) savePending(left, env);
};

// One recorded reply, with gh; comments: its spec's, login: the token's. Posts it when the answer comment
// is still the login's unedited answer, its line still in Owner decisions and no reply is there yet.
// → {done} (posted, already there, or no longer to post: dropped from the record) and why when not posted.
export function retryOne(p, { gh, comments, login }) {
  const own = trusted(comments, login);
  if (own.some((x) => copiedOf(x.body) === p.comment)) return { done: true };
  if (!own.some((x) => x.id === p.comment && parseAnswer(x.body))) return { done: true, why: "the comment isn't an unedited answer by the token's login" };
  const body = specBody(gh, p.repo, p.number);
  if (body == null) return { done: false, why: "couldn't read the spec" };
  if (!ownerDecisionLines(body).includes(p.line)) return { done: true, why: "the answer's line isn't in the spec's Owner decisions" };
  if (gh([`repos/${p.repo}/issues/${p.number}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body: copiedComment(p.comment, p.line, p.pr) })).status !== 0) return { done: false, why: "couldn't post the copied reply on the spec" };
  return { done: true };
}

// Every started record on a repo of this pass, retried before the pass reads any answer, so the line it
// names counts as the shift's when a new answer arrives. A record not started (its resume hasn't
// started) and a repo left out of the pass keep their records unread.
// → [{repo, number, why}] for each not posted.
export function retryPending(repos, { gh, login, read = specComments, env = process.env }) {
  const left = [];
  const keep = [];
  for (const p of readPending(env)) {
    if (!isStarted(p) || !repos.some((r) => sameRepo(r.repo, p.repo))) { keep.push(p); continue; }
    const comments = read(p.repo, p.number, gh);
    const r = comments ? retryOne(p, { gh, comments, login }) : { done: false, why: "couldn't read the spec's comments" };
    if (!r.done) keep.push(p);
    if (r.why) left.push({ repo: p.repo, number: p.number, why: `its build resumed, but its copied reply can't be posted: ${r.why}` });
  }
  savePending(keep, env);
  return left;
}

// markCopied with the spec's comments and the login already read. remember(line), when given, runs just
// before the post, with the line the reply names.
function postCopied(m, { gh, questionOf, comments, login, remember }) {
  const own = trusted(comments, login);
  const c = own.find((x) => x.id === m.comment);
  const doc = c ? parseAnswer(c.body) : null;
  if (!doc) return "the comment isn't an unedited answer by the token's login";
  if (own.some((x) => copiedOf(x.body) === m.comment)) return null;
  const entry = decisionEntry(doc, questionOf(m.repo, m.pr));
  if (entry.why) return entry.why;
  const body = specBody(gh, m.repo, m.number);
  if (body == null) return "couldn't read the spec";
  if (!ownerDecisionLines(body).includes(entry.line)) return "the answer's line isn't in the spec's Owner decisions";
  remember?.(entry.line);
  if (gh([`repos/${m.repo}/issues/${m.number}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body: copiedComment(m.comment, entry.line, m.pr) })).status !== 0) return "couldn't post the copied reply on the spec";
  return null;
}

const gh = (args, input) => spawnSync(process.env.SHIP_GH || "gh", ["api", ...args], { encoding: "utf8", input, maxBuffer: 16 * 1024 * 1024 });
const PRINTED = ["repo", "number", "host", "session", "record", "pr", "comment"];
const questionOf = (repo, pr) => { const body = prBody(repo, pr); return body == null ? null : stuckQuestion(body); };

// A spec's comments with gh, one {id, login, created_at, updated_at, body} a line; null when the read fails.
function specComments(repo, number, run = gh) {
  const r = run(["--paginate", `repos/${repo}/issues/${number}/comments`, "--jq", ".[] | {id, login: .user.login, created_at, updated_at, body}"]);
  if (r.status !== 0) return null;
  const out = [];
  for (const line of r.stdout.split("\n")) { try { if (line.trim()) out.push(JSON.parse(line)); } catch {} }
  return out;
}

// The specs whose answer's copied reply may be missing although its resume started: those whose latest
// trusted stuck status is a decision and that have a trusted dispatched status after it (the resume's),
// whatever their label (the resumed builder relabels its spec spec:building). → [{repo, number, resumedAt}].
export function resumedWaits(repos) {
  const out = [];
  for (const r of repos ?? []) {
    if (!isRepo(r?.repo)) continue;
    const byNumber = new Map();
    for (const issue of [...(r.issues ?? []), ...(r.stuck ?? [])]) if (Number.isInteger(issue?.number)) byNumber.set(issue.number, issue);
    for (const issue of byNumber.values()) {
      const statuses = trustedStatuses(issue);
      const last = statuses.filter((s) => s.status === "stuck").at(-1);
      if (!last || !isDecision(last.reason)) continue;
      const resume = statuses.filter((s) => s.status === "dispatched" && Date.parse(s.created_at) > Date.parse(last.created_at)).at(-1);
      if (resume) out.push({ repo: r.repo, number: issue.number, resumedAt: resume.created_at });
    }
  }
  return out;
}

// ctx, from shift.mjs (this script never imports it): slots(input, lines, now) → {free, limitReset}, as Recover's.
export function main(argv, { slots }) {
  const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const input = JSON.parse(readFileSync(0, "utf8") || "{}");
  const repos = (input.repos ?? []).filter((r) => isRepo(r?.repo));
  const print = (out) => process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  const user = gh(["user", "--jq", ".login"]);
  const login = user.status === 0 ? user.stdout.trim() : "";
  if (!login) return print({ apply: [], left: [{ why: "couldn't read the token's login" }] });
  // The started records as they stood before the retry: a spec whose reply retryPending handled isn't handled again below.
  const held = readPending().filter(isStarted);
  const out = { apply: [], left: retryPending(repos, { gh, login }) };
  const answers = [];
  const now = new Date();
  const lines = readLog(shiftDirs());
  const builds = gathered(input, now, lines);
  const waits = decisionWaits(repos);
  const resumed = resumedWaits(repos);
  const read = [...waits];
  for (const w of resumed) if (!read.some((x) => sameRepo(x.repo, w.repo) && x.number === w.number)) read.push(w);
  for (const w of read) {
    const comments = specComments(w.repo, w.number);
    if (!comments) { out.left.push({ repo: w.repo, number: w.number, why: "couldn't read the spec's comments" }); continue; }
    const p = pendingAnswer(comments, login);
    if (!p) continue;
    const resume = resumed.find((x) => sameRepo(x.repo, w.repo) && x.number === w.number);
    if (resume && !p.edited && Date.parse(resume.resumedAt) > Date.parse(p.at)) {
      // Recorded by answer-copied: retryPending above posted it or said why not.
      if (held.some((x) => samePending(x, { repo: w.repo, number: w.number, comment: p.id }))) continue;
      // Its resume started after it, but its copied reply wasn't posted (answer-copied failed): post it now,
      // while the PR's Stuck section still holds the question it answered, so its line stays vouched for.
      const pr = builds.find((b) => sameRepo(b.repo, w.repo) && b.number === w.number)?.pr;
      const why = Number.isInteger(pr) ? postCopied({ repo: w.repo, number: w.number, comment: p.id, pr }, { gh, questionOf, comments, login }) : "its build has no PR";
      if (!why) dropPending({ repo: w.repo, number: w.number, comment: p.id });
      if (why) out.left.push({ repo: w.repo, number: w.number, why: `its build resumed, but its copied reply can't be posted: ${why}` });
      continue;
    }
    if (!waits.includes(w)) continue;
    if (p.edited) { out.left.push({ repo: w.repo, number: w.number, why: EDITED }); continue; }
    answers.push({ repo: w.repo, number: w.number, ...p, comments });
  }
  const { free, limitReset } = slots({ repos }, lines, now);
  const plan = answerPlan(answers, { repos, builds, questionOf, free: free - (Number(flag("--taken")) || 0), limitReset });
  out.left.push(...plan.left);
  for (const a of plan.apply) {
    const comments = answers.find((x) => x.id === a.comment)?.comments ?? [];
    const why = applyToSpec(a, { gh, comments, login });
    if (why) { out.left.push({ repo: a.repo, number: a.number, why }); continue; }
    try { recordApplied(a); } catch {}
    out.apply.push(Object.fromEntries(PRINTED.filter((k) => k in a).map((k) => [k, a[k]])));
  }
  print(out);
}

// answer-copied's command line → prints {copied, repo, number, comment[, why]}.
export function copiedMain(argv) {
  const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const repo = flag("--repo");
  const [number, comment, pr] = ["--spec", "--comment", "--pr"].map((n) => Number(flag(n)));
  if (!isRepo(repo) || ![number, comment, pr].every((n) => Number.isInteger(n) && n > 0)) {
    throw new Error("answer-copied takes --repo <owner/repo> --spec <n> --comment <id> --pr <n>, from an answers apply entry");
  }
  const why = markCopied({ repo, number, comment, pr }, { gh, questionOf });
  process.stdout.write(JSON.stringify({ copied: why == null, repo, number, comment, ...(why ? { why } : {}) }, null, 2) + "\n");
}
