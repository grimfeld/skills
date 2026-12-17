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
// A status comment's marker JSON object, or null (no marker, bad JSON, not an object).
export function statusJson(body) {
  const m = NIGHT_SHIFT_MARK.exec(String(body ?? ""));
  if (!m) return null;
  try {
    const json = JSON.parse(m[1]);
    return json !== null && typeof json === "object" && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

// A comment's build report: the marker JSON when the author has write access and the status is a report, else null.
// The one rule for "this comment is a spec's report", read by build-spec.mjs, builder-stop.mjs and token-usage.mjs.
export function reportOf(comment) {
  if (!TRUSTED_AUTHORS.has(comment?.author_association)) return null;
  const json = statusJson(comment.body);
  return json && REPORT_STATUSES.includes(json.status) ? json : null;
}

// The statuses that end a dispatch for the shift: a report, or `not-started` (a dispatch that never built).
export const SHIFT_ENDING_STATUSES = Object.freeze([...REPORT_STATUSES, "not-started"]);

// The trusted status comments, oldest first: [{status, host, session, created_at, reason, tool, command,
// output, pr, heartbeat, login}]. host is `cloud` unless the comment says `mac` (older comments may); session a
// dispatch's session id, else null; heartbeat the time a running build last refreshed in its dispatched comment
// (heartbeat.mjs), else null; login the comment's author as GitHub reports it (`login`, or `user.login`), else null. Older comments' other fields (`shift`, a Mac `record`) are ignored.
export function trustedStatuses(issue) {
  const out = [];
  for (const c of issue?.comments ?? []) {
    if (!TRUSTED_AUTHORS.has(c?.author_association)) continue;
    const json = statusJson(c.body);
    if (!json) continue;
    const text = (v) => (typeof v === "string" ? v : "");
    out.push({
      status: json.status, host: json.host === "mac" ? "mac" : "cloud",
      session: typeof json.session === "string" && json.session ? json.session : null, created_at: c.created_at,
      // An environment status's reason and output are untrusted text (a command and its log line), to scrub before showing.
      reason: text(json.reason), output: text(json.output), tool: text(json.tool), command: text(json.command),
      pr: Number.isInteger(json.pr) ? json.pr : null,
      heartbeat: typeof json.heartbeat === "string" && !Number.isNaN(Date.parse(json.heartbeat)) ? json.heartbeat : null,
      login: typeof c.login === "string" && c.login ? c.login : typeof c.user?.login === "string" && c.user.login ? c.user.login : null,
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
