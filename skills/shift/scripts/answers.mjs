// Answers from the Ship dashboard (spec #319, ticket #344): the owner answers a stuck spec's crucial
// question on the dashboard, which saves `answers/<owner>~<repo>~<spec>` in its database (#291's
// Data section). Each pass copies each answer it can use into the spec body's `## Owner decisions`,
// in build-spec's Resume format, comments on the spec, resumes the build and deletes the document.
// shift.mjs hands this command line here.
//
//   answers --dir <dir> [--taken <k>] < pass.json
//     <dir>: where the pass saved the `answers` collection (ArtifactData `list` with `out_dir`:
//     <dir>/answers/<doc id>.json). --taken: the resumes Recover started this pass, so the free
//     build slots are those left after them. For each answer it can use (answerPlan), it reads and
//     edits the spec body and comments on the spec itself with `gh api`, so no issue or PR text
//     reaches the pass. Prints {apply: [{id, repo, number, host, session|record, pr, …}], left: [{id, why}]}.
//     The question and the option's text come from the shift's own parse of the PR's Stuck
//     section (stuckQuestion), never from the answer document; free text is the owner's guidance.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { isObject, isRepo, sameRepo, shiftDirs } from "./config.mjs";
import { readLog } from "./log.mjs";
import { decisionWaits } from "./notify.mjs";
import { gathered } from "./supervise.mjs";
import { stuckQuestion } from "./snapshot.mjs";

const KEY = /^(?:answers\/)?([^/~]+)~([^/~]+)~([1-9]\d{0,9})$/;
const TEXT_MAX = 2000; // the dashboard's ANSWER_MAX

// An answer document's id (or path) → {repo, spec}, or null.
export function parseAnswerKey(id) {
  const m = typeof id === "string" ? id.match(KEY) : null;
  return m && isRepo(`${m[1]}/${m[2]}`) ? { repo: `${m[1]}/${m[2]}`, spec: Number(m[3]) } : null;
}

// One line of plain text: no markdown, comment marker or token-shaped text.
const plain = (s, n = 500) => scrub(String(s ?? "").replace(/<!--|-->/g, " ").replace(/[`*#>|<[\]\\]/g, "")).trim().slice(0, n).trim();

// An answer document and the shift's own question (stuckQuestion's) → {line} for Owner decisions,
// or {why} it isn't used.
export function decisionEntry(doc, q) {
  if (!isObject(doc) || typeof doc.answeredAt !== "string" || (doc.option === undefined) === (doc.text === undefined)) return { why: "not an answer: exactly one of option and text, with answeredAt" };
  if (doc.text !== undefined) {
    const text = typeof doc.text === "string" && doc.text.length <= TEXT_MAX ? plain(doc.text) : "";
    return text ? { line: `- Guidance: ${text}` } : { why: "its guidance is blank or too long" };
  }
  const o = (q?.question && q.options) ? q.options.find((x) => x.key === String(doc.option).toLowerCase()) : null;
  return o ? { line: `- ${plain(q.question)}: ${plain(o.text)}` } : { why: `option "${plain(doc.option, 20)}" isn't one of the question's in its PR's Stuck section` };
}

// The spec body with the line at the end of its `## Owner decisions` section (made, when missing,
// just above slice's `<!-- Below this line` comment, else at the end). Nothing else changes; a line
// already there isn't added again. → {body, added}.
export function withDecision(body, line) {
  const lines = String(body ?? "").split("\n");
  const at = lines.findIndex((l) => /^##\s+Owner decisions\s*$/i.test(l.trim()));
  if (at < 0) {
    const below = lines.findIndex((l) => l.startsWith("<!-- Below this line"));
    if (below < 0) return { body: `${lines.join("\n").trimEnd()}\n\n## Owner decisions\n\n${line}\n`, added: true };
    lines.splice(below, 0, "## Owner decisions", "", line, "");
    return { body: lines.join("\n"), added: true };
  }
  const next = lines.findIndex((l, i) => i > at && (/^#{1,2}\s/.test(l) || l.trim().startsWith("<!--")));
  let end = next < 0 ? lines.length : next;
  if (lines.slice(at + 1, end).some((l) => l.trim() === line)) return { body, added: false };
  while (end > at + 1 && !lines[end - 1].trim()) end--;
  lines.splice(end, 0, line);
  return { body: lines.join("\n"), added: true };
}

// The pass's answers ([{id, doc}]) → {apply, left}. Used only for a managed repo this pass reached,
// on a spec whose latest trusted stuck status is a decision (decisionWaits), with a stuck build and
// its PR (builds: classify's) and a free build slot; questionOf(repo, pr) → stuckQuestion's, or null.
export function answerPlan(answers, { repos = [], builds = [], questionOf, free = 0, limitReset = null }) {
  const waits = decisionWaits(repos);
  const plan = { apply: [], left: [] };
  for (const { id, doc } of answers) {
    const k = parseAnswerKey(id);
    const why = !k ? "its key isn't <owner>~<repo>~<spec>"
      : !repos.some((r) => sameRepo(r.repo, k.repo)) ? `${k.repo} isn't a repo this pass reached`
      : !waits.some((w) => sameRepo(w.repo, k.repo) && w.number === k.spec) ? `#${k.spec} isn't spec:stuck on a decision` : null;
    const b = why ? null : builds.find((x) => sameRepo(x.repo, k.repo) && x.number === k.spec && x.state === "stuck" && x.pr);
    const e = b ? decisionEntry(doc, questionOf(b.repo, b.pr)) : { why: why ?? `#${k.spec} has no stuck build with a PR to resume` };
    const wait = e.why ?? (limitReset ? `the usage limit, until ${limitReset}` : free <= 0 ? "no free build slot" : null);
    if (wait) { plan.left.push({ id, why: wait }); continue; }
    free--;
    plan.apply.push({ id, repo: b.repo, number: b.number, host: b.host, ...(b.host === "mac" ? { record: b.record } : { session: b.session }), pr: b.pr, line: e.line, by: plain(doc.by, 100), answeredAt: doc.answeredAt });
  }
  return plan;
}

const gh = (args, input) => spawnSync(process.env.SHIP_GH || "gh", ["api", ...args], { encoding: "utf8", input, maxBuffer: 16 * 1024 * 1024 });

// ctx, from shift.mjs (this script never imports it): slots(input, lines, now) → {free, limitReset}, as Recover's.
export function main(argv, { slots }) {
  const flag = (n) => argv[argv.indexOf(n) + 1];
  const dir = join(flag("--dir") ?? ".", "answers");
  const input = JSON.parse(readFileSync(0, "utf8") || "{}");
  const repos = (input.repos ?? []).filter((r) => isRepo(r?.repo));
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch {}
  // Each file is removed once read, so a later pass never takes an answer its own listing no longer has.
  const answers = files.map((f) => { let doc = null; try { doc = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch {} rmSync(join(dir, f), { force: true }); return { id: f.slice(0, -5), doc }; });
  const now = new Date();
  const lines = readLog(shiftDirs());
  const { free, limitReset } = slots({ repos }, lines, now);
  const questionOf = (repo, pr) => { const r = gh([`repos/${repo}/pulls/${pr}`, "--jq", ".body // \"\""]); return r.status === 0 ? stuckQuestion(r.stdout) : null; };
  const plan = answerPlan(answers, { repos, builds: gathered(input, now, lines), questionOf, free: free - (Number(flag("--taken")) || 0), limitReset });
  const out = { apply: [], left: plan.left };
  for (const a of plan.apply) {
    const read = gh([`repos/${a.repo}/issues/${a.number}`, "--jq", ".body // \"\""]);
    const next = read.status === 0 ? withDecision(read.stdout.replace(/\n$/, ""), a.line) : null;
    const comment = `The owner answered on the Ship dashboard (${a.answeredAt}, by \`${a.by}\`). The shift copied the answer into this spec's Owner decisions and resumes the build on #${a.pr}:\n\n${a.line}\n`;
    const failed = !next ? "couldn't read the spec"
      : next.added && gh(["-X", "PATCH", `repos/${a.repo}/issues/${a.number}`, "--input", "-", "--jq", ".number"], JSON.stringify({ body: next.body })).status !== 0 ? "couldn't edit the spec's body"
      : next.added && gh([`repos/${a.repo}/issues/${a.number}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body: comment })).status !== 0 ? "couldn't comment on the spec" : null;
    if (failed) out.left.push({ id: a.id, why: failed });
    else out.apply.push(a);
  }
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}
