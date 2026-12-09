// Ship dashboard: sorts one project's specs, designs and PRs by what they need from the owner (Your move)
// and where they stand (the pipeline panels).
// Pure: no dependencies, no DOM. build.mjs inlines it into the page (dropping `export`).
// The labels are the ones docs/agents/shipping.md defines: change them there, change them here.

const HOUR = 3600e3;
const DAY = 24 * HOUR;
// How far back Landed looks. The page reads closed issues from a little before this.
export const LANDED_WINDOW = 7 * DAY;
const WEEK = LANDED_WINDOW;

export function ago(ms) {
  const h = Math.max(0, ms) / HOUR;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${Math.floor(h)} h`;
  return `${Math.floor(h / 24)} d`;
}

// An open PR, and one whose branch lives in the project itself (not a fork: GitHub names ignore case).
export const isOpenPr = (pr) => String(pr?.state).toLowerCase() === "open";
const isOwnPr = (project, pr) => String(pr?.head?.repo?.full_name ?? "").toLowerCase() === project.toLowerCase();

const names = (labels) => (labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
const isSpec = (labels) => names(labels).some((n) => n.startsWith("spec:"));

// A spec's PR: one from the project itself (a fork's PR can claim any spec) whose description
// closes it ("Closes #n", as GitHub reads closing keywords) or whose branch is the night shift's
// spec/<n>-…. An open PR first, else the latest merged one; a PR closed unmerged never. Among
// several, the spec/<n>- branch first. → { number, url } or null.
function specPr(project, n, prs) {
  const { byBranch, byBody } = specPrs(project, n, prs);
  const newestMerged = (list) => list.filter((p) => p.merged_at).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at))[0];
  const hit = byBranch.find(isOpenPr) ?? byBody.find(isOpenPr) ?? newestMerged(byBranch) ?? newestMerged(byBody);
  return hit ? { number: hit.number, url: `https://github.com/${project}/pull/${hit.number}` } : null;
}

// The PRs from the project itself that build spec n: those on its spec/<n>- branch, and those whose
// description closes it. → { byBranch, byBody } (a PR may be in both).
function specPrs(project, n, prs) {
  const closes = new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\\s+#${n}(?!\\d)`, "i");
  const branch = new RegExp(`^spec/${n}-`);
  const own = (prs ?? []).filter((p) => isOwnPr(project, p));
  return { byBranch: own.filter((p) => branch.test(p.head?.ref ?? "")), byBody: own.filter((p) => closes.test(String(p.body ?? ""))) };
}

// A spec's builders' draft PRs: its own-repo open drafts (specPrs'), each once.
function draftPrs(project, n, prs) {
  const { byBranch, byBody } = specPrs(project, n, prs);
  return [...new Set([...byBranch, ...byBody])].filter((p) => p.draft && isOpenPr(p));
}

// The specs whose comments are read for the latest morning page: spec issues, open or closed,
// updated in the last 7 days (a morning comment updates its spec), newest first, at most 3. The
// night shift comments on every spec it collected each morning, so the newest few carry the
// newest page; reading more only costs connector calls.
const MORNING_SPECS = 3;
export function morningSpecs(issues, now) {
  return (issues ?? [])
    .filter((i) => isSpec(i.labels) && now - Date.parse(i.updated_at) < WEEK)
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
    .slice(0, MORNING_SPECS);
}

// A stacked PR: its base branch is the head branch of another open PR in this repo (a fork's
// branch of the same name doesn't count). → that PR's number, or null.
function landsAfter(project, pr, openPrs) {
  const base = pr.base?.ref;
  if (!base) return null;
  const parent = openPrs.find((o) => o.number !== pr.number && o.head?.ref === base && isOwnPr(project, o));
  return parent ? parent.number : null;
}

const FAILED_RUN = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const FAILED_STATUS = new Set(["failure", "error"]);

// The latest run of each check: a cancelled duplicate workflow run is its own check suite, so
// the check-runs endpoint returns it beside the run that replaced it. A check is its name and
// the app that ran it (another app's run of the same name doesn't replace it). Latest is the
// latest `started_at` (a run not started yet is newer than any started one), then the highest
// `id`: the rule references/github.md's `--jq` filters apply. A run with no name is kept as is.
export function latestRuns(runs) {
  const latest = new Map();
  const unnamed = [];
  const started = (r) => r?.started_at ?? "\uffff";
  const newer = (a, b) => started(a) > started(b) || (started(a) === started(b) && Number(a?.id ?? -1) >= Number(b?.id ?? -1));
  for (const r of runs ?? []) {
    if (!r?.name) { unnamed.push(r); continue; }
    const check = `${r.name}\u0000${r.app?.id ?? ""}`;
    if (!latest.has(check) || newer(r, latest.get(check))) latest.set(check, r);
  }
  return [...latest.values(), ...unnamed];
}

// The first failing check, as Unblock names it: a check run (by its latest run) first, else a commit
// status other than ship. → { name (the run's name or the status's context; null for a run with no
// name), cause (its conclusion or state in words: "failure", "timed out") }, or null when none fails.
export function failingCheck(check) {
  const run = latestRuns(check?.check_runs).find((r) => FAILED_RUN.has(r?.conclusion));
  if (run) return { name: run.name ?? null, cause: run.conclusion.replace(/_/g, " ") };
  const status = (check?.statuses ?? []).find((s) => s?.context !== "ship" && FAILED_STATUS.has(s?.state));
  return status ? { name: typeof status.context === "string" ? status.context : null, cause: status.state } : null;
}

// The review section, as far as it can be believed. Anyone who can edit a PR's description can
// write one, so a fork's PR gets none, and a review of an older commit than the PR's head is
// out of date: its links stay, its verdict, tone, line and risk count go.
function trustedReview(project, pr) {
  const review = isOwnPr(project, pr) ? parseReview(pr.body) : null;
  if (!review) return null;
  const sha = String(pr.head?.sha ?? "").toLowerCase();
  const outOfDate = !review.head || !sha.startsWith(review.head);
  return outOfDate ? { ...review, verdict: null, tone: null, line: null, risks: null, outOfDate } : { ...review, outOfDate };
}

// What a PR row or item shows of a PR: its review (trustedReview), the label step it offers (prAction)
// and the PR it is stacked on (landsAfter). openPrs: the project's open PRs. → { review, action, landsAfter }.
export function prFacts(project, pr, openPrs) {
  const review = trustedReview(project, pr);
  return { review, action: prAction(pr, review), landsAfter: isOpenPr(pr) ? landsAfter(project, pr, openPrs) : null };
}

// The label step a PR offers, the two /ship:land takes (skills/land/SKILL.md): Approve on an open,
// ready PR with `pr-reviewed` and without `ship`, and not one already sent back (changes-requested);
// Un-approve on an open PR carrying `ship`. Approve also needs a
// review the page believes (review: trustedReview's answer): without one, or with one of an older
// head, it is withheld ("review-first") until the PR is reviewed again. pr: as list_pull_requests or
// pull_request_read get give it. → "approve", "review-first", "unapprove" or null.
export function prAction(pr, review) {
  if (!isOpenPr(pr)) return null;
  const l = new Set(names(pr.labels));
  if (l.has(SHIP_LABEL)) return "unapprove";
  if (pr.draft || !l.has("pr-reviewed") || l.has("changes-requested")) return null;
  return review && !review.outOfDate ? "approve" : "review-first";
}

// A repo as typed or pasted (owner/name, or its github.com URL, with or without .git) → "owner/name",
// or null when it isn't one.
const REPO = /^[\w.-]+\/[\w.-]+$/;
export function normaliseRepo(input) {
  const full = String(input ?? "").trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  return REPO.test(full) ? full : null;
}

// The dashboard's projects: each list in turn, each repo once (GitHub names ignore case).
export function mergeProjects(...lists) {
  const seen = new Map();
  for (const full of lists.flat()) if (full && !seen.has(full.toLowerCase())) seen.set(full.toLowerCase(), full);
  return [...seen.values()];
}

// get_file_contents rejects with tool_error both for a missing file and for a GitHub hiccup.
// True only for the missing-file answer, so a repo is "not set up" only when GitHub says so.
const MISSING_FILE = /\b404\b|not found|does not exist|does not point to a file/i;
export function isMissingFile(error) {
  return error?.code === "tool_error" && MISSING_FILE.test(String(error?.message ?? ""));
}

// A check run not yet completed, or a commit status other than `ship` still pending.
const stillRunning = (c) => !!c && (
  latestRuns(c.check_runs).some((r) => r?.status && r.status !== "completed") ||
  (c.statuses ?? []).some((s) => s?.context !== "ship" && s?.state === "pending"));

// Whether a ready PR's checks are read now. prevRead is { updatedAt, pending } from the last read
// (undefined if none), check what it returned ({ check_runs, statuses } or { unknown: true }).
// A read in flight is never doubled. Otherwise the PR is read when never read, on Refresh, when it
// changed since (updated_at moved), when the last read failed, when a check was still running
// (a check finishing doesn't move updated_at), or when GitHub was still working out whether it
// conflicts (pull_request_read get's mergeable_state "unknown", kept on check).
export function needsCheckRead(prevRead, check, pr, refresh) {
  if (prevRead?.pending) return false;
  return !prevRead || refresh || prevRead.updatedAt !== pr.updated_at || !check || Boolean(check.unknown) || stillRunning(check) ||
    check.mergeable_state === "unknown";
}

// Whether a recent spec's comments are read now, for its morning-page link. prevRead is
// { updatedAt, pending, failed } from the last read (undefined if none). A read in flight is never
// doubled. Otherwise the spec is read when never read, when it changed since (a new comment moves
// updated_at) or when the last read failed.
export function needsCommentRead(prevRead, issue) {
  if (prevRead?.pending) return false;
  return !prevRead || prevRead.failed || prevRead.updatedAt !== issue.updated_at;
}

// ---- Row and item details, parsed from text other skills write. Each parser follows a format another
// skill owns (named above it): when that format changes, change the parser.
// Bodies and comments are anyone's text: a link is kept only when it is https, and the links that
// are always claude.ai artifacts (full report, design, morning page) only when they are on claude.ai.
const CLAUDE = ["claude.ai"];

// hosts, when given, is the list of hostnames the link may point at (exactly, no subdomains).
export function safeUrl(text, hosts) {
  try {
    const url = new URL(String(text ?? "").trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return !hosts || hosts.includes(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

const linkTo = (text, label, hosts) => safeUrl(text.match(new RegExp(`\\[${label}\\]\\(([^)\\s]+)\\)`))?.[1], hosts);

// The lines under a "## <name>" (or "### <name>") heading, up to the next heading or HTML comment.
function section(text, heading) {
  const lines = String(text ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => heading.test(l.trim()));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,6}\s|^<!--|^<details|^<sub>/.test(l.trim()));
  return end < 0 ? rest : rest.slice(0, end);
}

// Top-level list items ("- ", "* ", "1. "), sub-items left out.
const topItems = (lines) => lines.filter((l) => /^ ?([-*+]|\d+[.)])\s+\S/.test(l)).map((l) => l.replace(/^ ?([-*+]|\d+[.)])\s+/, ""));

// The text between a section's "<!-- <name>:start -->" and "<!-- <name>:end -->" markers, or null without both.
function marked(body, name) {
  const text = String(body ?? "");
  const start = `<!-- ${name}:start -->`;
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(`<!-- ${name}:end -->`, from);
  return to < 0 ? null : text.slice(from + start.length, to);
}

// pr-review's section in a PR description (skills/pr-review/scripts/render-report.py, render_pr):
// between its markers (marked's "pr-review"), "**<Verdict>.** <headline>", "[Preview](…) · [Full report](…)",
// "### Risks" bullets, where the single "None found: …" bullet means no risks, and a closing
// "<sub>pr-review · head `<sha>` · <date> · …</sub>" naming the commit it reviewed.
// → { verdict, tone, line, risks (null without a Risks heading), head, reportUrl, previewUrl },
// or null without the section. Anyone who can edit the description can write this section:
// trustedReview decides whether to believe it.
// render-report.py's view(): each verdict and the tone its report colours it with.
const VERDICT_TONE = { "Approve": "good", "Approve with suggestions": "warn", "Changes requested": "bad" };
export function parseReview(body) {
  const review = marked(body, "pr-review");
  if (review === null) return null;
  // The verdict's bold ends in a period; render_pr's "**N decisions made**, see Decisions" line above it doesn't.
  const bold = review.match(/^\*\*(.+?)\.\*\*\s*(.*)$/m) ?? review.match(/^\*\*(?!\d+ decisions? made\*\*)(.+?)\.?\*\*\s*(.*)$/m);
  const items = section(review, /^###\s+Risks\b/i);
  const risks = items ? topItems(items).filter((r) => !/^None found\b/i.test(r)).length : null;
  const verdict = bold ? bold[1] : null;
  return {
    verdict,
    tone: VERDICT_TONE[verdict] ?? null,
    line: bold ? `${bold[1]}.${bold[2] ? ` ${bold[2]}` : ""}` : null,
    risks,
    head: review.match(/<sub>pr-review · head `([0-9a-f]{7,40})`/i)?.[1].toLowerCase() ?? null,
    reportUrl: linkTo(review, "Full report", CLAUDE),
    previewUrl: linkTo(review, "Preview"),
  };
}

// The spec template's "## Open questions" section (skills/spec-me/templates/spec.md): one top-level
// item per open question, or "None". → the count (sub-points not counted; prose that isn't
// "None" counts as one question), or null when the body has no such section.
export function openQuestions(body) {
  const lines = section(body, /^##\s+Open questions\b/i);
  if (!lines) return null;
  const text = lines.join("\n").trim();
  if (!text || /^([-*+]\s+)?none\b/i.test(text)) return 0;
  return topItems(lines).length || 1;
}

// A design issue's artifact (skills/design-me/templates/design-issue.md): the first link on its
// "- **Artifact:** <link>" line, bare, in <angle brackets> or as [text](link). → claude.ai URL or null.
export function designLink(body) {
  const line = String(body ?? "").split(/\r?\n/).find((l) => /^\s*[-*]\s+\*\*Artifact:\*\*/i.test(l));
  const value = line?.replace(/^.*?\*\*Artifact:\*\*\s*/i, "") ?? "";
  const link = value.match(/^\[[^\]]*\]\(([^)\s]+)\)/) ?? value.match(/^<([^>\s]+)>/) ?? value.match(/^(\S+)/);
  return link ? safeUrl(link[1], CLAUDE) : null;
}

// The specs a spec waits for: its Slicing section's "- **Depends on:** #<spec>[, #<spec>]" line, as
// /ship:slice writes it (skills/slice/SKILL.md, "Write it down"), "none" when it waits for nothing.
// → the spec numbers, in order; [] for "none", no such line, or a line that isn't one of those.
export function dependsOn(body) {
  const line = (section(body, /^##\s+Slicing\b/i) ?? []).find((l) => /^\s*[-*]\s+\*\*Depends on:\*\*/i.test(l));
  const value = line?.replace(/^.*?\*\*Depends on:\*\*\s*/i, "").trim() ?? "";
  if (!/^#\d+(\s*,\s*#\d+)*$/.test(value)) return [];
  return value.split(",").map((n) => Number(n.trim().slice(1)));
}

// night-shift's morning comment on each spec it collected (skills/night-shift/SKILL.md, morning step 5):
// "<!-- ship:morning-page -->" then "Reviewed on this morning's page: <url>". A new one is posted
// every morning, so the newest is current. comments: issue_read get_comments items
// { body, created_at, author_association }, any order, from any number of specs. Anyone can comment
// on a public repo, so only a comment from someone with write access counts (the night shift posts
// as the user). → { url, at } of the newest with a claude.ai link, or null.
const MORNING_MARK = "<!-- ship:morning-page -->";
const TRUSTED_AUTHORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export function morningPage(comments) {
  let best = null;
  for (const c of comments ?? []) {
    const body = String(c?.body ?? "");
    if (!body.includes(MORNING_MARK) || !TRUSTED_AUTHORS.has(c?.author_association)) continue;
    const url = safeUrl(body.slice(body.indexOf(MORNING_MARK)).match(/page:\s*<?(\S+?)>?(\s|$)/)?.[1], CLAUDE);
    if (url && (!best || Date.parse(c.created_at) > Date.parse(best.at))) best = { url, at: c.created_at };
  }
  return best;
}

// night-shift's status comment on a spec (skills/build-spec/SKILL.md, step 6):
// "<!-- night-shift {"status":…,"pr":…,"reason":…,"decisions":…,"rounds":…} -->", then a line of text.
// Each run posts a new one, so the newest is current. comments: issue_read get_comments items, any
// order. Only a comment from someone with write access counts (as for morningPage), and one whose
// JSON doesn't parse is skipped. Each field is type-checked: anyone with write access can write
// it, and the reason is shown as text, never HTML.
// → { status (string or null), pr, reason (string, "" when none), decisions (non-negative
// integers or null), at }, or null without one.
const STATUS_MARK = /<!--\s*night-shift\s+(\{[^]*?\})\s*-->/;
const wholeCount = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
export function statusComment(comments) {
  let best = null;
  for (const c of comments ?? []) {
    if (!TRUSTED_AUTHORS.has(c?.author_association)) continue;
    const raw = String(c?.body ?? "").match(STATUS_MARK)?.[1];
    const data = raw ? json(raw) : null;
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    if (best && !(Date.parse(c.created_at) > Date.parse(best.at))) continue;
    best = {
      status: typeof data.status === "string" ? data.status : null,
      pr: wholeCount(data.pr),
      reason: typeof data.reason === "string" ? data.reason.trim() : "",
      decisions: wholeCount(data.decisions),
      at: c.created_at,
    };
  }
  return best;
}

// ---- A Review row's evidence (#309): what the owner needs to judge a PR before approving it.

// build-spec's Decisions section (skills/build-spec/scripts/select-feedback.mjs, parseDecisions): its
// numbered "- D<n>: **<choice>**" lines, each number once. → the count, or null when none is numbered.
const NUMBERED_DECISION = /^- D(\d+): \*\*/;
function numberedDecisions(body) {
  const lines = (marked(body, "build:decisions") ?? "").split(/\r?\n/);
  const numbers = new Set(lines.map((l) => l.match(NUMBERED_DECISION)?.[1]).filter(Boolean));
  return numbers.size || null;
}

// The review section's "### Screens" (render-report.py, render_pr): shots and a GIF inline, the
// video as a "[Full video (MP4)](…)" link. → "demo" (a GIF or the video), "screens", or "none".
function reviewMedia(body) {
  const screens = section(marked(body, "pr-review"), /^###\s+Screens\b/i);
  if (!screens) return "none";
  const demo = screens.some((l) => /\]\([^)\s]+\.gif\)|\[Full video \(MP4\)\]\(/i.test(l));
  return demo ? "demo" : "screens";
}

// The Try it section's "- **Manual testing:** needed[ (<reason>)]" line (build-spec, "Try it").
const MANUAL_NEEDED = /^\s*[-*]\s+\*\*Manual testing:\*\*\s*needed\b/i;

// The command that opens the shift's prepared Mac copy of a PR (#302's tryCopies), built from the
// project and number, never copied from the snapshot: the snapshot only says a copy is ready.
function tryCommand(project, number, snapshot) {
  const ready = (snapshot?.tryCopies ?? []).some((c) => c.pr === number && String(c.repo).toLowerCase() === project.toLowerCase());
  return ready ? `/ship:shift try ${project}#${number}` : null;
}

// Where each part is read: GitHub anchors a heading in a PR description by its slug, so a link goes
// to the PR's own "## Decisions made during the build" (select-feedback.mjs's heading), "## Try it"
// and, without the review's Full report (claude.ai only), "## Review" (render_pr's). A section the
// body lacks has no link. The URLs are built from the project and number, never read from the body.
function evidenceLinks(project, number, body) {
  const pr = `https://github.com/${project}/pull/${number}`;
  const review = marked(body, "pr-review");
  return {
    decisions: marked(body, "build:decisions") !== null ? `${pr}#decisions-made-during-the-build` : null,
    tryIt: marked(body, "build:try-it") !== null ? `${pr}#try-it` : null,
    review: review === null ? null : linkTo(review, "Full report", CLAUDE) ?? `${pr}#review`,
  };
}

// reviewEvidence(project, pr, status, snapshot) → a Review row's evidence.
//   pr: as yourMove gets it; status: statusComment's answer for the spec it builds, or null;
//   snapshot: a valid shift snapshot (validSnapshot's), or null.
// Anyone who can edit a fork's PR description can write its sections, so a fork's PR has no
// evidence from its body.
//   decisions: the body's numbered decisions, else the status comment's count, else null
//   media: "demo", "screens" or "none" (reviewMedia)
//   manualTesting: true when the Try it section says manual testing is needed
//   tryIt: whether the body has a Try it section
//   tryCommand: "/ship:shift try <project>#<n>" when the snapshot lists a prepared copy, else null
//   links: { decisions, tryIt, review }, each a URL or null (evidenceLinks)
export function reviewEvidence(project, pr, status, snapshot) {
  const body = isOwnPr(project, pr) ? pr.body : "";
  const tryIt = marked(body, "build:try-it");
  return {
    decisions: numberedDecisions(body) ?? status?.decisions ?? null,
    media: reviewMedia(body),
    manualTesting: (tryIt ?? "").split(/\r?\n/).some((l) => MANUAL_NEEDED.test(l)),
    tryIt: tryIt !== null,
    tryCommand: tryCommand(project, pr.number, snapshot),
    links: evidenceLinks(project, pr.number, body),
  };
}

// ---- Your move: the page's main column, only what needs the owner, grouped by verb in this order.
// Each group: id, title, tone (the page's t-<tone> colour), hint (a few words beside the heading).
// An item lands in one group at most: the first rule, in MOVE_RULES order, that matches it.
export const YOUR_MOVE = [
  { id: "decide", title: "Decide", tone: "stuck", hint: "builds wait on these" },
  { id: "review", title: "Review", tone: "review", hint: "then approve; /ship:land lands it" },
  { id: "finish", title: "Finish a spec", tone: "draft", hint: "the night shift builds only ready specs" },
  { id: "unblock", title: "Unblock", tone: "warn", hint: "builds can't land until fixed" },
  { id: "turn", title: "Turn into specs", tone: "needs", hint: "designs waiting for specs" },
];

// A PR to review: open, ready (not a draft), reviewed, not approved (ship) and not sent back.
export const isReviewPr = (pr) => {
  const l = new Set(names(pr?.labels));
  return isOpenPr(pr) && !pr.draft && l.has("pr-reviewed") && !l.has(SHIP_LABEL) && !l.has("changes-requested");
};

// The spec a PR builds: the n of its own-repo head branch spec/<n>-… (a fork's branch can claim any
// spec). → n, or null.
export function prSpec(project, pr) {
  if (!isOwnPr(project, pr)) return null;
  const n = String(pr?.head?.ref ?? "").match(/^spec\/(\d+)-/)?.[1];
  return n ? Number(n) : null;
}

const prLink = (project, n) => ({ number: n, url: `https://github.com/${project}/pull/${n}` });
const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;

// A row's common fields. what: what to do, in one line; title: the item's own title.
function moveRow(group, kind, project, item, what, since, now) {
  const path = kind === "pr" ? "pull" : "issues";
  return { group, kind, project, number: item.number, title: item.title, url: `https://github.com/${project}/${path}/${item.number}`, what, since, age: ago(now - Date.parse(since)) };
}

// Decide: a stuck spec. Its reason and age come from its latest status comment when that says stuck;
// its PR is specPr's, else the comment's PR number (linked in this repo). When the shift's snapshot
// has a question for it (decisionFor), the question is the what line, the row carries it as ask, and
// its PR is the decision's when it names one.
function decideRow(project, issue, { prs, comments, now, snapshot }) {
  const status = statusComment(comments?.[issue.number]);
  const stuck = status?.status === "stuck" ? status : null;
  const pr = specPr(project, issue.number, prs) ?? (status?.pr != null ? prLink(project, status.pr) : null);
  const reason = stuck?.reason || (pr ? "Stuck: see the PR" : "Stuck: see the spec");
  const row = { ...moveRow("decide", "spec", project, issue, reason, stuck?.at ?? issue.updated_at, now), reason, pr };
  const ask = decisionFor(project, issue.number, snapshot);
  if (!ask) return row;
  const { pr: askPr, ...rest } = ask;
  return { ...row, what: ask.question, pr: askPr ?? pr, ask: { ...rest, since: stuck?.at ?? null } };
}

// Review: a reviewed PR waiting for the owner's verdict, with its evidence (reviewEvidence: the status
// comment is the one on the spec its branch builds, prSpec). decisions: evidence's count, or null.
// The what line names the count and "try it" when there is a Try it section, each only when known.
function reviewRow(project, pr, { prs, comments, now, snapshot }) {
  const openPrs = prs.filter(isOpenPr);
  const spec = prSpec(project, pr);
  const evidence = reviewEvidence(project, pr, spec == null ? null : statusComment(comments?.[spec]), snapshot);
  const steps = [evidence.decisions == null ? null : plural(evidence.decisions, "decision"), evidence.tryIt ? "try it" : null].filter(Boolean);
  const what = steps.length ? `Review: ${steps.join(", ")}, then approve` : "Review, then approve";
  return { ...moveRow("review", "pr", project, pr, what, pr.updated_at, now), decisions: evidence.decisions, evidence, ...prFacts(project, pr, openPrs) };
}

// Finish a spec: a draft. Its open question count (openQuestions), and the command its Continue starts
// (/ship:spec-me #n).
function finishRow(project, issue, { now }) {
  const count = openQuestions(issue.body);
  const what = count ? `Finish the spec: ${plural(count, "open question")}` : "Finish the spec";
  return { ...moveRow("finish", "spec", project, issue, what, issue.updated_at, now), openQuestions: count, command: SKILL_COMMAND.specMe(issue.number) };
}

// Turn into specs: a design ready to become specs. Its design (designLink) and the command its Start
// starts (/ship:design-me #n).
function turnRow(project, issue, { now }) {
  return { ...moveRow("turn", "design", project, issue, `Turn into specs: ${issue.title}`, issue.updated_at, now), designUrl: designLink(issue.body), command: SKILL_COMMAND.designMe(issue.number) };
}

// Unblock: an own-repo ready PR that can't land as it is: a failing check (failingCheck), a conflict
// with its base (pull_request_read get's mergeable_state "dirty", which the page keeps on its checks),
// or both, the check named first. A PR whose checks couldn't be read is none.
const conflictOf = (pr, check) => (check?.mergeable_state === "dirty" ? { base: pr.base?.ref || "its base" } : null);
const isBlocked = (project, pr, check) => isOpenPr(pr) && !pr.draft && isOwnPr(project, pr) && !check?.unknown &&
  (failingCheck(check) !== null || conflictOf(pr, check) !== null);
function unblockRow(project, pr, { checks, now }) {
  const check = failingCheck(checks[pr.number]);
  const conflict = conflictOf(pr, checks[pr.number]);
  const failed = check ? `${check.name ?? "A check"} fails` : null;
  const what = failed && conflict ? `${failed}, and it conflicts with ${conflict.base}`
    : failed ?? `Conflicts with ${conflict.base}: merge ${conflict.base} into it`;
  return { ...moveRow("unblock", "pr", project, pr, what, pr.updated_at, now), check, conflict };
}

const openIssueWith = (label) => (issue) => String(issue.state).toUpperCase() === "OPEN" && names(issue.labels).includes(label);

const MOVE_RULES = {
  issues: [
    { when: openIssueWith("spec:stuck"), row: decideRow },
    { when: openIssueWith("spec:draft"), row: finishRow },
    { when: openIssueWith("design:ready"), row: turnRow },
  ],
  // Unblock before Review: an approval of a PR that fails or conflicts can't land.
  prs: [
    { when: (pr, { project, checks }) => isBlocked(project, pr, checks[pr.number]), row: unblockRow },
    { when: isReviewPr, row: reviewRow },
  ],
};

// yourMove(project, issues, prs, checks, comments, now) → one project's rows, unsorted.
//   project: "owner/name"
//   issues:  list_issues items { number, title, body, state, labels, updated_at }
//   prs:     list_pull_requests items { number, title, body, state, draft, merged_at, labels, updated_at,
//            head: { ref, sha, repo: { full_name } }, base: { ref } }
//   checks:  { [prNumber]: { check_runs, statuses } }, missing for PRs whose checks weren't read (or
//            couldn't be: { unknown: true }), each also carrying pull_request_read get's mergeable_state when read
//   now:     epoch ms
//   comments: { [specNumber]: issue_read get_comments items }, for the specs commentSpecs names
//   snapshot: the shift's snapshot document as read (validated here, once, for every row), or null
// Each row: { group, kind: "spec"|"pr", project, number, title, url, what, since, age }, plus
//   decide: reason (the status comment's, or a fallback), pr ({ number, url } or null), and, only
//     when the snapshot has a question for the spec, ask (decisionFor's, without its pr)
//   review: decisions (a count or null), evidence (reviewEvidence's), and prFacts' review, action and landsAfter
//   finish: openQuestions (a count, or null without the section), command (/ship:spec-me #n)
//   unblock: check ({ name, cause } or null), conflict ({ base } or null): at least one is set
//   turn: designUrl (claude.ai, or null), command (/ship:design-me #n)
export function yourMove(project, issues, prs, checks, comments, now, snapshot = null) {
  const ctx = { project, prs: prs ?? [], checks: checks ?? {}, comments: comments ?? {}, now, snapshot: validSnapshot(snapshot) };
  const place = (rules, item) => { const rule = rules.find((r) => r.when(item, ctx)); return rule ? rule.row(project, item, ctx) : null; };
  return [...(issues ?? []).map((i) => place(MOVE_RULES.issues, i)), ...(prs ?? []).map((p) => place(MOVE_RULES.prs, p))].filter(Boolean);
}

// The rows of every project → the groups that have rows, in YOUR_MOVE's order, each { ...group, rows },
// its rows oldest first (what has waited longest).
export function groupMoves(rows) {
  return YOUR_MOVE.map((g) => ({ ...g, rows: (rows ?? []).filter((r) => r.group === g.id).sort((a, b) => Date.parse(a.since) - Date.parse(b.since)) }))
    .filter((g) => g.rows.length);
}

// ---- Approve selected: with two or more Review rows Approve can run on (action "approve": reviewed
// at their current head), each gets a checkbox, and the selected ones are approved one at a time
// through the page's single-PR Approve. Keys are the PR's action key (pr:<project>#<n>).
export const prKey = (row) => `pr:${row.project}#${row.number}`;
// rows: Your move's rows (the page passes only those its Approve is on for). → the keys that get a checkbox.
export function selectableReviews(rows) {
  const keys = (rows ?? []).filter((r) => r.group === "review" && r.action === "approve").map(prKey);
  return keys.length >= 2 ? keys : [];
}
// selected: a Set of keys. → the rows to approve, in the order shown: selected and still selectable
// (a PR approved, pushed or unreviewed since it was checked has no checkbox, so it isn't run).
export function approveQueue(selected, rows) {
  const open = new Set(selectableReviews(rows));
  return (rows ?? []).filter((r) => open.has(prKey(r)) && selected.has(prKey(r)));
}
// results: one per PR run, { key, number, status, text } from its action state after its Approve
// ("done": approved or already; "error": refused or failed, with why; "running": it was already
// running; none: no outcome). → { ok, text (the count), errors ("#n: why", shown under Approve
// selected), keep (the keys left selected: the ones not approved) }.
const NOT_APPROVED = {
  error: (r) => r.text,
  running: () => "still approving: try again once it's done",
};
export function approveSummary(results) {
  const failed = results.filter((r) => r.status !== "done");
  return {
    ok: !failed.length,
    text: `Approved ${results.length - failed.length} of ${results.length}`,
    errors: failed.map((r) => `#${r.number}: ${NOT_APPROVED[r.status]?.(r) ?? "no outcome: try again"}`),
    keep: failed.map((r) => r.key),
  };
}
// selected: the checked keys; picks: the keys the Review group offers a checkbox now (selectableReviews');
// outcome: Approve selected's last ({ status, ... }) or null. With no checkbox offered, nothing is left
// to choose: the selection empties and a failed run's outcome goes (a success expires after its
// minute; a run in progress is left alone). → { selected, outcome }.
export function settleApprove(selected, picks, outcome) {
  if (picks.size || outcome?.status === "running") return { selected, outcome };
  return { selected: new Set(), outcome: outcome?.status === "error" ? null : outcome };
}

// Open spec:building specs, for the empty column's "N building".
export const buildingCount = (issues) =>
  (issues ?? []).filter((i) => String(i.state).toUpperCase() === "OPEN" && names(i.labels).includes("spec:building")).length;

// The specs whose comments the page reads: morningSpecs' (the morning-page link), every open
// spec:stuck spec (Decide's reason) and the spec of every Review PR (its decision count), each once.
// → [{ number, updated_at }], updated_at being what needsCommentRead compares: the issue's, or, for a
// Review PR's spec missing from the issue lists, the PR's.
export function commentSpecs(project, issues, prs, now) {
  const list = issues ?? [];
  const out = new Map();
  const add = (number, updatedAt) => { if (!out.has(number)) out.set(number, { number, updated_at: updatedAt }); };
  for (const i of morningSpecs(list, now)) add(i.number, i.updated_at);
  for (const i of list) if (String(i.state).toUpperCase() === "OPEN" && names(i.labels).includes("spec:stuck")) add(i.number, i.updated_at);
  for (const p of prs ?? []) {
    const n = isReviewPr(p) ? prSpec(project, p) : null;
    if (n != null) add(n, list.find((i) => i.number === n)?.updated_at ?? p.updated_at);
  }
  return [...out.values()];
}

// ---- Pipeline: the rail's Specs and PRs panels. Every spec and own-repo ready PR in one stage, by
// the labels ship's skills set (docs/agents/shipping.md); designs waiting sit in a strip above Draft.
// Each stage: id (pipeline's key), title, tone (the page's t-<tone> colour). Panels list them in this order.
export const PIPELINE = {
  specs: [
    { id: "draft", title: "Draft", tone: "draft" },
    { id: "stuck", title: "Stuck", tone: "stuck" },
    { id: "ready", title: "Ready", tone: "ready" },
    { id: "building", title: "Building", tone: "flight" },
    { id: "inReview", title: "In review", tone: "review" },
    { id: "landed", title: "Landed 7 d", tone: "landed" },
  ],
  prs: [
    { id: "toReview", title: "To review", tone: "review" },
    { id: "approved", title: "Approved", tone: "landed" },
    { id: "adjusting", title: "Being adjusted", tone: "ready" },
    { id: "blocked", title: "Blocked", tone: "warn" },
  ],
};

// An open spec's stage, by its label; a spec carrying two is in the one that needs the owner first
// (stuck, then draft), else the earlier in the pipeline.
const SPEC_STAGE = [["spec:stuck", "stuck"], ["spec:draft", "draft"], ["spec:ready", "ready"], ["spec:building", "building"], ["spec:in-review", "inReview"]];
// An own-repo ready PR's stage: the first that matches, so a PR is in one at most. Blocked first (an
// approved PR that fails or conflicts can't land), then Approved, Being adjusted, To review (Review's rule).
const PR_STAGE = [
  ["blocked", isBlocked],
  ["approved", (_, pr) => names(pr.labels).includes(SHIP_LABEL)],
  ["adjusting", (_, pr) => names(pr.labels).includes("changes-requested")],
  ["toReview", (_, pr) => isReviewPr(pr)],
];

const emptyPipeline = () => ({
  designs: [],
  specs: Object.fromEntries(PIPELINE.specs.map((s) => [s.id, []])),
  prs: Object.fromEntries(PIPELINE.prs.map((s) => [s.id, []])),
});
const stageNote = (text, url = null) => ({ text, url });
const waited = (a, b) => Date.parse(a.since) - Date.parse(b.since);
const sortStages = (p) => {
  p.designs.sort(waited);
  for (const [id, items] of Object.entries(p.specs)) items.sort(id === "landed" ? (a, b) => waited(b, a) : waited);
  for (const items of Object.values(p.prs)) items.sort(waited);
  return p;
};

// A spec item's notes: its builders' draft PRs as a count, in any stage ("2 draft PRs", linked when it is
// one), its PR when that isn't one of them as "→ PR #n" while Building or In review, "waits for #n" for
// each spec it depends on (dependsOn) that is still open (open: the open issues' numbers), then the host
// the shift builds it on, when the snapshot has it.
function specNotes(project, issue, stage, prs, snapshot, open) {
  const out = [];
  const drafts = draftPrs(project, issue.number, prs);
  if (drafts.length) out.push(stageNote(plural(drafts.length, "draft PR"), drafts.length === 1 ? prLink(project, drafts[0].number).url : null));
  const found = specPr(project, issue.number, prs);
  if (found && !drafts.some((p) => p.number === found.number) && (stage === "building" || stage === "inReview")) out.push(stageNote(`→ PR #${found.number}`, found.url));
  for (const n of dependsOn(issue.body)) if (open.has(n)) out.push(stageNote(`waits for #${n}`, `https://github.com/${project}/issues/${n}`));
  const build = snapshot?.builds.find((b) => b.spec === issue.number && b.repo.toLowerCase() === project.toLowerCase());
  if (build) out.push(stageNote(build.host));
  return out;
}

// A Blocked PR's note: its failing check and cause ("e2e: timed out"), else its conflict.
function blockedNote(pr, check) {
  const failed = failingCheck(check);
  if (failed) return stageNote(`${failed.name ?? "a check"}: ${failed.cause}`);
  return stageNote(`conflicts with ${conflictOf(pr, check)?.base ?? "its base"}`);
}

// pipeline(project, issues, prs, checks, now, snapshot) → one project's stage lists:
//   { designs: [item], specs: { draft, stuck, ready, building, inReview, landed }, prs: { toReview, approved, adjusting, blocked } }
//   issues, prs, checks, now: as yourMove takes them; snapshot: the shift's (validated here), or null
// Each item: { project, number, title, url, since (its updated_at), notes: [{ text, url (a GitHub link, or null) }] },
// PR items also prFacts' review, action ("unapprove" on an approved PR) and landsAfter.
// Landed: specs closed in the last LANDED_WINDOW (closing updates a spec). A draft PR is never a PR
// stage item, only its spec's note; a fork's PR is in no stage. Stages list what has waited longest
// first, Landed the newest first.
export function pipeline(project, issues, prs, checks, now, snapshot = null) {
  const out = emptyPipeline();
  const allPrs = prs ?? [];
  const snap = validSnapshot(snapshot);
  const item = (it, path) => ({ project, number: it.number, title: it.title, url: `https://github.com/${project}/${path}/${it.number}`, since: it.updated_at });
  const isOpen = (issue) => String(issue.state).toUpperCase() === "OPEN";
  const openIssues = new Set((issues ?? []).filter(isOpen).map((i) => i.number));
  for (const issue of issues ?? []) {
    const labels = names(issue.labels);
    if (!isOpen(issue)) {
      if (isSpec(labels) && now - Date.parse(issue.updated_at) < LANDED_WINDOW) out.specs.landed.push({ ...item(issue, "issues"), notes: [] });
      continue;
    }
    const stage = SPEC_STAGE.find(([label]) => labels.includes(label))?.[1];
    if (stage) out.specs[stage].push({ ...item(issue, "issues"), notes: specNotes(project, issue, stage, allPrs, snap, openIssues) });
    else if (labels.includes("design:ready")) out.designs.push({ ...item(issue, "issues"), notes: [] });
  }
  const openPrs = allPrs.filter(isOpenPr);
  for (const pr of openPrs) {
    if (pr.draft || !isOwnPr(project, pr)) continue;
    const check = checks?.[pr.number];
    const stage = PR_STAGE.find(([, when]) => when(project, pr, check))?.[0];
    if (!stage) continue;
    out.prs[stage].push({ ...item(pr, "pull"), notes: stage === "blocked" ? [blockedNote(pr, check)] : [], ...prFacts(project, pr, openPrs) });
  }
  return sortStages(out);
}

// Several projects' pipelines as one: each stage's items together, in waiting order.
export function joinPipelines(list) {
  const out = emptyPipeline();
  for (const p of list ?? []) {
    out.designs.push(...p.designs);
    for (const id of Object.keys(out.specs)) out.specs[id].push(...p.specs[id]);
    for (const id of Object.keys(out.prs)) out.prs[id].push(...p.prs[id]);
  }
  return sortStages(out);
}

// ---- Repo filter: the header's pills show every project, or one. The page builds its rows, stages
// and counts from the projects filterRepo keeps, so one choice filters them all.

// The listed project a stored choice names (any case), in the list's spelling, or null: nothing
// chosen, or a repo no longer listed (the page then shows All repos).
export function pickedRepo(selected, list) {
  if (typeof selected !== "string" || !selected) return null;
  return (list ?? []).find((p) => p.toLowerCase() === selected.toLowerCase()) ?? null;
}

// The projects to show: the picked one alone, else all of them.
export function filterRepo(selected, list) {
  const picked = pickedRepo(selected, list);
  return picked ? [picked] : [...(list ?? [])];
}

// ---- The Shift panel: the always-on shift (#292) writes one snapshot per pass, as a comment on its Ship shift
// issue (shiftSnapshot, below); the page only reads it. The shape is the spec's (#302, Data):
//   { passAt, nextPassAt, cap: { now, day, night, dayHours: [start, end] }, token: { ok, expiresAt, unreachable: [repo] },
//     builds: [{ repo, spec, title, host: "cloud"|"mac", startedAt, state: "running"|"stalled"|"limit", resumesAt? }],
//     recoveries: [{ repo, spec, at, cause, action, outcome }],
//     decisions: [{ repo, spec, pr, question, category, options: [{ key, text, recommended }], since }],
//     tryCopies: [{ repo, pr, command }] }
// Times are ISO strings. Fields beyond these are allowed, so the shift can add some before the page reads them.

// A build's state: its label, and the tone the panel gives it.
const BUILD_STATE = {
  running: { label: "running", tone: null },
  stalled: { label: "stalled", tone: "warn" },
  limit: { label: "at the limit", tone: "warn" },
};

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const SNAP = {
  str: (v) => typeof v === "string",
  bool: (v) => typeof v === "boolean",
  time: (v) => typeof v === "string" && v !== "" && !Number.isNaN(Date.parse(v)),
  count: (v) => Number.isInteger(v) && v >= 0,
  issueNumber: (v) => Number.isInteger(v) && v > 0,
  hour: (v) => Number.isInteger(v) && v >= 0 && v <= 24,
};
const optional = (check) => (v) => v === undefined || v === null || check(v);
const nullable = (check) => (v) => v === null || check(v);
const oneOf = (...values) => (v) => values.includes(v);
const arrayOf = (check) => (v) => Array.isArray(v) && v.every(check);
const shape = (fields) => (v) => isObj(v) && Object.entries(fields).every(([k, check]) => check(v[k]));

const snapshotShape = shape({
  passAt: SNAP.time,
  nextPassAt: SNAP.time,
  cap: shape({ now: SNAP.count, day: SNAP.count, night: SNAP.count, dayHours: (v) => Array.isArray(v) && v.length === 2 && v.every(SNAP.hour) }),
  token: shape({ ok: SNAP.bool, expiresAt: nullable(SNAP.time), unreachable: arrayOf(SNAP.str) }),
  builds: arrayOf(shape({
    repo: SNAP.str, spec: SNAP.issueNumber, title: SNAP.str, host: oneOf("cloud", "mac"), startedAt: SNAP.time,
    state: oneOf(...Object.keys(BUILD_STATE)), resumesAt: optional(SNAP.time),
  })),
  recoveries: arrayOf(shape({ repo: SNAP.str, spec: SNAP.issueNumber, at: SNAP.time, cause: SNAP.str, action: SNAP.str, outcome: SNAP.str })),
  decisions: arrayOf(shape({
    repo: SNAP.str, spec: SNAP.issueNumber, pr: nullable(SNAP.issueNumber), question: SNAP.str, category: SNAP.str,
    options: arrayOf(shape({ key: SNAP.str, text: SNAP.str, recommended: SNAP.bool })), since: SNAP.time,
  })),
  tryCopies: arrayOf(shape({ repo: SNAP.str, pr: SNAP.issueNumber, command: SNAP.str })),
});

// The snapshot, when the whole shape holds; else null (the panel then says "shift: no data").
export const validSnapshot = (doc) => (snapshotShape(doc) ? doc : null);

// The Shift panel's state from one read of the snapshot (readShift):
//   { loading: true }            → loading (a skeleton panel)
//   { error: code }              → the read failed (unreported, with the code for the line's title)
//   { exists, data }             → the comment: missing (unreported), malformed, or reported
export function shiftState(read) {
  if (read.loading) return { state: "loading" };
  if ("error" in read) return { state: "unreported", code: read.error ?? "unavailable" };
  if (!read.exists) return { state: "unreported", code: null };
  const snapshot = validSnapshot(read.data);
  return snapshot ? { state: "reported", snapshot } : { state: "malformed" };
}

// ---- The snapshot's transport (#403): each pass, the shift (skills/shift/scripts/snapshot.mjs) edits one
// comment on its "Ship shift" issue: an open issue whose body holds SHIFT_HOME_MARK, written by the shift's own
// login. The comment starts "<!-- ship:shift-snapshot {json} -->" ("--" in the JSON written "-\u002d", which
// JSON.parse undoes). Only the viewer's own issue and comments count: anyone can comment on a public repo.
export const SHIFT_HOME_MARK = "<!-- ship:shift-home -->";
// How a snapshot comment's body starts, the JSON following it (the shift's snapshotComment writes it).
export const SNAPSHOT_PREFIX = "<!-- ship:shift-snapshot ";
const SNAPSHOT_MARK = new RegExp(`^${SNAPSHOT_PREFIX}(.*?) -->(\n|$)`, "s");
// GitHub logins ignore case.
export const sameLogin = (a, b) => typeof a === "string" && typeof b === "string" && a !== "" && a.toLowerCase() === b.toLowerCase();

// The read shiftState takes, from the Ship shift issue's comments (issue_read get_comments): the newest-edited
// snapshot comment by login → { exists: true, data } (data undefined when its JSON doesn't parse, so
// shiftState calls it malformed), else { exists: false }.
export function shiftSnapshot(comments, login) {
  let best = null;
  for (const c of comments ?? []) {
    if (!sameLogin(c?.user?.login, login)) continue;
    const raw = String(c?.body ?? "").match(SNAPSHOT_MARK)?.[1];
    if (raw == null) continue;
    const at = Date.parse(c.updated_at ?? c.created_at) || 0;
    if (!best || at > best.at) best = { at, data: json(raw) ?? undefined };
  }
  return best ? { exists: true, data: best.data } : { exists: false };
}

const hasHomeMark = (issue) => String(issue?.body ?? "").includes(SHIFT_HOME_MARK);
const isOpenIssue = (issue) => String(issue?.state).toLowerCase() === "open";

// The issues that may be the Ship shift issue, from the open-issue lists the page reads (list_issues, whose
// issues carry no author): lists [{ full, issues (null until read) }] → { candidates: [{ full, number }] in
// list order, lowest number first within a repo, complete: every list is in }.
export function shiftHomes(lists) {
  const candidates = [];
  for (const { full, issues } of lists ?? []) {
    const marked = (issues ?? []).filter((i) => isOpenIssue(i) && hasHomeMark(i)).map((i) => i.number).sort((a, b) => a - b);
    candidates.push(...marked.map((number) => ({ full, number })));
  }
  return { candidates, complete: (lists ?? []).every((l) => Array.isArray(l.issues)) };
}

// Whether an issue (issue_read get, which carries user.login) is the viewer's Ship shift issue. Never by title.
export const isShiftHome = (issue, login) => isOpenIssue(issue) && hasHomeMark(issue) && sameLogin(issue?.user?.login, login);

// The viewer's login from get_me's reply, else null.
export const loginOf = (payload) => (typeof payload?.login === "string" && payload.login !== "" ? payload.login : null);

// One read of the snapshot, for shiftState: the first candidate (shiftHomes) that isShiftHome for login, then
// its comments' snapshot (shiftSnapshot). issue(candidate) and comments(candidate) are the page's connector
// reads. Never rejects: a failed read is { error: code }, no login with candidates { error: "no login" }.
export async function readShift({ login, candidates, issue, comments }) {
  if (!candidates?.length) return { exists: false };
  if (!login) return { error: "no login" };
  try {
    for (const c of candidates) {
      if (isShiftHome(await issue(c), login)) return shiftSnapshot(await comments(c), login);
    }
    return { exists: false };
  } catch (e) {
    return { error: e?.code ?? "unavailable" };
  }
}

// The cap in force, named from the snapshot alone: cap.now is the day cap (when day and night differ) or the
// night cap, so the label never depends on the viewer's clock or time zone.
export function capInForce(cap) {
  const named = cap.day === cap.night ? "" : cap.now === cap.day ? " (day)" : cap.now === cap.night ? " (night)" : "";
  return `cap ${cap.now}${named}`;
}

export const SHIFT_STALE = 30 * 60e3; // a last pass older than this shows red (30 min)
const TOKEN_SOON = 7 * DAY;
const specUrl = (repo, spec) => (normaliseRepo(repo) === repo ? `https://github.com/${repo}/issues/${spec}` : null);
const clock = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

function tokenHealth({ ok, expiresAt }, now) {
  if (!ok) return { text: "token problem", tone: "bad" };
  const left = expiresAt === null ? Infinity : Date.parse(expiresAt) - now;
  if (left <= 0) return { text: "token expired", tone: "bad" };
  if (left <= TOKEN_SOON) return { text: `token expires in ${Math.ceil(left / DAY)} d`, tone: "warn" };
  return { text: "token OK", tone: null };
}

// Everything the Shift panel shows for a valid snapshot (validSnapshot's), at now. Text only: the page writes it with textContent. url: the spec's issue, only
// when repo is a plain owner/name (else null, and the page shows it as text). Tones: null, "warn", "bad".
// A recovery has no tone: its outcome is free text, and nothing in the snapshot says it went well.
export function shiftView(snapshot, now) {
  const passAge = now - Date.parse(snapshot.passAt);
  const { unreachable } = snapshot.token;
  return {
    pass: { at: snapshot.passAt, age: `${ago(passAge)} ago`, stale: passAge > SHIFT_STALE, next: nextPassText(snapshot, now) },
    cap: capInForce(snapshot.cap),
    token: tokenHealth(snapshot.token, now),
    unreachable: unreachable.length ? { text: `${plural(unreachable.length, "repo")} unreachable`, repos: unreachable } : null,
    builds: snapshot.builds.map((b) => ({
      repo: b.repo, spec: b.spec, url: specUrl(b.repo, b.spec), title: b.title, host: b.host,
      elapsed: ago(now - Date.parse(b.startedAt)),
      state: b.state === "limit" && b.resumesAt ? `${BUILD_STATE.limit.label}, until ${clock(Date.parse(b.resumesAt))}` : BUILD_STATE[b.state].label,
      tone: BUILD_STATE[b.state].tone,
    })),
    recoveries: [...snapshot.recoveries].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((r) => ({
      repo: r.repo, spec: r.spec, url: specUrl(r.repo, r.spec), cause: r.cause, action: r.action, outcome: r.outcome,
      age: `${ago(now - Date.parse(r.at))} ago`,
    })),
  };
}

// Minutes until the snapshot's next pass, rounded up; 0 once it is due.
export const nextPassMinutes = (snapshot, now) => Math.max(0, Math.ceil((Date.parse(snapshot.nextPassAt) - now) / 60e3));

// "next pass in N min", or "next pass due": the Shift panel and the empty main column both say it.
export const nextPassText = (snapshot, now) => {
  const min = nextPassMinutes(snapshot, now);
  return min ? `next pass in ${min} min` : "next pass due";
};

// The main column with nothing to do. building: open spec:building specs across the shown projects;
// snapshot: a valid one, or null (then as before the shift reported).
export function clearText(building, snapshot, now) {
  if (!snapshot) return `Nothing needs you. ${building} building.`;
  return `Nothing needs you. ${building} building, ${nextPassText(snapshot, now)}.`;
}

// ---- Decide: answering a crucial decision (#306). The shift's snapshot lists the questions stuck specs
// wait on (decisions); the page shows one on its spec's Decide row and posts the owner's answer as a comment
// on the spec (#403): answerComment's body, starting "<!-- ship:answer {json} -->". The next pass reads it
// with gh (skills/shift/scripts/answers.mjs, with parseAnswer), copies it into the spec's Owner decisions,
// resumes the build and replies that it did. Only comments by the shift token's own login count there, and
// only the viewer's own here. The answer:
//   { option?: <an option's key>, text?: <free text>, answeredAt: ISO time }
// with exactly one of option and text.
export const ANSWER_MARK = "ship:answer";
export const ANSWER_MAX = 2000; // free text, in characters
const SHOWN_OPTIONS = 4;

// A Decide row's own key (its form's state and its Answer action): <project>#<spec>.
export const answerKey = (project, spec) => `${project}#${spec}`;

// The options a question shows: the first SHOWN_OPTIONS in order, or, when the recommended one is past
// them, the first SHOWN_OPTIONS - 1 and the recommended one (the owner always sees the shift's pick).
function shownOptions(options) {
  const rec = options.findIndex((o) => o.recommended);
  return rec < SHOWN_OPTIONS ? options.slice(0, SHOWN_OPTIONS) : [...options.slice(0, SHOWN_OPTIONS - 1), options[rec]];
}

// The snapshot's question for a project's spec: its decisions entry whose repo is the project (ignoring
// case) and whose spec is the number. snap: a snapshot validSnapshot accepted (yourMove validates it),
// or null. → { kind: "question", key (answerKey), question, category, options (shownOptions', in order),
// other (the free-text choice's label), pr ({ number, url } in the project, or null) }, or triedTwice's
// ask, or null.
export function decisionFor(project, spec, snap) {
  if (!snap) return null;
  const same = (x) => x.repo.toLowerCase() === project.toLowerCase() && x.spec === spec;
  const d = snap.decisions.find(same);
  if (!d) return triedTwice(project, spec, snap.recoveries.filter(same));
  return {
    kind: "question", key: answerKey(project, spec), question: d.question, category: d.category,
    options: shownOptions(d.options).map(({ key, text, recommended }) => ({ key, text, recommended })),
    other: "Other", pr: d.pr == null ? null : prLink(project, d.pr),
  };
}

// The shift tried twice: its recoveries ran out on a spec (#292 allows at most 2 per build), and it has
// no question for it. recoveries: the spec's. → the same fields as a question's, kind "tried": the
// newest recovery's cause in the question, the options Retry and Close, the free-text Give guidance
// between them (otherAt: its place among the options; a question's free text goes last), no category,
// no PR (the row keeps its own). The answer's option is "retry" or "close", or its text the guidance.
export const TRIED_OPTIONS = [{ key: "retry", text: "Retry", recommended: false }, { key: "close", text: "Close", recommended: false }];
function triedTwice(project, spec, recoveries) {
  if (recoveries.length < 2) return null;
  const cause = recoveries.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a)).cause.trim().replace(/\.+$/, "");
  return {
    kind: "tried", key: answerKey(project, spec), question: `The shift tried twice: ${cause}. Decide: retry, give guidance, or close`,
    category: null, options: TRIED_OPTIONS.map((o) => ({ ...o })), other: "Give guidance", otherAt: 1, pr: null,
  };
}

const answerText = (v) => typeof v === "string" && v !== "" && v.length <= ANSWER_MAX;
const answerShape = shape({ option: optional((v) => typeof v === "string" && v !== ""), text: optional(answerText), answeredAt: SNAP.time });

// The answer, when its shape holds (exactly one of option and text); else null.
export const validAnswer = (doc) => (answerShape(doc) && (doc.option != null) !== (doc.text != null) ? doc : null);

// The form's Other choice (free text): no option key can be it (a key is snapshot text).
export const OTHER_CHOICE = "\u0000other";
// A Decide row's form state ({ choice: an option key | OTHER_CHOICE | undefined, text }) → the choice
// answerDoc takes: { option }, { text } for Other, or {} when nothing is chosen.
export function choiceOf(form) {
  if (form?.choice === OTHER_CHOICE) return { text: form.text ?? "" };
  return typeof form?.choice === "string" && form.choice !== "" ? { option: form.choice } : {};
}

// The answer for a choice ({ option } or { text }), at now (ms).
// → { doc }, or { error }, the sentence to show under Answer as it is, when nothing is posted.
export function answerDoc(choice, now) {
  const option = typeof choice?.option === "string" && choice.option !== "" ? choice.option : null;
  const text = !option && typeof choice?.text === "string" ? choice.text.trim() : "";
  if (!option && !text) return { error: "Pick an option or write an answer." };
  if (text.length > ANSWER_MAX) return { error: `Keep the answer under ${ANSWER_MAX} characters.` };
  return { doc: { ...(option ? { option } : { text }), answeredAt: new Date(now).toISOString() } };
}

// What was answered, in words: the option's text (its key when the snapshot no longer lists it), or the free text.
export const answeredText = (answer, ask) => answer.text ?? ask?.options.find((o) => o.key === answer.option)?.text ?? answer.option;

// JSON for a comment marker: every "--" written "-\u002d" (JSON.parse undoes it), so the text can't close the
// HTML comment, as the shift's snapshot and night-shift's status comments write theirs.
const markerJson = (value) => JSON.stringify(value).replace(/--/g, "-\\u002d");
const ANSWER_RE = new RegExp(`^<!-- ${ANSWER_MARK} (.*?) -->(\n|$)`, "s");

// The comment the page posts for an answer: the marker, then one readable line (the answer in words, with
// no line break or comment marker of its own). ask: the row's, for an option's words.
export function answerComment(answer, ask) {
  const words = String(answeredText(answer, ask)).replace(/<!--|-->/g, " ").replace(/\s+/g, " ").trim();
  return `<!-- ${ANSWER_MARK} ${markerJson(answer)} -->\nAnswered on the Ship dashboard, for the shift's next pass: ${words}`;
}

// The JSON of an answer comment's marker (the body must start with it), else null. Shared with the shift.
export function parseAnswer(body) {
  const raw = typeof body === "string" ? body.match(ANSWER_RE)?.[1] : null;
  const data = raw == null ? null : json(raw);
  return data && typeof data === "object" && !Array.isArray(data) ? data : null;
}

// Whether a comment was never edited: its updated_at is its created_at. People with write access can edit
// anyone's comment while its author stays the same, and neither the page nor the shift ever edits an answer
// or a copied reply, so an edited one counts for neither (the shift's answers.mjs reads it too).
export const unedited = (c) => typeof c?.created_at === "string" && c.updated_at === c.created_at;

// The viewer's newest valid answer comment on a spec (issue_read get_comments), posted at or after since
// (the stuck status's time; null: any), → { ...answer, id, at (the comment's created_at) }, else null.
// Only unedited comments by login count: anyone can comment on a public repo.
export function postedAnswer(comments, login, since) {
  const from = since ? Date.parse(since) : -Infinity;
  let best = null;
  for (const c of comments ?? []) {
    if (!sameLogin(c?.user?.login, login) || !unedited(c)) continue;
    const answer = validAnswer(parseAnswer(c.body));
    const at = Date.parse(c.created_at);
    if (!answer || !(at >= from) || (best && !(at > Date.parse(best.at)))) continue;
    best = { ...answer, id: c.id, at: c.created_at };
  }
  return best;
}

// The answer a Decide row shows: the newer of the viewer's comment (postedAnswer) and posted, what this tab
// posted ({ doc, at (ms) }, until the comments read back), each only when given since the spec got stuck.
export function shownAnswer({ comments, login, since, posted }) {
  const read = postedAnswer(comments, login, since);
  const mine = posted && (!since || posted.at >= Date.parse(since)) ? posted : null;
  if (mine && (!read || mine.at > Date.parse(read.at))) return mine.doc;
  return read;
}

// ---- Actions: Approve (the label step /ship:land <pr> takes, skills/land/SKILL.md), Un-approve, and Land,
// which starts /ship:land itself.

// setup-ship's .github/workflows/ship.yml (skills/setup-ship/templates/ship.yml): its first line is
// "# ship.yml version: N". text: the file, or null when it is missing.
// → { version (a number, or null when missing or the first line isn't a version line) }
export function shipYml(text) {
  const first = String(text ?? "").split(/\r?\n/)[0];
  const version = first.match(/^#\s*ship\.yml version:\s*(\d+)\s*$/);
  return { version: version ? Number(version[1]) : null };
}

// Version 3 is the first where nothing in the repository lands a PR: /ship:land merges every `ship` PR
// itself. On version 2, Approve's `ship` would land through auto-merge, and /ship:land refuses to run.
// So every action needs 3 or later, as /ship:land does.
export const MIN_SHIP_VERSION = 3;
export const actionsEnabled = (version) => Number.isInteger(version) && version >= MIN_SHIP_VERSION;

// Land: a project row's button starts a Claude cloud session on the repo running /ship:land, which
// lands every PR carrying `ship` (no arguments: it adds `ship` to none), resolving conflicts and
// merge-caused red checks itself. stages: the project's pipeline prs; Land's PRs are the Approved stage's
// plus the Blocked stage's that carry ship (action "unapprove": PR_STAGE puts Blocked first, so a ship
// PR that conflicts or fails is there). Drafts and forks are in no stage, so out. version: shipYml's.
// → { label, command, prs (their numbers, in order) }, or { off: "version" } below MIN_SHIP_VERSION,
// or { off: "no-ship" } when no such PR exists.
export const LAND = { label: "Land", command: "/ship:land" };
export function landFor(stages, version) {
  if (!actionsEnabled(version)) return { off: "version" };
  const items = [...(stages?.approved ?? []), ...(stages?.blocked ?? []).filter((i) => i.action === "unapprove")];
  const prs = items.map((i) => i.number).sort((a, b) => a - b);
  return prs.length ? { ...LAND, prs } : { off: "no-ship" };
}

// issue_write's `labels` replaces a PR's whole label list, so a label change sends every label it
// keeps. labels: as the connector lists them (names or { name }). → the full list to write.
export const SHIP_LABEL = "ship";
export const approveLabels = (labels) => [...names(labels).filter((n) => n !== SHIP_LABEL), SHIP_LABEL];
export const unapproveLabels = (labels) => names(labels).filter((n) => n !== SHIP_LABEL);

// Approve or Un-approve's write, from pull_request_read get's answer just before it (fresh: its
// payload, or undefined when the read failed). The labels come from that read only, so none added
// since the page loaded is dropped, and the PR must still offer the row's or item's action, so a PR that went
// draft, lost pr-reviewed, gained changes-requested, or was pushed since its review, is
// never approved. An open PR already in the action's end state (ship on for approve, off for
// un-approve) needs no write. card: the Review row or PR stage item, { project, number, action }.
// → { labels } to write, { already: true } when there is nothing to change, or { error, refetch? } when
// nothing is written (refetch: read the project again).
export function labelWrite(card, fresh) {
  if (!fresh || !Array.isArray(fresh.labels)) return { error: `Couldn't read #${card.number}'s labels: try again` };
  if (isOpenPr(fresh) && (card.action === "approve" || card.action === "unapprove")
    && names(fresh.labels).includes(SHIP_LABEL) === (card.action === "approve")) return { already: true };
  const now = prAction(fresh, trustedReview(card.project, fresh));
  if (now !== card.action || (now !== "approve" && now !== "unapprove")) return { error: `#${card.number} changed since the page loaded: refreshing`, refetch: true };
  return { labels: now === "approve" ? approveLabels(fresh.labels) : unapproveLabels(fresh.labels) };
}

// The words for a failed write (issue_write or create_session), by the
// connector's error code. Only the codes listed here mean the write surely didn't happen; any other
// (a timeout, an upstream error, a code added later) may have run, and says so. context: { verb, who,
// check }: verb, what was tried ("approve"); who, the connector that refused (GitHub unless named);
// check, where to look before trying again (the refreshed page unless named).
export const WRITE_DEFINITE = new Map([
  ["approval_required", (v, m, w) => `${w} needs your approval to ${v}. ${v[0].toUpperCase()}${v.slice(1)} again to be asked.`],
  ["consent_required", (v, m, w) => `${w} needs your approval to ${v}. ${v[0].toUpperCase()}${v.slice(1)} again to be asked.`],
  ["not_granted", (v) => `This page wasn't allowed to ${v}: ${v} again and allow it when asked.`],
  ["not_in_manifest", (v, m, w) => `This page isn't allowed to ${v}: turn the ${w} connector's tool on in Permissions, or rerun /ship:dashboard.`],
  ["capability_disabled", (v) => `Connector calls are turned off for this page, so it can't ${v}.`],
  ["blocked_by_policy", (v) => `Your organization's policy doesn't let this page ${v}.`],
  ["server_not_connected", (v, m, w) => `${w} isn't connected: connect it in claude.ai Settings → Connectors, then try again.`],
  ["server_not_found", (v, m, w) => `${w} isn't connected: connect it in claude.ai Settings → Connectors, then try again.`],
  ["selection_required", (v, m, w) => `Pick the ${w} connection to use when asked, then ${v} again.`],
  ["needs_reauth", (v, m, w) => `Reconnect ${w} in claude.ai Settings → Connectors, then try again.`],
  ["bad_request", (v, m, w) => `${w} rejected the request to ${v}${m ? `: ${m}` : ""}. Nothing changed.`],
  ["rate_limited", (v, m, w) => `Too many ${w} calls just now: wait a minute, then try again.`],
  ["tool_error", (v, m, w) => `${w} refused: ${m || "tool_error"}`],
]);
export function writeError(e, { verb = "do that", who = "GitHub", check = "Check the page after it refreshes" } = {}) {
  const code = e?.code ?? "upstream_error";
  const definite = WRITE_DEFINITE.get(code);
  if (definite) return definite(verb, e?.message, who);
  return `No clear answer from ${who} (${code}${e?.message ? `: ${e.message}` : ""}): it may have gone through. ${check} before trying again.`;
}

// A file's text from a get_file_contents result: the GitHub connector answers with a status line,
// then the file as an embedded resource; the REST shape ({ content, encoding: "base64" }) is read too.
// → the text, or null when the result carries none.
export function fileText(result) {
  for (const block of result?.content ?? []) {
    if (block?.type === "resource" && typeof block.resource?.text === "string") return block.resource.text;
  }
  const p = result?.payload;
  if (p && typeof p.content === "string" && p.encoding === "base64") {
    try {
      const bytes = Uint8Array.from(atob(p.content.replace(/\s/g, "")), (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch {
      return null;
    }
  }
  return null;
}

// ---- Run a skill: a Your move row that needs a ship skill (Finish a spec's Continue, Turn into specs'
// Start) starts a Claude cloud session on its repo with the row's command as its first message. The
// commands are the skills' own (skills/<name>/SKILL.md argument-hint). No "Send back": /ship:land
// approves every PR it is given, so there is no command that sends one PR back.
const SKILL_COMMAND = { specMe: (n) => `/ship:spec-me #${n}`, designMe: (n) => `/ship:design-me #${n}` };

// The environment a project's sessions run in, before the viewer picks: the one whose name equals the
// repo's name (case-insensitive), else the first cloud environment listed, else the first listed. A
// "bridge" environment is someone's own machine, which may be off, so a cloud one is preferred when
// nothing is named for the repo. envs: Claude Code Remote list_environments items
// { environment_id, name, kind }. project: "owner/name". → the environment, or null when there is none.
export function preselectEnvironment(envs, project) {
  const list = (envs ?? []).filter((e) => e?.environment_id);
  const repo = String(project ?? "").split("/").pop().toLowerCase();
  return list.find((e) => String(e.name ?? "").trim().toLowerCase() === repo) ??
    list.find((e) => e.kind === "anthropic_cloud") ?? list[0] ?? null;
}

// The new session from a Claude Code Remote create_session result. Its shape wasn't observed (the
// tool says it "returns the new session's ID and status"), so the id is looked for as session_id, id
// or session.id in the payload, or in a JSON text block. Free text is never searched, and only a plain
// id makes a link. → { id, url: https://claude.ai/code/<id> }, or null (the page then links the
// viewer's sessions).
const SESSION_ID = /^[A-Za-z0-9_-]+$/;
const idIn = (o) => (o && typeof o === "object" ? [o.session_id, o.id, o.session?.id, o.session?.session_id].find((v) => typeof v === "string") : undefined);
const json = (text) => { try { return JSON.parse(text); } catch { return null; } };
export function sessionLink(result) {
  const p = result?.payload;
  const texts = [typeof p === "string" ? p : "", ...(result?.content ?? []).map((b) => (typeof b?.text === "string" ? b.text : ""))];
  const id = idIn(p) ?? texts.map((t) => idIn(json(t))).find(Boolean);
  return id && SESSION_ID.test(id) ? { id, url: `https://claude.ai/code/${id}` } : null;
}

// A single-flight gate: at most one key holds it at a time. tryEnter(key) → true when it was free
// (key now holds it), false otherwise (the holder included). leave(key) frees it only when key holds
// it, so a late leave from someone else can't open it under the holder. holder() → the key or null.
// The page holds it while a row's or Land's environment is being settled, so two clicks never share the picker.
export function singleFlight() {
  let held = null;
  return {
    tryEnter(key) { if (held !== null) return false; held = key; return true; },
    leave(key) { if (held === key) held = null; },
    holder: () => held,
  };
}
