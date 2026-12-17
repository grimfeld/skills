#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher "Bash"): blocks destructive git commands before they run.
// Adapted from mattpocock's git-guardrails-claude-code for repositories that ship with the `ship` plugin: pushing a
// branch stays allowed, because builders push their PR branches. project-me copies it, with git-rules.mjs beside it,
// into the project's .claude/hooks/; it needs Node and nothing from the plugin.
//
// Blocked:
//   - force-pushing: --force, -f (alone or in a short-flag group), --force-with-lease, +refspec
//   - --all, --mirror, --branches and delete pushes (--delete, -d alone or in a short-flag group, :<ref>)
//   - pushing to the default branch: naming it as the destination, HEAD or a bare `git push` while on it. The one
//     exception is the very first push of a new repository: to a configured remote that doesn't have the default branch
//     yet at any address the push uses (`git remote get-url --push --all`, then `git ls-remote --heads`, finds nothing).
//     Pushing it to a URL or an unknown remote is blocked.
//   - setting git's push configuration (remote.<name>.push and .pushurl, push.*, url.<base>.insteadOf and
//     .pushInsteadOf, with `git config`, `git -c` or `--config-env`; `git remote set-url --push`; GIT_CONFIG_* variables
//     set for a git command): it can send a push to the default branch
//   - git reset --hard, git clean -f, git branch -D (or a delete with force: --delete --force, -df), git checkout .,
//     git restore .
//   - git commit --no-verify (or -n): it skips the commit hooks that enforce CONSTRAINTS.md
//
//   block-dangerous-git.mjs < hook-input.json
//       Exit 0: allowed. Exit 2 with a reason on stderr: blocked; Claude sees the reason. The default branch is
//       origin/HEAD's, else main. Matching is best-effort: git-rules.mjs, shared with the ship plugin's builder guard,
//       splits the command line (heredoc bodies left out) and follows cd, git -C, bash -c, eval and xargs. Unreadable
//       input is allowed.

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { basename } from "node:path";
import { gitCall, parsePush, pushTargets, shortGroup, walkCommand } from "./git-rules.mjs";

const PREFIX = "BLOCKED by .claude/hooks/block-dangerous-git.mjs: ";
const SUFFIX = ". The owner has ruled this out for agents in this repository; ask them to run it if it is really needed.";
const REASONS = {
  force: "force-pushing rewrites history others build on; merge instead of rebasing, and push without force",
  everything: "--all, --mirror, --branches and delete pushes are refused",
  default: (b) => `pushing to the default branch (${b}) bypasses review; push a branch and open a PR`,
  reset: "git reset --hard discards uncommitted work",
  clean: "git clean -f deletes untracked files",
  branch: "git branch -D deletes a branch with unmerged work",
  discard: "checking out or restoring . discards every uncommitted change",
  noVerify: "git commit --no-verify skips the hooks that enforce CONSTRAINTS.md; fix what they report instead",
  config: "setting git's push configuration (remote.<name>.push or .pushurl, push.*, url.<base>.insteadOf or .pushInsteadOf, `git remote set-url --push`, or GIT_CONFIG_* variables) can send a later push to the default branch; push with an explicit branch instead",
};
const block = (reason) => ({ reason: PREFIX + reason + SUFFIX });

function gitLine(dir, args) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

export const realGit = {
  currentBranch: (dir) => gitLine(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
  defaultBranch: (dir) => gitLine(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.replace(/^origin\//, "") ?? null,
  // The remote a bare `git push` goes to: the branch's pushRemote, remote.pushDefault, the branch's remote, else origin.
  pushRemote: (dir, branch) =>
    (branch && gitLine(dir, ["config", "--get", `branch.${branch}.pushRemote`])) ||
    gitLine(dir, ["config", "--get", "remote.pushDefault"]) ||
    (branch && gitLine(dir, ["config", "--get", `branch.${branch}.remote`])) ||
    "origin",
  remotes: (dir) => (gitLine(dir, ["remote"]) ?? "").split("\n").filter(Boolean),
  // Does the remote lack the branch at every address a push writes to? Asks each push address (pushurl and
  // pushInsteadOf applied, with the call's own -c options; a remote can have several) rather than local tracking refs,
  // which can be deleted. An error or a timeout counts as "it has it", so the push stays blocked.
  remoteLacks: (dir, remote, branch, configs = []) => {
    const opts = { encoding: "utf8", timeout: 8000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } };
    const c = configs.flatMap((v) => ["-c", v]);
    const urls = spawnSync("git", ["-C", dir, ...c, "remote", "get-url", "--push", "--all", remote], opts);
    const addresses = urls.status === 0 ? urls.stdout.split("\n").filter(Boolean) : [];
    return addresses.length > 0 && addresses.every((address) => {
      const r = spawnSync("git", ["-C", dir, ...c, "ls-remote", "--heads", "--", address, `refs/heads/${branch}`], opts);
      return r.status === 0 && r.stdout.trim() === "";
    });
  },
};

const isDelete = (a) => a === "--delete" || shortGroup(a, "d");
const isForce = (a) => a === "--force" || shortGroup(a, "f");

function checkPush(args, dir, git, configs) {
  const push = parsePush(args);
  if (push.force) return block(REASONS.force);
  if (push.everything || push.remove) return block(REASONS.everything);
  const main = git.defaultBranch(dir) || "main";
  const current = () => git.currentBranch(dir);
  if (!pushTargets(push.refspecs, current).includes(main)) return null;
  // The first push of a new repository's default branch: only to a configured remote that doesn't have it yet.
  const remote = push.remote ?? git.pushRemote(dir, current());
  if (git.remotes(dir).includes(remote) && git.remoteLacks(dir, remote, main, configs)) return null;
  return block(REASONS.default(main));
}

// git [global options] <subcommand> …
function checkGit(args, dir, git, envNames) {
  const call = gitCall(args, dir, envNames);
  if (call.pushConfig) return block(REASONS.config);
  const { rest } = call;
  const has = (...flags) => rest.some((a) => flags.includes(a));
  switch (call.sub) {
    case "push": return checkPush(rest, call.dir, git, call.configs);
    case "reset": return has("--hard") ? block(REASONS.reset) : null;
    case "clean": return has("--force") || rest.some((a) => shortGroup(a, "f")) ? block(REASONS.clean) : null;
    case "branch":
      return rest.some((a) => shortGroup(a, "D")) || (rest.some(isDelete) && rest.some(isForce)) ? block(REASONS.branch) : null;
    case "checkout":
    case "restore": return rest.includes(".") ? block(REASONS.discard) : null;
    case "commit": return has("--no-verify") || rest.some((a) => shortGroup(a, "n")) ? block(REASONS.noVerify) : null;
    default: return null;
  }
}

const checkCommand = (command, dir, git) =>
  walkCommand(command, dir, (words, d, _whole, envNames) =>
    basename(words[0]) === "git" ? checkGit(words.slice(1), d, git, envNames) : null);

// The guard's decision for one hook input: {reason} to block, null to allow. git is injectable for tests.
export function decide(input, { git = realGit } = {}) {
  if (input?.tool_name && input.tool_name !== "Bash") return null;
  return checkCommand(input?.tool_input?.command, input?.cwd || process.cwd(), git);
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return 0;
  }
  try {
    const result = decide(input);
    if (!result) return 0;
    process.stderr.write(result.reason + "\n");
    return 2;
  } catch {
    return 0;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
