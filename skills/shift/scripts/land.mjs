// The shift's landing (SKILL.md, "Land"): which approved PRs a pass hands to a /ship:land session.
//
//   landable --repo <owner/repo>
//     Prints {repo, landable: [n…], waiting: [{number, why}]}. An open PR is landable when it carries
//     `ship`, isn't a draft, its head is in the repo itself, and no /ship:land stop on it is still
//     standing: a trusted `<!-- land {"status":"stopped",…} -->` comment counts until the PR's head
//     changes after it (a new push) or it is 24 hours old, so a stopped PR isn't retried every pass.
//     It reads PRs, commits and comments itself with `gh api` and keeps only numbers, dates and the
//     land marker's status, so no PR title, body or comment text reaches the pass.
//
// $SHIP_GH stands in for gh in tests.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkRepo } from "./config.mjs";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";

export const STOP_RETRY_MS = 24 * 3600_000;
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const LAND_MARKER = /<!--\s*land\s+(\{[\s\S]*?\})\s*-->/;

// A comment's land status ("stopped", "resolved", "fixed"…), or null.
export function landStatus(body) {
  const m = String(body ?? "").match(LAND_MARKER);
  if (!m) return null;
  try {
    const status = JSON.parse(m[1])?.status;
    return typeof status === "string" ? status : null;
  } catch {
    return null;
  }
}

// The latest trusted land stop's time (ms), or null. comments: [{author_association, created_at, body}].
export function lastStop(comments) {
  const times = (comments ?? [])
    .filter((c) => TRUSTED.has(c?.author_association) && landStatus(c.body) === "stopped")
    .map((c) => Date.parse(c.created_at))
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

// Whether a PR waits on its last land stop: the stop is newer than its head commit and under 24 hours old.
export function stopStands({ stoppedAt, headAt, now = Date.now() }) {
  if (stoppedAt === null) return false;
  if (Number.isFinite(headAt) && headAt > stoppedAt) return false;
  return now - stoppedAt < STOP_RETRY_MS;
}

// The open PRs the pass considers: carrying `ship`, not drafts, head in this repo.
// prs: [{number, draft, labels, head_repo, sha}].
export const approved = (repo, prs) =>
  (prs ?? []).filter((p) => Number.isInteger(p?.number) && !p.draft && (p.labels ?? []).includes("ship") && String(p.head_repo ?? "").toLowerCase() === repo.toLowerCase());

function ghJson(args, env) {
  const r = spawnSync(env.SHIP_GH || "gh", ["api", ...args], { encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh api ${args.find((a) => a.startsWith("repos/")) ?? ""} failed: ${scrub(String(r.stderr ?? "").trim().split("\n").pop() ?? "")}`);
  return r.stdout;
}
const ghLines = (args, env) => ghJson(args, env).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const ghOne = (args, env) => JSON.parse(ghJson(args, env) || "null");

// → {repo, landable, waiting}
export function landable(repo, { env = process.env, now = Date.now() } = {}) {
  checkRepo(repo);
  const prs = ghLines(["--paginate", `repos/${repo}/pulls?state=open&per_page=100`, "--jq", ".[] | {number, draft, labels: [.labels[].name], head_repo: .head.repo.full_name, sha: .head.sha}"], env);
  const out = { repo, landable: [], waiting: [] };
  for (const pr of approved(repo, prs)) {
    const comments = ghLines(["--paginate", `repos/${repo}/issues/${pr.number}/comments?per_page=100`, "--jq", '.[] | select(.body | test("<!--\\\\s*land\\\\s")) | {author_association, created_at, body: ((.body | capture("(?<m><!--\\\\s*land\\\\s+\\\\{[^\\\\n]*?\\\\}\\\\s*-->)") | .m) // "")}'], env);
    const stoppedAt = lastStop(comments);
    let headAt = null;
    if (stoppedAt !== null && /^[0-9a-f]{40}$/.test(pr.sha ?? "")) headAt = Date.parse(ghOne([`repos/${repo}/commits/${pr.sha}`, "--jq", "{date: .commit.committer.date}"], env)?.date);
    if (stopStands({ stoppedAt, headAt, now })) out.waiting.push({ number: pr.number, why: "its last /ship:land stopped, with no push since (retried 24 hours after the stop)" });
    else out.landable.push(pr.number);
  }
  return out;
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  const i = rest.indexOf("--repo");
  if (cmd !== "landable" || i < 0) throw new Error("usage: landable --repo <owner/repo>");
  process.stdout.write(JSON.stringify(landable(rest[i + 1]), null, 2) + "\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`shift: ${e.message}\n`);
    process.exit(1);
  }
}
