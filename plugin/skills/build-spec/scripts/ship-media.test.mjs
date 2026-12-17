// node --test skills/build-spec/scripts/ship-media.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { repoSlug, commitShipMedia, clear, ShipMediaError } from "./ship-media.mjs";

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

// A clone with one commit on main, pushed to a local bare remote.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ship-media-"));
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

// Writes PNG-named files and a manifest; returns the manifest's path.
function manifest(dir, name, steps) {
  const entries = steps.map(([file, caption, body]) => {
    const path = join(dir, file);
    writeFileSync(path, body ?? `png:${file}`);
    return { file: path, caption };
  });
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(entries));
  return path;
}

const publish = (cwd, ...args) => spawnSync(process.execPath, [script, "publish", ...args], { cwd, encoding: "utf8", env });
const tree = (cwd, ref) => must(cwd, "ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);
const show = (cwd, spec) => must(cwd, "show", spec);

test("repoSlug reads owner/repo from https, ssh and proxy remote URLs", () => {
  assert.equal(repoSlug("https://github.com/grimfeld/swe-factory.git"), "grimfeld/swe-factory");
  assert.equal(repoSlug("https://github.com/grimfeld/swe-factory"), "grimfeld/swe-factory");
  assert.equal(repoSlug("git@github.com:grimfeld/swe-factory.git"), "grimfeld/swe-factory");
  assert.equal(repoSlug("ssh://git@github.com/grimfeld/swe-factory.git/"), "grimfeld/swe-factory");
  assert.equal(repoSlug("http://local_proxy@127.0.0.1:43215/git/grimfeld/swe-factory"), "grimfeld/swe-factory");
  assert.equal(repoSlug("remote"), null);
  assert.equal(repoSlug(""), null);
});

test("first publish creates ship-media as an orphan branch holding only pr-<n>/ and prints raw URLs", () => {
  const { dir, remote, clone } = fixture();
  const m = manifest(dir, "m.json", [["home.png", "Open the home page"], ["saved.png", "Click Save"]]);
  const r = publish(clone, "12", m, "--repo", "o/r");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [
    { url: "https://github.com/o/r/raw/ship-media/pr-12/01.png", caption: "Open the home page" },
    { url: "https://github.com/o/r/raw/ship-media/pr-12/02.png", caption: "Click Save" },
  ]);
  assert.deepEqual(tree(remote, "ship-media"), ["pr-12/01.png", "pr-12/02.png", "pr-12/screens.json"]);
  assert.equal(show(remote, "ship-media:pr-12/02.png"), "png:saved.png");
  assert.deepEqual(JSON.parse(show(remote, "ship-media:pr-12/screens.json")), JSON.parse(r.stdout));
  assert.equal(must(remote, "rev-list", "--count", "ship-media"), "1");
  assert.equal(git(remote, "merge-base", "main", "ship-media").ok, false);
});

test("a demo GIF and MP4 publish as demo.gif and demo.mp4, listed after the screenshots with their kind", () => {
  const { dir, remote, clone } = fixture();
  writeFileSync(join(dir, "out.gif"), "gif-bytes");
  writeFileSync(join(dir, "out.mp4"), "mp4-bytes");
  const m = join(dir, "m.json");
  writeFileSync(m, JSON.stringify([
    { file: join(dir, "out.mp4"), caption: "The whole run", kind: "video" },
    { file: join(dir, "home.png"), caption: "Open the home page" },
    { file: join(dir, "out.gif"), caption: "The run", kind: "gif" },
    { file: join(dir, "saved.png"), caption: "Click Save" },
  ]));
  writeFileSync(join(dir, "home.png"), "png:home");
  writeFileSync(join(dir, "saved.png"), "png:saved");
  const r = publish(clone, "12", m, "--repo", "o/r");
  assert.equal(r.status, 0, r.stderr);
  const base = "https://github.com/o/r/raw/ship-media/pr-12";
  assert.deepEqual(JSON.parse(r.stdout), [
    { url: `${base}/01.png`, caption: "Open the home page" },
    { url: `${base}/02.png`, caption: "Click Save" },
    { url: `${base}/demo.gif`, caption: "The run", kind: "gif" },
    { url: `${base}/demo.mp4`, caption: "The whole run", kind: "video" },
  ]);
  assert.deepEqual(tree(remote, "ship-media"), ["pr-12/01.png", "pr-12/02.png", "pr-12/demo.gif", "pr-12/demo.mp4", "pr-12/screens.json"]);
  assert.equal(show(remote, "ship-media:pr-12/demo.gif"), "gif-bytes");
  assert.equal(show(remote, "ship-media:pr-12/demo.mp4"), "mp4-bytes");
  assert.deepEqual(JSON.parse(show(remote, "ship-media:pr-12/screens.json")), JSON.parse(r.stdout));
});

test("kind \"image\" is a plain screenshot: numbered with the others, with no kind in screens.json", () => {
  const { dir, clone } = fixture();
  writeFileSync(join(dir, "a.png"), "png:a");
  writeFileSync(join(dir, "b.png"), "png:b");
  const m = join(dir, "m.json");
  writeFileSync(m, JSON.stringify([
    { file: join(dir, "a.png"), caption: "First", kind: "image" },
    { file: join(dir, "b.png"), caption: "Second" },
    { file: join(dir, "b.png"), caption: "Third", kind: "image" },
  ]));
  const r = publish(clone, "7", m, "--repo", "o/r");
  assert.equal(r.status, 0, r.stderr);
  const base = "https://github.com/o/r/raw/ship-media/pr-7";
  assert.deepEqual(JSON.parse(r.stdout), [
    { url: `${base}/01.png`, caption: "First" },
    { url: `${base}/02.png`, caption: "Second" },
    { url: `${base}/03.png`, caption: "Third" },
  ]);
});

test("publishing again replaces the PR's folder, keeps another PR's folder, and says [skip ci]", () => {
  const { dir, remote, clone } = fixture();
  assert.equal(publish(clone, "7", manifest(dir, "a.json", [["a1.png", "one"], ["a2.png", "two"], ["a3.png", "three"]]), "--repo", "o/r").status, 0);
  assert.equal(publish(clone, "8", manifest(dir, "b.json", [["b1.png", "other"]]), "--repo", "o/r").status, 0);
  const r = publish(clone, "7", manifest(dir, "c.json", [["c1.png", "new one", "fresh"]]), "--repo", "o/r");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(tree(remote, "ship-media"), ["pr-7/01.png", "pr-7/screens.json", "pr-8/01.png", "pr-8/screens.json"]);
  assert.equal(show(remote, "ship-media:pr-7/01.png"), "fresh");
  assert.equal(show(remote, "ship-media:pr-8/01.png"), "png:b1.png");
  assert.deepEqual(JSON.parse(show(remote, "ship-media:pr-7/screens.json")), [{ url: "https://github.com/o/r/raw/ship-media/pr-7/01.png", caption: "new one" }]);
  assert.equal(must(remote, "rev-list", "--count", "ship-media"), "3");
  for (const msg of must(remote, "log", "--format=%s", "ship-media").split("\n")) assert.match(msg, /^ship-media: screenshots for #\d+ \[skip ci\]$/);
});

test("the caller's HEAD, index, working tree and every other branch stay as they were", () => {
  const { dir, remote, clone } = fixture();
  must(clone, "branch", "feature");
  writeFileSync(join(clone, "app.txt"), "edited\n");
  writeFileSync(join(clone, "new.txt"), "untracked\n");
  must(clone, "add", "new.txt");
  const refs = (cwd) => must(cwd, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags");
  const before = { head: must(clone, "symbolic-ref", "HEAD"), status: must(clone, "status", "--porcelain"), refs: refs(clone), remoteRefs: refs(remote), app: readFileSync(join(clone, "app.txt"), "utf8") };
  const r = publish(clone, "3", manifest(dir, "m.json", [["s.png", "step"]]), "--repo", "o/r");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(must(clone, "symbolic-ref", "HEAD"), before.head);
  assert.equal(must(clone, "status", "--porcelain"), before.status);
  assert.equal(refs(clone), before.refs);
  assert.equal(readFileSync(join(clone, "app.txt"), "utf8"), before.app);
  assert.equal(existsSync(join(clone, "pr-3")), false);
  const after = refs(remote).split("\n").filter((l) => !l.startsWith("refs/heads/ship-media "));
  assert.deepEqual(after, before.remoteRefs.split("\n"));
});

test("a push rejected because someone else pushed meanwhile is redone on top of their commit", () => {
  const { dir, remote, clone } = fixture();
  const other = join(dir, "other");
  must(dir, "clone", "-q", remote, other);
  let calls = 0;
  const saved = { ...process.env };
  Object.assign(process.env, ID);
  try {
    commitShipMedia({
      cwd: clone,
      message: "ship-media: test [skip ci]",
      change(index) {
        calls++;
        if (calls === 1) commitShipMedia({ cwd: other, message: "theirs [skip ci]", change: (i) => i.add("pr-1/01.png", "theirs") });
        index.removeFolder("pr-2/");
        index.add("pr-2/01.png", "mine");
      },
    });
  } finally {
    process.env = saved;
  }
  assert.equal(calls, 2);
  assert.deepEqual(tree(remote, "ship-media"), ["pr-1/01.png", "pr-2/01.png"]);
  assert.equal(must(remote, "log", "--format=%s", "ship-media"), "ship-media: test [skip ci]\ntheirs [skip ci]");
});

test("a push the remote declines (a hook) fails at once with one ship-media: line", () => {
  const { dir, remote, clone } = fixture();
  const hook = join(remote, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho nope >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const r = publish(clone, "4", manifest(dir, "m.json", [["s.png", "step"]]), "--repo", "o/r");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^ship-media: push to origin failed: .+\n$/);
  assert.equal(r.stdout, "");
});

test("without --repo, owner/repo comes from the remote's URL; a URL that gives none asks for --repo", () => {
  const dir = mkdtempSync(join(tmpdir(), "ship-media-"));
  const remote = join(dir, "acme", "app.git");
  must(dir, "init", "-q", "--bare", "-b", "main", remote);
  const clone = join(dir, "clone");
  must(dir, "clone", "-q", remote, clone);
  must(clone, "remote", "add", "up", remote);
  const m = manifest(dir, "m.json", [["s.png", "step"]]);
  const r = publish(clone, "5", m, "--remote", "up");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout)[0].url, "https://github.com/acme/app/raw/ship-media/pr-5/01.png");
  must(clone, "remote", "set-url", "origin", "nowhere");
  const bad = publish(clone, "5", m);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^ship-media: .*--repo.*\n$/);
});

test("bad input exits 1 with one ship-media: line and publishes nothing", () => {
  const { dir, remote, clone } = fixture();
  const good = manifest(dir, "good.json", [["s.png", "step"]]);
  const write = (name, value) => { const p = join(dir, name); writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value)); return p; };
  writeFileSync(join(dir, "s.jpg"), "jpg");
  writeFileSync(join(dir, "d.gif"), "gif");
  writeFileSync(join(dir, "d.mp4"), "mp4");
  const shot = { file: join(dir, "s.png"), caption: "x" };
  const gif = { file: join(dir, "d.gif"), caption: "x", kind: "gif" };
  const video = { file: join(dir, "d.mp4"), caption: "x", kind: "video" };
  const cases = [
    ["1", write("gifpng.json", [{ ...shot, kind: "gif" }])],
    ["1", write("videogif.json", [{ ...gif, kind: "video" }])],
    ["1", write("pnggif.json", [{ file: join(dir, "d.gif"), caption: "x" }])],
    ["1", write("kind.json", [{ ...shot, kind: "audio" }])],
    ["1", write("imagegif.json", [{ file: join(dir, "d.gif"), caption: "x", kind: "image" }])],
    ["1", write("twogifs.json", [shot, gif, gif])],
    ["1", write("twovideos.json", [shot, video, video])],
    ["0", good], ["-3", good], ["1.5", good], ["abc", good],
    ["1", write("empty.json", [])],
    ["1", write("obj.json", { file: join(dir, "s.png"), caption: "x" })],
    ["1", write("notjson.json", "{")],
    ["1", join(dir, "missing.json")],
    ["1", write("jpg.json", [{ file: join(dir, "s.jpg"), caption: "x" }])],
    ["1", write("gone.json", [{ file: join(dir, "gone.png"), caption: "x" }])],
    ["1", write("cap.json", [{ file: join(dir, "s.png"), caption: 3 }])],
  ];
  for (const [pr, m] of cases) {
    const r = publish(clone, pr, m, "--repo", "o/r");
    assert.equal(r.status, 1, `${pr} ${m}`);
    assert.match(r.stderr, /^ship-media: [^\n]+\n$/, `${pr} ${m}`);
  }
  const usage = spawnSync(process.execPath, [script, "publish", "1"], { cwd: clone, encoding: "utf8", env });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /^ship-media: usage/);
  assert.equal(git(remote, "rev-parse", "--verify", "ship-media").ok, false);
});

test("the commit carries git's identity, or ship's when git has none", () => {
  const { dir, remote, clone } = fixture();
  assert.equal(publish(clone, "1", manifest(dir, "a.json", [["a.png", "a"]]), "--repo", "o/r").status, 0);
  assert.equal(must(remote, "log", "-1", "--format=%an <%ae>|%cn <%ce>", "ship-media"), "t <t@example.com>|t <t@example.com>");
  const bare = Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_(AUTHOR|COMMITTER)_|^EMAIL$/.test(k)));
  bare.HOME = mkdtempSync(join(tmpdir(), "ship-media-home-"));
  bare.XDG_CONFIG_HOME = bare.HOME;
  const r = spawnSync(process.execPath, [script, "publish", "2", manifest(dir, "b.json", [["b.png", "b"]]), "--repo", "o/r"], { cwd: clone, encoding: "utf8", env: bare });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(must(remote, "log", "-1", "--format=%an <%ae>|%cn <%ce>", "ship-media"), "ship <ship@users.noreply.github.com>|ship <ship@users.noreply.github.com>");
});

const clearCli = (cwd, ...args) => spawnSync(process.execPath, [script, "clear", ...args], { cwd, encoding: "utf8", env });

test("clear removes the PR's folder in one commit and keeps another PR's", () => {
  const { dir, remote, clone } = fixture();
  assert.equal(publish(clone, "7", manifest(dir, "a.json", [["a1.png", "one"]]), "--repo", "o/r").status, 0);
  assert.equal(publish(clone, "8", manifest(dir, "b.json", [["b1.png", "other"]]), "--repo", "o/r").status, 0);
  const r = clearCli(clone, "7");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { cleared: true });
  assert.deepEqual(tree(remote, "ship-media"), ["pr-8/01.png", "pr-8/screens.json"]);
  assert.equal(must(remote, "rev-list", "--count", "ship-media"), "3");
  assert.equal(must(remote, "log", "-1", "--format=%s", "ship-media"), "ship-media: clear #7 [skip ci]");
});

test("clear without a ship-media branch makes no branch and exits 0", () => {
  const { remote, clone } = fixture();
  const r = clearCli(clone, "7");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { cleared: false });
  assert.equal(git(remote, "rev-parse", "--verify", "ship-media").ok, false);
});

test("clear when the folder is absent makes no new commit", () => {
  const { dir, remote, clone } = fixture();
  assert.equal(publish(clone, "8", manifest(dir, "b.json", [["b1.png", "other"]]), "--repo", "o/r").status, 0);
  const before = must(remote, "rev-parse", "ship-media");
  const r = clearCli(clone, "7");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { cleared: false });
  assert.equal(must(remote, "rev-parse", "ship-media"), before);
  assert.equal(clearCli(clone, "x").status, 1);
  assert.equal(clear({ cwd: clone, pr: 7 }), false);
});

test("a branch that moves on every attempt gives up after 3 change() calls", () => {
  const { dir, remote, clone } = fixture();
  const other = join(dir, "other");
  must(dir, "clone", "-q", remote, other);
  let calls = 0;
  const saved = { ...process.env };
  Object.assign(process.env, ID);
  try {
    assert.throws(
      () => commitShipMedia({
        cwd: clone,
        message: "ship-media: test [skip ci]",
        change(index) {
          calls++;
          const n = calls;
          commitShipMedia({ cwd: other, message: "theirs [skip ci]", change: (i) => i.add(`pr-${n}/01.png`, "theirs") });
          index.add("pr-99/01.png", "mine");
        },
      }),
      (e) => e instanceof ShipMediaError && /rejected 3 times/.test(e.message),
    );
  } finally {
    process.env = saved;
  }
  assert.equal(calls, 3);
});

test("publish to a remote that can't be read exits 1 with one ship-media: can't read line", () => {
  const { dir, clone } = fixture();
  must(clone, "remote", "add", "bad", join(dir, "nonexistent.git"));
  const r = publish(clone, "1", manifest(dir, "m.json", [["s.png", "step"]]), "--repo", "o/r", "--remote", "bad");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^ship-media: can't read /);
});
