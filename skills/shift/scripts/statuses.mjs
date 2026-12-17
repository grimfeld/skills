// Reading the `<!-- night-shift {…} -->` status comments builds post on their specs (build-spec's End
// step, fix-me's, the build routine's dispatch, the shift's recoveries). The marker keeps its old name:
// open specs and PRs on GitHub carry it. Anyone can comment on a public repository, so only comments by
// someone with write access count.

// Who may write a status.
export const TRUSTED_AUTHORS = Object.freeze(new Set(["OWNER", "MEMBER", "COLLABORATOR"]));
// A status comment's marker; its JSON is group 1.
export const NIGHT_SHIFT_MARK = /<!--\s*night-shift\s+(\{[\s\S]*?\})\s*-->/;

// The statuses that end a build's work on an issue (no-feedback: an adjust that found none).
export const REPORT_STATUSES = Object.freeze(["ready", "stuck", "environment", "no-feedback"]);
// The statuses that end a dispatch for the shift: a report, or `not-started` (a dispatch that never built).
export const SHIFT_ENDING_STATUSES = Object.freeze([...REPORT_STATUSES, "not-started"]);

// The trusted status comments, oldest first: [{status, host, session, created_at, reason, tool, command,
// output, pr}]. host is `cloud` unless the comment says `mac` (older comments may); session a dispatch's
// session id, else null. Older comments' other fields (`shift`, a Mac `record`) are ignored.
export function trustedStatuses(issue) {
  const out = [];
  for (const c of issue?.comments ?? []) {
    if (!TRUSTED_AUTHORS.has(c?.author_association)) continue;
    const m = String(c.body ?? "").match(NIGHT_SHIFT_MARK);
    if (!m) continue;
    let json;
    try { json = JSON.parse(m[1]); } catch { continue; }
    if (json === null || typeof json !== "object" || Array.isArray(json)) continue;
    const text = (v) => (typeof v === "string" ? v : "");
    out.push({
      status: json.status, host: json.host === "mac" ? "mac" : "cloud",
      session: typeof json.session === "string" && json.session ? json.session : null, created_at: c.created_at,
      // An environment status's reason and output are untrusted text (a command and its log line), to scrub before showing.
      reason: text(json.reason), output: text(json.output), tool: text(json.tool), command: text(json.command),
      pr: Number.isInteger(json.pr) ? json.pr : null,
    });
  }
  return out.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

// Why a spec:stuck spec stopped: its latest trusted `stuck` or `environment` status (a build's environment
// failure leaves the spec stuck with only the latter), or null.
export const latestStuck = (issue) => trustedStatuses(issue).findLast((s) => s.status === "stuck" || s.status === "environment") ?? null;

// The latest dispatch, until one of SHIFT_ENDING_STATUSES follows it. → {host, session, created_at} or null.
export function shiftInFlight(issue) {
  const all = trustedStatuses(issue);
  const i = all.findLastIndex((s) => s.status === "dispatched");
  if (i < 0 || all.slice(i + 1).some((s) => SHIFT_ENDING_STATUSES.includes(s.status))) return null;
  const { host, session, created_at } = all[i];
  return { host, session, created_at };
}
