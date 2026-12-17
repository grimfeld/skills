#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher "Bash"): blocks destructive git commands before they run.
// Adapted from mattpocock's git-guardrails-claude-code for repositories that ship with the `swe-factory` plugin: pushing a
// branch stays allowed, because builders push their PR branches. project-me copies it, with git-rules.mjs beside it,
// into the project's .claude/hooks/; it needs Node and nothing from the plugin.
//
// Blocked:
//   - force-pushing: --force, -f (alone or in a short-flag group), --force-with-lease, +refspec
//   - --all, --mirror, --branches and delete pushes (--delete, -d alone or in a short-flag group, :<ref>)
//   - pushing to the default branch: naming it as the destination, HEAD or a bare `git push` while on it, or a push
//     git's own configuration sends there (below). The one exception is the very first push of a new repository: to a
//     configured remote that doesn't have the default branch yet at any address the push uses (`git remote get-url
//     --push --all`, then `git ls-remote --heads`, finds nothing, asked with sshCommand, uploadpack, credential helpers, askpass and
//     protocols other than https, ssh and file switched off). Pushing it to a URL or an unknown remote, or with -c,
//     --config-env, --git-dir or a HOME, XDG_CONFIG_HOME, GIT_DIR or GIT_CONFIG_* variable of its own, is blocked.
//   - setting git's push configuration (remote.<name>.push, .pushurl and .mirror, push.*, url.<base>.insteadOf and
//     .pushInsteadOf, include.path and includeIf.<condition>.path, with `git config`, `git -c` or `--config-env`;
//     `git remote set-url --push`; `git remote add --mirror`; GIT_CONFIG_* variables set for a git command): it can
//     send a push to the default branch
//   - a push that git's effective configuration sends to the default branch, forces or mirrors. Every git push (and a
//     `git $X` call) is checked by asking git itself, in the push's directory with its -c/--config-env/--git-dir
//     options and the HOME, XDG_CONFIG_HOME, GIT_DIR and GIT_CONFIG_* values the command sets, for its remote.<name>.*,
//     url.<base>.*, push.* and branch.<name>.* settings, includes resolved. When git can't be asked (an error, a value
//     the guard can't read, past 5 s) or an earlier part of the same command line changes what git would read (a
//     config file written, `git remote add`, `git branch -u` …), the push is blocked.
//   - git reset --hard, git clean -f, git branch -D (or a delete with force: --delete --force, -df), git checkout .,
//     git restore .
//   - git commit --no-verify (or -n): it skips the commit hooks that enforce CONSTRAINTS.md
//
//   block-dangerous-git.mjs < hook-input.json
//       Exit 0: allowed. Exit 2 with a reason on stderr: blocked; Claude sees the reason. The default branch is
//       origin/HEAD's, else main. Matching is best-effort: git-rules.mjs, shared with the swe-factory plugin's builder guard,
//       splits the command line (heredoc bodies left out) and follows cd, git -C, bash -c, eval and xargs. Unreadable
//       input is allowed.

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bareRemote, configuredRemotes, effectivePush, gitCall, gitProgram, parsePush, pushTargets, readPushConfig, shortGroup, walkCommand, writesBranch } from "./git-rules.mjs";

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
  config: "setting git's push configuration (remote.<name>.push, .pushurl or .mirror, push.*, url.<base>.insteadOf or .pushInsteadOf, include.path or includeIf.<condition>.path, `git remote set-url --push`, `git remote add --mirror`, or GIT_CONFIG_* variables) can send a later push to the default branch; push with an explicit branch instead",
  mirror: "this push goes to a remote configured as a mirror (remote.<name>.mirror), which overwrites every branch",
  unread: (why) => `the git configuration this push would use can't be read (${why}); run the push on its own, with literal paths and values`,
  changed: (why) => `this command line changes what git reads before it pushes (${why}), and the guard reads git's configuration before anything runs; run the push as a command of its own`,
};
const block = (reason) => ({ reason: PREFIX + reason + SUFFIX });

function gitLine(dir, args) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

// How long the first-push exception may spend asking the remote, after readPushConfig's own lookup (at most 5 s).
const REMOTE_BUDGET_MS = 4000;

export const realGit = {
  currentBranch: (dir) => gitLine(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
  defaultBranch: (dir) => gitLine(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.replace(/^origin\//, "") ?? null,
  // What git's own configuration says a push would do (git-rules.mjs readPushConfig).
  pushConfig: (dir, globals, env) => readPushConfig(dir, globals, env),
  // Does the remote lack the branch at every address a push writes to? Asks each push address (pushurl and
  // pushInsteadOf applied, through answer.probe: readPushConfig's, hardened; a remote can have several) rather than
  // local tracking refs, which can be deleted. All of it within REMOTE_BUDGET_MS, so the hook ends before Claude Code's
  // 10 s timeout. An error or a timeout counts as "it has it", so the push stays blocked.
  remoteLacks: (answer, remote, branch) => {
    const deadline = Date.now() + REMOTE_BUDGET_MS;
    const urls = answer.probe(["remote", "get-url", "--push", "--all", remote], deadline - Date.now());
    const addresses = urls.status === 0 ? urls.stdout.split("\n").filter(Boolean) : [];
    return addresses.length > 0 && addresses.every((address) => {
      // --upload-pack: remote.<url>.uploadpack would otherwise run through the shell for a local or ssh address.
      const r = answer.probe(["ls-remote", "--upload-pack=git-upload-pack", "--heads", "--", address, `refs/heads/${branch}`], deadline - Date.now());
      return r.status === 0 && r.stdout.trim() === "";
    });
  },
};

const isDelete = (a) => a === "--delete" || shortGroup(a, "d");
const isForce = (a) => a === "--force" || shortGroup(a, "f");

// A git push, or an uncertain git call (a subcommand that is an expansion, `git $X`, or `$GIT push`): checked by its
// words, then by what git's effective configuration says it would write.
function checkPush(call, git, scope) {
  const push = call.sub === "push" ? parsePush(call.rest) : null;
  if (push?.force) return block(REASONS.force);
  if (push?.everything || push?.remove) return block(REASONS.everything);
  const main = git.defaultBranch(call.dir) || "main";
  const named = push !== null && pushTargets(push.refspecs, () => git.currentBranch(call.dir)).includes(main);
  const e = effectivePush(call, scope, git.pushConfig);
  if (e.changed) return block(REASONS.changed(e.changed));
  if (e.error) return block(REASONS.unread(e.error));
  if (e.effect.mirror) return block(REASONS.mirror);
  if (e.effect.force) return block(REASONS.force);
  if (!named && !e.effect.writes.some((w) => writesBranch(w, main))) return null;
  // The first push of a new repository's default branch: only to a configured remote that doesn't have it yet, and
  // never when the push's own options or variables change which configuration git reads.
  const remote = push && !call.uncertain && !e.overridden ? push.remote ?? bareRemote(e.config, e.current) : null;
  if (remote && configuredRemotes(e.config).includes(remote) && git.remoteLacks(e, remote, main)) return null;
  return block(REASONS.default(main));
}

// git [global options] <subcommand> …
function checkGit(args, dir, git, envNames, scope, maybe) {
  const call = gitCall(args, dir, envNames);
  if (maybe) call.uncertain = true;
  if (call.pushConfig) return block(REASONS.config);
  if (call.uncertain) return checkPush(call, git, scope);
  const { rest } = call;
  const has = (...flags) => rest.some((a) => flags.includes(a));
  switch (call.sub) {
    case "push": return checkPush(call, git, scope);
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
  walkCommand(command, dir, (words, d, _whole, envNames, scope) => {
    const kind = gitProgram(words);
    return kind ? checkGit(words.slice(1), d, git, envNames, scope, kind === "maybe") : null;
  });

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
