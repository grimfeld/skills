#!/usr/bin/env node
// The plugin's PreToolUse guard (hooks/hooks.json). In a builder session (one with a builder marker, see
// builder-marker.mjs) it denies what build-spec must never do: merging a PR, pushing to the default branch,
// force-pushing, and adding the `ship` label; and what would undo the guard: changing git's push configuration
// (remote.<name>.push, .pushurl and .mirror, push.*, url.<base>.insteadOf and .pushInsteadOf, include.path and
// includeIf.<condition>.path, git remote set-url --push, git remote add --mirror, GIT_CONFIG_* variables), and
// clearing, removing or overwriting the marker. A normal push to the PR's branch goes through. Without the marker it allows everything, so the owner's own sessions are untouched.
//
// Every git push (and a git call whose subcommand is an expansion, `git $X`) is then checked a second way: the guard
// asks git itself, in the push's directory with its -c/--config-env/--git-dir options and the HOME, XDG_CONFIG_HOME,
// GIT_DIR and GIT_CONFIG_* values the command sets, what the push would do (git-rules.mjs effectivePush, includes
// resolved), and denies it when the configured refspecs or push.default would write the default branch, a configured
// refspec forces, or the remote is a mirror. When git can't be asked (an error, a value it can't read, past 5 s), or an
// earlier part of the same command line changes what git would read, the push is denied: it fails closed.
//
//   builder-guard.mjs < hook-input.json
//       Reads the hook input ({tool_name, tool_input, cwd, session_id, …}). Exit 0: allowed. Exit 2 with a reason
//       on stderr ("ship builder guard: …"): denied; Claude Code shows the builder the reason.
//
// Matching is best-effort: it reads Bash commands (git, gh, and what bash -c/sh -c, eval, xargs and $(…) run) and
// GitHub MCP tool calls. Heredoc bodies are data (a PR body or a commit message may name a refused command), except
// the $(…) and `…` an unquoted one runs. It backs up the prompt's rules; it doesn't replace them. Anything it can't
// read is allowed, except a push whose configuration can't be read.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readMarker, markerDir, originHead } from "./builder-marker.mjs";
import { effectivePush, gitCall, gitProgram, parsePush, pushTargets, readPushConfig, segments, walkCommand, writesBranch } from "./git-rules.mjs";

export { segments };

const PREFIX = "ship builder guard: ";
const REASONS = {
  merge: "merging a PR is refused in a builder session (build-spec: never merge a PR). Leave it to the owner: a person adds `ship`, and /swe-factory:land merges.",
  default: (branch) => `pushing to the default branch (${branch}) is refused in a builder session (build-spec: never push to the default branch). Push the spec's own branch instead.`,
  force: "force-pushing (`--force`, `-f`, `+refspec`, `--force-with-lease`) is refused in a builder session, even on a branch you created. Merge instead of rebasing, and push without force.",
  ship: "adding the `ship` label is refused in a builder session (build-spec: never add `ship`). Only a person approves a PR.",
  config: "changing git's push configuration (remote.<name>.push, .pushurl or .mirror, push.*, url.<base>.insteadOf or .pushInsteadOf, include.path or includeIf.<condition>.path, `git remote set-url --push`, `git remote add --mirror`, or GIT_CONFIG_* variables) is refused in a builder session: it can send a later push to the default branch. Push with an explicit branch instead.",
  configured: (branch) => `git's configuration would send this push to the default branch (${branch}): a remote.<name>.push refspec or push.default says so. Push with an explicit <branch>:<branch> refspec to the spec's own branch, and leave the configuration to the owner.`,
  mirror: "this push goes to a remote configured as a mirror (remote.<name>.mirror), which overwrites every branch, the default one included. Push the spec's branch to a remote that isn't a mirror.",
  unread: (why) => `couldn't read the git configuration this push would use (${why}), so it is refused. Run the push on its own, with literal paths and values.`,
  changed: (why) => `this command line changes what git reads before it pushes (${why}); the guard reads git's configuration before anything runs. Run the push as a command of its own.`,
  marker: "clearing, removing or overwriting the builder marker is refused in a builder session: it switches these hooks off. Only the owner removes it, outside the session.",
};
const deny = (reason) => ({ reason: PREFIX + reason });

const isShip = (label) => String(label ?? "").trim().toLowerCase() === "ship";
const listHasShip = (value) => String(value ?? "").split(",").some(isShip);
const labelIsShip = (label) => isShip(typeof label === "object" ? label?.name : label);
const SHIP_WORD = /(^|[^A-Za-z0-9:-])ship([^A-Za-z0-9-]|$)/i;
const branchName = (ref) => String(ref).replace(/^refs\/heads\//, "");

function protectedBranches(ctx, dir) {
  const set = new Set(["main", "master"]);
  if (ctx.marker?.default_branch) set.add(String(ctx.marker.default_branch));
  const head = ctx.git.defaultBranch(dir);
  if (head) set.add(head);
  return set;
}

// git [global options] push …, or a call setting git's push configuration. maybe: the program is an expansion
// followed by `push` ($GIT push …), read as an uncertain git call.
function checkGit(args, dir, ctx, envNames, scope, maybe = false) {
  const git = gitCall(args, dir, envNames);
  if (maybe) git.uncertain = true;
  if (git.pushConfig) return deny(REASONS.config);
  const named = git.sub === "push" ? checkPush(git.rest, git.dir, ctx) : null;
  if (named || !(git.sub === "push" || git.uncertain) || !ctx.git.pushConfig) return named;
  return checkEffective(git, scope, ctx);
}

// The second check: what git's own configuration says the push would write.
function checkEffective(call, scope, ctx) {
  const e = effectivePush(call, scope, ctx.git.pushConfig);
  if (e.changed) return deny(REASONS.changed(e.changed));
  if (e.error) return deny(REASONS.unread(e.error));
  if (e.effect.mirror) return deny(REASONS.mirror);
  if (e.effect.force) return deny(REASONS.force);
  const hit = [...protectedBranches(ctx, call.dir)].find((b) => e.effect.writes.some((w) => writesBranch(w, b)));
  return hit ? deny(REASONS.configured(hit)) : null;
}

function checkPush(args, dir, ctx) {
  const push = parsePush(args);
  if (push.force) return deny(REASONS.force);
  const branches = protectedBranches(ctx, dir);
  if (push.everything) return deny(REASONS.default(ctx.marker?.default_branch || ctx.git.defaultBranch(dir) || "main"));
  const hit = pushTargets(push.refspecs, () => ctx.git.currentBranch(dir)).find((t) => t && branches.has(t));
  return hit ? deny(REASONS.default(hit)) : null;
}

const GH_VALUE_OPTIONS = new Set(["-R", "--repo", "--hostname"]);

function checkGh(args, dir, ctx, whole) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (GH_VALUE_OPTIONS.has(args[i]) && rest.length === 0) { i++; continue; }
    rest.push(args[i]);
  }
  const [group, verb] = rest;
  const flags = rest.slice(2);
  if (group === "pr" && verb === "merge") return deny(REASONS.merge);
  if ((group === "pr" || group === "issue") && verb === "edit" && flagValues(flags, ["--add-label"]).some(listHasShip)) return deny(REASONS.ship);
  if ((group === "pr" || group === "issue") && verb === "create" && flagValues(flags, ["--label", "-l"]).some(listHasShip)) return deny(REASONS.ship);
  if (group === "api") return checkGhApi(rest.slice(1), dir, ctx, whole);
  return null;
}

// Every value of the named flags, as `--flag value` or `--flag=value`.
function flagValues(args, names) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n && i + 1 < args.length) values.push(args[i + 1]);
      else if (args[i].startsWith(n + "=")) values.push(args[i].slice(n.length + 1));
    }
  }
  return values;
}

const API_VALUE_OPTIONS = new Set(["-H", "--header", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview"]);

function checkGhApi(args, dir, ctx, whole) {
  let method = null;
  let path = null;
  let input = null;
  const fields = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let m;
    if (a === "-X" || a === "--method") method = args[++i];
    else if ((m = a.match(/^(?:-X|--method=)(.+)$/))) method = m[1];
    else if (["-f", "-F", "--field", "--raw-field"].includes(a)) fields.push(args[++i] ?? "");
    else if ((m = a.match(/^(?:-[fF]|--(?:raw-)?field=)(.+)$/))) fields.push(m[1]);
    else if (a === "--input") input = args[++i] ?? null;
    else if (a.startsWith("--input=")) input = a.slice("--input=".length);
    else if (API_VALUE_OPTIONS.has(a)) i++;
    else if (!a.startsWith("-") && path === null) path = a;
  }
  if (!path) return null;
  method = (method ?? (fields.length || input ? "POST" : "GET")).toUpperCase();
  path = path.replace(/^\/+/, "").split("?")[0];

  if (path === "graphql") {
    const text = [...fields.map((f) => fieldText(f, dir)), input === "-" ? whole : input ? fileText(input, dir) : ""].join("\n");
    if (/mergePullRequest|enablePullRequestAutoMerge/.test(text)) return deny(REASONS.merge);
    if (/addLabelsToLabelable/.test(text) && SHIP_WORD.test(whole)) return deny(REASONS.ship);
    return null;
  }
  if (method === "GET") return null;
  if (/\/pulls\/[^/]+\/merge$/.test(path) || /^repos\/[^/]+\/[^/]+\/merges$/.test(path)) return deny(REASONS.merge);
  const ref = path.match(/\/git\/refs\/heads\/(.+)$/);
  if (ref && protectedBranches(ctx, dir).has(ref[1])) return deny(REASONS.default(ref[1]));
  if (/\/issues\/[^/]+\/labels$/.test(path) || (/\/issues\/[^/]+$/.test(path) && method === "PATCH")) {
    const labelFields = fields.filter((f) => /^labels(\[\])?=/.test(f)).map((f) => f.slice(f.indexOf("=") + 1));
    if (labelFields.some(listHasShip)) return deny(REASONS.ship);
    if (input && inputHasShip(input, dir, whole)) return deny(REASONS.ship);
  }
  return null;
}

// A file's text (relative to dir), or "" when it can't be read.
function fileText(file, dir) {
  try {
    return readFileSync(isAbsolute(file) ? file : join(dir, file), "utf8");
  } catch {
    return "";
  }
}

// A -f/-F field as text, with `key=@file` read from the file.
function fieldText(field, dir) {
  const value = field.slice(field.indexOf("=") + 1);
  return value.startsWith("@") && value !== "@-" ? fileText(value.slice(1), dir) : field;
}

// Does a request body (`--input <file>`, or `--input -` fed by the command itself) add `ship`?
function inputHasShip(input, dir, whole) {
  if (input === "-") return /["']ship["']/i.test(whole);
  try {
    const body = JSON.parse(fileText(input, dir));
    const labels = Array.isArray(body) ? body : body?.labels;
    return Array.isArray(labels) && labels.some(labelIsShip);
  } catch {
    return false;
  }
}

function checkCommand(command, dir, ctx) {
  const check = (words, d, whole, envNames, scope) => {
    const name = basename(words[0]);
    const git = gitProgram(words);
    if (git) return checkGit(words.slice(1), d, ctx, envNames, scope, git === "maybe");
    if (name === "gh") return checkGh(words.slice(1), d, ctx, whole);
    return null;
  };
  return walkCommand(command, dir, check, checkMarkerTamper);
}

const MARKER_DIR = /(^|\/)ship-builder(-\d+)?(\/|$)/;
const DESTRUCTIVE = new Set(["rm", "rmdir", "mv", "cp", "ln", "truncate", "unlink", "shred", "tee", "dd", "chmod", "chown"]);

// Does a word name the marker folder or a file in it (dd's of=… included)?
function isMarkerPath(word, dir) {
  const value = String(word).replace(/^[A-Za-z]+=/, "");
  if (!value || value.includes("$")) return false;
  const path = value === "~" || value.startsWith("~/") ? join(homedir(), value.slice(1)) : resolve(dir, value);
  const markers = markerDir();
  return path === markers || path.startsWith(markers + "/") || MARKER_DIR.test(path);
}

// builder-marker.mjs clear, or rm/mv/truncate/… or a redirection aimed at the marker folder.
function checkMarkerTamper(seg, words, dir) {
  const markerScript = words.findIndex((w) => basename(w) === "builder-marker.mjs");
  if (markerScript >= 0 && words[markerScript + 1] === "clear") return deny(REASONS.marker);
  const name = basename(words[0]);
  const targets = DESTRUCTIVE.has(name) || (name === "find" && words.some((w) => ["-delete", "-exec", "-execdir"].includes(w))) ? words.slice(1) : [];
  for (let i = 0; i < seg.length; i++) {
    const r = seg[i].lastIndexOf(">");
    if (r >= 0) targets.push(seg[i].slice(r + 1).replace(/^\|/, "") || seg[i + 1] || "");
  }
  return targets.some((t) => isMarkerPath(t, dir)) ? deny(REASONS.marker) : null;
}

const MCP_MERGE = /merge_pull_request|merge_pr$|auto_?merge/i;
const MCP_PUSH = /push_files|create_or_update_file|delete_file/i;

const MCP_WRITE = /(^|_)(add|create|update|write|edit|set|replace)/i;

function checkMcp(name, input, ctx, dir) {
  if (MCP_MERGE.test(name)) return deny(REASONS.merge);
  const labels = Array.isArray(input?.labels) ? input.labels : [];
  if (MCP_WRITE.test(name.split("__").pop()) && labels.some(labelIsShip)) return deny(REASONS.ship); // reads may filter by ship
  if (MCP_PUSH.test(name) && input?.branch && protectedBranches(ctx, dir).has(branchName(input.branch))) return deny(REASONS.default(input.branch));
  return null;
}

// The guard's decision for one hook input, in a builder session: {reason} to deny, null to allow.
// git is {currentBranch(dir), defaultBranch(dir), pushConfig(dir, globals, env)}: injected so tests needn't make
// repos. Without pushConfig the second check (git's effective configuration) is skipped.
export function decide(input, { marker, git = realGit }) {
  const ctx = { marker, git };
  const dir = input?.cwd || process.cwd();
  const name = String(input?.tool_name ?? "");
  if (name === "Bash") return checkCommand(input?.tool_input?.command, dir, ctx);
  if (name.startsWith("mcp__")) return checkMcp(name, input?.tool_input, ctx, dir);
  return null;
}

function gitLine(dir, args) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

export const realGit = {
  currentBranch: (dir) => gitLine(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
  defaultBranch: (dir) => originHead(dir),
  pushConfig: (dir, globals, env) => readPushConfig(dir, globals, env),
};

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return 0; // unreadable input: never break the session
  }
  const marker = readMarker(input?.session_id);
  if (!marker) return 0; // not a builder session
  try {
    const result = decide(input, { marker });
    if (!result) return 0;
    process.stderr.write(result.reason + "\n");
    return 2;
  } catch (error) {
    process.stderr.write(`${PREFIX}couldn't read this call (${error.message}); allowed.\n`);
    return 0;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
