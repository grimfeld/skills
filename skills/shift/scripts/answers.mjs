// Answers from the Ship dashboard (spec #319, ticket #344): the owner answers a stuck spec's crucial
// question on the dashboard, which saves `answers/<owner>~<repo>~<spec>` in its database (#291's
// Data section). Each pass copies each answer it can use into the spec body's `## Owner decisions`,
// in build-spec's Resume format, comments on the spec, resumes the build and deletes the document.
// On a spec the shift gave up on (the dashboard's tried-twice row), the answer is Retry (one more
// resume the owner grants, ownerRetryComment), Close (the spec and its draft PR closed, applyClose)
// or guidance (copied in as a decision is). shift.mjs hands this command line here.
//
//   answers --dir <dir> [--taken <k>] < pass.json
//     <dir>: where the pass saved the `answers` collection (ArtifactData `list` with `out_dir`:
//     <dir>/answers/<doc id>.json). --taken: the resumes Recover started this pass, so the free
//     build slots are those left after them. For each answer it can use (answerPlan), it reads the
//     spec's body and comments, comments on the spec and edits its body (applyToSpec), posts a
//     Retry's recovery marker (applyRetry) or closes the spec (applyClose) itself with `gh api`,
//     so no issue or PR text reaches the pass. Prints {apply: [{id, repo, number, host, session,
//     pr, retry?}], closed: [{id, repo, number, pr, marked, noted, notes}], left: [{id, why}]}: nothing of the answer
//     document, the spec or the PR, and each `why` a fixed sentence or the key's repo and number.
//     apply's retry is "resume" or "rebuild" for a Retry; closed's pr is the draft PR it closed, or
//     null, marked the specs that waited on it, now spec:stuck, noted those already stuck it
//     commented on, and notes fixed sentences to report.
//     The question and the option's text come from the shift's own parse of the PR's Stuck
//     section (stuckQuestion), never from the answer document; free text is the owner's guidance.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { ANSWERS, ANSWER_MAX, TRIED_OPTIONS, isAnswerKey } from "../../dashboard/scripts/board.mjs";
import { statusComment } from "../../build-spec/scripts/build-spec.mjs";
import { dependsOn } from "../../build-spec/scripts/waiting.mjs";
import { isObject, isRepo, labelNames, sameRepo, shiftDirs } from "./config.mjs";
import { appendLog, readLog } from "./log.mjs";
import { decisionWaits } from "./notify.mjs";
import { ownerRetryComment, recoveryNotes } from "./recover.mjs";
import { TRUSTED_AUTHORS, trustedStatuses } from "./statuses.mjs";
import { buildPr, gathered } from "./supervise.mjs";
import { prBody, stuckQuestion } from "./snapshot.mjs";

const KEY = /^(?:answers\/)?([^/~]+)~([^/~]+)~([1-9]\d{0,9})$/;
// An ISO-8601 UTC time, as the dashboard's answerDoc writes it (Date#toISOString).
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isUtcTime = (v) => typeof v === "string" && UTC_TIME.test(v) && !Number.isNaN(Date.parse(v));
const TRIED = new Set(TRIED_OPTIONS.map((o) => o.key));
// The shift's comment on a spec it wrote an answer into begins so (applyToSpec).
const COMMENT_HEAD = "The owner answered on the Ship dashboard (";
// The shift's comment on a spec it closed for the owner's Close begins so (applyClose).
const CLOSE_HEAD = "The owner closed this spec from the Ship dashboard (";
export const UNCONFIRMED = "Owner decisions has lines the owner hasn't confirmed on the dashboard";

// An answer document's id (or path) → {repo, spec}, or null.
export function parseAnswerKey(id) {
  if (typeof id !== "string" || !isAnswerKey(id.startsWith(`${ANSWERS}/`) ? id : `${ANSWERS}/${id}`)) return null;
  const m = id.match(KEY);
  return m && isRepo(`${m[1]}/${m[2]}`) ? { repo: `${m[1]}/${m[2]}`, spec: Number(m[3]) } : null;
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

// The tried-twice state of a spec:stuck issue (as the pass gathers it): the shift gave up on its
// build, so the dashboard offers Retry, Give guidance and Close. Its latest trusted recovery marker
// (the owner's own Retry markers aside) is `gave-up`, and no trusted status is newer: a build
// since then (a dispatch, a new stuck status) ended it. → {at (the gave-up marker's time), cause,
// retried (an owner Retry marker already follows it: the next pass doesn't post another)}, or null.
export function triedTwiceOf(issue) {
  const notes = recoveryNotes(issue?.comments);
  const gaveUp = notes.filter((n) => n.by !== "owner").at(-1);
  if (gaveUp?.recovery !== "gave-up") return null;
  const at = Date.parse(gaveUp.at);
  if (trustedStatuses(issue).some((s) => Date.parse(s.created_at) > at)) return null;
  return { at: gaveUp.at, cause: gaveUp.cause, retried: notes.some((n) => n.by === "owner" && Date.parse(n.at) > at) };
}

// An answer document's shape: exactly one of option and text, and answeredAt a UTC time. → why, or null.
function shapeWhy(doc) {
  if (!isObject(doc) || (doc.option === undefined) === (doc.text === undefined)) return "not an answer: exactly one of option and text, with answeredAt";
  return isUtcTime(doc.answeredAt) ? null : "not an answer: answeredAt isn't an ISO-8601 UTC time";
}

// Why an answer to a spec the shift gave up on isn't used, or what to do: Retry (resume its open
// PR, else rebuild), Close, or guidance (written into Owner decisions as a decision's answer is).
// → {why} | {retry} | {close} | {build, entry}.
function triedRefusal(k, doc, repo, tried, builds) {
  const shape = shapeWhy(doc);
  if (shape) return { why: shape };
  if (Date.parse(doc.answeredAt) < Date.parse(tried.at)) return { why: "answered before the shift gave up on it" };
  const option = doc.option === undefined ? null : String(doc.option).toLowerCase();
  if (option !== null && !TRIED.has(option)) return { why: "its option isn't Retry or Close" };
  const issue = (repo.stuck ?? []).find((i) => i?.number === k.spec);
  const kind = labelNames(issue).includes("bug") && !labelNames(issue).includes("bug:specced") ? "bug" : "spec";
  const pr = buildPr(kind, k.spec, repo.prs);
  const base = { repo: repo.repo, number: k.spec, by: plain(doc.by, 100), answeredAt: new Date(doc.answeredAt).toISOString() };
  if (option === "close") return { close: { ...base, pr: pr?.draft === true ? pr.number : null } };
  if (option === "retry") {
    if (kind === "bug" && pr) return { why: "a bug with a PR can't be resumed" };
    return { retry: { ...base, cause: tried.cause, pr: pr?.number ?? null, retried: tried.retried } };
  }
  const build = builds.find((x) => sameRepo(x.repo, k.repo) && x.number === k.spec && x.state === "stuck" && x.pr);
  if (!build) return { why: `#${k.spec} has no stuck build with a PR to resume` };
  const entry = decisionEntry(doc, null);
  return entry.why ? { why: entry.why } : { build, entry };
}

// Why one answer isn't used, checked in order, or what to apply it to. ctx: answerPlan's, with
// waits (decisionWaits'). A question the snapshot shows wins over the tried-twice row: a spec
// stuck on a decision is answered as one. → {why}, or {build, entry}, {retry} or {close}.
function refusal(id, doc, { repos, builds, questionOf, waits }) {
  const k = parseAnswerKey(id);
  if (!k) return { why: "its key isn't <owner>~<repo>~<spec>" };
  const repo = repos.find((r) => sameRepo(r.repo, k.repo));
  if (!repo) return { why: `${k.repo} isn't a repo this pass reached` };
  const wait = waits.find((w) => sameRepo(w.repo, k.repo) && w.number === k.spec);
  if (!wait) {
    const issue = (repo.stuck ?? []).find((i) => i?.number === k.spec);
    const tried = issue && labelNames(issue).includes("spec:stuck") ? triedTwiceOf(issue) : null;
    if (tried) return triedRefusal(k, doc, repo, tried, builds);
    const option = isObject(doc) ? String(doc.option).toLowerCase() : "";
    return { why: TRIED.has(option) ? `#${k.spec} isn't spec:stuck with the shift given up on it` : `#${k.spec} isn't spec:stuck on a decision` };
  }
  const build = builds.find((x) => sameRepo(x.repo, k.repo) && x.number === k.spec && x.state === "stuck" && x.pr);
  if (!build) return { why: `#${k.spec} has no stuck build with a PR to resume` };
  const entry = decisionEntry(doc, questionOf(build.repo, build.pr));
  if (entry.why) return { why: entry.why };
  // The stuck status is the question the dashboard shows; an answer older than it answered an earlier one.
  if (Date.parse(doc.answeredAt) < Date.parse(wait.at)) return { why: "answered before the current question" };
  return { build, entry };
}

// The pass's answers ([{id, doc}]) → {apply, retry, close, left}. Used only for a managed repo this
// pass reached, on a spec whose latest trusted stuck status is a decision (decisionWaits), answered
// after that status, with a stuck build and its PR (builds: classify's) and a free build slot;
// or on a spec:stuck spec the shift gave up on (triedTwiceOf), answered after it gave up: Retry
// with a free build slot, Close always, guidance as a decision's answer. questionOf(repo, pr) →
// stuckQuestion's, or null. Each apply entry carries the line, by and answeredAt for applyToSpec,
// each retry and close entry what applyRetry and applyClose need; main prints none of those.
export function answerPlan(answers, { repos = [], builds = [], questionOf, free = 0, limitReset = null }) {
  const ctx = { repos, builds, questionOf, waits: decisionWaits(repos) };
  const plan = { apply: [], retry: [], close: [], left: [] };
  for (const { id, doc } of answers) {
    const r = refusal(id, doc, ctx);
    if (r.close) { plan.close.push({ id, ...r.close }); continue; }
    const why = r.why ?? (limitReset ? `the usage limit, until ${limitReset}` : free <= 0 ? "no free build slot" : null);
    if (why) { plan.left.push({ id, why }); continue; }
    free--;
    if (r.retry) { plan.retry.push({ id, ...r.retry }); continue; }
    const b = r.build;
    plan.apply.push({
      id, repo: b.repo, number: b.number, host: b.host, session: b.session, pr: b.pr,
      line: r.entry.line, by: plain(doc.by, 100), answeredAt: new Date(doc.answeredAt).toISOString(),
    });
  }
  return plan;
}

// The lines the shift itself wrote into Owner decisions: the `- ` lines of its own comments (a trusted
// author's, beginning COMMENT_HEAD). comments: gh's --jq output, one {author_association, body} a line.
function shiftLines(comments) {
  const out = new Set();
  for (const raw of String(comments).split("\n")) {
    let c = null;
    try { c = JSON.parse(raw); } catch { continue; }
    if (!TRUSTED_AUTHORS.has(c?.author_association) || typeof c.body !== "string" || !c.body.startsWith(COMMENT_HEAD)) continue;
    for (const l of c.body.split("\n")) if (l.startsWith("- ")) out.add(l.trim());
  }
  return out;
}

// Writes one apply entry (answerPlan's) into its spec with gh(args, input) → {status, stdout}: reads
// the body and comments, leaves it when Owner decisions holds a line neither the shift wrote nor this
// answer adds, then comments (unless an earlier pass already did) and edits the body, in that order,
// so a failed comment leaves the body as it was and the next pass tries both again. A line already
// there writes nothing. → null when done, else why.
export function applyToSpec(a, gh) {
  const issue = `repos/${a.repo}/issues/${a.number}`;
  const read = gh([issue, "--jq", ".body // \"\""]);
  if (read.status !== 0) return "couldn't read the spec";
  const comments = gh(["--paginate", `${issue}/comments`, "--jq", ".[] | {author_association, body}"]);
  if (comments.status !== 0) return "couldn't read the spec's comments";
  const ours = shiftLines(comments.stdout);
  const body = read.stdout.replace(/\n$/, "");
  if (ownerDecisionLines(body).some((l) => l !== a.line && !ours.has(l))) return UNCONFIRMED;
  const next = withDecision(body, a.line);
  if (!next.added) return null;
  const comment = `${COMMENT_HEAD}${a.answeredAt}, by \`${a.by || "unknown"}\`). The shift copied the answer into this spec's Owner decisions and resumes the build on #${a.pr}:\n\n${a.line}\n`;
  if (!ours.has(a.line) && gh([`${issue}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body: comment })).status !== 0) return "couldn't comment on the spec";
  if (gh(["-X", "PATCH", issue, "--input", "-", "--jq", ".number"], JSON.stringify({ body: next.body })).status !== 0) return "couldn't edit the spec's body";
  return null;
}

// Posts one retry entry's marked comment (ownerRetryComment) on its spec with gh(args, input), unless
// an earlier pass already posted the owner's Retry since the shift gave up (its relabel then failed).
// → {did} when done (did: "resume" or "rebuild"; posted: whether this call commented), else {why}.
export function applyRetry(a, gh) {
  const { did, comment } = ownerRetryComment(a);
  if (a.retried) return { did, posted: false };
  if (gh([`repos/${a.repo}/issues/${a.number}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body: comment })).status !== 0) return { why: "couldn't comment on the spec" };
  return { did, posted: true };
}

// Whether gh's `--jq '.[] | {author_association, body}'` output (one object a line) holds a trusted
// author's comment that test(body) accepts.
function trustedComment(stdout, test) {
  return String(stdout).split("\n").some((raw) => {
    try { const c = JSON.parse(raw); return TRUSTED_AUTHORS.has(c?.author_association) && typeof c.body === "string" && test(c.body); } catch { return false; }
  });
}

// The stuck reason a spec gets when a spec it depends on is closed for the owner's Close.
export const closedDependencyReason = (n) => `its dependency #${Number(n)} was closed by the owner`;
// The comment a dependent already stuck gets instead: its own stuck reason stays.
const closedDependencyNote = (n) => `shift: #${Number(n)}, which this spec depends on, was closed by the owner from the Ship dashboard.`;
// The open specs a closed spec held up that can't build without it and get marked stuck: waiting,
// ready or queued (one past the build cap would be promoted and built). One already stuck keeps its
// reason and gets a comment; a draft, or one building or in review, is reported and left as is.
const MARKED = ["spec:waiting", "spec:ready", "spec:queued"];

// Tells one spec that waits on a closed spec, unless an earlier pass did. A waiting, ready or queued
// one gets a stuck status naming the closed dependency, then spec:stuck on and its MARKED label off, so it shows in Decide instead of waiting for good. One already stuck keeps its own stuck
// reason (a decision it waits on stays shown) and gets a comment naming the closed dependency.
// dep: {number, labels}. → null when done, else why.
function markDependent(a, dep, gh) {
  const issue = `repos/${a.repo}/issues/${dep.number}`;
  const reason = closedDependencyReason(a.number);
  const note = closedDependencyNote(a.number);
  const comments = gh(["--paginate", `${issue}/comments`, "--jq", ".[] | {author_association, body}"]);
  if (comments.status !== 0) return `couldn't read #${dep.number}'s comments`;
  const post = (body) => gh([`${issue}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body })).status === 0;
  if (dep.labels.includes("spec:stuck")) {
    if (trustedComment(comments.stdout, (b) => b.startsWith(note)) || post(`${note} Its own stuck reason above still holds; once that is settled, change its Depends on, or close it too.\n`)) return null;
    return `couldn't comment on #${dep.number}`;
  }
  const status = { status: "stuck", shift: "shift", host: "cloud", pr: null, reason };
  if (!trustedComment(comments.stdout, (b) => b.startsWith("<!-- night-shift ") && b.includes(reason))
    && !post(statusComment(status, `shift: #${a.number}, which this spec depends on, was closed by the owner from the Ship dashboard, so this spec can't be built as it is. Change its Depends on, or close it too.`))) return `couldn't comment on #${dep.number}`;
  if (gh([`${issue}/labels`, "--input", "-", "--jq", "length"], JSON.stringify({ labels: ["spec:stuck"] })).status !== 0) return `couldn't label #${dep.number} spec:stuck`;
  for (const l of MARKED) {
    if (dep.labels.includes(l) && gh(["-X", "DELETE", `${issue}/labels/${encodeURIComponent(l)}`, "--silent"]).status !== 0) return `couldn't remove ${l} from #${dep.number}`;
  }
  return null;
}

// Closes one close entry's spec for the owner, with gh(args, input): a comment saying the owner
// closed it (unless an earlier pass posted it for this answer), its draft PR closed (the branch kept,
// so the work can be picked up again), and the spec closed as not planned. A failed call up to there
// stops, and the next pass tries again (each step skips what is already done). Once the spec is
// closed the answer is done, since a closed spec is no longer one the pass gathers: then the specs
// that wait on it (every open spec one of whose Depends on lines names it, wherever it is, as
// waiting.mjs reads them; the repo's open issues read here) are told
// (markDependent), and its spec:stuck label removed (so the dashboard reads it as neither stuck nor
// landed). Each of those that fails is a note for the pass's report; the spec stays closed.
// → {why}, or {marked (dependents marked stuck), noted (dependents already stuck, commented on),
// left (dependents that are drafts, building or in review), notes}.
export function applyClose(a, gh) {
  const issue = `repos/${a.repo}/issues/${a.number}`;
  const comments = gh(["--paginate", `${issue}/comments`, "--jq", ".[] | {author_association, body}"]);
  if (comments.status !== 0) return { why: "couldn't read the spec's comments" };
  const head = `${CLOSE_HEAD}${a.answeredAt}, by \`${a.by || "unknown"}\`).`;
  const pr = a.pr ? ` and closed its draft PR #${a.pr}, keeping its branch` : "";
  if (!trustedComment(comments.stdout, (b) => b.startsWith(head)) && gh([`${issue}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body: `${head} The shift closed it as not planned${pr}, and marks the specs waiting on it stuck. To build it after all, reopen it and label it \`spec:ready\`.\n` })).status !== 0) return { why: "couldn't comment on the spec" };
  if (a.pr && gh(["-X", "PATCH", `repos/${a.repo}/pulls/${a.pr}`, "--input", "-", "--jq", ".number"], JSON.stringify({ state: "closed" })).status !== 0) return { why: "couldn't close the spec's draft PR" };
  if (gh(["-X", "PATCH", issue, "--input", "-", "--jq", ".number"], JSON.stringify({ state: "closed", state_reason: "not_planned" })).status !== 0) return { why: "couldn't close the spec" };
  const out = { marked: [], noted: [], left: [], notes: [] };
  const open = gh(["--paginate", `repos/${a.repo}/issues?state=open&per_page=100`, "--jq", ".[] | select(.pull_request == null) | {number, labels: [.labels[].name], body}"]);
  if (open.status !== 0) out.notes.push(`couldn't read the repo's open specs: the specs waiting on #${a.number} weren't told`);
  const issues = open.status !== 0 ? [] : String(open.stdout).split("\n").flatMap((raw) => { try { const i = JSON.parse(raw); return Number.isInteger(i?.number) && Array.isArray(i.labels) ? [{ ...i, state: "OPEN" }] : []; } catch { return []; } });
  const deps = issues.filter((i) => i.number !== a.number && i.labels.some((l) => l.startsWith("spec:")) && dependsOn(i.body).includes(a.number)).sort((x, y) => x.number - y.number);
  for (const dep of deps) {
    const { number } = dep;
    const stuck = dep.labels.includes("spec:stuck");
    if (!stuck && !dep.labels.some((l) => MARKED.includes(l))) {
      out.left.push(number);
      out.notes.push(dep.labels.includes("spec:draft") && !dep.labels.some((l) => l === "spec:building" || l === "spec:in-review")
        ? `#${number} depends on it but is a draft: left as is` : `#${number} depends on it but is building or in review: left as it is`);
      continue;
    }
    const why = markDependent(a, dep, gh);
    if (why) out.notes.push(`${why}: tell it by hand that #${a.number} is closed`);
    else (stuck ? out.noted : out.marked).push(number);
  }
  if (gh(["-X", "DELETE", `${issue}/labels/${encodeURIComponent("spec:stuck")}`, "--silent"]).status !== 0) out.notes.push(`couldn't remove spec:stuck from the closed #${a.number}: remove it by hand`);
  return out;
}

// Reads one saved answer file, parses it (null when it can't) and removes it, so a later pass never
// takes an answer its own listing no longer has. → {id, doc}.
export function takeAnswer(dir, file) {
  let doc = null;
  try { doc = JSON.parse(readFileSync(join(dir, file), "utf8")); } catch {}
  rmSync(join(dir, file), { force: true });
  return { id: file.slice(0, -".json".length), doc };
}

const gh = (args, input) => spawnSync(process.env.SHIP_GH || "gh", ["api", ...args], { encoding: "utf8", input, maxBuffer: 16 * 1024 * 1024 });
const PRINTED = ["id", "repo", "number", "host", "session", "pr"];

// ctx, from shift.mjs (this script never imports it): slots(input, lines, now) → {free, limitReset}, as Recover's.
export function main(argv, { slots }) {
  const flag = (n) => argv[argv.indexOf(n) + 1];
  const dir = join(flag("--dir") ?? ".", "answers");
  const input = JSON.parse(readFileSync(0, "utf8") || "{}");
  const repos = (input.repos ?? []).filter((r) => isRepo(r?.repo));
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch {}
  const answers = files.map((f) => takeAnswer(dir, f));
  const now = new Date();
  const lines = readLog(shiftDirs());
  const { free, limitReset } = slots({ repos }, lines, now);
  const questionOf = (repo, pr) => { const body = prBody(repo, pr); return body == null ? null : stuckQuestion(body); };
  const builds = gathered(input, now, lines);
  const plan = answerPlan(answers, { repos, builds, questionOf, free: free - (Number(flag("--taken")) || 0), limitReset });
  const out = { apply: [], closed: [], left: plan.left };
  for (const a of plan.apply) {
    const why = applyToSpec(a, gh);
    if (why) out.left.push({ id: a.id, why });
    else out.apply.push(Object.fromEntries(PRINTED.filter((k) => k in a).map((k) => [k, a[k]])));
  }
  for (const a of plan.retry) {
    const r = applyRetry(a, gh);
    if (r.why) { out.left.push({ id: a.id, why: r.why }); continue; }
    if (r.posted) appendLog(shiftDirs(), { event: "recovery", repo: a.repo, number: a.number, did: r.did, cause: a.cause, attempt: 0, why: "the owner's Retry on the Ship dashboard" }, now);
    const b = builds.find((x) => sameRepo(x.repo, a.repo) && x.number === a.number);
    out.apply.push({ id: a.id, repo: a.repo, number: a.number, host: b?.host ?? "cloud", session: b?.session ?? null, pr: a.pr, retry: r.did });
  }
  for (const a of plan.close) {
    const r = applyClose(a, gh);
    if (r.why) out.left.push({ id: a.id, why: r.why });
    else out.closed.push({ id: a.id, repo: a.repo, number: a.number, pr: a.pr, marked: r.marked, noted: r.noted, notes: r.notes });
  }
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}
