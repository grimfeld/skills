// Answers from the Ship dashboard (spec #319, ticket #344): the owner answers a stuck spec's crucial
// question on the dashboard, which saves `answers/<owner>~<repo>~<spec>` in its database (#291's
// Data section). Each pass copies each answer it can use into the spec body's `## Owner decisions`,
// in build-spec's Resume format, comments on the spec, resumes the build and deletes the document.
// shift.mjs hands this command line here.
//
//   answers --dir <dir> [--taken <k>] < pass.json
//     <dir>: where the pass saved the `answers` collection (ArtifactData `list` with `out_dir`:
//     <dir>/answers/<doc id>.json). --taken: the resumes Recover started this pass, so the free
//     build slots are those left after them. For each answer it can use (answerPlan), it reads the
//     spec's body and comments, comments on the spec and edits its body itself with `gh api`
//     (applyToSpec), so no issue or PR text reaches the pass. Prints {apply: [{id, repo, number,
//     host, session|record, pr}], left: [{id, why}]}: nothing of the answer document, the spec or
//     the PR, and each `why` a fixed sentence or the key's repo and number.
//     The question and the option's text come from the shift's own parse of the PR's Stuck
//     section (stuckQuestion), never from the answer document; free text is the owner's guidance.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { TRUSTED_AUTHORS } from "../../day-shift/scripts/day-shift.mjs";
import { ANSWERS, ANSWER_MAX, TRIED_OPTIONS, isAnswerKey } from "../../dashboard/scripts/board.mjs";
import { isObject, isRepo, sameRepo, shiftDirs } from "./config.mjs";
import { readLog } from "./log.mjs";
import { decisionWaits } from "./notify.mjs";
import { gathered } from "./supervise.mjs";
import { prBody, stuckQuestion } from "./snapshot.mjs";

const KEY = /^(?:answers\/)?([^/~]+)~([^/~]+)~([1-9]\d{0,9})$/;
// An ISO-8601 UTC time, as the dashboard's answerDoc writes it (Date#toISOString).
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isUtcTime = (v) => typeof v === "string" && UTC_TIME.test(v) && !Number.isNaN(Date.parse(v));
const TRIED = new Set(TRIED_OPTIONS.map((o) => o.key));
// The shift's comment on a spec it wrote an answer into begins so (applyToSpec).
const COMMENT_HEAD = "The owner answered on the Ship dashboard (";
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

// Why one answer isn't used, checked in order, or what to apply it to. ctx: answerPlan's, with
// waits (decisionWaits'). → {why}, or {build, entry, wait}.
function refusal(id, doc, { repos, builds, questionOf, waits }) {
  const k = parseAnswerKey(id);
  if (!k) return { why: "its key isn't <owner>~<repo>~<spec>" };
  if (isObject(doc) && TRIED.has(String(doc.option).toLowerCase())) return { why: "retry and close answers aren't applied yet" };
  if (!repos.some((r) => sameRepo(r.repo, k.repo))) return { why: `${k.repo} isn't a repo this pass reached` };
  const wait = waits.find((w) => sameRepo(w.repo, k.repo) && w.number === k.spec);
  if (!wait) return { why: `#${k.spec} isn't spec:stuck on a decision` };
  const build = builds.find((x) => sameRepo(x.repo, k.repo) && x.number === k.spec && x.state === "stuck" && x.pr);
  if (!build) return { why: `#${k.spec} has no stuck build with a PR to resume` };
  const entry = decisionEntry(doc, questionOf(build.repo, build.pr));
  if (entry.why) return { why: entry.why };
  // The stuck status is the question the dashboard shows; an answer older than it answered an earlier one.
  if (Date.parse(doc.answeredAt) < Date.parse(wait.at)) return { why: "answered before the current question" };
  return { build, entry };
}

// The pass's answers ([{id, doc}]) → {apply, left}. Used only for a managed repo this pass reached,
// on a spec whose latest trusted stuck status is a decision (decisionWaits), answered after that
// status, with a stuck build and its PR (builds: classify's) and a free build slot;
// questionOf(repo, pr) → stuckQuestion's, or null. Each apply entry carries the line, by and
// answeredAt for applyToSpec; main prints none of them.
export function answerPlan(answers, { repos = [], builds = [], questionOf, free = 0, limitReset = null }) {
  const ctx = { repos, builds, questionOf, waits: decisionWaits(repos) };
  const plan = { apply: [], left: [] };
  for (const { id, doc } of answers) {
    const r = refusal(id, doc, ctx);
    const why = r.why ?? (limitReset ? `the usage limit, until ${limitReset}` : free <= 0 ? "no free build slot" : null);
    if (why) { plan.left.push({ id, why }); continue; }
    free--;
    const b = r.build;
    plan.apply.push({
      id, repo: b.repo, number: b.number, host: b.host, ...(b.host === "mac" ? { record: b.record } : { session: b.session }), pr: b.pr,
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

// Reads one saved answer file, parses it (null when it can't) and removes it, so a later pass never
// takes an answer its own listing no longer has. → {id, doc}.
export function takeAnswer(dir, file) {
  let doc = null;
  try { doc = JSON.parse(readFileSync(join(dir, file), "utf8")); } catch {}
  rmSync(join(dir, file), { force: true });
  return { id: file.slice(0, -".json".length), doc };
}

const gh = (args, input) => spawnSync(process.env.SHIP_GH || "gh", ["api", ...args], { encoding: "utf8", input, maxBuffer: 16 * 1024 * 1024 });
const PRINTED = ["id", "repo", "number", "host", "session", "record", "pr"];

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
  const plan = answerPlan(answers, { repos, builds: gathered(input, now, lines), questionOf, free: free - (Number(flag("--taken")) || 0), limitReset });
  const out = { apply: [], left: plan.left };
  for (const a of plan.apply) {
    const why = applyToSpec(a, gh);
    if (why) out.left.push({ id: a.id, why });
    else out.apply.push(Object.fromEntries(PRINTED.filter((k) => k in a).map((k) => [k, a[k]])));
  }
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}
