#!/usr/bin/env node
// Queued specs (GLOSSARY.md): the build cap. A repo builds at most N specs at once, N being
// `shipping.md`'s `Build cap:` line (default 3; `none`: no cap). A build session the cap leaves no
// room for relabels its spec `spec:ready` → `spec:queued`, which starts nothing, and ends. A build
// that ends promotes the next queued spec back to `spec:ready`, which starts the build routine again.
//
// The race. Two sessions starting at once could both count N-1 builds and both build. So a session
// claims its place first, by posting its `dispatched` status (the build routine's step "Say you
// started"), and only then counts the claims made **before its own**: GitHub numbers comments in the
// order it creates them, so of two sessions the later one always sees the earlier one's claim, and
// the earlier one never counts the later one. A session builds when fewer than N builds were claimed
// before it. Holding a slot: an open `spec:building` spec (its claim is its latest trusted `dispatched`
// status, or 0, ahead of everyone, when it has none: a build started by hand), and an open `spec:ready`
// spec whose latest dispatch hasn't ended (no report or `not-started` after it). A build whose
// spec is already `spec:building` before this check counts the same way. Only a read that lags behind
// a write just made can let one build too many through, and only for a moment.
//
// Resumes don't take the check: a resumed spec runs under `spec:stuck` until its builder relabels it.
//
// GitHub: through `gh api` with projected --jq fields ($SHIP_GH stands in for gh in tests); comment
// bodies are parsed here, so no body reaches the agent. Only comments by OWNER, MEMBER or
// COLLABORATOR count. shipping.md is the default branch's (contents API), unless --shipping names a file.
//
//   admit --repo <owner/repo> <n> [--shipping <file>]
//     After the session's `dispatched` status on #n. Prints {number, cap, admitted, ahead: [numbers]}.
//     Not admitted: posts a `not-started` status on #n ("queued: …") and relabels it spec:ready →
//     spec:queued (spec:ready removed first, so the add starts no build; a failed add puts spec:ready
//     back), adding {queued: true} or {queued: false, error}.
//   promote --repo <owner/repo> [--shipping <file>]
//     When the repo has a `spec:queued` spec and a free slot (fewer than N open specs `spec:building`
//     or `spec:ready`), relabels the first queued spec spec:queued → spec:ready: `priority:high` first,
//     then the oldest (lowest number). Prints {cap, used, queued: [numbers], promoted: <n>|null, errors}.
//     At most one per run: each build that ends frees one slot. Safe to run twice at once: a spec
//     promoted one too many is queued again by its own session's admit.

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { SHIFT_ENDING_STATUSES, TRUSTED_AUTHORS, statusJson } from "../../shift/scripts/statuses.mjs";

export const READY = "spec:ready";
export const QUEUED = "spec:queued";
export const BUILDING = "spec:building";
export const PRIORITY = "priority:high";
export const DEFAULT_CAP = 3;

// shipping.md's `Build cap:` line → {cap: <n> or null (none), note}. No line, or one that isn't a whole
// number ≥ 1 or `none`, is the default, with a note for the latter.
export function buildCap(shipping) {
  const m = String(shipping ?? "").match(/^\s*[-*]\s*\*\*Build cap:?\*\*:?\s*(.*)$/im);
  if (!m) return { cap: DEFAULT_CAP, note: null };
  const value = m[1].replace(/`/g, "").trim().toLowerCase();
  if (value === "none") return { cap: null, note: null };
  if (/^\d+$/.test(value) && Number(value) >= 1) return { cap: Number(value), note: null };
  return { cap: DEFAULT_CAP, note: `Build cap "${value.slice(0, 40)}" isn't a whole number ≥ 1 or none: using ${DEFAULT_CAP}` };
}

// An issue's claim from its trusted status comments ([{id, status}], any order): the latest dispatch's
// comment id, and whether a report or `not-started` came after it. → {dispatch: id|null, ended}.
export function claimOf(statuses) {
  const sorted = [...(statuses ?? [])].sort((a, b) => a.id - b.id);
  const i = sorted.findLastIndex((s) => s.status === "dispatched");
  if (i < 0) return { dispatch: null, ended: false };
  return { dispatch: sorted[i].id, ended: sorted.slice(i + 1).some((s) => SHIFT_ENDING_STATUSES.includes(s.status)) };
}

// The slots held, other than #me: [{number, labels, claim: claimOf's}] → [{number, at}], at being the claim's
// order (0 for a spec:building spec with no dispatch).
export function holders(issues, me) {
  const out = [];
  for (const i of issues ?? []) {
    if (i.number === me) continue;
    const labels = i.labels ?? [];
    if (labels.includes(BUILDING)) out.push({ number: i.number, at: i.claim?.dispatch ?? 0 });
    else if (labels.includes(READY) && i.claim?.dispatch != null && !i.claim.ended) out.push({ number: i.number, at: i.claim.dispatch });
  }
  return out;
}

// Whether #me builds: fewer than cap slots claimed before its own claim (mine: its dispatch id; none
// yet counts as the latest, so it waits behind every claim it can see). → {admitted, ahead}.
export function admitVerdict({ cap, mine, held }) {
  const at = mine ?? Infinity;
  const ahead = (held ?? []).filter((h) => h.at < at).map((h) => h.number).sort((a, b) => a - b);
  return { admitted: cap === null || ahead.length < cap, ahead };
}

// The queued spec to promote, or null: `priority:high` first, then the lowest number, when used < cap.
export function promotePick({ cap, used, queued }) {
  if (!queued?.length || (cap !== null && used >= cap)) return null;
  const order = [...queued].sort((a, b) => Number(!(a.labels ?? []).includes(PRIORITY)) - Number(!(b.labels ?? []).includes(PRIORITY)) || a.number - b.number);
  return order[0].number;
}

// ---- GitHub, through gh.

const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

function gh(args) {
  const r = spawnSync(process.env.SHIP_GH || "gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${(r.stderr || "").trim().split("\n")[0] || `exit ${r.status}`}`);
  return r.stdout;
}

const lines = (out) => out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

function shippingText(repo, file) {
  if (file) return readFileSync(file, "utf8");
  try {
    return Buffer.from(gh(["api", `repos/${repo}/contents/docs/agents/shipping.md`, "--jq", ".content"]).replace(/\s/g, ""), "base64").toString("utf8");
  } catch {
    return ""; // unreadable: the default cap
  }
}

const labelled = (repo, label) => lines(gh(["api", "--paginate", `repos/${repo}/issues?state=open&labels=${label}&per_page=100`, "--jq",
  ".[] | select(.pull_request == null) | {number, labels: [.labels[].name]}"]));

const TRUSTED = [...TRUSTED_AUTHORS].map((a) => `.author_association == "${a}"`).join(" or ");
function statuses(repo, n) {
  return lines(gh(["api", "--paginate", `repos/${repo}/issues/${n}/comments`, "--jq",
    `.[] | select(${TRUSTED}) | select(.body | test("<!--\\\\s*night-shift")) | {id, body}`]))
    .map((c) => ({ id: c.id, status: statusJson(c.body)?.status ?? null }))
    .filter((s) => s.status);
}

const addLabel = (repo, n, l) => gh(["api", `repos/${repo}/issues/${n}/labels`, "-f", `labels[]=${l}`, "--jq", "length"]);
const removeLabel = (repo, n, l) => gh(["api", "-X", "DELETE", `repos/${repo}/issues/${n}/labels/${l}`, "--jq", "length"]);

// Moves #n from one label to another, `from` removed first; a failed add puts `from` back.
function move(repo, n, from, to) {
  removeLabel(repo, n, from);
  try {
    addLabel(repo, n, to);
  } catch (e) {
    let restored = true;
    try { addLabel(repo, n, from); } catch { restored = false; }
    throw new Error(e.message + (restored ? `; ${from} put back` : `; ${from} not restored: relabel #${n} by hand`));
  }
}

export function admit(repo, n, shippingFile) {
  const { cap, note } = buildCap(shippingText(repo, shippingFile));
  const out = { number: n, cap, admitted: true, ahead: [], ...(note ? { note } : {}) };
  if (cap === null) return out;
  const seen = new Map();
  for (const label of [BUILDING, READY]) for (const i of labelled(repo, label)) seen.set(i.number, i);
  const issues = [...seen.values()].map((i) => (i.number === n ? i : { ...i, claim: claimOf(statuses(repo, i.number)) }));
  const mine = claimOf(statuses(repo, n));
  Object.assign(out, admitVerdict({ cap, mine: mine.ended ? null : mine.dispatch, held: holders(issues, n) }));
  if (out.admitted) return out;
  const reason = `queued: ${out.ahead.length} builds already running (build cap ${cap})`;
  const marker = `<!-- night-shift ${JSON.stringify({ status: "not-started", host: "cloud", reason })} -->`;
  try {
    gh(["api", `repos/${repo}/issues/${n}/comments`, "-f", `body=${marker}\nship: ${reason}: ${out.ahead.map((a) => `#${a}`).join(", ")}. It starts when one of them ends.\n`, "--jq", ".id"]);
    move(repo, n, READY, QUEUED);
    out.queued = true;
  } catch (e) {
    out.queued = false;
    out.error = e.message;
  }
  return out;
}

export function promote(repo, shippingFile) {
  const { cap, note } = buildCap(shippingText(repo, shippingFile));
  const queued = labelled(repo, QUEUED);
  const used = queued.length ? new Set([...labelled(repo, BUILDING), ...labelled(repo, READY)].map((i) => i.number)).size : 0;
  const out = { cap, used, queued: queued.map((q) => q.number).sort((a, b) => a - b), promoted: null, errors: [], ...(note ? { note } : {}) };
  const pick = promotePick({ cap, used, queued });
  if (pick === null) return out;
  try {
    move(repo, pick, QUEUED, READY);
    out.promoted = pick;
  } catch (e) {
    out.errors.push({ number: pick, error: e.message });
  }
  return out;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const repo = flag("--repo");
  if (!repo || !SAFE_REPO.test(repo)) throw new Error("--repo <owner/repo> is required");
  const shipping = flag("--shipping");
  const args = rest.filter((a, j) => !["--repo", "--shipping"].includes(a) && !["--repo", "--shipping"].includes(rest[j - 1]));
  if (cmd === "admit") {
    const n = Number(args[0]?.replace(/^#/, ""));
    if (!Number.isInteger(n) || n <= 0) throw new Error("admit needs a spec number");
    return admit(repo, n, shipping);
  }
  if (cmd === "promote") return promote(repo, shipping);
  throw new Error("usage: queue.mjs admit --repo <owner/repo> <n> [--shipping <file>] | promote --repo <owner/repo> [--shipping <file>]");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (e) {
    console.error(`queue: ${e.message}`);
    process.exit(1);
  }
}
