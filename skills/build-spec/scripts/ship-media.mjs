#!/usr/bin/env node
// Publishes a PR's screenshots and demo video to the repo's orphan `ship-media` branch, and prunes old ones.
//
//   node ship-media.mjs publish <pr> <manifest.json> [--repo <owner>/<repo>] [--remote <name>]
//     Run with cwd inside the clone. manifest.json is a JSON array, in step order, of
//     {"file": "<path to a .png>", "caption": "<step text>"} (a screenshot; "kind": "image" means the
//     same, and screens.json lists it with no kind), plus at most one
//     {"file": "<a .gif>", "caption": "…", "kind": "gif"} and one {"file": "<a .mp4>", …, "kind": "video"}
//     (demo-video.mjs's demo). On <remote>'s `ship-media` branch (made as an orphan commit on first
//     use) it replaces the folder pr-<n>/ with 01.png, 02.png, …, demo.gif, demo.mp4 and
//     screens.json, in one `[skip ci]` commit, and prints screens.json: the screenshots in step
//     order, then the GIF, then the MP4, the last two with their kind (pr-review's Screens read it):
//     [{"url": "https://github.com/<owner>/<repo>/raw/ship-media/pr-<n>/01.png", "caption": "…"}, …,
//      {"url": "…/pr-<n>/demo.gif", "caption": "…", "kind": "gif"}, {"url": "…/pr-<n>/demo.mp4", "caption": "…", "kind": "video"}].
//     --remote defaults to origin; --repo defaults to owner/repo read from that remote's URL.
//
//   node ship-media.mjs clear <pr> [--remote <name>]
//     Removes the folder pr-<n>/ from <remote>'s `ship-media` branch in one
//     `ship-media: clear #<n> [skip ci]` commit and prints {"cleared":true}. When the branch or the
//     folder isn't there it makes no commit, creates no branch, prints {"cleared":false} and exits 0.
//
//   node ship-media.mjs folders [--remote <name>]
//     Prints a JSON array of the PR numbers that have a pr-<n>/ folder on <remote>'s `ship-media`
//     branch, sorted; [] when the branch isn't there. Read-only.
//
//   node ship-media.mjs prune <prs.json> [--now <ISO>] [--remote <name>]
//     prs.json is a JSON array of {number, state, closed_at, merged_at}, as GitHub's pulls API gives
//     them. Removes the pr-<n>/ folders of PRs closed or merged more than 30 days
//     before --now (default: the current time; a test seam), all in one
//     `ship-media: remove folders of PRs closed over 30 days ago [skip ci]` commit, and prints
//     {"removed":[<n>, …]}. Open PRs, recently closed ones, closed ones with no date and folders
//     with no PR in the list are kept. When the branch isn't there or nothing is expired it makes
//     no commit, prints {"removed":[]} and exits 0.
//
//   On failure any command exits 1 with one line on stderr starting `ship-media: `.
//
// Only git plumbing on a temporary index: the caller's working tree, index, HEAD and local
// branches are never touched. Other folders on the branch are kept.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BRANCH = "ship-media";
const ATTEMPTS = 3;
const FALLBACK_NAME = "ship";
const FALLBACK_EMAIL = "ship@users.noreply.github.com";

export class ShipMediaError extends Error {}
const fail = (msg) => { throw new ShipMediaError(msg); };

function run(cwd, args, { env = process.env, input } = {}) {
  const r = spawnSync("git", args, { cwd, env, input, encoding: input ? undefined : "utf8" /* with input: binary media on stdin, so stdout is a Buffer, which text() stringifies */, maxBuffer: 1 << 26 });
  const text = (b) => (b == null ? "" : String(b)).trim();
  return { ok: r.status === 0, status: r.status, out: text(r.stdout), err: text(r.stderr) || text(r.error?.message) };
}
function git(cwd, args, opts) {
  const r = run(cwd, args, opts);
  if (!r.ok) fail(`git ${args[0]} failed: ${r.err.split("\n").pop()}`);
  return r.out;
}

// owner/repo from a remote URL, by the same rule as
// `sed -E 's#(\.git)?/?$##; s#.*[/:]([^/:]+/[^/:]+)$#\1#'`; null when it can't give one.
export function repoSlug(url) {
  const m = String(url ?? "").trim().replace(/(\.git)?\/?$/, "").match(/^.*[/:]([^/:]+\/[^/:]+)$/);
  return m ? m[1] : null;
}

// The raw URL GitHub serves a file of the ship-media branch at.
export const rawUrl = (repo, path) => `https://github.com/${repo}/raw/${BRANCH}/${path}`;

// GIT_AUTHOR_*/GIT_COMMITTER_* fallbacks for the roles git has no identity for (env or config).
function identityEnv(cwd) {
  const conf = (key) => run(cwd, ["config", "--get", key]).out;
  const out = {};
  for (const role of ["AUTHOR", "COMMITTER"]) {
    const name = process.env[`GIT_${role}_NAME`] || conf("user.name");
    const email = process.env[`GIT_${role}_EMAIL`] || process.env.EMAIL || conf("user.email");
    if (!name || !email) Object.assign(out, { [`GIT_${role}_NAME`]: FALLBACK_NAME, [`GIT_${role}_EMAIL`]: FALLBACK_EMAIL });
  }
  return out;
}

// Makes one commit on <remote>'s ship-media branch and pushes it. `change(index)` edits a
// temporary index that starts as the branch's current tree (empty when the branch is missing):
//   index.has(dir)           whether any entry is under dir/
//   index.removeFolder(dir)  drops every entry under dir/ (e.g. "pr-12/")
//   index.add(path, data)    stores data (Buffer or string) at path
// When change returns false the tree is left as it was: no commit, no push, and { commit: null, parent }.
// A push rejected because the branch moved is retried from a fresh fetch, ATTEMPTS times in all.
// Returns { commit, parent } (parent null when the branch was created; commit null when change returned false).
export function commitShipMedia({ cwd = process.cwd(), remote = "origin", message, change }) {
  if (!message) fail("commitShipMedia needs a message");
  git(cwd, ["rev-parse", "--git-dir"]);
  const tracking = `refs/remotes/${remote}/${BRANCH}`;
  for (let attempt = 1; ; attempt++) {
    // --exit-code exits 2 when the remote answers but has no such branch.
    const ls = run(cwd, ["ls-remote", "--exit-code", remote, `refs/heads/${BRANCH}`]);
    if (!ls.ok && ls.status !== 2) fail(`can't read ${remote}: ${ls.err.split("\n").pop()}`);
    let parent = null;
    if (ls.ok) {
      git(cwd, ["fetch", "-q", "--no-tags", remote, `+refs/heads/${BRANCH}:${tracking}`]);
      parent = git(cwd, ["rev-parse", "--verify", `${tracking}^{commit}`]);
    }
    const tmp = mkdtempSync(join(tmpdir(), "ship-media-"));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: join(tmp, "index") };
      git(cwd, parent ? ["read-tree", parent] : ["read-tree", "--empty"], { env });
      const paths = () => git(cwd, ["ls-files", "-z"], { env }).split("\0").filter(Boolean);
      const under = (dir) => paths().filter((p) => p.startsWith(dir.endsWith("/") ? dir : `${dir}/`));
      const changed = change({
        has: (dir) => under(dir).length > 0,
        removeFolder(dir) {
          const gone = under(dir);
          if (gone.length) git(cwd, ["update-index", "--force-remove", "-z", "--stdin"], { env, input: gone.map((p) => `${p}\0`).join("") });
        },
        add(path, data) {
          const sha = git(cwd, ["hash-object", "-w", "--stdin"], { env, input: data });
          git(cwd, ["update-index", "--add", "--cacheinfo", `100644,${sha},${path}`], { env });
        },
      });
      if (changed === false) return { commit: null, parent };
      const tree = git(cwd, ["write-tree"], { env });
      const commit = git(cwd, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], { env: { ...process.env, ...identityEnv(cwd) } });
      const push = run(cwd, ["push", "-q", "--no-verify", remote, `${commit}:refs/heads/${BRANCH}`]);
      if (push.ok) {
        run(cwd, ["update-ref", tracking, commit]);
        return { commit, parent };
      }
      // "[rejected]" is the branch having moved; "[remote rejected]" (a hook, a protection) is not.
      const moved = /\[rejected\]|non-fast-forward|fetch first|stale info/i.test(push.err);
      if (!moved) fail(`push to ${remote} failed: ${push.err.split("\n").pop()}`);
      if (attempt >= ATTEMPTS) fail(`push to ${remote} was rejected ${ATTEMPTS} times: ${BRANCH} keeps moving`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}

// Checks <pr>; returns the PR number.
function validatePr(pr) {
  const n = Number(pr);
  if (!/^\d+$/.test(String(pr)) || !Number.isSafeInteger(n) || n < 1) fail(`the PR number must be a positive integer, not "${pr}"`);
  return n;
}

// The file each demo kind takes: its extension, and its name in pr-<n>/. A screenshot (no kind, or
// kind "image") is a .png, numbered instead.
const KINDS = { gif: { ext: ".gif", name: "demo.gif" }, video: { ext: ".mp4", name: "demo.mp4" } };
const isShot = (e) => e.kind === undefined || e.kind === "image";

// Checks <pr> and the manifest's entries; returns the PR number.
export function validate(pr, entries, cwd = process.cwd()) {
  const n = validatePr(pr);
  if (!Array.isArray(entries) || entries.length === 0) fail("the manifest must be a non-empty JSON array of {file, caption}");
  const seen = new Set();
  entries.forEach((e, i) => {
    const at = `manifest entry ${i + 1}`;
    if (!e || typeof e !== "object") fail(`${at} is not an object`);
    let ext = ".png";
    if (!isShot(e)) {
      if (!Object.hasOwn(KINDS, e.kind)) fail(`${at}: kind must be "gif" or "video", or "image" or left out for a screenshot`);
      if (seen.has(e.kind)) fail(`${at}: only one entry of kind "${e.kind}"`);
      seen.add(e.kind);
      ext = KINDS[e.kind].ext;
    }
    if (typeof e.file !== "string" || !e.file.toLowerCase().endsWith(ext)) fail(`${at}: file must be a path ending in ${ext}`);
    const file = resolve(cwd, e.file);
    if (!existsSync(file) || !statSync(file).isFile()) fail(`${at}: no file at ${e.file}`);
    if (typeof e.caption !== "string") fail(`${at}: caption must be a string`);
  });
  return n;
}

// Replaces pr-<n>/ on the ship-media branch with the manifest's screenshots; returns screens.json.
export function publish({ cwd = process.cwd(), pr, entries, repo, remote = "origin" }) {
  const n = validate(pr, entries, cwd);
  if (!repo) {
    const url = run(cwd, ["remote", "get-url", remote]);
    if (!url.ok) fail(`no remote "${remote}" to read owner/repo from; pass --repo <owner>/<repo>`);
    repo = repoSlug(url.out) ?? fail(`can't read owner/repo from ${remote}'s URL; pass --repo <owner>/<repo>`);
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) fail(`--repo must be <owner>/<repo>, not "${repo}"`);
  const folder = `pr-${n}`;
  // The screenshots, numbered in step order, then each demo found, in KINDS order.
  const shots = entries.filter(isShot);
  const width = Math.max(2, String(shots.length).length);
  const demos = Object.keys(KINDS).map((kind) => entries.find((e) => e.kind === kind)).filter(Boolean);
  const files = [...shots, ...demos].map((e, i) => ({
    path: isShot(e) ? `${folder}/${String(i + 1).padStart(width, "0")}.png` : `${folder}/${KINDS[e.kind].name}`,
    data: readFileSync(resolve(cwd, e.file)),
    caption: e.caption,
    kind: isShot(e) ? undefined : e.kind,
  }));
  const screens = files.map((f) => ({ url: rawUrl(repo, f.path), caption: f.caption, ...(f.kind ? { kind: f.kind } : {}) }));
  commitShipMedia({
    cwd,
    remote,
    message: `ship-media: screenshots for #${n} [skip ci]`,
    change(index) {
      index.removeFolder(`${folder}/`);
      for (const f of files) index.add(f.path, f.data);
      index.add(`${folder}/screens.json`, `${JSON.stringify(screens, null, 2)}\n`);
    },
  });
  return screens;
}

// Removes pr-<n>/ from the ship-media branch; returns whether a commit was made.
export function clear({ cwd = process.cwd(), pr, remote = "origin" }) {
  const n = validatePr(pr);
  const folder = `pr-${n}/`;
  const { commit } = commitShipMedia({
    cwd,
    remote,
    message: `ship-media: clear #${n} [skip ci]`,
    change: (index) => (index.has(folder) ? index.removeFolder(folder) : false),
  });
  return commit !== null;
}

// The cleanup rule: a closed PR's folder is kept this many days.
const KEEP_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// The folders to delete, by the cleanup rule. folders: PR numbers that have a pr-<n>/ folder.
// prs: {number, state, closed_at, merged_at} as GitHub's pulls API gives them. A folder goes when
// its PR is closed (merged or not) and its closed_at (else merged_at) is more than KEEP_DAYS days
// before now. Open PRs, PRs closed within KEEP_DAYS, closed PRs with no date and folders with no
// matching PR are kept. Returns the numbers sorted ascending.
export function expiredFolders({ folders, prs, now }) {
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(t)) fail(`now must be a date, not "${now}"`);
  // The PR list is builder-written JSON: junk entries (no number) are skipped, not errors.
  const byNumber = new Map(prs.map((p) => [Number(p?.number), p]));
  return [...new Set(folders.map(Number))]
    .filter((n) => {
      const pr = byNumber.get(n);
      if (pr?.state !== "closed") return false;
      const when = Date.parse(pr.closed_at ?? pr.merged_at ?? "");
      return Number.isFinite(when) && t - when > KEEP_DAYS * DAY_MS;
    })
    .sort((a, b) => a - b);
}

// The PR numbers that have a pr-<n>/ folder on <remote>'s ship-media branch, sorted; [] when the
// branch is missing. Read-only: fetches the branch into refs/remotes/<remote>/ship-media.
export function listFolders({ cwd = process.cwd(), remote = "origin" } = {}) {
  git(cwd, ["rev-parse", "--git-dir"]);
  const ls = run(cwd, ["ls-remote", "--exit-code", remote, `refs/heads/${BRANCH}`]);
  if (ls.status === 2) return [];
  if (!ls.ok) fail(`can't read ${remote}: ${ls.err.split("\n").pop()}`);
  const tracking = `refs/remotes/${remote}/${BRANCH}`;
  git(cwd, ["fetch", "-q", "--no-tags", remote, `+refs/heads/${BRANCH}:${tracking}`]);
  return git(cwd, ["ls-tree", "-d", "--name-only", "-z", `${tracking}^{tree}`])
    .split("\0")
    .map((name) => name.match(/^pr-(\d+)$/)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b);
}

// Removes the folders of PRs closed over KEEP_DAYS days ago (by expiredFolders) from the ship-media
// branch, all in one commit. prs as for expiredFolders. Returns the removed PR numbers; [] (and no
// commit) when the branch is missing or nothing is expired.
export function prune({ cwd = process.cwd(), remote = "origin", prs, now = new Date() }) {
  if (!Array.isArray(prs)) fail("the PR list must be a JSON array of {number, state, closed_at, merged_at}");
  const expired = expiredFolders({ folders: listFolders({ cwd, remote }), prs, now });
  if (expired.length === 0) return [];
  let removed = [];
  commitShipMedia({
    cwd,
    remote,
    message: `ship-media: remove folders of PRs closed over ${KEEP_DAYS} days ago [skip ci]`,
    change(index) {
      // The branch may have moved (or gone) since it was listed: remove only what is still there.
      removed = expired.filter((n) => index.has(`pr-${n}/`));
      for (const n of removed) index.removeFolder(`pr-${n}/`);
      return removed.length > 0;
    },
  });
  return removed;
}

const USAGE = "usage: ship-media.mjs publish <pr> <manifest.json> [--repo <owner>/<repo>] [--remote <name>] | clear <pr> [--remote <name>] | folders [--remote <name>] | prune <prs.json> [--now <ISO>] [--remote <name>]";

// prune's arguments from the CLI: reads the PR list file; --now is checked by expiredFolders.
function pruneArgs(pos, opts) {
  let prs;
  try {
    prs = JSON.parse(readFileSync(pos[0], "utf8"));
  } catch (e) {
    fail(`can't read the PR list ${pos[0]}: ${e.message}`);
  }
  return { prs, now: opts.now ?? new Date(), remote: opts.remote ?? "origin" };
}

function main(argv) {
  try {
    const [cmd, ...rest] = argv;
    if (!["publish", "clear", "folders", "prune"].includes(cmd)) fail(USAGE);
    const pos = [];
    const opts = {};
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--remote" || (a === "--repo" && cmd === "publish") || (a === "--now" && cmd === "prune")) {
        if (rest[i + 1] === undefined) fail(`${a} needs a value`);
        opts[a.slice(2)] = rest[++i];
      } else if (a.startsWith("--")) fail(`unknown option ${a}`);
      else pos.push(a);
    }
    if (pos.length !== { publish: 2, clear: 1, folders: 0, prune: 1 }[cmd]) fail(USAGE);
    if (cmd === "prune") {
      process.stdout.write(`${JSON.stringify({ removed: prune(pruneArgs(pos, opts)) })}\n`);
      return 0;
    }
    if (cmd === "folders") {
      process.stdout.write(`${JSON.stringify(listFolders({ remote: opts.remote ?? "origin" }))}\n`);
      return 0;
    }
    if (cmd === "clear") {
      process.stdout.write(`${JSON.stringify({ cleared: clear({ pr: pos[0], remote: opts.remote ?? "origin" }) })}\n`);
      return 0;
    }
    const [pr, file] = pos;
    let entries;
    try {
      entries = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      fail(`can't read the manifest ${file}: ${e.message}`);
    }
    // Manifest paths are relative to the cwd, like the manifest's own path.
    const screens = publish({ pr, entries, repo: opts.repo, remote: opts.remote ?? "origin" });
    process.stdout.write(`${JSON.stringify(screens, null, 2)}\n`);
    return 0;
  } catch (e) {
    const msg = e instanceof ShipMediaError ? e.message : `unexpected error: ${e?.message ?? e}`;
    process.stderr.write(`ship-media: ${msg.replace(/\s*\n\s*/g, " ")}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
