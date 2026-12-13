#!/usr/bin/env node
// Waiting specs (GLOSSARY.md): a spec ready to build except that a spec it depends on isn't built
// yet carries `spec:waiting`, never `spec:ready`, so adding a label to it starts no build. This
// script holds the one rule for when such a spec is due, and the relabel that starts it.
//
// A spec's dependencies are the issue numbers on its `**Depends on:**` lines (slice writes one per
// spec; "none" names nothing). A dependency is
//   merged   - its issue is closed as completed (land closes a spec once its PR merges);
//   ready    - its issue is open, `spec:in-review`, and its PR is open and not a draft, from a
//              `spec/<n>-…` branch of this repository;
//   unbuilt  - anything else (still waiting, ready, building, stuck, draft, or closed unplanned).
// A spec is due when every dependency is merged or ready and at most one is still unmerged: a PR
// stacks on one branch only. It then builds on that one's branch (a Stacked spec), or on the
// default branch when all are merged.
//
// GitHub: this script reads issues and PRs itself with `gh api` and projected --jq fields ($SHIP_GH
// stands in for gh in tests), and parses spec bodies in-process, so no body reaches the agent.
//
//   check --repo <owner/repo> <n>
//     Prints {number, due, base, on}: base is the branch to build on (null: the default branch),
//     on is each dependency with its state, for the waiting comment.
//   promote --repo <owner/repo>
//     For each open `spec:waiting` issue that is due: removes `spec:waiting`, then adds
//     `spec:ready`, which starts the repo's build routine (a failed add puts `spec:waiting` back).
//     Prints {promoted, waiting, errors}.
//     Safe to run twice at once: re-adding a label GitHub already shows starts nothing, and a
//     build already started stops at its own guard.

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const WAITING = "spec:waiting";
export const READY = "spec:ready";

// The issue numbers on a body's Depends on lines.
export function dependsOn(body) {
  const out = new Set();
  for (const line of String(body ?? "").split("\n")) {
    const m = line.match(/^\s*(?:[-*]\s*)?\*\*Depends on:?\*\*:?(.*)$/i);
    if (!m) continue;
    for (const n of m[1].matchAll(/#(\d+)\b/g)) out.add(Number(n[1]));
  }
  return [...out].sort((a, b) => a - b);
}

// One dependency's state from its issue ({number, state, state_reason, labels}) and the repo's open PRs.
export function depState(issue, prs) {
  if (!issue) return { state: "unbuilt", label: null, branch: null };
  const labels = issue.labels ?? [];
  const label = labels.find((l) => l.startsWith("spec:")) ?? null;
  if (String(issue.state).toLowerCase() === "closed") {
    return { state: issue.state_reason === "completed" ? "merged" : "unbuilt", label: "closed", branch: null };
  }
  if (labels.includes("spec:in-review")) {
    const pr = (prs ?? []).find((p) => !p.draft && String(p.head).startsWith(`spec/${issue.number}-`));
    if (pr) return { state: "ready", label, branch: pr.head };
  }
  return { state: "unbuilt", label, branch: null };
}

// Whether a spec with these dependency states is due, and the branch it builds on.
export function due(deps) {
  const unmerged = deps.filter((d) => d.state !== "merged");
  const isDue = unmerged.every((d) => d.state === "ready") && unmerged.length <= 1;
  return { due: isDue, base: isDue && unmerged.length ? unmerged[0].branch : null };
}

// ---- GitHub, through gh.

const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

function gh(args) {
  const r = spawnSync(process.env.SHIP_GH || "gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${(r.stderr || "").trim().split("\n")[0] || `exit ${r.status}`}`);
  return r.stdout;
}

const lines = (out) => out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

function readIssue(repo, n) {
  return JSON.parse(gh(["api", `repos/${repo}/issues/${n}`, "--jq",
    "{number, state, state_reason, pr: (.pull_request != null), body, labels: [.labels[].name]}"]));
}

function openPrs(repo) {
  return lines(gh(["api", "--paginate", `repos/${repo}/pulls?state=open&per_page=100`, "--jq",
    ".[] | select(.head.repo.full_name == .base.repo.full_name) | {number, draft, head: .head.ref}"]));
}

function waitingIssues(repo) {
  return lines(gh(["api", "--paginate", `repos/${repo}/issues?state=open&labels=${WAITING}&per_page=100`, "--jq",
    ".[] | select(.pull_request == null) | {number, body}"]));
}

// A spec's verdict, reading each dependency once per run.
function verdict(repo, number, body, prs, cache) {
  const on = dependsOn(body).filter((d) => d !== number).map((d) => {
    if (!cache.has(d)) {
      let issue = null;
      try { issue = readIssue(repo, d); } catch { /* unreadable: unbuilt */ }
      cache.set(d, issue && !issue.pr ? issue : null);
    }
    return { number: d, ...depState(cache.get(d), prs) };
  });
  return { number, ...due(on), on };
}

export function check(repo, n) {
  const issue = readIssue(repo, n);
  return verdict(repo, n, issue.body, openPrs(repo), new Map());
}

export function promote(repo) {
  const prs = openPrs(repo);
  const cache = new Map();
  const result = { promoted: [], waiting: [], errors: [] };
  for (const spec of waitingIssues(repo)) {
    const v = verdict(repo, spec.number, spec.body, prs, cache);
    if (!v.due) { result.waiting.push({ number: v.number, on: v.on.map(({ number, state, label }) => ({ number, state, label })) }); continue; }
    const label = (name) => gh(["api", `repos/${repo}/issues/${spec.number}/labels`, "-f", `labels[]=${name}`, "--jq", "length"]);
    try {
      gh(["api", "-X", "DELETE", `repos/${repo}/issues/${spec.number}/labels/${WAITING}`, "--jq", "length"]);
    } catch (e) {
      result.errors.push({ number: spec.number, error: e.message });
      continue;
    }
    try {
      label(READY);
      result.promoted.push({ number: spec.number, base: v.base });
    } catch (e) {
      // Never leave a spec with neither label: put spec:waiting back, so the next run tries again.
      let restored = true;
      try { label(WAITING); } catch { restored = false; }
      result.errors.push({ number: spec.number, error: e.message + (restored ? "" : `; ${WAITING} not restored: relabel it by hand`) });
    }
  }
  return result;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const i = rest.indexOf("--repo");
  const repo = i >= 0 ? rest[i + 1] : undefined;
  if (!repo || !SAFE_REPO.test(repo)) throw new Error("--repo <owner/repo> is required");
  const args = rest.filter((_, j) => j !== i && j !== i + 1);
  if (cmd === "check") {
    const n = Number(args[0]?.replace(/^#/, ""));
    if (!Number.isInteger(n) || n <= 0) throw new Error("check needs a spec number");
    return check(repo, n);
  }
  if (cmd === "promote") return promote(repo);
  throw new Error("usage: waiting.mjs check --repo <owner/repo> <n> | promote --repo <owner/repo>");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (e) {
    console.error(`waiting: ${e.message}`);
    process.exit(1);
  }
}
