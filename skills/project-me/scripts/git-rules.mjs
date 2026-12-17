// Shared git-command rules: how a Bash command line splits into simple commands, and what a `git push` does.
// Used by the plugin's builder guard (skills/build-spec/scripts/builder-guard.mjs) and by the guard project-me installs
// into a new project (skills/project-me/scripts/block-dangerous-git.mjs). project-me copies this file into the project's
// .claude/hooks/, so it must stay self-contained: Node built-ins only, no imports from the plugin.
// skills/project-me/scripts/git-rules.mjs is a byte-for-byte copy of skills/build-spec/scripts/git-rules.mjs; a test fails
// when they differ. Edit this one, then copy it there.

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

// The arguments after `git push`, read: {refspecs, force, everything, remove}. force: --force, --force-with-lease, a
// short-flag group holding f, or a +refspec. everything: --all, --mirror or --branches. remove: --delete, -d or a
// :<ref> refspec. refspecs are the positional words after the remote.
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
    else if (a === "--delete" || a === "-d") remove = true;
    else if (/^-[A-Za-z]+$/.test(a) && a.includes("f")) force = true;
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
