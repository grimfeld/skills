#!/usr/bin/env node
// The plugin's PreToolUse guard (hooks/hooks.json). In a builder session (one with a builder marker, see
// builder-marker.mjs) it denies what build-spec must never do: merging a PR, pushing to the default branch,
// force-pushing, and adding the `ship` label; and what would undo the guard: changing git's push configuration
// (remote.<name>.push, push.*), and clearing, removing or overwriting the marker. A normal push to the PR's branch
// goes through. Without the marker it allows everything, so the owner's own sessions are untouched.
//
//   builder-guard.mjs < hook-input.json
//       Reads the hook input ({tool_name, tool_input, cwd, session_id, …}). Exit 0: allowed. Exit 2 with a reason
//       on stderr ("ship builder guard: …"): denied; Claude Code shows the builder the reason.
//
// Matching is best-effort: it reads Bash commands (git, gh, and what bash -c/sh -c, eval, xargs and $(…) run) and
// GitHub MCP tool calls. Heredoc bodies are data (a PR body or a commit message may name a refused command), except
// the $(…) and `…` an unquoted one runs. It backs up the prompt's rules; it doesn't replace them. Anything it can't
// read is allowed.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readMarker, markerDir, originHead } from "./builder-marker.mjs";

const PREFIX = "ship builder guard: ";
const REASONS = {
  merge: "merging a PR is refused in a builder session (build-spec: never merge a PR). Leave it to the owner: a person adds `ship`, and /ship:land merges.",
  default: (branch) => `pushing to the default branch (${branch}) is refused in a builder session (build-spec: never push to the default branch). Push the spec's own branch instead.`,
  force: "force-pushing (`--force`, `-f`, `+refspec`, `--force-with-lease`) is refused in a builder session, even on a branch you created. Merge instead of rebasing, and push without force.",
  ship: "adding the `ship` label is refused in a builder session (build-spec: never add `ship`). Only a person approves a PR.",
  config: "changing git's push configuration (remote.<name>.push, push.*) is refused in a builder session: it can send a later push to the default branch. Push with an explicit branch instead.",
  marker: "clearing, removing or overwriting the builder marker is refused in a builder session: it switches these hooks off. Only the owner removes it, outside the session.",
};
const deny = (reason) => ({ reason: PREFIX + reason });

// A heredoc operator at s[i] ("<<" or "<<-", not "<<<"): {delim, dash, quoted, next} with next just past its word.
function heredocAt(s, i) {
  if (!s.startsWith("<<", i) || s[i + 2] === "<") return null;
  let j = i + 2;
  const dash = s[j] === "-";
  if (dash) j++;
  while (s[j] === " " || s[j] === "\t") j++;
  let delim = "";
  let quoted = false;
  for (; j < s.length && !/[\s;&|()<>]/.test(s[j]); j++) {
    const d = s[j];
    if (d === "'" || d === '"') {
      quoted = true;
      const k = s.indexOf(d, j + 1);
      const end = k < 0 ? s.length : k;
      delim += s.slice(j + 1, end);
      j = end;
    } else if (d === "\\") {
      quoted = true;
      if (j + 1 < s.length) delim += s[++j];
    } else delim += d;
  }
  return delim ? { delim, dash, quoted, next: j } : null;
}

// The bodies of the pending heredocs, read from the line after the newline at s[nl]: {bodies, end} with end at the
// newline closing the last body (or s.length).
function heredocBodies(s, nl, pending) {
  const bodies = [];
  let pos = nl;
  for (const h of pending) {
    const lines = [];
    while (pos < s.length) {
      const start = pos + 1;
      const stop = s.indexOf("\n", start);
      pos = stop < 0 ? s.length : stop;
      const line = s.slice(start, pos);
      if ((h.dash ? line.replace(/^\t+/, "") : line) === h.delim) break;
      lines.push(line);
    }
    bodies.push({ ...h, body: lines.join("\n") });
  }
  return { bodies, end: pos };
}

// The index of the ")" closing the "(" at s[open], past quotes and heredoc bodies; s.length when there is none.
function closingParen(s, open) {
  let depth = 0;
  let pending = [];
  for (let k = open; k < s.length; k++) {
    const c = s[k];
    if (c === "'") { const j = s.indexOf("'", k + 1); k = j < 0 ? s.length : j; continue; }
    if (c === "\\") { k++; continue; }
    const h = heredocAt(s, k);
    if (h) { pending.push(h); k = h.next - 1; continue; }
    if (c === "\n" && pending.length) { k = heredocBodies(s, k, pending).end; pending = []; continue; }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return k;
  }
  return s.length;
}

// The commands that $(…) and `…` run inside text where they still expand (double quotes, unquoted heredocs).
function substitutions(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") {
      const j = text.indexOf("`", i + 1);
      if (j < 0) break;
      out.push(text.slice(i + 1, j));
      i = j;
    } else if (text[i] === "$" && text[i + 1] === "(") {
      const j = closingParen(text, i + 1);
      out.push(text.slice(i + 2, j));
      i = j;
    }
  }
  return out;
}

// The command's simple commands, each as a list of words: split on ; & && | || newlines ( ) and backticks,
// with quotes and backslashes removed. Heredoc bodies are skipped; the commands that $(…) and `…` run inside double
// quotes or an unquoted heredoc are added as commands of their own. Good enough to find git and gh calls, not a shell.
export function segments(command) {
  const out = [];
  const nested = [];
  let words = [];
  let word = null;
  let pending = [];
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const endSegment = () => { endWord(); if (words.length) out.push(words); words = []; };
  const s = String(command ?? "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const h = c === "<" ? heredocAt(s, i) : null;
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      const end = j < 0 ? s.length : j;
      word = (word ?? "") + s.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word ??= "";
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === "$" && s[i + 1] === "(") {
          const j = closingParen(s, i + 1);
          nested.push(s.slice(i + 2, j));
          word += s.slice(i, j + 1);
          i = j;
          continue;
        }
        if (s[i] === "`") {
          const j = s.indexOf("`", i + 1);
          const end = j < 0 ? s.length : j;
          nested.push(s.slice(i + 1, end));
          word += s.slice(i, end + 1);
          i = end;
          continue;
        }
        if (s[i] === "\\" && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) i++;
        word += s[i];
      }
    } else if (c === "\\" && i + 1 < s.length) {
      if (s[i + 1] !== "\n") word = (word ?? "") + s[i + 1];
      i++;
    } else if (s.startsWith("<<<", i)) {
      word = (word ?? "") + "<<<";
      i += 2;
    } else if (h) {
      endWord();
      pending.push(h);
      i = h.next - 1;
    } else if (c === "\n" && pending.length) {
      endSegment();
      const { bodies, end } = heredocBodies(s, i, pending);
      for (const b of bodies) if (!b.quoted) nested.push(...substitutions(b.body));
      pending = [];
      i = end;
    } else if (";&|\n()`".includes(c)) {
      endSegment();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  endSegment();
  for (const inner of nested) out.push(...segments(inner));
  return out;
}

const WRAPPERS = new Set(["sudo", "command", "exec", "time", "nohup", "builtin"]);
const ENV_VALUE_OPTIONS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);

// Drop env assignments and wrappers (sudo, env …) in front of the program.
function program(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w)) i++;
    else if (w === "env") {
      i++;
      while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) {
        i += ENV_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
      }
    }
    else break;
  }
  return words.slice(i);
}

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

// git [global options] push …
function checkGit(args, dir, ctx) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C") { dir = resolveDir(dir, args[i + 1]); i += 2; }
    else if (a === "-c") {
      if (PUSH_CONFIG.test(String(args[i + 1] ?? "").split("=")[0])) return deny(REASONS.config);
      i += 2;
    }
    else if (a === "--git-dir" || a === "--work-tree" || a === "--namespace") i += 2;
    else i++;
  }
  if (args[i] === "config") return checkGitConfig(args.slice(i + 1));
  if (args[i] !== "push") return null;
  return checkPush(args.slice(i + 1), dir, ctx);
}

const PUSH_CONFIG = /^(remote\..+\.push|push\..+)$/i;
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--unset", "--unset-all", "--remove-section", "--rename-section", "-e", "--edit"]);
const CONFIG_VALUE_OPTIONS = new Set(["-f", "--file", "--blob", "-t", "--type", "--default", "--comment", "--value"]);

// git config: denies setting remote.<name>.push or push.*; reading or unsetting them is fine.
function checkGitConfig(args) {
  if (args.some((a) => CONFIG_READS.has(a))) return null;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (CONFIG_VALUE_OPTIONS.has(args[i])) i++;
    else if (!args[i].startsWith("-")) positional.push(args[i]);
  }
  let [key, value] = positional;
  if (["get", "list", "unset", "remove-section", "rename-section", "edit"].includes(key)) return null;
  if (key === "set") [, key, value] = positional;
  return value !== undefined && PUSH_CONFIG.test(key) ? deny(REASONS.config) : null;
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

function resolveDir(dir, target) {
  if (!target) return dir;
  if (target === "~" || target.startsWith("~/")) return join(homedir(), target.slice(1));
  return resolve(dir, target);
}

const SHELLS = new Set(["bash", "sh", "zsh"]);
const RUNNABLE = new Set([...SHELLS, "git", "gh", "eval", "env"]);

function checkCommand(command, dir, ctx, depth = 0) {
  for (const seg of segments(command)) {
    const words = program(seg);
    if (!words.length) continue;
    if (basename(words[0]) === "cd") { dir = resolveDir(dir, words[1] ?? homedir()); continue; }
    const result = checkWords(words, dir, ctx, depth, command) ?? checkMarkerTamper(seg, words, dir);
    if (result) return result;
  }
  return null;
}

// One simple command, its wrappers already dropped.
function checkWords(words, dir, ctx, depth, whole) {
  const name = basename(words[0]);
  if (depth < 3 && SHELLS.has(name)) {
    const c = words.indexOf("-c");
    return c >= 0 && words[c + 1] ? checkCommand(words[c + 1], dir, ctx, depth + 1) : null;
  }
  if (depth < 3 && name === "eval") return checkCommand(words.slice(1).join(" "), dir, ctx, depth + 1);
  if (depth < 3 && name === "xargs") {
    const k = words.findIndex((w, i) => i > 0 && RUNNABLE.has(basename(w)));
    return k > 0 ? checkWords(program(words.slice(k)), dir, ctx, depth + 1, whole) : null;
  }
  if (name === "git") return checkGit(words.slice(1), dir, ctx);
  if (name === "gh") return checkGh(words.slice(1), dir, ctx, whole);
  return null;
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
  defaultBranch: (dir) => originHead(dir),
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
