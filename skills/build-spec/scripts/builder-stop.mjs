#!/usr/bin/env node
// The builder Stop hook (hooks/hooks.json): in a builder session, it blocks the session from ending until every spec
// of the run has its status comment, so a builder never ends silently and looks like a crash.
//
// Input (stdin): Claude Code's Stop hook JSON, {session_id, stop_hook_active, cwd, …}.
// - No builder marker for session_id (builder-marker.mjs), or one that isn't JSON or names no spec: exit 0.
// - stop_hook_active (this stop follows one the hook already blocked): exit 0, so it blocks at most once in a row
//   and can never loop. A builder that ends its turn to wait (CI, a background command) ends it twice.
// - Otherwise, for each spec in the marker's "specs" and not in its "handed_back", it reads the spec issue's comments
//   with `gh api` (from the marker's cwd, so {owner}/{repo} is the builder's repository). A spec is done when a
//   comment by an OWNER, MEMBER or COLLABORATOR, posted since the marker's written_at, carries a
//   `<!-- night-shift {…} -->` status of ready, stuck, no-feedback or environment (in an adjust, with "adjust": <pr>).
//   Any spec not done: stderr "ship builder stop: …" and exit 2.
// - gh missing, unauthenticated or failing, or any internal error: exit 0 (fail open). The hook backs up
//   build-spec's End step; it never keeps a session alive on a guess.

import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readMarker } from "./builder-marker.mjs";

const PREFIX = "ship builder stop: ";
const STATUSES = new Set(["ready", "stuck", "no-feedback", "environment"]);
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const SKEW_MS = 5 * 60 * 1000; // the marker's clock is this machine's, created_at is GitHub's

// The night-shift status JSON in a comment body, or null.
export function statusOf(body = "") {
  const m = String(body).match(/<!--\s*night-shift\s+(\{[\s\S]*?\})\s*-->/);
  if (!m) return null;
  try {
    const json = JSON.parse(m[1]);
    return json && STATUSES.has(json.status) ? json : null;
  } catch {
    return null;
  }
}

const numbers = (list) => (Array.isArray(list) ? list.map(Number).filter(Number.isInteger) : []);

// The marker's specs still waiting for a status comment, or null when a lookup failed.
// fetchComments(spec, since) -> [{created_at, author_association, body}] | null
export function missingSpecs(marker, fetchComments) {
  const handed = numbers(marker.handed_back);
  const since = Date.parse(marker.written_at);
  const adjust = marker.mode === "adjust" && Number.isInteger(marker.pr) ? marker.pr : null;
  const missing = [];
  for (const spec of numbers(marker.specs)) {
    if (handed.includes(spec)) continue;
    const comments = fetchComments(spec, Number.isNaN(since) ? null : new Date(since - SKEW_MS).toISOString());
    if (comments === null) return null;
    const done = comments.some((c) => {
      if (!TRUSTED.has(c?.author_association)) return false;
      if (!Number.isNaN(since) && !(Date.parse(c.created_at) >= since - SKEW_MS)) return false;
      const status = statusOf(c.body);
      return status !== null && (adjust === null || status.adjust === adjust);
    });
    if (!done) missing.push(spec);
  }
  return missing;
}

// {reason} to block ending, or null to allow it.
export function decide(input, { marker, fetchComments }) {
  if (!marker || input?.stop_hook_active === true) return null;
  if (numbers(marker.specs).length === 0) return null; // a marker we can't read names nothing to wait for
  const missing = missingSpecs(marker, fetchComments);
  if (!missing || missing.length === 0) return null;
  const list = missing.map((n) => `#${n}`).join(", ");
  return {
    reason:
      `${PREFIX}no night-shift status comment on ${list} since this run started. Post each spec's status comment ` +
      `(build-spec step 6, an adjust's step 6, or the environment comment) before ending. ` +
      `If a spec ended in a step 3 hand-back, run builder-marker.mjs handback --specs "<n>". ` +
      `If you are ending the turn only to wait (CI, a background command), end it again: this hook blocks once in a row.`,
  };
}

// The spec issue's night-shift comments through `gh api`, or null when gh can't give them.
export function ghComments(dir) {
  return (spec, since) => {
    const query = `per_page=100${since ? `&since=${encodeURIComponent(since)}` : ""}`;
    const r = spawnSync(
      "gh",
      ["api", "--paginate", `repos/{owner}/{repo}/issues/${spec}/comments?${query}`, "--jq", '.[] | select(.body | contains("night-shift")) | {created_at, author_association, body}'],
      { cwd: dir, encoding: "utf8", timeout: 20000 },
    );
    if (r.error || r.status !== 0) return null;
    const out = [];
    for (const line of r.stdout.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        return null;
      }
    }
    return out;
  };
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return 0;
  }
  try {
    const marker = readMarker(input?.session_id);
    if (!marker) return 0;
    const dir = [marker.cwd, input?.cwd].find((d) => typeof d === "string" && existsSync(d)) ?? process.cwd();
    const result = decide(input, { marker, fetchComments: ghComments(dir) });
    if (!result) return 0;
    process.stderr.write(result.reason + "\n");
    return 2;
  } catch {
    return 0;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
