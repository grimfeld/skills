#!/usr/bin/env node
// The builder Stop hook (hooks/hooks.json): in a builder session, it blocks the session from ending until every spec
// of the run has its status comment, so a builder never ends silently and looks like a crash.
//
// Input (stdin): Claude Code's Stop hook JSON, {session_id, stop_hook_active, cwd, …}.
// - No builder marker for session_id (builder-marker.mjs), or one that isn't JSON or names no spec: exit 0.
// - An open wait in the marker ("waiting_until" in the future, from `builder-marker.mjs wait`): exit 0, so the builder
//   can end its turn to wait for CI or a long command. The wait expires on its own (at most 180 minutes).
// - Otherwise, for each spec in the marker's "specs" and not in its "handed_back", it reads the spec issue's comments
//   with `gh api` (from the marker's cwd, so {owner}/{repo} is the builder's repository). A spec is done when a
//   comment by an OWNER, MEMBER or COLLABORATOR, posted since the marker's written_at, carries a
//   `<!-- night-shift {…} -->` status of ready, stuck, no-feedback or environment (in an adjust, with "adjust": <pr>).
//   Any spec not done: stderr "ship builder stop: …" and exit 2, on every stop, also right after a block
//   (stop_hook_active), counting the blocks in a row in the marker's "stop_blocks".
// - No loop: after MAX_BLOCKS_IN_A_ROW blocks in a row it lets the session end, and a wait always does.
// - gh missing, unauthenticated or failing, or any internal error: exit 0 (fail open). The hook backs up
//   build-spec's End step; it never keeps a session alive on a guess.
//
// The status-comment regex and trusted authors are also read in day-shift.mjs (night-shift statuses),
// token-usage.mjs (nightShiftJson) and dashboard's board.mjs; keep them in step.

import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readMarker, updateMarker } from "./builder-marker.mjs";

const PREFIX = "ship builder stop: ";
const STATUSES = new Set(["ready", "stuck", "no-feedback", "environment"]);
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const SKEW_MS = 5 * 60 * 1000; // the marker's clock is this machine's, created_at is GitHub's
export const MAX_BLOCKS_IN_A_ROW = 5;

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
  const written = Date.parse(marker.written_at);
  const cutoff = Number.isNaN(written) ? null : written - SKEW_MS;
  const since = cutoff === null ? null : new Date(cutoff).toISOString();
  const adjust = marker.mode === "adjust" && Number.isInteger(marker.pr) ? marker.pr : null;
  const missing = [];
  for (const spec of numbers(marker.specs)) {
    if (handed.includes(spec)) continue;
    const comments = fetchComments(spec, since);
    if (comments === null) return null;
    const done = comments.some((c) => {
      if (!TRUSTED.has(c?.author_association)) return false;
      if (cutoff !== null && !(Date.parse(c.created_at) >= cutoff)) return false;
      const status = statusOf(c.body);
      return status !== null && (adjust === null || status.adjust === adjust);
    });
    if (!done) missing.push(spec);
  }
  return missing;
}

// {reason, blocks} to block ending (blocks: how many in a row, this one included), or null to allow it.
export function decide(input, { marker, fetchComments, now = Date.now() }) {
  if (!marker) return null;
  if (numbers(marker.specs).length === 0) return null; // a marker we can't read names nothing to wait for
  if (Date.parse(marker.waiting_until) > now) return null; // an open wait; NaN compares false
  const blocks = input?.stop_hook_active === true ? (Number(marker.stop_blocks) || 0) + 1 : 1;
  if (blocks > MAX_BLOCKS_IN_A_ROW) return null;
  const missing = missingSpecs(marker, fetchComments);
  if (!missing || missing.length === 0) return null;
  const list = missing.map((n) => `#${n}`).join(", ");
  return {
    blocks,
    reason:
      `${PREFIX}no night-shift status comment on ${list} since this run started. Post each spec's status comment ` +
      `(build-spec step 6, an adjust's step 6, or the environment comment) before ending. ` +
      `If a spec ended in a step 3 hand-back, run builder-marker.mjs handback --specs "<n>". ` +
      `If you are ending the turn only to wait (CI, a long command), record the wait first: ` +
      `builder-marker.mjs wait --minutes <n> (at most 180; it expires on its own, and unwait clears it when you wake).`,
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
    updateMarker(input.session_id, (m) => { m.stop_blocks = result.blocks; });
    process.stderr.write(result.reason + "\n");
    return 2;
  } catch {
    return 0;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
