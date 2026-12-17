#!/usr/bin/env node
// Pinning approval to a commit: the `ship` label approves a PR as it was when it was added. land
// (skills/land/SKILL.md, step 4.1) runs `check` on each PR before landing it; a PR with commits pushed
// after its latest `ship` label, other than land's own, is refused: land removes `ship` and posts the
// comment this prints.
//
// Which head was approved. GitHub keeps no head SHA on a `labeled` event, so this reads the branch's
// push history (the repository activity API: each push's `after` SHA and time, force-pushes included)
// and takes the head after the last push at or before the label: the approved head. That is
// GitHub's own record of when each SHA reached the branch, which a pusher can't write. Then the
// commits pushed since are the ones on the PR's head that are in neither the approved head's history
// nor the default branch (merging the default branch in brings only reviewed, landed commits).
// A head that no longer contains the approved one was force-pushed (or reset): refused.
// When the push history doesn't reach back to the label (an old branch, or an API that refuses), it
// falls back to the commits' committer dates (after the label: pushed after it) and the PR's
// `head_ref_force_pushed` events. Committer dates are written by whoever made the commit, so a commit
// made before the label and pushed after it looks old: this fallback can refuse, never approve. With
// nothing to refuse it is `unknown`. A comparison GitHub cut short (more commits than one page holds)
// is `unknown` too, rather than a list that may miss one.
//
// land's own commits don't count: its merges of the default branch and its CI fixes. They are known
// by what land records, never by commit message text: the `sha` in land's `<!-- land {…} -->` marker
// comments ("merged-in", "resolved", "fixed"), by the owner, a member or a collaborator, posted after
// the label.
//
// GitHub: through `gh api` with projected --jq fields ($SHIP_GH stands in for gh in tests); no title,
// body or commit message reaches the agent. Comments are read only for their first line, the marker.
//
//   check --repo <owner/repo> <pr> --head <sha> --default <branch>
//     Prints {pr, verdict, by, labelled_at, approved, commits: [{sha, author}], reason, comment}:
//       verdict "approved": nothing was pushed after the label but land's own commits;
//       verdict "refused":  commits pushed after it (commits), or a force-push (reason "force-pushed");
//                           comment is the body to post (a `land` marker first) when removing `ship`;
//       verdict "unknown":  no `ship` label event to pin to, no push history reaching back to it and nothing
//                           dated after it, or a comparison cut short (reason). land stops the PR, keeping `ship`.
//     by: "push-history" or "commit-dates". Exits 1, printing `approval: <why>`, when GitHub can't be read.

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const SHIP = "ship";
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"];
const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
const SHA = /^[0-9a-f]{40}$/;
const NULL_SHA = /^0+$/;

const time = (iso) => Date.parse(iso);

// The latest `ship` labelled event's time, or null when there is none or it was removed since.
export function labelledAt(events) {
  let at = null;
  for (const e of [...(events ?? [])].sort((a, b) => time(a.created_at) - time(b.created_at))) {
    if (e.event === "labeled") at = e.created_at;
    else if (e.event === "unlabeled") at = null;
  }
  return at;
}

// The branch's head right after the last push at or before `at`, from the activity API's pushes
// ([{after, timestamp}]), or null when no push is that old.
export function headAt(pushes, at) {
  const before = (pushes ?? []).filter((p) => SHA.test(p.after ?? "") && !NULL_SHA.test(p.after) && time(p.timestamp) <= time(at));
  if (!before.length) return null;
  return before.sort((a, b) => time(a.timestamp) - time(b.timestamp)).at(-1).after;
}

// The SHAs land recorded pushing after `at`: the `sha` of its trusted marker comments ([{author_association,
// created_at, marker}], marker being the comment's first line).
export function landShas(comments, at) {
  const out = new Set();
  for (const c of comments ?? []) {
    if (!TRUSTED.includes(c?.author_association) || time(c.created_at) < time(at)) continue;
    const m = /^<!--\s*land\s+(\{.*\})\s*-->\s*$/.exec(String(c.marker ?? "").trim());
    if (!m) continue;
    try {
      const sha = JSON.parse(m[1])?.sha;
      if (typeof sha === "string" && SHA.test(sha)) out.add(sha);
    } catch { /* not land's JSON */ }
  }
  return out;
}

// The decision. labelled: labelledAt's; approved: headAt's (null: fall back to commit dates); head: the PR's
// head SHA; since: the approved head's comparison with the head ({status, shas, total}) or null without one;
// onBranch: the head's commits not on the default branch ([{sha, date, author}]); onBranchTotal: how many
// there are (GitHub's total_commits: more than onBranch lists means it was cut short); land: landShas';
// forcePushes: the PR's head_ref_force_pushed event times.
export function decide({ labelled, approved, head, since, onBranch = [], onBranchTotal = onBranch.length, land = new Set(), forcePushes = [] }) {
  const base = { labelled_at: labelled, approved: approved ?? null, by: approved ? "push-history" : "commit-dates", commits: [], reason: null };
  if (!labelled) return { ...base, verdict: "unknown", by: null, reason: "no `ship` label event to pin the approval to" };
  const cut = onBranchTotal > onBranch.length || (since && since.total > (since.shas ?? []).length);
  if (cut && !(approved && (approved === head || since?.status === "identical"))) return { ...base, verdict: "unknown", reason: "more commits than GitHub's comparison lists: check them by hand" };
  const theirs = (c) => !land.has(c.sha);
  const show = (list) => list.map(({ sha, author }) => ({ sha, author: author ?? null }));
  if (approved) {
    if (approved === head || since?.status === "identical") return { ...base, verdict: "approved" };
    const fresh = onBranch.filter((c) => since?.shas?.includes(c.sha)).filter(theirs);
    if (since && since.status !== "ahead") return { ...base, verdict: "refused", reason: "force-pushed", commits: show(fresh) };
    return fresh.length ? { ...base, verdict: "refused", reason: "pushed-after-approval", commits: show(fresh) } : { ...base, verdict: "approved" };
  }
  const fresh = onBranch.filter((c) => time(c.date) > time(labelled)).filter(theirs);
  if ((forcePushes ?? []).some((t) => time(t) > time(labelled))) return { ...base, verdict: "refused", reason: "force-pushed", commits: show(fresh) };
  if (fresh.length) return { ...base, verdict: "refused", reason: "pushed-after-approval", commits: show(fresh) };
  return { ...base, verdict: "unknown", reason: "the branch's push history doesn't reach back to the label, and commit dates can't prove nothing came after it" };
}

// The comment land posts on a refused PR, its marker first. Only SHAs, logins and times: nothing a pusher wrote.
export function refusalComment(repo, pr, d) {
  const marker = `<!-- land ${JSON.stringify({ status: "refused", reason: d.reason, approved: d.approved, commits: d.commits.map((c) => c.sha) })} -->`;
  const how = d.by === "push-history" ? `the branch's head then was ${d.approved.slice(0, 7)}` : "judged by the commits' dates: the branch's push history doesn't reach back that far";
  const what = d.reason === "force-pushed" ? "the branch was force-pushed after it" : "commits were pushed after it";
  const login = (a) => (typeof a === "string" && /^[A-Za-z0-9-]+(\[bot\])?$/.test(a) ? ` by ${a}` : "");
  const list = d.commits.map((c) => `- [${c.sha.slice(0, 7)}](https://github.com/${repo}/pull/${pr}/commits/${c.sha})${login(c.author)}`);
  return [
    marker,
    `land: \`ship\` was added at ${d.labelled_at} (${how}), and ${what}, so I removed \`ship\`: the label approves the PR as it was when you added it.${list.length ? " Pushed since:" : ""}`,
    ...(list.length ? ["", ...list] : []),
    "",
    "Review them, then add `ship` again to land it.",
    "",
  ].join("\n");
}

// ---- GitHub, through gh.

function gh(args) {
  const r = spawnSync(process.env.SHIP_GH || "gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${(r.stderr || "").trim().split("\n")[0] || `exit ${r.status}`}`);
  return r.stdout;
}
const lines = (out) => out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const tryGh = (args) => { try { return gh(args); } catch { return null; } };

export function check(repo, pr, head, def) {
  const events = lines(gh(["api", "--paginate", `repos/${repo}/issues/${pr}/events`, "--jq",
    `.[] | select(((.event == "labeled" or .event == "unlabeled") and .label.name == "${SHIP}") or .event == "head_ref_force_pushed") | {event, created_at}`]));
  const labelled = labelledAt(events.filter((e) => e.event !== "head_ref_force_pushed"));
  if (!labelled) return { pr, ...decide({ labelled }), comment: null };
  const ref = JSON.parse(gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", "{ref: .head.ref}"])).ref;
  if (!SAFE_BRANCH.test(ref)) throw new Error(`head branch name isn't safe: ${JSON.stringify(ref).slice(0, 80)}`);
  const activity = tryGh(["api", "--paginate", `repos/${repo}/activity?ref=refs/heads/${ref}&per_page=100`, "--jq", ".[] | {after, timestamp}"]);
  const approved = activity === null ? null : headAt(lines(activity), labelled);
  const cmp = (from, jq) => JSON.parse(gh(["api", `repos/${repo}/compare/${from}...${head}`, "--jq", jq]));
  const branch = cmp(def, "{total: .total_commits, commits: [.commits[] | {sha, date: .commit.committer.date, author: .author.login}]}");
  const since = approved && approved !== head ? cmp(approved, "{status, total: .total_commits, shas: [.commits[].sha]}") : null;
  const land = landShas(lines(gh(["api", "--paginate", `repos/${repo}/issues/${pr}/comments`, "--jq",
    `.[] | select(.body | startswith("<!-- land ")) | {author_association, created_at, marker: (.body | split("\\n")[0])}`])), labelled);
  const d = decide({ labelled, approved, head, since, onBranch: branch.commits, onBranchTotal: branch.total, land, forcePushes: events.filter((e) => e.event === "head_ref_force_pushed").map((e) => e.created_at) });
  return { pr, ...d, comment: d.verdict === "refused" ? refusalComment(repo, pr, d) : null };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const repo = flag("--repo");
  const head = flag("--head");
  const def = flag("--default");
  const pr = Number(rest.find((a, j) => !a.startsWith("--") && !rest[j - 1]?.startsWith("--"))?.replace(/^#/, ""));
  if (cmd !== "check") throw new Error("usage: approval.mjs check --repo <owner/repo> <pr> --head <sha> --default <branch>");
  if (!repo || !SAFE_REPO.test(repo)) throw new Error("--repo <owner/repo> is required");
  if (!Number.isInteger(pr) || pr <= 0) throw new Error("check needs a PR number");
  if (!SHA.test(head ?? "")) throw new Error("--head <full 40-character sha> is required");
  if (!def || !SAFE_BRANCH.test(def)) throw new Error("--default <branch> is required");
  return check(repo, pr, head, def);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (e) {
    console.error(`approval: ${e.message}`);
    process.exit(1);
  }
}
