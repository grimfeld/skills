#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher "Bash"): blocks destructive git commands before they run.
// Adapted from mattpocock's git-guardrails-claude-code for repositories that ship with the `ship` plugin: pushing a
// branch stays allowed, because builders push their PR branches. project-me copies it, with git-rules.mjs beside it,
// into the project's .claude/hooks/; it needs Node and nothing from the plugin.
//
// Blocked:
//   - force-pushing: --force, -f (alone or in a short-flag group), --force-with-lease, +refspec
//   - --all, --mirror, --branches and delete pushes (--delete, -d, :<ref>)
//   - pushing to the default branch: naming it as the destination, HEAD or a bare `git push` while on it. The very first
//     push of a default branch the remote doesn't have yet (no refs/remotes/<remote>/<default>) is allowed, so a new
//     repository can get its first commit.
//   - git reset --hard, git clean -f, git branch -D (or --delete --force), git checkout ., git restore .
//   - git commit --no-verify (or -n): it skips the commit hooks that enforce CONSTRAINTS.md
//
//   block-dangerous-git.mjs < hook-input.json
//       Exit 0: allowed. Exit 2 with a reason on stderr: blocked; Claude sees the reason. The default branch is
//       origin/HEAD's, else main. Matching is best-effort (git-rules.mjs splits the command line, heredoc bodies
//       left out); unreadable input is allowed.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parsePush, program, pushTargets, segments } from "./git-rules.mjs";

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
};
const block = (reason) => ({ reason: PREFIX + reason + SUFFIX });

function gitLine(dir, args) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

export const realGit = {
  currentBranch: (dir) => gitLine(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
  defaultBranch: (dir) => gitLine(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.replace(/^origin\//, "") ?? null,
  hasRemoteBranch: (dir, remote, branch) => gitLine(dir, ["rev-parse", "--verify", "-q", `refs/remotes/${remote}/${branch}`]) !== null,
};

const resolveDir = (dir, target) =>
  !target ? dir : target === "~" || target.startsWith("~/") ? join(homedir(), target.slice(1)) : resolve(dir, target);

const shortGroup = (a, letter) => /^-[A-Za-z]+$/.test(a) && a.includes(letter);

function checkPush(args, dir, git) {
  const push = parsePush(args);
  if (push.force) return block(REASONS.force);
  if (push.everything || push.remove) return block(REASONS.everything);
  const main = git.defaultBranch(dir) || "main";
  const hit = pushTargets(push.refspecs, () => git.currentBranch(dir)).includes(main);
  if (!hit || !git.hasRemoteBranch(dir, push.remote || "origin", main)) return null;
  return block(REASONS.default(main));
}

// git [global options] <subcommand> …
function checkGit(args, dir, git) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "-C") { dir = resolveDir(dir, args[i + 1]); i += 2; }
    else if (["-c", "--git-dir", "--work-tree", "--namespace"].includes(args[i])) i += 2;
    else i++;
  }
  const [sub, ...rest] = args.slice(i);
  const has = (...flags) => rest.some((a) => flags.includes(a));
  switch (sub) {
    case "push": return checkPush(rest, dir, git);
    case "reset": return has("--hard") ? block(REASONS.reset) : null;
    case "clean": return has("--force") || rest.some((a) => shortGroup(a, "f")) ? block(REASONS.clean) : null;
    case "branch":
      return rest.some((a) => shortGroup(a, "D")) || (has("--delete", "-d") && has("--force", "-f")) ? block(REASONS.branch) : null;
    case "checkout":
    case "restore": return rest.includes(".") ? block(REASONS.discard) : null;
    case "commit": return has("--no-verify") || rest.some((a) => shortGroup(a, "n")) ? block(REASONS.noVerify) : null;
    default: return null;
  }
}

const SHELLS = new Set(["bash", "sh", "zsh"]);

function checkCommand(command, dir, git, depth = 0) {
  for (const seg of segments(command)) {
    const words = program(seg);
    if (!words.length) continue;
    const name = basename(words[0]);
    let result = null;
    if (name === "cd") { dir = resolveDir(dir, words[1] ?? homedir()); continue; }
    if (depth < 3 && SHELLS.has(name)) {
      const c = words.indexOf("-c");
      if (c >= 0 && words[c + 1]) result = checkCommand(words[c + 1], dir, git, depth + 1);
    } else if (depth < 3 && name === "eval") result = checkCommand(words.slice(1).join(" "), dir, git, depth + 1);
    else if (name === "git") result = checkGit(words.slice(1), dir, git);
    if (result) return result;
  }
  return null;
}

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
