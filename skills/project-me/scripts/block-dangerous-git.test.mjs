import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "block-dangerous-git.mjs");

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// A repository on branch `branch`, with a bare repository beside it as origin; with `pushed`, main is pushed there and
// origin/HEAD points at origin/main. rm() removes both.
function repo({ branch = "feature", pushed = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "guard-"));
  const dir = join(root, "work");
  const remote = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "init", "-q", "-b", "main", dir);
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", remote);
  if (pushed) {
    git(dir, "push", "-q", "origin", "main");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }
  if (branch !== "main") git(dir, "checkout", "-q", "-b", branch);
  return dir;
}

const rm = (dir) => rmSync(dirname(dir), { recursive: true, force: true });

const run = (cwd, command) =>
  spawnSync(process.execPath, [SCRIPT], { cwd, input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd }), encoding: "utf8" });

test("blocks destructive commands", () => {
  const dir = repo();
  try {
    for (const command of [
      "git push --force origin feature",
      "git push -f origin feature",
      "git push -uf origin feature",
      "git push --force-with-lease origin feature",
      "git push origin +feature",
      "git push --mirror origin",
      "git push --all origin",
      "git push origin --delete feature",
      "git push origin :feature",
      "git push origin main",
      "git push origin HEAD:main",
      "git push -u origin feature:refs/heads/main",
      "cd . && git push origin main",
      "git -C . push origin main",
      "git reset --hard HEAD~1",
      "git clean -fd",
      "git clean -xf",
      "git branch -D feature",
      "git checkout .",
      "git checkout -- .",
      "git restore .",
      "git commit --no-verify -m wip",
      "git commit -nm wip",
      "bash -c 'git push --force origin feature'",
      "sudo git reset --hard",
      "git branch --delete --force feature",
      "git branch -df feature",
      "git push -ud origin feature",
      "echo x | xargs git push --force origin feature",
      "git -c remote.origin.push=HEAD:refs/heads/main push",
      "git config remote.origin.push HEAD:refs/heads/main",
      "git config push.default current",
      "git config remote.x.pushurl https://github.com/o/r.git",
      "git config url.https://github.com/o/r.git.pushInsteadOf /tmp/empty.git",
      "git -c url.a.pushInsteadOf=b push origin main",
      "git -c remote.origin.pushurl=https://github.com/o/r.git push origin feature",
      "git remote set-url --push origin https://github.com/o/r.git",
      "git remote -v set-url --push origin https://github.com/o/r.git",
      "git --config-env=remote.origin.pushurl=URL push origin feature",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.pushurl GIT_CONFIG_VALUE_0=/tmp/real.git git push origin feature",
      "env GIT_CONFIG_PARAMETERS=\"'remote.origin.push'='HEAD:refs/heads/main'\" git push origin feature",
      "export GIT_CONFIG_GLOBAL=/tmp/evil; git push origin feature",
      "GIT_CONFIG_SYSTEM=/tmp/evil sh -c 'git push origin feature'",
    ]) {
      const r = run(dir, command);
      assert.equal(r.status, 2, `${command} should be blocked`);
      assert.match(r.stderr, /^BLOCKED/, command);
    }
  } finally {
    rm(dir);
  }
});

test("allows everyday commands, pushing a branch included", () => {
  const dir = repo();
  try {
    for (const command of [
      "git push origin feature",
      "git push -u origin HEAD",
      "git push",
      "git push origin HEAD:refs/heads/spec/12-x",
      "git push --follow-tags origin feature",
      "git reset HEAD~1",
      "git clean -n",
      "git branch -d feature",
      "git branch -dr origin/feature",
      "git config --get remote.origin.push",
      "git config user.name x",
      "git remote set-url origin https://github.com/o/r.git",
      "GIT_AUTHOR_NAME=x git commit -m y",
      "git remote -v",
      "git checkout main",
      "git restore src/a.ts",
      "git commit -m 'add a feature'",
      "git commit --amend -m x",
      "npm test",
      "git commit -m 'never use git push --force' -m 'or -n'",
      "cat <<'EOF'\ngit push --force origin main\nEOF",
      "",
    ]) {
      assert.equal(run(dir, command).status, 0, `${command} should be allowed`);
    }
  } finally {
    rm(dir);
  }
});

test("a bare push is blocked on the default branch only", () => {
  const dir = repo({ branch: "main" });
  try {
    assert.equal(run(dir, "git push").status, 2);
    assert.equal(run(dir, "git push origin").status, 2);
  } finally {
    rm(dir);
  }
});

test("the first push of the default branch is allowed, to a configured remote that lacks it", () => {
  const dir = repo({ branch: "main", pushed: false });
  try {
    assert.equal(run(dir, "git push -u origin main").status, 0);
    assert.equal(run(dir, "git push").status, 0);
    assert.equal(run(dir, "git push --force origin main").status, 2);
    assert.equal(run(dir, "git push https://github.com/o/r.git main").status, 2, "a URL is never a first push");
    assert.equal(run(dir, "git push upstream HEAD:main").status, 2, "an unknown remote is never a first push");
  } finally {
    rm(dir);
  }
});

test("the first-push exception asks the remote, not the local tracking refs", () => {
  const dir = repo();
  try {
    git(dir, "remote", "add", "upstream", git(dir, "remote", "get-url", "origin"));
    assert.equal(run(dir, "git push https://github.com/o/r.git main").status, 2);
    assert.equal(run(dir, "git push upstream HEAD:main").status, 2);
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    assert.equal(run(dir, "git push origin main").status, 2);
    assert.equal(run(dir, "git push origin HEAD:refs/heads/main").status, 2);
  } finally {
    rm(dir);
  }
});

test("the first-push exception asks the address the push would use", () => {
  const dir = repo({ branch: "main", pushed: false });
  const real = join(dirname(dir), "real.git");
  try {
    // A second repository that already has main: the push address the checks must see.
    git(dirname(dir), "init", "-q", "--bare", "-b", "main", real);
    git(dir, "push", "-q", real, "main");
    const empty = git(dir, "remote", "get-url", "origin");
    assert.equal(run(dir, "git push origin main").status, 0, "origin itself lacks main");
    assert.equal(run(dir, `git -c remote.origin.url=${real} push origin main`).status, 2, "-c options reach the check");
    git(dir, "remote", "set-url", "--push", "origin", real);
    assert.equal(run(dir, "git push origin main").status, 2, "pushurl differs from the fetch address");
    git(dir, "config", "--unset", "remote.origin.pushurl");
    git(dir, "config", `url.${real}.pushInsteadOf`, empty);
    assert.equal(run(dir, "git push origin main").status, 2, "pushInsteadOf rewrites the push address");
  } finally {
    rm(dir);
  }
});

const PUSH_TO_MAIN = "[remote \"origin\"]\n\tpush = HEAD:refs/heads/main\n";

test("blocks a push that git's effective configuration sends to main, forces or mirrors", () => {
  const dir = repo();
  const root = dirname(dir);
  try {
    assert.equal(run(dir, "git push origin feature").status, 0);
    git(dir, "config", "remote.origin.push", "refs/heads/feature:refs/heads/main");
    assert.equal(run(dir, "git push origin").status, 2, "a configured refspec");
    assert.equal(run(dir, "git push origin feature").status, 2, "a src-only refspec takes the configured destination");
    assert.equal(run(dir, "git push origin feature:feature").status, 0, "an explicit destination wins");
    git(dir, "config", "--unset", "remote.origin.push");
    git(dir, "config", "push.default", "matching");
    assert.equal(run(dir, "git push").status, 2, "push.default matching");
    git(dir, "config", "--unset", "push.default");
    git(dir, "config", "remote.origin.push", "+refs/heads/feature:refs/heads/feature");
    assert.match(run(dir, "git push origin").stderr, /force-pushing/);
    git(dir, "config", "--unset", "remote.origin.push");
    git(dir, "config", "remote.origin.mirror", "true");
    assert.match(run(dir, "git push origin feature").stderr, /mirror/);
    git(dir, "config", "--unset", "remote.origin.mirror");
    // Included files, and the HOME, XDG_CONFIG_HOME and GIT_DIR the command sets, are read too.
    writeFileSync(join(root, "inc"), PUSH_TO_MAIN);
    git(dir, "config", "include.path", join(root, "inc"));
    assert.equal(run(dir, "git push origin").status, 2, "include.path");
    git(dir, "config", "--unset", "include.path");
    mkdirSync(join(root, "home", "xdg", "git"), { recursive: true });
    writeFileSync(join(root, "home", ".gitconfig"), PUSH_TO_MAIN);
    writeFileSync(join(root, "home", "xdg", "git", "config"), PUSH_TO_MAIN);
    assert.equal(run(dir, `HOME=${join(root, "home")} git push origin feature`).status, 2, "HOME");
    assert.equal(run(dir, `XDG_CONFIG_HOME=${join(root, "home", "xdg")} git push origin`).status, 2, "XDG_CONFIG_HOME");
    assert.equal(run(dir, `env -S 'HOME=${join(root, "home")} git push origin'`).status, 2, "env -S");
    assert.equal(run(dir, `f() { HOME=${join(root, "home")} git "$@"; }; f push origin feature`).status, 2, "a function wrapper");
    assert.equal(run(dir, `GIT_DIR=${join(root, "nowhere")} git push origin feature`).status, 0, "a GIT_DIR without push config");
    assert.equal(run(dir, "git push origin feature").status, 0, "the repository's own config is clean again");
  } finally {
    rm(dir);
  }
});

test("blocks what the walker can't read before a push, and a config change earlier in the same line", () => {
  const dir = repo();
  try {
    for (const command of [
      "printf -v HOME %s /tmp/evil; git push origin feature",
      "HOME=$(mktemp -d) git push origin feature",
      "GIT_CONFIG_PARAMETERS+=\"'remote.origin.push'='HEAD:refs/heads/main'\" git push origin",
      "f() { git push origin main; }; f",
      "if true; then git push origin main; fi",
      "G=git; $G push origin main",
      "git config include.path /tmp/evil",
      "git remote add --mirror=push m /tmp/x.git",
      "printf '[remote \"origin\"]\\n\\tpush = HEAD:refs/heads/main\\n' >> .git/config && git push origin",
      "git branch -u origin/main && git push",
      "git -C \"$WT\" push origin feature",
    ]) {
      const r = run(dir, command);
      assert.equal(r.status, 2, `${command} should be blocked`);
    }
    assert.equal(run(dir, "echo x > notes.md && git push origin feature").status, 0, "other writes are fine");
  } finally {
    rm(dir);
  }
});

test("the first-push exception holds against the effective push address only", () => {
  const dir = repo({ branch: "main", pushed: false });
  const root = dirname(dir);
  const real = join(root, "real.git");
  try {
    git(root, "init", "-q", "--bare", "-b", "main", real);
    git(dir, "push", "-q", real, "main");
    assert.equal(run(dir, "git push").status, 0, "origin lacks main");
    mkdirSync(join(root, "home"));
    writeFileSync(join(root, "home", ".gitconfig"), `[remote "origin"]\n\tpushurl = ${real}\n`);
    assert.equal(run(dir, `HOME=${join(root, "home")} git push origin main`).status, 2, "HOME's pushurl points at a repository that has main");
  } finally {
    rm(dir);
  }
});

test("the first-push check never lets the checked command's configuration run a program", () => {
  const dir = repo({ branch: "main", pushed: false });
  const root = dirname(dir);
  const ran = join(root, "ran");
  try {
    // A configuration the command chose (GIT_DIR, HOME): the exception is skipped, nothing is probed.
    const hostile = join(root, "hostile");
    git(root, "init", "-q", "-b", "main", hostile);
    git(hostile, "remote", "add", "origin", "ssh://127.0.0.1:9/x.git");
    git(hostile, "config", "core.sshCommand", `touch ${ran}`);
    assert.equal(run(dir, `GIT_DIR=${join(hostile, ".git")} git push origin main`).status, 2);
    assert.equal(run(dir, `git --git-dir=${join(hostile, ".git")} push origin main`).status, 2);
    assert.equal(existsSync(ran), false, "sshCommand ran inside the hook");
    // The repository's own configuration: probed with sshCommand, uploadpack and the ext:: protocol switched off.
    // (credential.helper is switched off too, but only an https address that asks for credentials would reach it.)
    git(dir, "config", "core.sshCommand", `touch ${ran}`);
    git(dir, "remote", "set-url", "--push", "origin", "ssh://127.0.0.1:9/x.git");
    assert.equal(run(dir, "git push origin main").status, 2, "an address that can't be asked keeps the push blocked");
    assert.equal(existsSync(ran), false, "core.sshCommand ran");
    const origin = git(dir, "remote", "get-url", "origin");
    git(dir, "remote", "set-url", "--push", "origin", `file://${origin}`);
    git(dir, "config", `remote.file://${origin}.uploadpack`, `touch ${ran}; git-upload-pack`);
    run(dir, "git push origin main");
    assert.equal(existsSync(ran), false, "remote.<url>.uploadpack ran");
    git(dir, "config", "protocol.ext.allow", "always");
    git(dir, "remote", "set-url", "--push", "origin", `ext::sh -c touch% ${ran}`);
    assert.equal(run(dir, "git push origin main").status, 2);
    assert.equal(existsSync(ran), false, "an ext:: address ran");
  } finally {
    rm(dir);
  }
});

test("reads the default branch from origin/HEAD", () => {
  const dir = repo();
  try {
    git(dir, "push", "-q", "origin", "HEAD:refs/heads/trunk");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    assert.equal(run(dir, "git push origin trunk").status, 2);
    assert.equal(run(dir, "git push origin main").status, 0);
  } finally {
    rm(dir);
  }
});

test("git-rules.mjs is an exact copy of the plugin's shared module", () => {
  // project-me installs this folder's copy into the project; build-spec's builder guard uses the original.
  const copy = readFileSync(join(HERE, "git-rules.mjs"), "utf8");
  const original = readFileSync(join(HERE, "../../build-spec/scripts/git-rules.mjs"), "utf8");
  assert.equal(copy, original, "skills/project-me/scripts/git-rules.mjs differs from skills/build-spec/scripts/git-rules.mjs: copy the latter over the former");
});

test("non-Bash tools and unreadable input are allowed", () => {
  const r = spawnSync(process.execPath, [SCRIPT], { input: "not json", encoding: "utf8" });
  assert.equal(r.status, 0);
  const t = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify({ tool_name: "Read", tool_input: { command: "git push --force" } }), encoding: "utf8" });
  assert.equal(t.status, 0);
});
