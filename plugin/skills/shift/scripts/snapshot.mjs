// The shift's snapshot for the Ship dashboard (spec #319, ticket #342): each pass writes one
// `shift/snapshot` document to the dashboard's database, in the shape the dashboard's
// validSnapshot (skills/dashboard/scripts/board.mjs) reads, #291's Data section. shift.mjs hands
// this command line here.
//
//   snapshot < pass.json
//     The document, as JSON on stdout, from what the pass gathered (pass.json, as classify and
//     notify read it) and the shift's own files: last-pass.json, the config, notified.json,
//     shift.log and the copies' records. For each crucial decision
//     waiting (notify.mjs's decisionWaits) it reads its PR's body itself with `gh api`, so no PR
//     text reaches the pass, and parses the question from its Stuck section (stuckQuestion).
//     The pass writes the file with the database tool; it never edits it.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { INTERVAL, readConfig, sameRepo, shiftDirs } from "./config.mjs";
import { logEvents, readLog } from "./log.mjs";
import { decisionWaits, readNotified, tokenFailing } from "./notify.mjs";
import { RECOVERY_VERBS, buildPr, gathered } from "./supervise.mjs";
import { readCopies } from "./copies.mjs";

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
// events (shift.log's), queued (each repo's spec:queued issues, from pass.json: [{repo, spec, title}]), capNow (the cap in force now: shift.mjs's capFor, handed over, since this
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
    tryCopies: copies.filter((c) => c.state === "ready").map((c) => ({ repo: c.repo, pr: c.pr, command: `/swe-factory:shift try ${c.repo}#${c.pr}` })),
    // Beyond the dashboard's validSnapshot shape, which allows extra fields: the specs the Build cap holds back.
    queued: repos.flatMap((r) => (r.queued ?? []).filter((i) => Number.isInteger(i?.number)).map((i) => ({ repo: r.repo, spec: i.number, title: clip(i.title, 200) }))),
  };
}

// A PR's body, read with `gh api` (null when there is no PR or it fails): each decision waiting's
// here, and answers.mjs's question for an answer.
export const prBody = (repo, pr) => {
  if (pr == null) return null;
  const r = spawnSync(process.env.SHIP_GH || "gh", ["api", `repos/${repo}/pulls/${pr}`, "--jq", ".body // \"\""], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

export function main({ capFor }) {
  const now = new Date();
  const input = JSON.parse(readFileSync(0, "utf8") || "{}");
  const repos = (input.repos ?? []).filter((r) => typeof r?.repo === "string");
  const dirs = shiftDirs();
  const lines = readLog(dirs);
  let lastPass = null;
  try { lastPass = JSON.parse(readFileSync(dirs.lastPass, "utf8")); } catch {}
  const decisions = decisionWaits(repos).map((w) => {
    const pr = buildPr("spec", w.number, repos.find((r) => r.repo === w.repo)?.prs)?.number ?? null;
    return { ...w, pr, body: prBody(w.repo, pr) };
  });
  const config = readConfig();
  const doc = snapshotDoc({ now, capNow: capFor(now, config), lastPass, config, notified: readNotified(), repos, builds: gathered(input, now, lines), events: logEvents(lines), decisions, copies: readCopies() });
  process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
}
