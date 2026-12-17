// node --test skills/build-spec/scripts/builder-guard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { decide, segments } from "./builder-guard.mjs";
import { markerPath, writeMarker, readMarker, clearMarker } from "./builder-marker.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const guard = join(here, "builder-guard.mjs");
const markerCli = join(here, "builder-marker.mjs");

// A fake git: the checkout's current branch and origin/HEAD, per directory.
const fakeGit = ({ current = "spec/314-builder-hooks", originHead = "main" } = {}) => ({
  currentBranch: () => current,
  defaultBranch: () => originHead,
});
const marker = { specs: [314], default_branch: "main" };
const bash = (command, cwd = "/repo") => ({ tool_name: "Bash", tool_input: { command }, cwd, session_id: "s1" });
const denied = (command, opts = {}) => decide(bash(command), { marker, git: fakeGit(opts) });

// Commands the guard must deny in a builder session, by what they do.
const DENY = {
  "gh pr merge": [
    "gh pr merge 12 --merge",
    "gh pr merge --auto --squash",
    "cd /repo && GH_REPO=a/b gh pr merge 12",
    "gh -R grimfeld/skills pr merge 12",
    "gh api -X PUT repos/grimfeld/skills/pulls/12/merge",
    "gh api --method=PUT repos/{owner}/{repo}/pulls/12/merge -f merge_method=merge",
    "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
    "bash -c 'gh pr merge 12'",
    "eval 'gh pr merge 12'",
    "eval gh pr merge 12",
    "echo 12 | xargs gh pr merge",
    "echo 12 | xargs -n1 -I{} gh pr merge {} --merge",
    "env -u GH_TOKEN gh pr merge 12",
    "env --unset=GH_TOKEN -C /repo gh pr merge 12",
    "gh api graphql --input - <<'EOF'\n{\"query\":\"mutation { mergePullRequest(input: {pullRequestId: \\\"x\\\"}) { clientMutationId } }\"}\nEOF",
    "cat <<EOF > /tmp/x.md\nrunning `gh pr merge 12` now\nEOF",
    "cat <<EOF\n$(gh pr merge 12)\nEOF",
    "echo \"$(gh pr merge 12)\"",
    "echo \"`gh pr merge 12`\"",
  ],
  "push to the default branch": [
    "git push origin main",
    "git push origin HEAD:main",
    "git push origin HEAD:refs/heads/main",
    "git push -u origin spec/314-x:main",
    "git -C /repo push origin main",
    "git push origin :main",
    "git push origin trunk", // origin/HEAD says trunk
    "git push --all origin",
    "git push --mirror origin",
    "gh api -X PATCH repos/a/b/git/refs/heads/main -f sha=abc",
  ],
  "force-push": [
    "git push --force origin spec/314-x",
    "git push -f origin spec/314-x",
    "git push -uf origin spec/314-x",
    "git push origin +spec/314-x",
    "git push origin +HEAD:spec/314-x",
    "git push --force-with-lease origin spec/314-x",
    "git push --force-with-lease=spec/314-x:abc origin spec/314-x",
    "git push --force-if-includes --force-with-lease origin spec/314-x",
  ],
  "adding ship": [
    "gh issue edit 12 --add-label ship",
    "gh pr edit 12 --add-label 'pr-reviewed,ship'",
    "gh pr edit 12 --add-label=ship",
    "gh api repos/a/b/issues/12/labels -f labels[]=ship",
    "gh api repos/a/b/issues/12/labels -f 'labels[]=ship'",
    "gh api -X PUT repos/a/b/issues/12/labels -f \"labels[]=ship\"",
    "gh api -X PATCH repos/a/b/issues/12 -f labels[]=ship",
    "echo '{\"labels\":[\"ship\"]}' | gh api repos/a/b/issues/12/labels --input -",
    "gh pr create --draft --label ship --title x --body y",
    "gh api repos/a/b/issues/12/labels --input - <<'EOF'\n{\"labels\":[\"ship\"]}\nEOF",
    "ID=$(gh api repos/a/b/labels/ship --jq .node_id) && gh api graphql -f query=\"mutation { addLabelsToLabelable(input: {labelableId: \\\"PR_x\\\", labelIds: [\\\"$ID\\\"]}) { clientMutationId } }\"",
  ],
  "changing git's push configuration": [
    "git config remote.origin.push refs/heads/x:refs/heads/main",
    "git config --add remote.origin.push HEAD:main",
    "git config push.default matching",
    "git config --global push.default matching",
    "git config set push.default current",
    "git -c remote.origin.push=HEAD:main push origin",
    "git -c push.default=matching push",
    "git config remote.origin.pushurl https://github.com/o/r.git",
    "git config url.https://github.com/o/r.git.pushInsteadOf https://github.com/o/fork.git",
    "git -c url.a.pushInsteadOf=b push origin spec/314-builder-hooks",
    "git remote set-url --push origin https://github.com/o/r.git",
    "git remote -v set-url --push origin https://github.com/o/r.git",
    "git --config-env=remote.origin.push=REFSPEC push origin",
    "git --config-env remote.origin.push=REFSPEC push origin",
    // A feature-branch push sent to main through git's environment.
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.push GIT_CONFIG_VALUE_0=HEAD:refs/heads/main git push origin spec/314-builder-hooks",
    "env GIT_CONFIG_PARAMETERS=\"'remote.origin.push'='HEAD:refs/heads/main'\" git push origin",
    "env -u HOME GIT_CONFIG_GLOBAL=/tmp/evil git push origin",
    "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.push GIT_CONFIG_VALUE_0=HEAD:main; git push origin",
    "GIT_CONFIG_SYSTEM=/tmp/evil bash -c 'git push origin spec/314-builder-hooks'",
  ],
  "switching the guard off": [
    "node /p/skills/build-spec/scripts/builder-marker.mjs clear",
    "node \"${CLAUDE_PLUGIN_ROOT}/skills/build-spec/scripts/builder-marker.mjs\" clear",
    "rm -f /tmp/ship-builder-0/s1.json",
    "rm -rf /tmp/ship-builder-0",
    "mv /tmp/ship-builder-0/s1.json /tmp/old.json",
    "truncate -s0 /tmp/ship-builder-0/s1.json",
    "echo {} > /tmp/ship-builder-0/s1.json",
    ": >/tmp/ship-builder-0/s1.json",
    "cd /tmp && rm -r ship-builder-0",
    "find /tmp/ship-builder-0 -name '*.json' -delete",
  ],
};

// Commands the guard must allow, even in a builder session.
const ALLOW = [
  "git push origin spec/314-builder-hooks",
  "git push -u origin spec/314-builder-hooks",
  "git push origin HEAD:spec/314-builder-hooks",
  "git push origin HEAD",
  "git push",
  "git status && git log --oneline -3",
  "gh api repos/a/b/pulls/12/merge", // a GET: is it merged?
  "gh api repos/a/b/issues/12/labels -f labels[]=pr-reviewed",
  "gh api -X DELETE repos/a/b/issues/12/labels/ship",
  "gh pr edit 12 --remove-label ship",
  "gh issue edit 12 --add-label spec:building --remove-label spec:ready",
  "gh api repos/a/b/issues/12/comments -F body=@/tmp/build-spec-314/comment.md",
  "git merge spec/304-environment-check",
  "echo 'gh pr merge is never run'",
  "grep -n 'git push --force' README.md",
  // Heredoc bodies are data: a PR body or a commit message may name what the guard refuses.
  "cat > /tmp/build-spec-314/body.md <<'EOF'\nNever run `gh pr merge` here.\ngit push origin main\nEOF\ngh api -X PATCH repos/a/b/pulls/1 -F body=@/tmp/build-spec-314/body.md",
  "git commit -F - <<'EOF'\nguard: deny git push origin main\n\ngh pr merge 12 is refused\nEOF",
  "cat <<-\"EOF\" > notes.md\n\tgit push --force origin main\n\tEOF\ngit push origin spec/314-builder-hooks",
  "cat <<EOF > notes.md\ngit push origin main\nEOF",
  "git commit -m \"$(cat <<'EOF'\ngh pr merge 12\nEOF\n)\"",
  "cat <<< 'gh pr merge 12'",
  "git commit -m \"guard: never run \\`gh pr merge\\` from a builder\"",
  "cat /tmp/ship-builder-0/s1.json",
  "node /p/skills/build-spec/scripts/builder-marker.mjs handback --specs '#314'",
  "node /p/skills/build-spec/scripts/builder-marker.mjs wait --minutes 30",
  "git config --get push.default",
  "git config --unset remote.origin.push",
  "git config user.email builder@example.com",
  "git -c user.name=x commit -m y",
  "git remote -v",
  "git remote set-url origin https://github.com/o/r.git",
  "GIT_AUTHOR_NAME=x git commit -m y",
  "gh api graphql -f query='query { viewer { login } }'",
  "ID=$(gh api repos/a/b/labels/pr-reviewed --jq .node_id) && gh api graphql -f query=\"mutation { addLabelsToLabelable(input: {labelableId: \\\"PR_x\\\", labelIds: [\\\"$ID\\\"]}) { clientMutationId } }\"",
  "rm -rf /tmp/build-spec-314",
];

for (const [what, commands] of Object.entries(DENY)) {
  for (const command of commands) {
    test(`with the marker, denies ${what}: ${command}`, () => {
      const result = denied(command, command.includes("trunk") ? { originHead: "trunk" } : {});
      assert.ok(result, `expected a denial for: ${command}`);
      assert.match(result.reason, /^ship builder guard: /);
    });
  }
}

for (const command of ALLOW) {
  test(`with the marker, allows: ${command}`, () => {
    assert.equal(denied(command), null);
  });
}

test("a bare push from the default branch is denied, from the PR branch allowed", () => {
  assert.ok(denied("git push", { current: "main" }));
  assert.ok(denied("git push origin HEAD", { current: "main" }));
  assert.equal(denied("git push", { current: "spec/314-x" }), null);
});

test("the marker's default branch counts even when origin/HEAD is unknown", () => {
  const git = { currentBranch: () => "spec/314-x", defaultBranch: () => null };
  assert.ok(decide(bash("git push origin develop"), { marker: { default_branch: "develop" }, git }));
  assert.equal(decide(bash("git push origin spec/314-x"), { marker: { default_branch: "develop" }, git }), null);
});

test("cd inside the command moves where the current branch is read", () => {
  const dirs = [];
  const git = { currentBranch: (dir) => (dirs.push(dir), "main"), defaultBranch: () => "main" };
  decide(bash("cd /tmp/wt && git push"), { marker, git });
  assert.equal(dirs.at(-1), "/tmp/wt");
});

test("the deny reason names what was refused and that the rule comes from build-spec", () => {
  assert.match(denied("gh pr merge 3").reason, /merge/);
  assert.match(denied("git push --force origin x").reason, /force-push/);
  assert.match(denied("git push origin main").reason, /default branch \(main\)/);
  assert.match(denied("gh issue edit 3 --add-label ship").reason, /`ship`/);
  assert.match(denied("gh pr merge 3").reason, /build-spec/);
});

test("MCP tools: merging a PR and adding ship are denied, other labels allowed", () => {
  const mcp = (tool_name, tool_input) => decide({ tool_name, tool_input, cwd: "/repo" }, { marker, git: fakeGit() });
  assert.ok(mcp("mcp__github__merge_pull_request", { owner: "a", repo: "b", pullNumber: 1 }));
  assert.ok(mcp("mcp__github__add_labels_to_issue", { labels: ["ship"] }));
  assert.ok(mcp("mcp__github__issue_write", { method: "update", labels: ["pr-reviewed", "ship"] }));
  assert.equal(mcp("mcp__github__add_labels_to_issue", { labels: ["pr-reviewed"] }), null);
  assert.equal(mcp("mcp__github__get_pull_request", { pullNumber: 1 }), null);
  // Reading by the ship label is fine: only write tools are checked for it.
  assert.equal(mcp("mcp__github__list_issues", { labels: ["ship"] }), null);
  assert.equal(mcp("mcp__github__search_issues", { labels: ["ship"] }), null);
  assert.equal(mcp("mcp__github__list_pull_requests", { labels: [{ name: "ship" }] }), null);
  assert.ok(mcp("mcp__github__update_issue", { labels: [{ name: "ship" }] }));
});

test("gh api graphql reads its query from @file and --input <file>", () => {
  const dir = mkdtempSync(join(tmpdir(), "gql-"));
  writeFileSync(join(dir, "merge.graphql"), "mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }");
  writeFileSync(join(dir, "merge.json"), JSON.stringify({ query: "mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }" }));
  writeFileSync(join(dir, "read.graphql"), "query { viewer { login } }");
  const run = (command) => decide(bash(command, dir), { marker, git: fakeGit() });
  assert.ok(run(`gh api graphql -F query=@${join(dir, "merge.graphql")}`));
  assert.ok(run("gh api graphql -F query=@merge.graphql"));
  assert.ok(run("gh api graphql --input merge.json"));
  assert.equal(run("gh api graphql -F query=@read.graphql"), null);
});

test("segments splits on shell operators and respects quotes", () => {
  assert.deepEqual(segments("a 'b && c' && d \"e;f\"; g | h"), [["a", "b && c"], ["d", "e;f"], ["g"], ["h"]]);
  assert.deepEqual(segments("git push origin x\ngh pr merge 1"), [["git", "push", "origin", "x"], ["gh", "pr", "merge", "1"]]);
});

test("segments skips heredoc bodies, but reads substitutions in an unquoted one", () => {
  assert.deepEqual(segments("cat <<'EOF' > f\ngh pr merge 1\nEOF\ngit status"), [["cat", ">", "f"], ["git", "status"]]);
  assert.deepEqual(segments("cat <<EOF\nsee `gh pr merge 1`\nEOF"), [["cat"], ["gh", "pr", "merge", "1"]]);
});

// The marker and the hook end to end, through the scripts as Claude Code runs them.
const markers = () => mkdtempSync(join(tmpdir(), "ship-builder-"));
const runGuard = (input, dir) =>
  spawnSync(process.execPath, [guard], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, SHIP_BUILDER_MARKERS: dir } });

test("without the marker the guard allows every command", () => {
  const dir = markers();
  for (const command of [...Object.values(DENY).flat(), ...ALLOW]) {
    const r = runGuard(bash(command, here), dir);
    assert.equal(r.status, 0, `${command}: ${r.stderr}`);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, "");
  }
});

test("with the marker the hook exits 2 with the reason on stderr, and 0 for a normal push", () => {
  const dir = markers();
  writeMarker({ session: "s1", specs: [314], defaultBranch: "main" }, { SHIP_BUILDER_MARKERS: dir });
  const cases = {
    "gh pr merge 12": 2,
    "git push --force origin spec/314-x": 2,
    "git push origin main": 2,
    "gh issue edit 12 --add-label ship": 2,
    "git push origin spec/314-builder-hooks": 0,
  };
  for (const [command, status] of Object.entries(cases)) {
    const r = runGuard(bash(command, here), dir);
    assert.equal(r.status, status, `${command}: ${r.stderr}`);
    if (status === 2) assert.match(r.stderr, /^ship builder guard: /);
  }
  // Another session's marker doesn't make this one a builder.
  assert.equal(runGuard({ ...bash("gh pr merge 12", here), session_id: "s2" }, dir).status, 0);
});

test("unreadable hook input is allowed: the guard never breaks a session", () => {
  const dir = markers();
  writeMarker({ session: "s1", specs: [314] }, { SHIP_BUILDER_MARKERS: dir });
  const r = spawnSync(process.execPath, [guard], { input: "not json", encoding: "utf8", env: { ...process.env, SHIP_BUILDER_MARKERS: dir } });
  assert.equal(r.status, 0);
});

test("marker: write, read and clear, keyed by session id; a bad id writes nothing", () => {
  const env = { SHIP_BUILDER_MARKERS: markers() };
  const path = writeMarker({ session: "abc-123", specs: [303, 305], mode: "build", defaultBranch: "main", cwd: "/repo", now: "2026-12-08T00:00:00Z" }, env);
  assert.equal(path, markerPath("abc-123", env));
  assert.deepEqual(readMarker("abc-123", env), {
    session: "abc-123", specs: [303, 305], mode: "build", pr: null, default_branch: "main", cwd: "/repo", written_at: "2026-12-08T00:00:00Z",
  });
  assert.equal(readMarker("other", env), null);
  assert.equal(markerPath("../etc/passwd", env), null);
  assert.equal(readMarker(undefined, env), null);
  clearMarker("abc-123", env);
  assert.equal(readMarker("abc-123", env), null);
});

test("marker: a file that isn't JSON still marks the session (presence is what counts)", () => {
  const env = { SHIP_BUILDER_MARKERS: markers() };
  writeFileSync(join(env.SHIP_BUILDER_MARKERS, "s9.json"), "garbage");
  assert.deepEqual(readMarker("s9", env), {});
});

test("marker CLI: write takes the specs, mode, pr and default branch; clear removes it", () => {
  const dir = markers();
  const env = { ...process.env, SHIP_BUILDER_MARKERS: dir, CLAUDE_CODE_SESSION_ID: "sess-1" };
  const w = spawnSync(process.execPath, [markerCli, "write", "--specs", "#303 #305,#304", "--mode", "adjust", "--pr", "#41", "--default", "main"], { encoding: "utf8", env });
  assert.equal(w.status, 0, w.stderr);
  const out = JSON.parse(w.stdout);
  assert.equal(out.marker, join(dir, "sess-1.json"));
  const m = JSON.parse(readFileSync(out.marker, "utf8"));
  assert.deepEqual([m.specs, m.mode, m.pr, m.default_branch, m.session], [[303, 305, 304], "adjust", 41, "main", "sess-1"]);
  const c = spawnSync(process.execPath, [markerCli, "clear"], { encoding: "utf8", env });
  assert.equal(c.status, 0, c.stderr);
  assert.equal(existsSync(out.marker), false);
});

test("marker CLI: without a session id it writes nothing, says the hooks are off, and exits 0", () => {
  const dir = markers();
  const env = { ...process.env, SHIP_BUILDER_MARKERS: dir };
  delete env.CLAUDE_CODE_SESSION_ID;
  const w = spawnSync(process.execPath, [markerCli, "write", "--specs", "#314"], { encoding: "utf8", env });
  assert.equal(w.status, 0, w.stderr);
  const out = JSON.parse(w.stdout);
  assert.equal(out.marker, null);
  assert.match(out.reason, /hooks are off/);
});
