// node --test skills/build-spec/scripts/ship-media-cleanup.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expiredFolders } from "./ship-media.mjs";

const NOW = "2026-12-08T12:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms) => new Date(Date.parse(NOW) - ms).toISOString();
const open = (number) => ({ number, state: "open", closed_at: null, merged_at: null });
const closed = (number, at) => ({ number, state: "closed", closed_at: at, merged_at: null });
const merged = (number, at) => ({ number, state: "closed", closed_at: at, merged_at: at });

test("expiredFolders keeps open PRs and PRs closed within 30 days", () => {
  assert.deepEqual(expiredFolders({ folders: [1, 2, 3], prs: [open(1), closed(2, ago(DAY)), merged(3, ago(29 * DAY))], now: NOW }), []);
});

test("expiredFolders keeps a PR closed exactly 30 days ago and deletes one closed 30 days and 1 ms ago", () => {
  assert.deepEqual(expiredFolders({ folders: [4, 5], prs: [closed(4, ago(30 * DAY)), closed(5, ago(30 * DAY + 1))], now: NOW }), [5]);
});

test("expiredFolders deletes PRs merged or closed earlier, sorted", () => {
  const prs = [merged(20, "2026-01-02T00:00:00Z"), closed(7, ago(90 * DAY)), { number: 8, state: "closed", closed_at: null, merged_at: ago(40 * DAY) }];
  assert.deepEqual(expiredFolders({ folders: [20, 8, 7], prs, now: new Date(NOW) }), [7, 8, 20]);
});

test("expiredFolders leaves alone folders with no PR and closed PRs with no date", () => {
  const prs = [{ number: 9, state: "closed", closed_at: null, merged_at: null }, closed(99, ago(90 * DAY))];
  assert.deepEqual(expiredFolders({ folders: [9, 10], prs, now: NOW }), []);
});

test("expiredFolders takes another number of days", () => {
  const prs = [closed(1, ago(8 * DAY)), closed(2, ago(6 * DAY))];
  assert.deepEqual(expiredFolders({ folders: [1, 2], prs, now: NOW, days: 7 }), [1]);
});

// Temp-repo setup, the same pattern as ship-media.test.mjs.
const script = join(dirname(fileURLToPath(import.meta.url)), "ship-media.mjs");
const ID = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const env = { ...process.env, ...ID, GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env });
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr };
};
const must = (cwd, ...args) => {
  const r = git(cwd, ...args);
  assert.ok(r.ok, `git ${args.join(" ")}: ${r.err}`);
  return r.out;
};
const cli = (cwd, ...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", env });

// A clone with one commit on main, pushed to a local bare remote.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ship-media-cleanup-"));
  const remote = join(dir, "remote.git");
  const clone = join(dir, "clone");
  must(dir, "init", "-q", "--bare", "-b", "main", remote);
  must(dir, "clone", "-q", remote, clone);
  must(clone, "checkout", "-q", "-b", "main");
  writeFileSync(join(clone, "app.txt"), "app\n");
  must(clone, "add", "app.txt");
  must(clone, "commit", "-q", "-m", "init");
  must(clone, "push", "-q", "origin", "main");
  return { dir, remote, clone };
}

// Puts a ship-media branch on the remote holding pr-<n>/01.png for each n (plus a stray file).
function seedShipMedia(clone, numbers) {
  const work = mkdtempSync(join(tmpdir(), "ship-media-seed-"));
  must(work, "init", "-q", "-b", "ship-media");
  for (const n of numbers) {
    const folder = join(work, `pr-${n}`);
    spawnSync("mkdir", ["-p", folder]);
    writeFileSync(join(folder, "01.png"), `png:${n}`);
  }
  writeFileSync(join(work, "README.txt"), "media\n");
  must(work, "add", "-A");
  must(work, "commit", "-q", "-m", "seed");
  must(work, "push", "-q", must(clone, "remote", "get-url", "origin"), "ship-media:ship-media");
}

const tree = (cwd, ref) => must(cwd, "ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);
const refs = (cwd) => must(cwd, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter(Boolean);

test("folders prints the PR numbers with a folder on ship-media", () => {
  const { clone } = fixture();
  seedShipMedia(clone, [12, 3, 140]);
  const r = cli(clone, "folders");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [3, 12, 140]);
});

test("folders prints [] when there is no ship-media branch", () => {
  const { clone, remote } = fixture();
  const r = cli(clone, "folders", "--remote", "origin");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), []);
  assert.equal(git(remote, "rev-parse", "--verify", "refs/heads/ship-media").ok, false);
});

function prsFile(dir, prs) {
  const path = join(dir, "prs.json");
  writeFileSync(path, JSON.stringify(prs));
  return path;
}

test("prune removes the expired folders in one [skip ci] commit and moves no other ref", () => {
  const { dir, remote, clone } = fixture();
  seedShipMedia(clone, [1, 2, 3, 4, 5]);
  must(clone, "checkout", "-q", "-b", "feature");
  writeFileSync(join(clone, "wip.txt"), "uncommitted\n");
  const before = { remote: refs(remote).filter((r) => !r.startsWith("refs/heads/ship-media ")), local: must(clone, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"), head: must(clone, "symbolic-ref", "HEAD"), status: must(clone, "status", "--porcelain") };
  const tip = must(remote, "rev-parse", "ship-media");
  const prs = [open(1), closed(2, ago(31 * DAY)), merged(3, ago(10 * DAY)), merged(4, ago(200 * DAY))];
  const r = cli(clone, "prune", prsFile(dir, prs), "--now", NOW);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { removed: [2, 4] });
  assert.deepEqual(tree(remote, "ship-media"), ["README.txt", "pr-1/01.png", "pr-3/01.png", "pr-5/01.png"]);
  assert.equal(must(remote, "rev-parse", "ship-media^"), tip);
  assert.match(must(remote, "log", "-1", "--format=%s", "ship-media"), /\[skip ci\]/);
  assert.deepEqual(refs(remote).filter((r) => !r.startsWith("refs/heads/ship-media ")), before.remote);
  assert.equal(must(clone, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"), before.local);
  assert.equal(must(clone, "symbolic-ref", "HEAD"), before.head);
  assert.equal(must(clone, "status", "--porcelain"), before.status);
});

test("prune with --days uses that many days", () => {
  const { dir, remote, clone } = fixture();
  seedShipMedia(clone, [1, 2]);
  const r = cli(clone, "prune", prsFile(dir, [closed(1, ago(8 * DAY)), closed(2, ago(6 * DAY))]), "--now", NOW, "--days", "7");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { removed: [1] });
  assert.match(must(remote, "log", "-1", "--format=%s", "ship-media"), /closed over 7 days ago/);
});

test("prune makes no commit and no branch when there is no ship-media branch", () => {
  const { dir, remote, clone } = fixture();
  const before = refs(remote);
  const r = cli(clone, "prune", prsFile(dir, [closed(2, ago(90 * DAY))]), "--now", NOW);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { removed: [] });
  assert.deepEqual(refs(remote), before);
});

test("prune leaves the tip alone when nothing is expired", () => {
  const { dir, remote, clone } = fixture();
  seedShipMedia(clone, [1, 2]);
  const tip = must(remote, "rev-parse", "ship-media");
  const r = cli(clone, "prune", prsFile(dir, [open(1), closed(2, ago(DAY))]), "--now", NOW);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { removed: [] });
  assert.equal(must(remote, "rev-parse", "ship-media"), tip);
});

test("prune fails with one ship-media: line on a bad PR list", () => {
  const { dir, clone } = fixture();
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{}");
  const r = cli(clone, "prune", bad);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^ship-media: .+\n$/);
});
