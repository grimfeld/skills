// Shared git-command rules: how a Bash command line splits into simple commands, and what a `git push` does.
// Used by the plugin's builder guard (skills/build-spec/scripts/builder-guard.mjs) and by the guard project-me installs
// into a new project (skills/project-me/scripts/block-dangerous-git.mjs). project-me copies this file into the project's
// .claude/hooks/, so it must stay self-contained: Node built-ins only, no imports from the plugin.
// skills/project-me/scripts/git-rules.mjs is a byte-for-byte copy of skills/build-spec/scripts/git-rules.mjs; a test fails
// when they differ. Edit this one, then copy it there.
// It is part of the builder guard's security boundary: a change here changes what autonomous builders may run, so review
// it as a change to builder-guard.mjs.
// Both guards are best-effort: they pattern-match command lines, and a shell has more ways to set git's configuration
// or environment than any list here. The real boundary is server-side: the default branch's ruleset and its required
// `ship` status. A bypass that sets git config or environment some new way, but still can't get past the ruleset, is a
// minor finding, not a blocker or major.

import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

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

// The names of the environment variables set in front of the program: NAME=value words, before or after `env`.
export function assignedNames(words) {
  const names = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const m = w.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    if (m) names.push(m[1]);
    else if (ENV_VALUE_OPTIONS.has(w)) i++;
    else if (!WRAPPERS.has(w) && w !== "env" && !w.startsWith("-")) break;
  }
  return names;
}

// Drop env assignments and wrappers (sudo, env …) in front of the program.
export function program(words) {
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


const PUSH_VALUE_OPTIONS = new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);

// Is a a short-flag word (-f, -uf, -df …) holding letter?
export const shortGroup = (a, letter) => /^-[A-Za-z]+$/.test(a) && a.includes(letter);

// The arguments after `git push`, read: {refspecs, force, everything, remove}. force: --force, --force-with-lease, a
// short-flag group holding f, or a +refspec. everything: --all, --mirror or --branches. remove: --delete, a short-flag
// group holding d, or a :<ref> refspec. refspecs are the positional words after the remote.
export function parsePush(args) {
  const positional = [];
  let force = false;
  let everything = false;
  let remove = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { positional.push(...args.slice(i + 1)); break; }
    if (PUSH_VALUE_OPTIONS.has(a)) { i++; continue; }
    if (a === "--force" || a.startsWith("--force-with-lease")) force = true;
    else if (a === "--all" || a === "--mirror" || a === "--branches") everything = true;
    else if (a === "--delete") remove = true;
    else if (/^-[A-Za-z]+$/.test(a)) {
      if (shortGroup(a, "f")) force = true;
      if (shortGroup(a, "d")) remove = true;
    }
    else if (!a.startsWith("-")) positional.push(a);
  }
  const refspecs = positional.slice(1);
  if (refspecs.some((r) => r.startsWith("+"))) force = true;
  if (refspecs.some((r) => r.startsWith(":"))) remove = true;
  return { remote: positional[0] ?? null, refspecs, force, everything, remove };
}

// The branches a push writes to: each refspec's destination (refs/heads/ dropped, HEAD read as the current branch), or
// the current branch for a bare push. current() names the checked-out branch, or null.
export function pushTargets(refspecs, current) {
  if (!refspecs.length) return [current()];
  return refspecs.map((r) => {
    const dest = r.includes(":") ? r.slice(r.lastIndexOf(":") + 1) : r;
    return dest === "HEAD" ? current() : String(dest).replace(/^refs\/heads\//, "");
  });
}

// A directory a `cd` or `git -C` moves to, from dir.
export function resolveDir(dir, target) {
  if (!target) return dir;
  if (target === "~" || target.startsWith("~/")) return join(homedir(), target.slice(1));
  return resolve(dir, target);
}

// Where and what a push sends: remote.<name>.push and .pushurl, push.*, and url.<base>.insteadOf and .pushInsteadOf
// (which rewrite a remote's address).
export const PUSH_CONFIG = /^(remote\..+\.push(url)?|push\..+|url\..+\.(push)?insteadof)$/i;
// Environment variables that hand git configuration (or a config file) to a git command, any key included.
export const GIT_CONFIG_ENV = /^GIT_CONFIG(_PARAMETERS|_COUNT|_KEY_\w+|_VALUE_\w+|_GLOBAL|_SYSTEM)?$/;
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--unset", "--unset-all", "--remove-section", "--rename-section", "-e", "--edit"]);
const CONFIG_VALUE_OPTIONS = new Set(["-f", "--file", "--blob", "-t", "--type", "--default", "--comment", "--value"]);

// Do the arguments after `git config` set remote.<name>.push or push.*? Reading or unsetting them is fine.
function setsPushConfig(args) {
  if (args.some((a) => CONFIG_READS.has(a))) return false;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (CONFIG_VALUE_OPTIONS.has(args[i])) i++;
    else if (!args[i].startsWith("-")) positional.push(args[i]);
  }
  let [key, value] = positional;
  if (["get", "list", "unset", "remove-section", "rename-section", "edit"].includes(key)) return false;
  if (key === "set") [, key, value] = positional;
  return value !== undefined && PUSH_CONFIG.test(key);
}

// The words after `git`, read: {dir, sub, rest, configs, pushConfig}. dir follows -C; sub is the subcommand and rest
// its arguments; configs are the call's `-c` values. pushConfig: the call sets git's push configuration (PUSH_CONFIG's
// keys), with `-c`, `--config-env`, `git config` or `git remote set-url --push`, or runs with a GIT_CONFIG_ENV variable
// set (envNames: the variables set for it), which can send a push somewhere its words don't name.
export function gitCall(args, dir, envNames = []) {
  let i = 0;
  let pushConfig = envNames.some((n) => GIT_CONFIG_ENV.test(n));
  const configs = [];
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C") { dir = resolveDir(dir, args[i + 1]); i += 2; }
    else if (a === "-c") {
      configs.push(String(args[i + 1] ?? ""));
      if (PUSH_CONFIG.test(String(args[i + 1] ?? "").split("=")[0])) pushConfig = true;
      i += 2;
    }
    else if (a === "--config-env" || a.startsWith("--config-env=")) {
      const spec = a === "--config-env" ? String(args[i + 1] ?? "") : a.slice("--config-env=".length);
      if (PUSH_CONFIG.test(spec.split("=")[0])) pushConfig = true;
      i += a === "--config-env" ? 2 : 1;
    }
    else if (a === "--git-dir" || a === "--work-tree" || a === "--namespace") i += 2;
    else i++;
  }
  const sub = args[i] ?? null;
  const rest = args.slice(i + 1);
  if (sub === "config" && setsPushConfig(rest)) pushConfig = true;
  if (sub === "remote" && rest.find((a) => !a.startsWith("-")) === "set-url" && rest.includes("--push")) pushConfig = true;
  return { dir, sub, rest, configs, pushConfig };
}

const SHELLS = new Set(["bash", "sh", "zsh"]);
const RUNNABLE = new Set([...SHELLS, "git", "gh", "eval", "env"]);

const EXPORTS = new Set(["export", "declare", "typeset", "readonly", "local"]);

// Walks a Bash command line to the simple commands it runs, following cd (and the directory it moves to), wrappers,
// bash/sh/zsh -c, eval and xargs, three levels deep. check(words, dir, whole, envNames) judges one simple command
// (wrappers dropped; whole is the command line it came from; envNames the variables set for it: NAME=value and env
// words in front of it, and names an earlier segment exported or assigned) and returns a verdict or null;
// onSegment(seg, words, dir), when given, then judges each segment check passed, at every level but xargs'. Returns
// the first verdict, or null.
export function walkCommand(command, dir, check, onSegment = null, depth = 0, env = new Set()) {
  env = new Set(env);
  for (const seg of segments(command)) {
    const words = program(seg);
    const names = [...env, ...assignedNames(seg)];
    if (!words.length) { for (const n of names) env.add(n); continue; }
    if (EXPORTS.has(basename(words[0]))) {
      for (const w of words.slice(1)) if (/^[A-Za-z_][A-Za-z0-9_]*(=|$)/.test(w)) env.add(w.split("=")[0]);
    }
    if (basename(words[0]) === "cd") { dir = resolveDir(dir, words[1] ?? homedir()); continue; }
    const result = walkWords(words, dir, check, onSegment, depth, command, names) ?? onSegment?.(seg, words, dir) ?? null;
    if (result) return result;
  }
  return null;
}

function walkWords(words, dir, check, onSegment, depth, whole, names) {
  const name = basename(words[0]);
  if (depth < 3 && SHELLS.has(name)) {
    const c = words.indexOf("-c");
    return c >= 0 && words[c + 1] ? walkCommand(words[c + 1], dir, check, onSegment, depth + 1, names) : null;
  }
  if (depth < 3 && name === "eval") return walkCommand(words.slice(1).join(" "), dir, check, onSegment, depth + 1, names);
  if (depth < 3 && name === "xargs") {
    const k = words.findIndex((w, i) => i > 0 && RUNNABLE.has(basename(w)));
    const inner = words.slice(k);
    return k > 0 ? walkWords(program(inner), dir, check, onSegment, depth + 1, whole, [...names, ...assignedNames(inner)]) : null;
  }
  return check(words, dir, whole, names);
}
