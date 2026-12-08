#!/usr/bin/env node
// The plugin's PreToolUse guard (hooks/hooks.json). In a builder session (one with a builder marker, see
// builder-marker.mjs) it denies what build-spec must never do: merging a PR, pushing to the default branch,
// force-pushing, and adding the `ship` label. A normal push to the PR's branch goes through. Without the marker it
// allows everything, so the owner's own sessions are untouched.
//
//   builder-guard.mjs < hook-input.json
//       Reads the hook input ({tool_name, tool_input, cwd, session_id, …}). Exit 0: allowed. Exit 2 with a reason
//       on stderr ("ship builder guard: …"): denied; Claude Code shows the builder the reason.
//
// Matching is best-effort: it reads Bash commands (git, gh, and bash -c/sh -c inside them) and GitHub MCP tool
// calls. It backs up the prompt's rules; it doesn't replace them. Anything it can't read is allowed.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readMarker } from "./builder-marker.mjs";

const PREFIX = "ship builder guard: ";
const REASONS = {
  merge: "merging a PR is refused in a builder session (build-spec: never merge a PR). Leave it to the owner: a person adds `ship`, and /ship:land merges.",
  default: (branch) => `pushing to the default branch (${branch}) is refused in a builder session (build-spec: never push to the default branch). Push the spec's own branch instead.`,
  force: "force-pushing (`--force`, `-f`, `+refspec`, `--force-with-lease`) is refused in a builder session, even on a branch you created. Merge instead of rebasing, and push without force.",
  ship: "adding the `ship` label is refused in a builder session (build-spec: never add `ship`). Only a person approves a PR.",
};
const deny = (reason) => ({ reason: PREFIX + reason });

// The command's simple commands, each as a list of words: split on ; & && | || newlines ( ) and backticks,
// with quotes and backslashes removed. Good enough to find git and gh calls, not a shell.
export function segments(command) {
  const out = [];
  let words = [];
  let word = null;
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const endSegment = () => { endWord(); if (words.length) out.push(words); words = []; };
  const s = String(command ?? "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      const end = j < 0 ? s.length : j;
      word = (word ?? "") + s.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word ??= "";
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === "\\" && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) i++;
        word += s[i];
      }
    } else if (c === "\\" && i + 1 < s.length) {
      if (s[i + 1] !== "\n") word = (word ?? "") + s[i + 1];
      i++;
    } else if (";&|\n()`".includes(c)) {
      endSegment();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  endSegment();
  return out;
}

const WRAPPERS = new Set(["sudo", "command", "exec", "time", "nohup", "builtin"]);

// Drop env assignments and wrappers (sudo, env …) in front of the program.
function program(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w)) i++;
    else if (w === "env") { i++; while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++; }
    else break;
  }
  return words.slice(i);
}

const isShip = (label) => String(label ?? "").trim().toLowerCase() === "ship";
const listHasShip = (value) => String(value ?? "").split(",").some(isShip);
const branchName = (ref) => String(ref).replace(/^refs\/heads\//, "");

function protectedBranches(ctx, dir) {
  const set = new Set(["main", "master"]);
  if (ctx.marker?.default_branch) set.add(String(ctx.marker.default_branch));
  const head = ctx.git.defaultBranch(dir);
  if (head) set.add(head);
  return set;
}

// git [global options] push …
function checkGit(args, dir, ctx) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C") { dir = resolveDir(dir, args[i + 1]); i += 2; }
    else if (a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") i += 2;
    else i++;
  }
  if (args[i] !== "push") return null;
  return checkPush(args.slice(i + 1), dir, ctx);
}

const PUSH_VALUE_OPTIONS = new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);

function checkPush(args, dir, ctx) {
  const positional = [];
  let force = false;
  let everything = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { positional.push(...args.slice(i + 1)); break; }
    if (PUSH_VALUE_OPTIONS.has(a)) { i++; continue; }
    if (a === "--force" || a.startsWith("--force-with-lease")) force = true;
    else if (a === "--all" || a === "--mirror" || a === "--branches") everything = true;
    else if (/^-[A-Za-z]+$/.test(a) && a.includes("f")) force = true;
    else if (!a.startsWith("-")) positional.push(a);
  }
  const refspecs = positional.slice(1);
  if (refspecs.some((r) => r.startsWith("+"))) force = true;
  if (force) return deny(REASONS.force);
  const branches = protectedBranches(ctx, dir);
  if (everything) return deny(REASONS.default(ctx.marker?.default_branch || ctx.git.defaultBranch(dir) || "main"));
  const current = () => ctx.git.currentBranch(dir);
  const targets = refspecs.length ? refspecs.map((r) => {
    const dest = r.includes(":") ? r.slice(r.lastIndexOf(":") + 1) : r;
    return dest === "HEAD" ? current() : branchName(dest);
  }) : [current()];
  const hit = targets.find((t) => t && branches.has(t));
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
    return fields.some((f) => /mergePullRequest|enablePullRequestAutoMerge/.test(f)) ? deny(REASONS.merge) : null;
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

// Does a request body (`--input <file>`, or `--input -` fed by the command itself) add `ship`?
function inputHasShip(input, dir, whole) {
  if (input === "-") return /["']ship["']/i.test(whole);
  try {
    const body = JSON.parse(readFileSync(isAbsolute(input) ? input : join(dir, input), "utf8"));
    const labels = Array.isArray(body) ? body : body?.labels;
    return Array.isArray(labels) && labels.some((l) => isShip(typeof l === "object" ? l?.name : l));
  } catch {
    return false;
  }
}

function resolveDir(dir, target) {
  if (!target) return dir;
  if (target === "~" || target.startsWith("~/")) return join(homedir(), target.slice(1));
  return resolve(dir, target);
}

function checkCommand(command, dir, ctx, depth = 0) {
  for (const seg of segments(command)) {
    const words = program(seg);
    if (!words.length) continue;
    const name = basename(words[0]);
    if (name === "cd") { dir = resolveDir(dir, words[1] ?? homedir()); continue; }
    let result = null;
    if (["bash", "sh", "zsh"].includes(name) && depth < 3) {
      const c = words.indexOf("-c");
      if (c >= 0 && words[c + 1]) result = checkCommand(words[c + 1], dir, ctx, depth + 1);
    } else if (name === "git") result = checkGit(words.slice(1), dir, ctx);
    else if (name === "gh") result = checkGh(words.slice(1), dir, ctx, command);
    if (result) return result;
  }
  return null;
}

const MCP_MERGE = /merge_pull_request|merge_pr$|auto_?merge/i;
const MCP_PUSH = /push_files|create_or_update_file|delete_file/i;

function checkMcp(name, input, ctx, dir) {
  if (MCP_MERGE.test(name)) return deny(REASONS.merge);
  const labels = Array.isArray(input?.labels) ? input.labels : [];
  if (labels.some((l) => isShip(typeof l === "object" ? l?.name : l))) return deny(REASONS.ship);
  if (MCP_PUSH.test(name) && input?.branch && protectedBranches(ctx, dir).has(branchName(input.branch))) return deny(REASONS.default(input.branch));
  return null;
}

// The guard's decision for one hook input, in a builder session: {reason} to deny, null to allow.
// git is {currentBranch(dir), defaultBranch(dir)}: injected so tests needn't make repos.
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
  defaultBranch: (dir) => gitLine(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])?.replace(/^origin\//, "") ?? null,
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
