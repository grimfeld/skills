// Answers from the Ship dashboard (spec #319, ticket #344; carried as comments since #403): the owner
// answers a stuck spec's crucial question on the dashboard, which posts a comment on the spec starting
// "<!-- ship:answer {json} -->" (the dashboard's board.mjs, answerComment and parseAnswer). Each pass copies
// each answer it can use into the spec body's `## Owner decisions`, in build-spec's Resume format, replies
// on the spec that it did (COPIED_MARK, naming the answer comment's id) and resumes the build. It never
// deletes the owner's comment: an answer with such a reply is done. shift.mjs hands this command line here.
//
//   answers [--taken <k>] < pass.json
//     --taken: the resumes Recover started this pass, so the free build slots are those left after them.
//     It makes its own `gh api` calls, so no issue, comment or PR text reaches the pass: the token's login
//     (`gh api user`), then, for each spec stuck on a decision (decisionWaits), its comments. Only comments
//     by that login count (ignoring case): anyone can comment on a public repo. For each answer it can use
//     (answerPlan), it edits the spec's body and posts the reply (applyToSpec). Prints {apply: [{repo,
//     number, host, session|record, pr}], left: [{repo, number, why}]}: nothing of the answer, the spec
//     or the PR, and each `why` a fixed sentence. The question and the option's text come from the
//     shift's own parse of the PR's Stuck section (stuckQuestion), never from the comment; free text is
//     the owner's guidance.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { ANSWER_MAX, TRIED_OPTIONS, parseAnswer, sameLogin, unedited } from "../../dashboard/scripts/board.mjs";
import { isObject, isRepo, sameRepo, shiftDirs } from "./config.mjs";
import { readLog } from "./log.mjs";
import { decisionWaits } from "./notify.mjs";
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
  `<!-- ${COPIED_MARK} ${JSON.stringify({ answer: answerId })} -->\nThe shift copied the owner's answer (comment ${answerId}) into this spec's Owner decisions and resumes the build on #${pr}:\n\n${line}\n`;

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

// A spec's comments ([{id, login, created_at, updated_at, body}], as main reads them) → the newest unedited
// answer comment by login with no unedited copied reply by login: {id, at (its created_at), doc (the
// marker's JSON)}, else null. An older answer than the newest is never used: the owner answered again.
export function pendingAnswer(comments, login) {
  const own = trusted(comments, login);
  const done = new Set(own.map((c) => copiedOf(c.body)).filter((id) => id != null));
  let best = null;
  for (const c of own) {
    const doc = parseAnswer(c.body);
    if (!doc || !Number.isInteger(c.id) || Number.isNaN(Date.parse(c.created_at))) continue;
    if (!best || Date.parse(c.created_at) > Date.parse(best.at)) best = { id: c.id, at: c.created_at, doc };
  }
  return best && !done.has(best.id) ? best : null;
}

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

// Writes one apply entry (answerPlan's) into its spec with gh(args, input) → {status, stdout}; comments:
// the spec's, as main read them; login: the token's. Reads the body, leaves it when Owner decisions holds
// a line neither the shift wrote nor this answer adds, then edits the body (unless the line is already
// there) and posts the copied reply, in that order: a failed edit posts no reply, so the next pass tries
// again, and a failed reply leaves the line, which the next pass finds and only replies. Never deletes or
// edits a comment. → null when done, else why.
export function applyToSpec(a, { gh, comments, login }) {
  const issue = `repos/${a.repo}/issues/${a.number}`;
  const read = gh([issue, "--jq", ".body // \"\""]);
  if (read.status !== 0) return "couldn't read the spec";
  const ours = shiftLines(comments, login);
  const body = read.stdout.replace(/\n$/, "");
  if (ownerDecisionLines(body).some((l) => l !== a.line && !ours.has(l))) return UNCONFIRMED;
  const next = withDecision(body, a.line);
  if (next.added && gh(["-X", "PATCH", issue, "--input", "-", "--jq", ".number"], JSON.stringify({ body: next.body })).status !== 0) return "couldn't edit the spec's body";
  if (gh([`${issue}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body: copiedComment(a.comment, a.line, a.pr) })).status !== 0) return "couldn't post the copied reply on the spec";
  return null;
}

const gh = (args, input) => spawnSync(process.env.SHIP_GH || "gh", ["api", ...args], { encoding: "utf8", input, maxBuffer: 16 * 1024 * 1024 });
const PRINTED = ["repo", "number", "host", "session", "record", "pr"];

// A spec's comments with gh, one {id, login, created_at, updated_at, body} a line; null when the read fails.
function specComments(repo, number) {
  const r = gh(["--paginate", `repos/${repo}/issues/${number}/comments`, "--jq", ".[] | {id, login: .user.login, created_at, updated_at, body}"]);
  if (r.status !== 0) return null;
  const out = [];
  for (const line of r.stdout.split("\n")) { try { if (line.trim()) out.push(JSON.parse(line)); } catch {} }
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
  const out = { apply: [], left: [] };
  const answers = [];
  for (const w of decisionWaits(repos)) {
    const comments = specComments(w.repo, w.number);
    if (!comments) { out.left.push({ repo: w.repo, number: w.number, why: "couldn't read the spec's comments" }); continue; }
    const p = pendingAnswer(comments, login);
    if (p) answers.push({ repo: w.repo, number: w.number, ...p, comments });
  }
  const now = new Date();
  const lines = readLog(shiftDirs());
  const { free, limitReset } = slots({ repos }, lines, now);
  const questionOf = (repo, pr) => { const body = prBody(repo, pr); return body == null ? null : stuckQuestion(body); };
  const plan = answerPlan(answers, { repos, builds: gathered(input, now, lines), questionOf, free: free - (Number(flag("--taken")) || 0), limitReset });
  out.left.push(...plan.left);
  for (const a of plan.apply) {
    const comments = answers.find((x) => x.id === a.comment)?.comments ?? [];
    const why = applyToSpec(a, { gh, comments, login });
    if (why) out.left.push({ repo: a.repo, number: a.number, why });
    else out.apply.push(Object.fromEntries(PRINTED.filter((k) => k in a).map((k) => [k, a[k]])));
  }
  print(out);
}
