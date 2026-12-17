#!/usr/bin/env node
// Prepared copies of flagged PRs (spec #318), and `/swe-factory:shift try`: a testable copy on the Mac of
// each ready PR whose spec says Manual testing: needed and that has no preview. shift.mjs hands
// these command lines here.
//
// GitHub: this script reads the PRs and their specs itself, with `gh api` and projected --jq
// fields ($SHIP_GH stands in for gh in tests; GH_TOKEN comes from the environment), and parses
// the bodies in-process, so no PR or spec body reaches the agent that runs it. Only what the
// plan needs leaves it: numbers, states, branches, shas, a preview URL and the flag.
//
//   copies [--plan-only] [--remote <url>] < pass.json
//     After the pass's dispatch, by copyPlan below. pass.json is queue's: copies reads each
//     repo's `repo` and `shipping` and gathers its open PRs itself (gatherPrs). A PR gets a copy
//     when it is open, not a draft, from the repo itself, its branch shell-safe (SAFE_BRANCH), its spec flagged Manual testing: needed (read from the spec, written by the
//     owner, a member or a collaborator, never from the PR body) and its Try it section shows no
//     preview. A repo whose PR list can't be read keeps its copies and prepares none; a spec that
//     can't be read keeps its PR's copy. Reads the config and the copies. Prints {prepare, refresh, remove, keep, waiting}, then removes what `remove` names
//     and starts a detached, low-priority preparer (prepare-copy) for each prepare and refresh.
//     --plan-only prints the plan and changes nothing; --remote is the preparers' clone source.
//
//   prepare-copy --repo <owner/repo> --pr <n> [--remote <url>]
//     The preparer `copies` starts. It records its own pid, then fetches the PR's branch and the
//     default branch into the copies' own clone (~/.ship/copies/clones/<owner>-<repo>; cloned from --remote or GitHub, with no checkout and no hooks, when missing)
//     under refs/ship/, those refs alone and no FETCH_HEAD, retrying once on a lock. Before that
//     fetch, the only git call but the clone with credentials, it checks the clone holds nothing a
//     copy's build could have planted (cloneTampered: config keys ship didn't write, hooks), and
//     clones it again if so; the clone and fetch read no global or system git config, with ship's
//     own credential helper and the remote's protocol only (credentialedGit). It checks the branch out into the copy's worktree
//     (~/.ship/copies/worktrees/<owner>-<repo>/try-pr-<n>), reused only when the clone still lists
//     it as its worktree; then runs the default branch's Build environment Setup commands and the
//     Run a branch command's build steps in it. Every other git call runs with copyEnv's variables,
//     from the clone (or ~/.ship), never inside the copy, with hooks and fsmonitor off
//     (COPY_GIT_CONFIG). Setup and the build steps are the PR's own code, run unsandboxed as the
//     owner, with copyEnv's variables: no GitHub token, SSH agent or Claude
//     login in their environment. Records the copy `ready`, or `failed` with why; its output goes
//     to ~/.ship/shift/copies/<owner>-<repo>-<n>.log.
//
//   try <owner/repo>#<pr>
//     The answer for /swe-factory:shift try, by tryAnswer below, from the PR and the default branch's
//     shipping.md it reads itself: {ready: true, path, command, stale, message} (the copy's folder
//     and the Run a branch command to start there), or {ready: false, why: unmanaged|closed|
//     not-ready|fork|branch|no-spec|unknown|unflagged|previewed|not-prepared|preparing|failed,
//     message}. The path is always the copy's own (copyPath), never one read from its record.
//
// Errors print `shift: <message>` on stderr and exit 1.
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { parseBuildEnvironment, scrub, section } from "../../build-spec/scripts/environment-check.mjs";
import { manualTesting } from "../../build-spec/scripts/spec-flags.mjs";
import { checkRepo, COPY_GIT_CONFIG, isManaged, isObject, isRepo, pidAlive, PRIVATE_DIR, PRIVATE_FILE, privateDirs, readConfig, sameRepo, shiftDirs, shiftPaused, shippingArgs } from "./config.mjs";

// A branch name a shell may see: untrusted-input.md rule 4.
export const SAFE_BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
// The variables a preparer may see, never the rest of the owner's environment. Exact names, then
// prefixes; copyEnv drops the credentials among them.
const BUILDER_ENV = Object.freeze([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "LANG", "TZ",
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
  "SHIP_BUILDER_MARKERS",
]);
const BUILDER_ENV_PREFIXES = Object.freeze(["LC_", "ANTHROPIC_"]);
export function builderEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) =>
    v !== undefined && (BUILDER_ENV.includes(k) || BUILDER_ENV_PREFIXES.some((p) => k.startsWith(p)))));
}

// git, run with `pre` before its arguments (config such as -c core.hooksPath=…), only `env`'s
// variables, and from `cwd` unless the call names its own folder. A failure throws its last
// stderr line, passed through `clean` (the shift scrubs tokens from it).
export function makeGit({ env, bin = "git", pre = [], cwd: home, clean = (s) => s }) {
  return (args, cwd = home) => {
    const r = spawnSync(bin, [...pre, ...args], { cwd, encoding: "utf8", env });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${clean((r.stderr || r.error?.message || "").trim().split("\n").at(-1) ?? "")}`);
    return r.stdout;
  };
}

// How many preparers may run at once per repo.
export const PREPARERS_AT_ONCE = 1;

const PR_NUMBER = /^[1-9]\d{0,8}$/;
const lastLine = (text) => String(text ?? "").trim().split("\n").at(-1) ?? "";

// The spec a build PR is for: the <n> of its spec/<n>-<slug> head branch, or null.
export function specFromBranch(ref) {
  const m = String(ref ?? "").match(/^spec\/(\d+)-/);
  return m ? Number(m[1]) : null;
}

// The preview build-spec found for the PR: an https URL on the Preview line of the PR body's Try
// it section (build:try-it markers), not on localhost and with no query string (build-spec's Try
// it step 2: a share link carries its access token there); else null. The PR body only ever
// withholds a copy this way: the Manual testing flag that grants one is read from the spec.
export function previewUrl(prBody) {
  const m = String(prBody ?? "").match(/<!-- build:try-it:start -->([\s\S]*?)<!-- build:try-it:end -->/);
  if (!m) return null;
  const line = m[1].split(/\r?\n/).find((l) => /^[ \t]*[-*]?[ \t]*(?:\*\*)?preview:/i.test(l));
  const url = line?.match(/https:\/\/[^\s)>`]+/)?.[0];
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.search ? null : url;
  } catch { return null; }
}

// Whether a PR gets a prepared copy. pr, as gathered: {number, state, draft, head, sha, headRepo,
// preview (a URL or null), manualTesting (true, false, or null: its spec couldn't be read)}.
// → {eligible: true, spec} or {eligible: false, why, reason}.
export function copyEligibility(repo, pr) {
  const no = (why, reason) => ({ eligible: false, why, reason });
  if (!pr || pr.state !== "open") return no("closed", "the PR is merged or closed");
  if (pr.draft) return no("not-ready", "the PR is still a draft: it isn't ready yet");
  if (!isRepo(pr.headRepo) || !sameRepo(pr.headRepo, repo)) return no("fork", "the PR's branch isn't in the repo itself (a fork)");
  if (typeof pr.head !== "string" || !SAFE_BRANCH.test(pr.head)) return no("branch", "the PR's branch name isn't shell-safe");
  const spec = specFromBranch(pr.head);
  if (spec === null) return no("no-spec", "the PR isn't a spec's build (its branch isn't spec/<n>-…)");
  if (pr.manualTesting === null || pr.manualTesting === undefined) return no("unknown", `spec #${spec} couldn't be read`);
  if (!pr.manualTesting) return no("unflagged", `spec #${spec} doesn't say Manual testing: needed`);
  if (pr.preview) return no("previewed", `it has a preview: ${pr.preview}`);
  return { eligible: true, spec };
}

// --- gathering from GitHub, in-process (spec and PR bodies never leave this script)

// gh's runner: {status, stdout, stderr}. $SHIP_GH stands in for gh (tests).
const runGh = (args) => spawnSync(process.env.SHIP_GH || "gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const PR_FIELDS = "{number, state, draft, head: .head.ref, sha: .head.sha, headRepo: .head.repo.full_name, body}";
// Who may set a spec's flag: someone with write access, as the pass's dispatch trusts comments.
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

// The spec's flag: true or false, or null when it couldn't be read. A spec opened by anyone
// without write access reads as unflagged.
function specFlag(repo, n, gh) {
  const r = gh(["api", `repos/${repo}/issues/${n}`, "--jq", "{body, author_association}"]);
  if (r.status !== 0) return null;
  try {
    const { body, author_association: who } = JSON.parse(r.stdout);
    return TRUSTED.has(who) ? manualTesting(body).needed : false;
  } catch { return null; }
}

// One PR from gh's projection, its body read for the preview and dropped. Its spec is read only
// when nothing but the flag and the preview keeps the PR from a copy, once per spec (`specs`).
function gatheredPr(repo, p, gh, specs) {
  const pr = {
    number: Number(p.number), state: p.state, draft: !!p.draft, head: p.head, sha: p.sha, headRepo: p.headRepo,
    preview: previewUrl(p.body), manualTesting: false,
  };
  const e = copyEligibility(repo, { ...pr, manualTesting: true, preview: null });
  if (e.eligible) {
    if (!specs.has(e.spec)) specs.set(e.spec, specFlag(repo, e.spec, gh));
    pr.manualTesting = specs.get(e.spec);
  }
  return pr;
}

// The repo's open PRs, as copyEligibility reads them; null when the list can't be read.
export function gatherPrs(repo, { gh = runGh } = {}) {
  const r = gh(["api", "--paginate", `repos/${repo}/pulls?state=open&per_page=100`, "--jq", `.[] | ${PR_FIELDS}`]);
  if (r.status !== 0) return null;
  let raw;
  try { raw = r.stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)); } catch { return null; }
  const specs = new Map();
  return raw.filter(isObject).map((p) => gatheredPr(repo, p, gh, specs));
}

// One PR, for try: null when GitHub has none (404); any other failure throws.
export function gatherPr(repo, n, { gh = runGh } = {}) {
  const r = gh(["api", `repos/${repo}/pulls/${Number(n)}`, "--jq", PR_FIELDS]);
  if (r.status !== 0) {
    if (/HTTP 404/.test(r.stderr ?? "")) return null;
    throw new Error(`couldn't read ${repo}#${n}: ${scrub(lastLine(r.stderr || r.error?.message))}`);
  }
  return gatheredPr(repo, JSON.parse(r.stdout), gh, new Map());
}

// The default branch's shipping.md, for try: "" when there is none; any failure throws. Read with
// GraphQL (config.mjs's shippingArgs), not the contents endpoint some gh shims refuse.
export function gatherShipping(repo, { gh = runGh } = {}) {
  const r = gh(shippingArgs(repo));
  if (r.status === 0) return r.stdout ? r.stdout.replace(/\n$/, "") + "\n" : "";
  throw new Error(`couldn't read ${repo}'s shipping.md: ${scrub(lastLine(r.stderr || r.error?.message))}`);
}

// --- the plan

// A side clone of a repo and its worktrees, under ~/.ship/<area>: the prepared copies' ("copies").
export const SIDE_AREAS = Object.freeze(["copies"]);
export function sideDirs(repo, area, env = process.env) {
  if (!SIDE_AREAS.includes(area)) throw new Error(`not a side clone's area: ${area}`);
  const { home } = shiftDirs(env);
  const slug = checkRepo(repo).replace("/", "-");
  return { home, root: join(home, area), clone: join(home, area, "clones", slug), worktrees: join(home, area, "worktrees", slug) };
}
// The copies' own clone of a repo and their worktrees, under ~/.ship/copies.
export const copyDirs = (repo, env = process.env) => sideDirs(repo, "copies", env);
// Where a PR's copy lives: a worktree of the copies' clone.
export const copyPath = (repo, pr, env = process.env) => join(copyDirs(repo, env).worktrees, `try-pr-${Number(pr)}`);

// One pass's copy plan, after its dispatch. input: {repos: [{repo, shipping, prs}]}, prs as
// gatherPrs returns them (null: the list couldn't be read); managed: the config's repos; copies:
// the copy records ({repo, pr, branch, headSha, path, state: preparing|ready|failed, pid});
// alive(pid): whether a preparer still runs. A prepare or refresh starts only while fewer than
// PREPARERS_AT_ONCE preparers of its repo run; the rest wait.
// → {prepare, refresh: [{repo, pr, branch, headSha, path}], remove: [{repo, pr, path, why}],
//    keep: [<copy>], waiting: [{repo, pr, why: "busy"}]}
export function copyPlan(input, { managed = [], copies = [], alive = pidAlive, env = process.env } = {}) {
  const out = { prepare: [], refresh: [], remove: [], keep: [], waiting: [] };
  const repos = (input?.repos ?? []).filter((r) => isRepo(r?.repo));
  const live = (c) => c.state === "preparing" && alive(c.pid);
  for (const c of copies) {
    if (!isRepo(c?.repo) || !Number.isInteger(c.pr)) continue;
    const gathered = repos.find((r) => sameRepo(r.repo, c.repo));
    if (gathered) continue;
    if (live(c) || managed.some((m) => sameRepo(m, c.repo))) out.keep.push(c);
    else out.remove.push({ repo: c.repo, pr: c.pr, path: copyPath(c.repo, c.pr, env), why: "unmanaged" });
  }
  for (const r of repos) {
    const mine = copies.filter((c) => isRepo(c?.repo) && sameRepo(c.repo, r.repo) && Number.isInteger(c.pr));
    // Its PRs unknown: none is known to be closed or unflagged, so nothing goes and nothing starts.
    if (!Array.isArray(r.prs)) {
      out.keep.push(...mine);
      continue;
    }
    let free = PREPARERS_AT_ONCE - mine.filter(live).length;
    const prs = new Map(r.prs.map((pr) => [Number(pr.number), pr]));
    const due = { refresh: [], prepare: [] };
    // A paused repo starts no preparer: no new copy and no refresh, so no PR code runs for it.
    const paused = shiftPaused(r.shipping);
    for (const c of mine) {
      const pr = prs.get(c.pr);
      const e = copyEligibility(r.repo, pr);
      if (live(c) || e.why === "unknown") out.keep.push(c);
      else if (!e.eligible) out.remove.push({ repo: r.repo, pr: c.pr, path: copyPath(r.repo, c.pr, env), why: e.why });
      else if (!paused && (c.headSha !== pr.sha || c.state === "preparing")) due.refresh.push(pr);
      else out.keep.push(c);
    }
    for (const pr of [...prs.values()].sort((a, b) => a.number - b.number)) {
      if (!mine.some((c) => c.pr === Number(pr.number)) && copyEligibility(r.repo, pr).eligible && !paused) due.prepare.push(pr);
    }
    for (const kind of ["refresh", "prepare"]) {
      for (const pr of due[kind]) {
        const n = Number(pr.number);
        if (free <= 0) { out.waiting.push({ repo: r.repo, pr: n, why: "busy" }); continue; }
        free--;
        out[kind].push({ repo: r.repo, pr: n, branch: pr.head, headSha: pr.sha, path: copyPath(r.repo, n, env) });
      }
    }
  }
  return out;
}

// --- the Run a branch command, in a copy

// shipping.md's "Run a branch" command (its Try it section), or null for none.
export function runBranch(shippingMd) {
  const body = section(String(shippingMd ?? ""), "Try it") ?? "";
  const line = body.split("\n").find((l) => /^\s*(?:[-*]\s*)?(?:\*\*)?Run a branch:/i.test(l));
  return line?.match(/`([^`]+)`/)?.[1].trim() || null;
}

// The command's steps, split on each `&&` outside quotes. A `&&` inside quotes, or a quote left
// open, can't be split safely: → {notUnderstood: why}. Otherwise → {steps}.
function splitSteps(command) {
  const steps = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (command.startsWith("&&", i)) return { notUnderstood: "it has a quoted `&&`" };
      current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (command.startsWith("&&", i)) {
      steps.push(current.trim());
      current = "";
      i++;
    } else current += ch;
  }
  if (quote) return { notUnderstood: "it leaves a quote unclosed" };
  steps.push(current.trim());
  return { steps: steps.filter(Boolean) };
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The Run a branch command, run in a prepared copy instead of a worktree of its own: <branch>
// filled in, the steps up to the `git worktree add <dir>` that makes its worktree dropped (the
// copy is that worktree), `cd <dir>` steps dropped and <dir> read as the copy (`.`), only where it
// is a whole word or a path's first part. The last step left starts the app; the ones before it
// are the project's build, which preparing runs. A command with no worktree step runs whole.
// → {build: [...], start}, {build: [], start: null, notUnderstood: why}, or null for none.
export function runBranchSteps(command, branch) {
  if (!command) return null;
  if (typeof branch !== "string" || !SAFE_BRANCH.test(branch)) throw new Error(`not a shell-safe branch name: ${JSON.stringify(branch)}`);
  const filled = command.replaceAll("<branch>", branch);
  const split = splitSteps(filled);
  if (split.notUnderstood) return { build: [], start: null, notUnderstood: split.notUnderstood };
  const { steps } = split;
  const at = steps.findIndex((x) => /^git\s+worktree\s+add\s/.test(x));
  if (at === -1) return { build: [], start: filled };
  const dir = steps[at].replace(/^git\s+worktree\s+add\s+/, "").split(/\s+/).find((w) => !w.startsWith("-"));
  const word = new RegExp(`(^|\\s)${escapeRegExp(dir)}(?=$|\\s|/)`, "g");
  const rest = steps.slice(at + 1).filter((x) => x.replace(/^cd\s+/, "") !== dir || !/^cd\s/.test(x)).map((x) => x.replace(word, "$1."));
  if (!rest.length) return { build: [], start: null };
  return { build: rest.slice(0, -1), start: rest.at(-1) };
}

// A preparer runs the PR's own code (its install and build scripts), so it gets builderEnv's
// variables without any credential: no GitHub token (the pass's is the shift's), no SSH agent, no
// Claude login. It still runs as the owner: anything the owner's account can read stays reachable.
const COPY_DROPS = new Set(["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "CLAUDE_CODE_OAUTH_TOKEN", "SHIP_BUILDER_MARKERS"]);
export function copyEnv(env = process.env) {
  return Object.fromEntries(Object.entries(builderEnv(env)).filter(([k]) => !COPY_DROPS.has(k) && !k.startsWith("ANTHROPIC_")));
}

// --- try

// `/swe-factory:shift try`'s argument: <owner/repo>#<pr>.
export function parseTryTarget(arg) {
  const m = String(arg ?? "").match(/^([^#\s]+)#(\d+)$/);
  if (!m || !isRepo(m[1]) || !PR_NUMBER.test(m[2])) throw new Error(`try takes <owner/repo>#<pr>: ${JSON.stringify(arg ?? null)}`);
  return { repo: m[1], pr: Number(m[2]) };
}

// The answer to `/swe-factory:shift try <repo>#<pr>`. gathered: the PR as gatherPr returns it (null: no
// such PR); copy: its record or null; shipping: the default branch's shipping.md; managed: whether
// the shift looks after the repo. The path given is the copy's own (copyPath), never the record's:
// the record sits where the copy's build can write it, and the path goes into a `cd` in the owner's
// session, so a record naming any other folder reads as not prepared. → {ready: true, path, command (the Run a branch command to start
// in the copy, or null for none), stale, message} or {ready: false, why, message}.
export function tryAnswer({ repo, pr, gathered, copy, shipping, managed = true, alive = pidAlive, env = process.env }) {
  const no = (why, message) => ({ ready: false, why, message: `${repo}#${pr}: no prepared copy: ${message}` });
  if (!managed) return no("unmanaged", `the shift doesn't look after ${repo} (\`/swe-factory:shift add ${repo}\`)`);
  if (!gathered) return no("closed", "it isn't an open PR");
  const e = copyEligibility(repo, gathered);
  if (!e.eligible) {
    const tail = { unknown: ": try again in a moment", unflagged: ": its PR is tried from the Try it section instead", previewed: ": try that instead", "not-ready": ": a copy is prepared once it is ready" }[e.why] ?? "";
    return no(e.why, `${e.reason}${tail}.`);
  }
  const path = copyPath(repo, pr, env);
  const log = `${copyStem(repo, pr, env)}.log`;
  if (!copy || copy.path !== path) return no("not-prepared", "not prepared yet: a pass prepares it soon. Try again in a few minutes.");
  if (copy.state === "preparing") {
    if (alive(copy.pid)) return no("preparing", `it is being prepared (output in ${log}).`);
    return no("not-prepared", "its preparer stopped before finishing: the next pass prepares it again.");
  }
  // The record's error and times are written where the copy's build can write too: the message
  // names only the log, which the owner reads as the PR's own output.
  if (copy.state === "failed") return no("failed", `preparing it failed (output in ${log}). It is prepared again when the branch moves.`);
  const steps = runBranchSteps(runBranch(shipping), gathered.head);
  const stale = copy.headSha !== gathered.sha;
  const odd = steps?.notUnderstood ? ` Its Run a branch command isn't understood (${steps.notUnderstood}): start the app by hand in that folder.` : "";
  return {
    ready: true, path, command: steps?.start ?? null, stale,
    message: `${repo}#${pr}: prepared copy at ${path}${stale ? " (the branch has moved since: a pass refreshes it)" : ""}.${odd}`,
  };
}

// --- the records (~/.ship/shift/copies/<owner>-<repo>-<pr>.json, one per copy; the pass writes
// it before its preparer starts, then only the preparer does)

const copiesDir = (env) => join(shiftDirs(env).dir, "copies");
// The record's path without its extension: <stem>.json is the record, <stem>.log the output.
const copyStem = (repo, pr, env) => join(copiesDir(env), `${checkRepo(repo).replace("/", "-")}-${Number(pr)}`);

export function readCopies(env = process.env) {
  const dir = copiesDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((n) => {
    try {
      const c = JSON.parse(readFileSync(join(dir, n), "utf8"));
      return isObject(c) && isRepo(c.repo) && Number.isInteger(c.pr) ? [c] : [];
    } catch { return []; }
  }).sort((a, b) => a.repo.localeCompare(b.repo) || a.pr - b.pr);
}

export function writeCopy(copy, env = process.env) {
  privateDirs(shiftDirs(env), copiesDir(env));
  const file = `${copyStem(copy.repo, copy.pr, env)}.json`;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(copy, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, file);
}

// --- git on a side clone (a prepared copy's): from the clone, never inside a worktree

// A worktree holds the PR's code, which its build steps or checks can rewrite, .git file included:
// git that runs there, or with hooks or fsmonitor on, would run what the branch planted. So every
// call runs from the clone (or ~/.ship) with both off (COPY_GIT_CONFIG, in config.mjs).
export { COPY_GIT_CONFIG };
// The fetch alone holds credentials: no automatic gc or maintenance runs after it.
const FETCH_GIT_CONFIG = Object.freeze(["-c", "gc.auto=0", "-c", "maintenance.auto=false"]);

// git for `area`'s clone of `repo`, with copyEnv's variables (no token, as a copy's build has) and
// COPY_GIT_CONFIG, from ~/.ship unless the call names the clone. A folder under the area's
// worktrees is refused. Only syncSideClone's clone and fetch run with credentials.
export const copyGit = (repo, env = process.env, opts = {}) => sideGit(repo, "copies", env, opts);
export function sideGit(repo, area, env = process.env, { bin = "git" } = {}) {
  const dirs = sideDirs(repo, area, env);
  const run = makeGit({ env: copyEnv(env), bin, pre: COPY_GIT_CONFIG, cwd: dirs.home, clean: scrub });
  return (args, cwd = dirs.home) => {
    if (cwd === dirs.worktrees || String(cwd).startsWith(dirs.worktrees + sep)) throw new Error(`git never runs from inside a ${area === "copies" ? "copy" : "green job's worktree"}: ${cwd}`);
    return run(args, cwd);
  };
}

// The clone's local config may hold only what `git clone` writes: these keys, origin's url as
// ship cloned it, origin's default refspec and branches' tracking. Anything else (a filter, a
// credential helper, an include, an ssh or upload-pack command) is something the PR's code wrote.
const CLONE_KEYS = new Set([
  "core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates", "core.ignorecase",
  "core.precomposeunicode", "core.symlinks", "extensions.objectformat", "extensions.refstorage",
]);
const DEFAULT_REFSPEC = "+refs/heads/*:refs/remotes/origin/*";
function cloneKeyOk(key, value, remote) {
  if (CLONE_KEYS.has(key)) return true;
  if (key === "remote.origin.url") return value === remote;
  if (key === "remote.origin.fetch") return value === DEFAULT_REFSPEC;
  const m = key.match(/^branch\.(.+)\.(remote|merge)$/);
  return !!m && (m[2] === "remote" ? value === "origin" : value === `refs/heads/${m[1]}`);
}

// Why a side clone can't be fetched into with credentials, or null when it can (or there is none
// yet): its .git isn't a plain folder, its local config holds a key ship didn't write, or its hooks
// folder or info/attributes holds anything (ship clones it with no template). Read without
// credentials.
export function cloneTampered(clone, remote, git) {
  const dotGit = join(clone, ".git");
  if (!existsSync(clone)) return null;
  let st;
  try { st = lstatSync(dotGit); } catch { return "has no .git folder"; }
  if (!st.isDirectory()) return "has a .git that isn't a folder";
  let listed;
  try { listed = git(["config", "--list", "--local", "-z"], clone); } catch (e) { return `has a config git can't read (${e.message})`; }
  for (const entry of listed.split("\0").filter(Boolean)) {
    const at = entry.indexOf("\n");
    const [key, value] = at === -1 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
    if (!cloneKeyOk(key.toLowerCase(), value, remote)) return `has config ship didn't write (${key})`;
  }
  const hooks = join(dotGit, "hooks");
  if (existsSync(hooks) && readdirSync(hooks).length) return "has hooks ship didn't write";
  if (existsSync(join(dotGit, "info", "attributes"))) return "has info/attributes ship didn't write";
  return null;
}

// The environment and config of the clone and fetch that hold credentials. A copy's build runs as
// the owner and can write ~/.gitconfig (or the system config) as well as the clone's: so these two
// calls read neither (GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1), drop every credential
// helper and use ship's own, which answers github.com alone with GH_TOKEN (or GITHUB_TOKEN), and
// allow only the remote's own protocol: https, or file for an absolute local path (--remote).
// Any other remote throws. → {env, pre}.
const SHIP_HELPER = '!f() { cat >/dev/null; test "$1" = get || return 0; t="${GH_TOKEN:-$GITHUB_TOKEN}"; test -n "$t" || return 0; echo username=x-access-token; echo "password=$t"; }; f';
// The owner's gh login's token, for the credentialed clone and fetch alone, when the environment
// holds none: the shift runs in the owner's own session, whose gh keeps its token in its own store,
// not in GH_TOKEN. → {GH_TOKEN} or {}.
function ownerToken(env) {
  if (env.GH_TOKEN || env.GITHUB_TOKEN) return {};
  const r = spawnSync(env.SHIP_GH || "gh", ["auth", "token"], { encoding: "utf8", env, timeout: 30_000 });
  const token = r.status === 0 ? r.stdout.trim() : "";
  return token ? { GH_TOKEN: token } : {};
}
export function credentialedGit(remote, env = process.env) {
  const proto = /^https:\/\/[^\s]+$/.test(remote ?? "") ? "https" : isAbsolute(String(remote ?? "")) && !/^-/.test(remote) ? "file" : null;
  if (!proto) throw new Error(`the copies' clone source must be an https URL or an absolute local path: ${JSON.stringify(remote ?? null)}`);
  return {
    env: { ...builderEnv(env), ...ownerToken(env), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    pre: ["-c", "credential.helper=", "-c", `credential.https://github.com.helper=${SHIP_HELPER}`, "-c", "protocol.allow=never", "-c", `protocol.${proto}.allow=always`],
  };
}

// `area`'s clone, fetched: checked first (cloneTampered) and, when anything was planted in it,
// deleted and cloned again, with no checkout and no hooks; then `refspecs` alone are fetched, no
// FETCH_HEAD written. The clone and the fetch are the only git calls with credentials (a private
// repo needs them). → "cloned" or "fetched".
export const syncClone = (repo, opts) => syncSideClone(repo, "copies", opts);
export function syncSideClone(repo, area, { env = process.env, remote, refspecs, bin = "git", log = () => {} }) {
  const dirs = sideDirs(repo, area, env);
  const why = cloneTampered(dirs.clone, remote, sideGit(repo, area, env, { bin }));
  if (why) {
    log(`the ${area === "copies" ? "copies'" : "green jobs'"} clone ${why}: cloning it again`);
    rmSync(dirs.clone, { recursive: true, force: true });
  }
  const cred = credentialedGit(remote, env);
  const withCredentials = makeGit({ env: cred.env, bin, pre: [...COPY_GIT_CONFIG, ...FETCH_GIT_CONFIG, ...cred.pre], cwd: dirs.home, clean: scrub });
  let how = "fetched";
  if (!existsSync(join(dirs.clone, ".git"))) {
    rmSync(dirs.clone, { recursive: true, force: true });
    for (const d of [dirs.home, dirs.root, dirname(dirs.clone)]) {
      mkdirSync(d, { recursive: true, mode: PRIVATE_DIR });
      chmodSync(d, PRIVATE_DIR);
    }
    withCredentials(["clone", "--quiet", "--no-checkout", "--template=", "--", remote, dirs.clone]);
    how = "cloned";
  }
  chmodSync(dirs.clone, PRIVATE_DIR);
  withCredentials(["fetch", "--quiet", "--no-write-fetch-head", "origin", ...refspecs], dirs.clone);
  return how;
}

// Two preparers of one repo can fetch into its clone at once: a lock error is tried once more
// after a pause; any other error, or a second lock error, throws.
const LOCK_ERROR = /\.lock\b|cannot lock ref|unable to lock/i;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function retryOnLock(fn, { sleep = pause, ms = 3000 } = {}) {
  try {
    return fn();
  } catch (e) {
    if (!LOCK_ERROR.test(e.message)) throw e;
    sleep(ms);
    return fn();
  }
}

// The clone's admin folder for its worktree at `path` (<clone>/.git/worktrees/<name>, whose
// gitdir names <path>/.git), read from the clone's side; null when the clone doesn't list one.
function worktreeAdmin(clone, path) {
  const dir = join(clone, ".git", "worktrees");
  if (!existsSync(dir) || !existsSync(join(path, ".git"))) return null;
  const want = new Set([join(path, ".git")]);
  try { want.add(join(realpathSync(path), ".git")); } catch { /* the plain path only */ }
  for (const name of readdirSync(dir)) {
    try {
      if (want.has(readFileSync(join(dir, name, "gitdir"), "utf8").trim())) return join(dir, name);
    } catch { /* not a worktree's admin folder */ }
  }
  return null;
}

const copyRef = (pr) => `refs/ship/try-pr-${Number(pr)}`;

// The copy's folder goes first, whatever git can do; then the clone forgets the worktree (prune)
// and drops `refs`.
function dropFolder(git, clone, path, refs = []) {
  rmSync(path, { recursive: true, force: true });
  if (!existsSync(join(clone, ".git"))) return;
  try { git(["worktree", "prune"], clone); } catch { /* nothing to prune */ }
  for (const ref of refs) {
    try { git(["update-ref", "-d", ref], clone); } catch { /* never fetched */ }
  }
}

// Removes a copy: its folder, the clone's worktree entry and refs for it, then its record.
export function removeCopy({ repo, pr }, env = process.env) {
  dropFolder(copyGit(repo, env), copyDirs(repo, env).clone, copyPath(repo, pr, env), [copyRef(pr), `${copyRef(pr)}-base`]);
  try { unlinkSync(`${copyStem(repo, pr, env)}.json`); } catch { /* gone */ }
}

// Starts a detached preparer for the copy, recorded `preparing`; the preparer records its own pid.
function startPreparer(item, env, remote) {
  const log = `${copyStem(item.repo, item.pr, env)}.log`;
  writeCopy({ ...item, state: "preparing", pid: null, started_at: new Date().toISOString(), ended_at: null, error: null, log }, env);
  const args = [fileURLToPath(import.meta.url), "prepare-copy", "--repo", item.repo, "--pr", String(item.pr), ...(remote ? ["--remote", remote] : [])];
  const child = spawn(process.execPath, args, {
    detached: true, stdio: "ignore", cwd: shiftDirs(env).dir,
    env: { ...builderEnv(env), ...(env.SHIP_HOME ? { SHIP_HOME: env.SHIP_HOME } : {}) },
  });
  child.unref();
}

// The pass's copies step: the PRs gathered, the plan, then its removes and preparers.
export function applyCopies(input, { env = process.env, planOnly = false, gh = runGh, remote } = {}) {
  const config = readConfig(env);
  const repos = (input?.repos ?? []).filter((r) => isRepo(r?.repo)).map((r) => ({ repo: r.repo, shipping: r.shipping ?? null, prs: gatherPrs(r.repo, { gh }) }));
  const plan = copyPlan({ repos }, { managed: config.repos, copies: readCopies(env), env });
  if (planOnly) return plan;
  for (const c of plan.remove) removeCopy(c, env);
  for (const c of [...plan.refresh, ...plan.prepare]) startPreparer(c, env, remote);
  return plan;
}

// --- the preparer

// How long one Setup or build command of a preparer may run.
export const COPY_STEP_TIMEOUT_MS = 60 * 60_000;

// At low priority: the PR's branch and the default branch into the clone, the branch into the
// copy's worktree, then Setup and the build steps, each in the copy with copyEnv. Records the
// copy ready or failed.
export function prepareCopy(repo, pr, { env = process.env, remote } = {}) {
  try { setPriority(10); } catch { /* keeps the default priority */ }
  const copy = { ...JSON.parse(readFileSync(`${copyStem(repo, pr, env)}.json`, "utf8")), pid: process.pid };
  writeCopy(copy, env);
  const finish = (patch) => writeCopy({ ...copy, ended_at: new Date().toISOString(), ...patch }, env);
  const fd = openSync(`${copyStem(repo, pr, env)}.log`, "a", PRIVATE_FILE);
  const say = (line) => writeFileSync(fd, `${new Date().toISOString()} ${line}\n`);
  try {
    if (!SAFE_BRANCH.test(copy.branch)) throw new Error(`not a shell-safe branch name: ${copy.branch}`);
    const path = copyPath(repo, pr, env);
    const { clone } = copyDirs(repo, env);
    const git = copyGit(repo, env);
    const ref = copyRef(pr);
    // Refs of this copy's own, so two preparers' fetches share none, and no FETCH_HEAD.
    retryOnLock(() => syncClone(repo, {
      env, remote: remote || `https://github.com/${repo}.git`, refspecs: [`+refs/heads/${copy.branch}:${ref}`, `+HEAD:${ref}-base`], log: say,
    }));
    const sha = git(["rev-parse", "--verify", `${ref}^{commit}`], clone).trim();
    const admin = worktreeAdmin(clone, path);
    let reused = false;
    if (admin) {
      const tree = ["--git-dir", admin, "--work-tree", path];
      try {
        git([...tree, "rev-parse", "--verify", "HEAD"], clone);
        git([...tree, "checkout", "--quiet", "--detach", "--force", sha], clone);
        reused = true;
      } catch (e) { say(`the copy's worktree didn't take the branch (${e.message}): making it again`); }
    }
    if (!reused) {
      dropFolder(git, clone, path);
      mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR });
      git(["worktree", "add", "--quiet", "--detach", path, sha], clone);
    }
    say(`${repo}#${pr}: ${copy.branch} at ${sha} in ${path}`);
    // The rules come from the default branch, never the PR's copy (untrusted-input.md rule 5).
    const shipping = git(["show", `${ref}-base:docs/agents/shipping.md`], clone);
    const run = runBranchSteps(runBranch(shipping), copy.branch);
    if (run?.notUnderstood) throw new Error(`the Run a branch command isn't understood: ${run.notUnderstood}`);
    for (const step of [...parseBuildEnvironment(shipping).setup, ...(run?.build ?? [])]) {
      say(`$ ${step}`);
      const r = spawnSync("/bin/sh", ["-c", step], { cwd: path, env: copyEnv(env), stdio: ["ignore", fd, fd], timeout: COPY_STEP_TIMEOUT_MS });
      if (r.status !== 0) throw new Error(`\`${step}\` ${r.error?.code === "ETIMEDOUT" ? "ran over an hour" : `exited ${r.status ?? r.signal}`}`);
    }
    finish({ state: "ready", headSha: sha, error: null });
    say("ready");
  } catch (e) {
    say(`failed: ${e.message}`);
    finish({ state: "failed", error: scrub(e.message) });
  } finally {
    closeSync(fd);
  }
}

// --- the command line (shift.mjs hands copies, prepare-copy and try over)

const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");
function flag(rest, name) {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "copies": {
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      return print(applyCopies(input, { planOnly: rest.includes("--plan-only"), remote: flag(rest, "--remote") }));
    }
    case "prepare-copy": {
      const pr = flag(rest, "--pr");
      if (!PR_NUMBER.test(pr ?? "")) throw new Error("prepare-copy takes --repo <owner/repo> --pr <n>");
      return prepareCopy(checkRepo(flag(rest, "--repo")), Number(pr), { remote: flag(rest, "--remote") });
    }
    case "try": {
      const { repo, pr } = parseTryTarget(rest[0]);
      const managed = isManaged(readConfig(), repo);
      const gathered = managed ? gatherPr(repo, pr) : null;
      const shipping = gathered ? gatherShipping(repo) : "";
      const copy = readCopies().find((c) => sameRepo(c.repo, repo) && c.pr === pr) ?? null;
      return print(tryAnswer({ repo, pr, gathered, copy, shipping, managed }));
    }
    default:
      throw new Error("usage: copies.mjs copies [--plan-only] [--remote <url>]|prepare-copy --repo <owner/repo> --pr <n> [--remote <url>]|try <owner/repo>#<pr>");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`shift: ${e.message}\n`);
    process.exit(1);
  }
}
