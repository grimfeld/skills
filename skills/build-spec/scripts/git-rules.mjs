// Shared git-command rules: how a Bash command line splits into simple commands, and what a `git push` does.
// Used by the plugin's builder guard (skills/build-spec/scripts/builder-guard.mjs) and by the guard project-me installs
// into a new project (skills/project-me/scripts/block-dangerous-git.mjs). project-me copies this file into the project's
// .claude/hooks/, so it must stay self-contained: Node built-ins only, no imports from the plugin.
// skills/project-me/scripts/git-rules.mjs is a byte-for-byte copy of skills/build-spec/scripts/git-rules.mjs; a test fails
// when they differ. Edit this one, then copy it there.
// It is part of the builder guard's security boundary: a change here changes what autonomous builders may run, so review
// it as a change to builder-guard.mjs.
// Both guards are best-effort. They check a push two ways: by its words (walkCommand, parsePush, gitCall), and by asking
// git itself what the push would do (effectivePush: its remote.<name>.*, url.<base>.*, push.* and branch.<name>.*
// settings, includes resolved, read with the push's own options and HOME, XDG_CONFIG_HOME, GIT_DIR and GIT_CONFIG_*
// values), failing closed when git can't be asked. The second check sees configuration however it was set before the
// command ran; what it can't see is a change made in the same command line by something the walker doesn't read (a
// script, another language) or a command built from variables. The real boundary is server-side: the default
// branch's ruleset and its required `ship` status. A bypass that sets git config or environment some new way, but
// still can't get past the ruleset, is a minor finding, not a blocker or major.

import { spawnSync } from "node:child_process";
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
// Shell words that can stand in front of a command: `{ git push …; }` in a function body, `then git push`, `! git push`.
const RESERVED = new Set(["{", "}", "!", "if", "then", "elif", "else", "do", "while", "until"]);
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/;

// What stands in front of the program: {assigns, unsets, clear, chdir, split, at}. assigns are the NAME=value and
// NAME+=value words ([name, append, value]); unsets, clear (env -i) and chdir (env -C) come from `env`'s options; split
// is the string `env -S` runs, which holds the program itself; at is the program's index. Wrappers (sudo, exec …),
// reserved words ({, then, ! …) and `function <name>` are skipped.
export function envPrefix(words) {
  const out = { assigns: [], unsets: [], clear: false, chdir: null, split: null, at: words.length };
  let inEnv = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const m = w.match(ASSIGN);
    if (m) { out.assigns.push([m[1], m[2] === "+", w.slice(m[0].length)]); continue; }
    if (WRAPPERS.has(w) || RESERVED.has(w)) continue;
    if (w === "function") { i++; continue; }
    if (w === "env") { inEnv = true; continue; }
    if (inEnv && w.startsWith("-")) {
      const opt = (long) => (w === long ? words[++i] : w.slice(long.length + 1));
      if (w === "-" || w === "-i" || w === "--ignore-environment") out.clear = true;
      else if (w === "-u" || w === "--unset" || w.startsWith("--unset=")) out.unsets.push(w === "-u" ? words[++i] : opt("--unset"));
      else if (w === "-C" || w === "--chdir" || w.startsWith("--chdir=")) out.chdir = w === "-C" ? words[++i] : opt("--chdir");
      else if (w === "--split-string" || w.startsWith("--split-string=")) { out.split = opt("--split-string") ?? ""; out.at = i + 1; return out; }
      else if (/^-[A-Za-z]/.test(w)) {
        // A short-flag group: -i clears, and -u, -C or -S take the rest of the word or the next one.
        for (let k = 1; k < w.length; k++) {
          if (w[k] === "i") { out.clear = true; continue; }
          if (!"uCS".includes(w[k])) continue;
          const value = w.slice(k + 1) || (words[++i] ?? "");
          if (w[k] === "u") out.unsets.push(value);
          else if (w[k] === "C") out.chdir = value;
          else { out.split = value; out.at = i + 1; return out; }
          break;
        }
      }
      continue;
    }
    out.at = i;
    break;
  }
  return out;
}

// The names of the environment variables set in front of the program: NAME=value words, before or after `env`.
export const assignedNames = (words) => envPrefix(words).assigns.map(([name]) => name);

// Drop env assignments, wrappers (sudo, env …) and reserved words in front of the program.
export const program = (words) => words.slice(envPrefix(words).at);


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

// Where and what a push sends: remote.<name>.push, .pushurl and .mirror, push.*, url.<base>.insteadOf and
// .pushInsteadOf (which rewrite a remote's address), and include.path and includeIf.<condition>.path (which pull in a
// file that can hold any of them).
export const PUSH_CONFIG = /^(remote\..+\.(push(url)?|mirror)|push\..+|url\..+\.(push)?insteadof|include\.path|includeif\..+\.path)$/i;
// Environment variables that hand git configuration (or a config file) to a git command, any key included.
export const GIT_CONFIG_ENV = /^GIT_CONFIG(_PARAMETERS|_COUNT|_KEY_\w+|_VALUE_\w+|_GLOBAL|_SYSTEM)?$/;
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--unset", "--unset-all", "--remove-section", "--rename-section", "-e", "--edit"]);
const CONFIG_VALUE_OPTIONS = new Set(["-f", "--file", "--blob", "-t", "--type", "--default", "--comment", "--value"]);

// The key `git config <args>` sets, or null when it only reads or unsets.
function configKeySet(args) {
  if (args.some((a) => CONFIG_READS.has(a))) return null;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (CONFIG_VALUE_OPTIONS.has(args[i])) i++;
    else if (!args[i].startsWith("-")) positional.push(args[i]);
  }
  let [key, value] = positional;
  if (["get", "list", "unset", "remove-section", "rename-section", "edit"].includes(key)) return null;
  if (key === "set") [, key, value] = positional;
  return value !== undefined ? key : null;
}

const UNSURE = /[$`]/;

// The words after `git`, read: {dir, sub, rest, configs, globals, pushConfig, uncertain}. dir follows -C; sub is the
// subcommand and rest its arguments; configs are the call's `-c` values, and globals the options that change which
// configuration it reads (-c, --config-env, --git-dir, --work-tree), to repeat when asking git what it would do.
// pushConfig: the call sets git's push configuration (PUSH_CONFIG's keys), with `-c`, `--config-env`, `git config`,
// `git remote set-url --push` or `git remote add --mirror`, or runs with a GIT_CONFIG_ENV variable set (envNames: the
// variables set for it), which can send a push somewhere its words don't name. uncertain: the subcommand comes from an
// expansion ($…, `…`), so the words can't say what it does.
export function gitCall(args, dir, envNames = []) {
  let i = 0;
  let pushConfig = envNames.some((n) => GIT_CONFIG_ENV.test(n));
  let uncertain = false;
  const configs = [];
  const globals = [];
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C") { dir = resolveDir(dir, args[i + 1]); i += 2; }
    else if (a === "-c") {
      const v = String(args[i + 1] ?? "");
      configs.push(v);
      globals.push("-c", v);
      if (PUSH_CONFIG.test(v.split("=")[0])) pushConfig = true;
      i += 2;
    }
    else if (a === "--config-env" || a.startsWith("--config-env=")) {
      const spec = a === "--config-env" ? String(args[i + 1] ?? "") : a.slice("--config-env=".length);
      globals.push(`--config-env=${spec}`);
      if (PUSH_CONFIG.test(spec.split("=")[0])) pushConfig = true;
      i += a === "--config-env" ? 2 : 1;
    }
    else if (a === "--git-dir" || a === "--work-tree") {
      globals.push(`${a}=${String(args[i + 1] ?? "")}`);
      i += 2;
    }
    else if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) { globals.push(a); i++; }
    else if (a === "--namespace") i += 2;
    else i++;
  }
  const sub = args[i] ?? null;
  const rest = args.slice(i + 1);
  if (sub !== null && UNSURE.test(sub)) uncertain = true;
  if (sub === "config" && PUSH_CONFIG.test(configKeySet(rest) ?? "")) pushConfig = true;
  const verb = rest.find((a) => !a.startsWith("-"));
  if (sub === "remote" && verb === "set-url" && rest.includes("--push")) pushConfig = true;
  if (sub === "remote" && verb === "add" && rest.some((a) => a === "--mirror" || a.startsWith("--mirror="))) pushConfig = true;
  return { dir, sub, rest, configs, globals, pushConfig, uncertain };
}

// Is this simple command git ("git"), maybe git ("maybe": its program is an expansion, `$GIT push …`), or neither?
export function gitProgram(words) {
  if (basename(words[0]) === "git") return "git";
  return UNSURE.test(words[0]) && words.includes("push") ? "maybe" : null;
}

// --- What a push would do, by git's own reading of its configuration ---------------------------------------------

// A variable set to something the walker can't read: $(…), $VAR, printf -v, read.
export const UNKNOWN = Symbol("unknown value");
// The variables that change which configuration git reads; the ones passed on when asking git.
const CONFIG_SOURCES = /^(GIT_CONFIG\w*|GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|HOME|XDG_CONFIG_HOME)$/;
// The keys that decide where a push goes and what it writes.
const PUSH_KEYS = "^(remote\\..+\\.(push|pushurl|url|mirror)|url\\..+\\.(insteadof|pushinsteadof)|push\\..+|remote\\.pushdefault|branch\\..+\\.(remote|pushremote|merge))$";
// Options placed after a call's own when probing a remote: they switch off what configuration could make git run.
const PROBE_CONFIG = ["-c", "core.sshCommand=ssh", "-c", "credential.helper=", "-c", "core.askPass=true", "-c", "core.gitProxy=",
  "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always", "-c", "protocol.file.allow=always"];
// How long asking git may take, in all, before the guard gives up and refuses (fails closed).
export const LOOKUP_TIMEOUT_MS = 5000;

// The environment a git command gets: the hook's own, with the command's variables (env: name → value, null for
// unset, UNKNOWN) laid over it. {env}, or {error} when a variable that changes git's configuration can't be read.
export function gitEnv(env = new Map()) {
  const out = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const [name, value] of env) {
    if (!CONFIG_SOURCES.test(name)) continue;
    if (value === UNKNOWN) return { error: `${name} is set to a value the guard can't read` };
    if (value === null) delete out[name];
    else out[name] = value;
  }
  return { env: out };
}

// Ask git, in dir, with the call's own global options (globals) and environment (env, as gitEnv takes it), what a
// push would read: {config, current, overridden, probe} or {error}. config maps each push key (PUSH_KEYS, includes
// resolved) to its values; current is the checked-out branch or null. overridden: the call's options or variables
// change which configuration git reads (any global option, or a CONFIG_SOURCES variable it sets). probe(args, ms)
// runs another git command (get-url, ls-remote) the same way, hardened so the configuration can't make it run a
// program: no sshCommand, credential helper or askpass, and only the https, ssh and file protocols (GIT_ALLOW_PROTOCOL,
// which overrides any protocol.<name>.allow in the configuration). It can't override
// remote.<url>.uploadpack: a caller running ls-remote passes --upload-pack=git-upload-pack itself. Reading config and
// HEAD runs nothing the configuration names. An error or a lookup past LOOKUP_TIMEOUT_MS is an {error}: the caller
// refuses the push.
export function readPushConfig(dir, globals = [], env = new Map(), timeout = LOOKUP_TIMEOUT_MS) {
  const e = gitEnv(env);
  if (e.error) return { error: e.error };
  const unsure = [dir, ...globals].find((w) => UNSURE.test(w));
  if (unsure) return { error: `${unsure} comes from an expansion the guard can't read` };
  const deadline = Date.now() + timeout;
  const run = (args, ms = deadline - Date.now()) =>
    spawnSync("git", ["-C", dir, ...globals, ...args], { cwd: dir, encoding: "utf8", env: e.env, timeout: Math.max(1, ms) });
  const failed = (r) => r.error || r.status === null;
  const c = run(["config", "--includes", "-z", "--get-regexp", PUSH_KEYS]);
  if (failed(c) || c.status > 1) return { error: `git config failed: ${String(c.error?.message || c.stderr || "timed out").trim().split("\n")[0]}` };
  const config = new Map();
  for (const entry of c.stdout.split("\0").filter(Boolean)) {
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    config.set(key, [...(config.get(key) ?? []), nl < 0 ? "true" : entry.slice(nl + 1)]);
  }
  const h = run(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (failed(h)) return { error: `git symbolic-ref failed: ${String(h.error?.message || "timed out")}` };
  const overridden = globals.length > 0 || [...env].some(([name]) => CONFIG_SOURCES.test(name));
  const probe = (args, ms) =>
    spawnSync("git", ["-C", dir, ...globals, ...PROBE_CONFIG, ...args], {
      cwd: dir, encoding: "utf8", timeout: Math.max(1, ms),
      env: { ...e.env, GIT_SSH_COMMAND: "ssh", GIT_SSH: "", GIT_ASKPASS: "true", SSH_ASKPASS: "true", GIT_ALLOW_PROTOCOL: "https:ssh:file" },
    });
  return { config, current: h.status === 0 ? h.stdout.trim() || null : null, overridden, probe };
}

const last = (values) => values?.at(-1) ?? null;
const truthy = (v) => v !== null && /^(true|yes|on|1)$/i.test(v);

// The remotes named in a configuration.
export function configuredRemotes(config) {
  const names = new Set();
  for (const key of config.keys()) {
    const m = key.match(/^remote\.(.+)\.(url|pushurl|push|mirror)$/);
    if (m) names.add(m[1]);
  }
  return [...names];
}

// The remote a bare `git push` goes to: the branch's pushRemote, remote.pushDefault, the branch's remote, else origin.
export function bareRemote(config, current) {
  const branch = (v) => (current ? last(config.get(`branch.${current}.${v}`)) : null);
  return branch("pushremote") || last(config.get("remote.pushdefault")) || branch("remote") || "origin";
}

// A refspec's destination as a full ref (a pattern for `*`); "*" for the matching refspec `:`.
function destination(refspec, current) {
  const r = refspec.replace(/^\+/, "");
  let dst = r.includes(":") ? r.slice(r.lastIndexOf(":") + 1) : r;
  if (dst === "") return "*";
  if (dst === "HEAD") dst = current ?? "";
  return dst.startsWith("refs/") ? dst : `refs/heads/${dst}`;
}

// What a push would write, by its configuration: {remotes, mirror, force, writes}. push is parsePush's reading, or
// null when the call's words can't say (an uncertain call: every configured remote counts, as for a bare push).
// writes are the full refs (or patterns) that remote.<name>.push and push.default send it to: the configured
// refspecs when the command names none, or when one it names has no :<dst> (git then takes the configured
// destination); a bare push otherwise writes what push.default says (matching: every branch; upstream: the branch's
// merge ref). mirror: remote.<name>.mirror is on. force: a configured refspec it uses starts with +.
export function pushEffect(push, { config, current }) {
  const uncertain = !push || UNSURE.test(push.remote ?? "");
  const remotes = uncertain ? configuredRemotes(config) : [push.remote ?? bareRemote(config, current)];
  const named = uncertain ? [] : push.refspecs;
  const srcOnly = !named.length || named.some((r) => !r.includes(":") || UNSURE.test(r));
  const out = { remotes, mirror: false, force: false, writes: [] };
  for (const remote of remotes) {
    if (truthy(last(config.get(`remote.${remote}.mirror`)))) out.mirror = true;
    const configured = config.get(`remote.${remote}.push`) ?? [];
    if (srcOnly && configured.length) {
      out.writes.push(...configured.map((r) => destination(r, current)));
      if (configured.some((r) => r.startsWith("+"))) out.force = true;
    } else if (!named.length && !configured.length) {
      const mode = (last(config.get("push.default")) ?? "simple").toLowerCase();
      if (mode === "matching") out.writes.push("*");
      else if (mode === "upstream" || mode === "tracking") out.writes.push(last(config.get(`branch.${current}.merge`)) ?? destination("HEAD", current));
      else if (mode !== "nothing" && current) out.writes.push(destination("HEAD", current));
    }
  }
  return out;
}

// Does a write (a full ref, a pattern with *, or "*") reach refs/heads/<branch>?
export function writesBranch(write, branch) {
  if (write === "*") return true;
  const pattern = new RegExp(`^${String(write).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return pattern.test(`refs/heads/${branch}`);
}

// What git's own configuration says a push (or an uncertain git call: call.uncertain, or a subcommand other than
// push) would do: {changed} when an earlier part of the command line changed what it reads (changedEarlier), {error}
// when git can't be asked (readPushConfig), else readPushConfig's answer with effect, pushEffect's reading. scope is
// walkCommand's; read is readPushConfig, injectable for tests.
export function effectivePush(call, scope, read = readPushConfig) {
  const changed = changedEarlier(scope.line, scope.env, call.dir);
  if (changed) return { changed };
  const answer = read(call.dir, call.globals, scope.env);
  if (answer.error) return { error: answer.error };
  return { ...answer, effect: pushEffect(call.sub === "push" && !call.uncertain ? parsePush(call.rest) : null, answer) };
}

// --- What an earlier part of the same command line changed ------------------------------------------------------

const CONFIG_FILE = /(^|\/)(\.gitconfig|config|config\.worktree)$/;
const COPIERS = new Set(["cp", "mv", "ln", "install", "rsync"]);
const EDITORS = new Set(["sed", "perl", "ruby"]);

// The files a simple command writes: redirections, tee, cp/mv/ln/install's destination, dd's of=, truncate, and
// sed/perl -i.
function writtenFiles(seg, words, dir) {
  const files = [];
  for (let i = 0; i < seg.length; i++) {
    const r = seg[i].lastIndexOf(">");
    if (r >= 0) files.push(seg[i].slice(r + 1).replace(/^\|/, "") || seg[i + 1] || "");
  }
  const name = basename(words[0] ?? "");
  const args = words.slice(1).filter((w) => !w.startsWith("-"));
  if (name === "tee" || name === "truncate") files.push(...args);
  if (COPIERS.has(name) && args.length) files.push(args.at(-1));
  if (name === "dd") files.push(...words.filter((w) => w.startsWith("of=")).map((w) => w.slice(3)));
  if (EDITORS.has(name) && words.some((w) => /^-[A-Za-z]*i/.test(w))) files.push(...args.slice(1));
  return files.filter((f) => f && !f.startsWith("&") && f !== "/dev/null").map((f) => (UNSURE.test(f) ? f : resolveDir(dir, f)));
}

// What a simple command changes that a later push in the same command line would read, recorded in line ({writes,
// changes}): the files it writes, and the git calls that set a push's remote or upstream (git config of branch.* and
// remote.*.url, git remote add/set-url/rename, git branch -u).
function recordLine(seg, words, dir, line) {
  line.writes.push(...writtenFiles(seg, words, dir));
  if (gitProgram(words) !== "git") return;
  const call = gitCall(words.slice(1), dir);
  const verb = call.rest.find((a) => !a.startsWith("-"));
  const key = call.sub === "config" ? configKeySet(call.rest) : null;
  if ((key && /^(branch\..+\.(merge|remote|pushremote)|remote\..+\.url|remote\.pushdefault)$/i.test(key)) ||
      (call.sub === "remote" && ["add", "set-url", "rename"].includes(verb)) ||
      (call.sub === "branch" && call.rest.some((a) => a === "-u" || a.startsWith("--set-upstream-to") || a === "--track"))) {
    line.changes.push(`git ${call.sub} ${verb ?? ""}`.trim());
  }
}

// Why git's configuration, read before the command line runs, may not be what a push later in it reads: an earlier
// part changed a remote or an upstream, wrote a git config file, or wrote into a place the push's own variables
// point git at (HOME, XDG_CONFIG_HOME, GIT_DIR, GIT_CONFIG_GLOBAL …; env as gitEnv takes it, relative to dir). null
// when nothing did.
export function changedEarlier(line, env = new Map(), dir = process.cwd()) {
  if (line.changes.length) return `it runs \`${line.changes[0]}\` first`;
  const config = line.writes.find((f) => CONFIG_FILE.test(f));
  if (config) return `it writes ${config} first`;
  const places = [...env].filter(([n, v]) => CONFIG_SOURCES.test(n) && typeof v === "string" && v).map(([, v]) => resolveDir(dir, v));
  if (!places.length) return null;
  const inside = line.writes.find((f) => UNSURE.test(f) || places.some((p) => f === p || f.startsWith(p + "/")));
  return inside ? `it writes ${inside} first, where its own variables point git` : null;
}

// --- Walking a command line ---------------------------------------------------------------------------------------

const SHELLS = new Set(["bash", "sh", "zsh"]);
const RUNNABLE = new Set([...SHELLS, "git", "gh", "eval", "env"]);

const EXPORTS = new Set(["export", "declare", "typeset", "readonly", "local"]);
const READ_VALUE_OPTIONS = new Set(["-d", "-i", "-n", "-N", "-p", "-t", "-u"]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// A variable's value after NAME=raw (append: NAME+=raw), from its earlier value prev (undefined: the hook's own).
function assignValue(name, append, raw, prev) {
  if (UNSURE.test(raw) || (append && prev === UNKNOWN)) return UNKNOWN;
  const value = raw === "~" || raw.startsWith("~/") ? homedir() + raw.slice(1) : raw;
  return append ? (prev === undefined ? process.env[name] ?? "" : prev ?? "") + value : value;
}

// The variables a command runs with: vars (the shell's) with its prefix's assignments, unsets and env -i applied.
function commandVars(vars, pre) {
  const out = new Map(vars);
  if (pre.clear) {
    for (const name of out.keys()) out.set(name, null);
    for (const name of Object.keys(process.env)) if (CONFIG_SOURCES.test(name)) out.set(name, null);
  }
  for (const name of pre.unsets) if (name) out.set(name, null);
  for (const [name, append, raw] of pre.assigns) out.set(name, assignValue(name, append, raw, out.get(name)));
  return out;
}

// The variables a builtin sets in the shell itself: export/declare NAME=value, unset, printf -v, read, mapfile.
function shellSets(words, scope) {
  const name = basename(words[0]);
  const set = (n, v) => { scope.names.add(n); scope.vars.set(n, v); };
  if (EXPORTS.has(name)) {
    for (const w of words.slice(1)) {
      const m = w.match(ASSIGN);
      if (m) set(m[1], assignValue(m[1], m[2] === "+", w.slice(m[0].length), scope.vars.get(m[1])));
      else if (NAME.test(w)) scope.names.add(w);
    }
  } else if (name === "unset") {
    for (const w of words.slice(1)) if (NAME.test(w)) scope.vars.set(w, null);
  } else if (name === "printf") {
    const v = words.findIndex((w) => w.startsWith("-v"));
    const target = v < 0 ? null : words[v] === "-v" ? words[v + 1] : words[v].slice(2);
    if (target && NAME.test(target)) set(target, UNKNOWN);
  } else if (name === "read") {
    for (let i = 1; i < words.length; i++) {
      if (READ_VALUE_OPTIONS.has(words[i])) i++;
      else if (words[i] === "-a") set(words[++i] ?? "", UNKNOWN);
      else if (NAME.test(words[i])) set(words[i], UNKNOWN);
    }
  } else if (name === "mapfile" || name === "readarray") {
    const target = words.slice(1).filter((w) => NAME.test(w)).at(-1);
    if (target) set(target, UNKNOWN);
  }
}

const quoteWord = (w) => `'${String(w).replace(/'/g, "'\\''")}'`;

// Walks a Bash command line to the simple commands it runs, following cd (and the directory it moves to), wrappers,
// function bodies, bash/sh/zsh -c, eval, env -S and xargs, three levels deep. check(words, dir, whole, envNames, scope)
// judges one simple command (wrappers dropped; whole is the command line it came from; envNames the variables set
// for it: NAME=value and env words in front of it, and names an earlier segment exported, assigned or read into)
// and returns a verdict or null. scope is {env, line}: env maps each variable set for the command to its value (null:
// unset; UNKNOWN: not readable from the words), and line records what earlier parts of the whole command line changed
// (changedEarlier reads it). onSegment(seg, words, dir), when given, then judges each segment check passed, at every
// level but xargs'. Returns the first verdict, or null.
export function walkCommand(command, dir, check, onSegment = null, depth = 0, outer = null) {
  const scope = {
    names: new Set(outer?.names ?? []),
    vars: new Map(outer?.vars ?? []),
    line: outer?.line ?? { writes: [], changes: [] },
  };
  for (const seg of segments(command)) {
    const pre = envPrefix(seg);
    const words = seg.slice(pre.at);
    const names = [...scope.names, ...pre.assigns.map(([n]) => n)];
    const vars = commandVars(scope.vars, pre);
    const here = pre.chdir ? resolveDir(dir, pre.chdir) : dir;
    if (pre.split !== null) {
      const inner = [pre.split, ...words.map(quoteWord)].join(" ");
      const result = depth < 3 ? walkCommand(inner, here, check, onSegment, depth + 1, { names, vars, line: scope.line }) : null;
      if (result) return result;
      continue;
    }
    if (!words.length) {
      for (const n of names) scope.names.add(n);
      scope.vars = vars;
      continue;
    }
    if (basename(words[0]) === "cd") { dir = resolveDir(dir, words[1] ?? homedir()); continue; }
    shellSets(words, scope);
    const inner = { names, vars, line: scope.line };
    const result = walkWords(words, here, check, onSegment, depth, command, inner) ?? onSegment?.(seg, words, here) ?? null;
    if (result) return result;
    recordLine(seg, words, here, scope.line);
  }
  return null;
}

function walkWords(words, dir, check, onSegment, depth, whole, scope) {
  const name = basename(words[0]);
  if (depth < 3 && SHELLS.has(name)) {
    const c = words.indexOf("-c");
    return c >= 0 && words[c + 1] ? walkCommand(words[c + 1], dir, check, onSegment, depth + 1, scope) : null;
  }
  if (depth < 3 && name === "eval") return walkCommand(words.slice(1).join(" "), dir, check, onSegment, depth + 1, scope);
  if (depth < 3 && name === "xargs") {
    const k = words.findIndex((w, i) => i > 0 && RUNNABLE.has(basename(w)));
    if (k <= 0) return null;
    const inner = words.slice(k);
    const pre = envPrefix(inner);
    const next = { names: [...scope.names, ...pre.assigns.map(([n]) => n)], vars: commandVars(scope.vars, pre), line: scope.line };
    return walkWords(inner.slice(pre.at), dir, check, onSegment, depth + 1, whole, next);
  }
  if (!words.length) return null;
  return check(words, dir, whole, [...scope.names], { env: scope.vars, line: scope.line });
}
