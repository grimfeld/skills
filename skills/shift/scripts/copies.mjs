#!/usr/bin/env node
// Prepared copies of flagged PRs (spec #318), and `/ship:shift try`: a testable copy on the Mac of
// each ready PR whose spec says Manual testing: needed and that has no preview. shift.mjs
// dispatches these command lines here.
//
//   copies [--plan-only] < pass.json
//     Prepared copies of ready PRs (spec #318), by copyPlan below, after the pass's dispatch.
//     pass.json is queue's, each repo also with `prs`: its open PRs, {number, state, draft,
//     head (branch), sha, headRepo (owner/repo), body, specBody (the body of the spec its
//     spec/<n>- branch names, or null)}. A PR gets a copy when it is open, not a draft, from the
//     repo itself, its branch shell-safe, its spec flagged Manual testing: needed (read from the
//     spec, never the PR body) and its Try it section shows no preview. Reads the config, the
//     Mac runner's records and the copies. Prints {prepare, refresh, remove, keep, waiting}, then
//     removes what `remove` names and starts a detached, low-priority preparer (prepare-copy) for
//     each prepare and refresh. --plan-only prints the plan and changes nothing.
//
//   prepare-copy --repo <owner/repo> --pr <n>
//     The preparer `copies` starts: fetches the PR's branch into ship's clone, makes or moves the
//     copy's worktree (~/.ship/worktrees/<owner>-<repo>/try-pr-<n>) to it, then runs the default
//     branch's Build environment Setup commands and the Run a branch command's build steps in it,
//     without the shift's token. Records the copy `ready`, or `failed` with why; its output goes to
//     ~/.ship/shift/copies/<owner>-<repo>-<n>.log.
//
//   try <owner/repo>#<pr> < {"pr": <the PR as `copies` takes it, or null>, "shipping": "<text>"}
//     The answer for /ship:shift try, by tryAnswer below: {ready: true, path, command, stale,
//     message} (the copy's folder and the Run a branch command to start there), or {ready: false,
//     why: unmanaged|closed|not-ready|fork|branch|no-spec|unflagged|previewed|not-prepared|
//     preparing|failed, message}.
//
//
// Errors print `shift: <message>` on stderr and exit 1.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { parseBuildEnvironment, section } from "../../day-shift/scripts/day-shift.mjs";
import { builderEnv, pidAlive, readRecords, SAFE_BRANCH, shipDirs } from "../../day-shift/scripts/mac-runner.mjs";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { manualTesting } from "../../build-spec/scripts/spec-flags.mjs";
import { checkRepo, isManaged, isRepo, readConfig, sameRepo, shiftDirs, shiftPaused } from "./shift.mjs";

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const PR_NUMBER = /^[1-9]\d{0,8}$/;

// The spec a build PR is for: the <n> of its spec/<n>-<slug> head branch, or null.
export function specFromBranch(ref) {
  const m = String(ref ?? "").match(/^spec\/(\d+)-/);
  return m ? Number(m[1]) : null;
}

// The preview build-spec found for the PR: an https URL, not on localhost, on the Preview line of
// the PR body's Try it section (build:try-it markers); else null. The PR body only ever withholds a
// copy this way: the Manual testing flag that grants one is read from the spec.
export function previewUrl(prBody) {
  const m = String(prBody ?? "").match(/<!-- build:try-it:start -->([\s\S]*?)<!-- build:try-it:end -->/);
  if (!m) return null;
  const line = m[1].split(/\r?\n/).find((l) => /^[ \t]*[-*]?[ \t]*(?:\*\*)?preview:/i.test(l));
  const url = line?.match(/https:\/\/[^\s)>`]+/)?.[0];
  if (!url) return null;
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" ? null : url;
  } catch { return null; }
}

// Whether a PR gets a prepared copy. pr: {number, state, draft, head, sha, headRepo, body,
// specBody}. → {eligible: true, spec} or {eligible: false, why, reason}.
export function copyEligibility(repo, pr) {
  const no = (why, reason) => ({ eligible: false, why, reason });
  if (!pr || pr.state !== "open") return no("closed", "the PR is merged or closed");
  if (pr.draft) return no("not-ready", "the PR is still a draft: it isn't ready yet");
  if (!isRepo(pr.headRepo) || !sameRepo(pr.headRepo, repo)) return no("fork", "the PR's branch isn't in the repo itself (a fork)");
  if (typeof pr.head !== "string" || !SAFE_BRANCH.test(pr.head)) return no("branch", "the PR's branch name isn't shell-safe");
  const spec = specFromBranch(pr.head);
  if (spec === null) return no("no-spec", "the PR isn't a spec's build (its branch isn't spec/<n>-…)");
  if (!manualTesting(pr.specBody).needed) return no("unflagged", `spec #${spec} doesn't say Manual testing: needed`);
  const preview = previewUrl(pr.body);
  if (preview) return no("previewed", `it has a preview: ${preview}`);
  return { eligible: true, spec };
}

// Where a PR's copy lives: a worktree of ship's clone, beside the Mac runner's build worktrees.
export const copyPath = (repo, pr, env = process.env) => join(shipDirs(repo, env).worktrees, `try-pr-${Number(pr)}`);

// The Mac runner's records that hold a Mac slot: held (this pass's dispatch, about to launch),
// queued and running.
const SLOT_STATES = new Set(["held", "queued", "running"]);

// One pass's copy plan, after its dispatch. input: pass.json ({repos: [{repo, shipping, prs}]});
// managed: the config's repos; copies: the copy records ({repo, pr, branch, headSha, path, state:
// preparing|ready|failed, pid}); records: the Mac runner's records by repo; alive(pid): whether a
// preparer still runs. Builds come first: a prepare or refresh takes a Mac slot (its repo's Mac
// builds at once) only when no build record and no live preparer holds it; the rest wait.
// → {prepare, refresh: [{repo, pr, branch, headSha, path}], remove: [{repo, pr, path, why}],
//    keep: [<copy>], waiting: [{repo, pr, why: "mac-full"}]}
export function copyPlan(input, { managed = [], copies = [], records = {}, alive = pidAlive, env = process.env } = {}) {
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
    const environment = parseBuildEnvironment(r.shipping ?? "");
    const mine = copies.filter((c) => isRepo(c?.repo) && sameRepo(c.repo, r.repo) && Number.isInteger(c.pr));
    const own = Object.entries(records ?? {}).find(([k]) => sameRepo(k, r.repo))?.[1] ?? [];
    let free = environment.macBuildsAtOnce - own.filter((x) => SLOT_STATES.has(x?.state)).length - mine.filter(live).length;
    const prs = new Map((r.prs ?? []).map((pr) => [Number(pr.number), pr]));
    const due = { refresh: [], prepare: [] };
    for (const c of mine) {
      const pr = prs.get(c.pr);
      const e = copyEligibility(r.repo, pr);
      if (live(c)) out.keep.push(c);
      else if (!e.eligible) out.remove.push({ repo: r.repo, pr: c.pr, path: copyPath(r.repo, c.pr, env), why: e.why });
      else if (c.headSha !== pr.sha || c.state === "preparing") due.refresh.push(pr);
      else out.keep.push(c);
    }
    const paused = shiftPaused(r.shipping);
    for (const pr of [...prs.values()].sort((a, b) => a.number - b.number)) {
      if (!mine.some((c) => c.pr === Number(pr.number)) && copyEligibility(r.repo, pr).eligible && !paused) due.prepare.push(pr);
    }
    for (const kind of ["refresh", "prepare"]) {
      for (const pr of due[kind]) {
        const n = Number(pr.number);
        if (free <= 0) { out.waiting.push({ repo: r.repo, pr: n, why: "mac-full" }); continue; }
        free--;
        out[kind].push({ repo: r.repo, pr: n, branch: pr.head, headSha: pr.sha, path: copyPath(r.repo, n, env) });
      }
    }
  }
  return out;
}

// shipping.md's "Run a branch" command (its Try it section), or null for none.
export function runBranch(shippingMd) {
  const body = section(String(shippingMd ?? ""), "Try it") ?? "";
  const line = body.split("\n").find((l) => /^\s*(?:[-*]\s*)?(?:\*\*)?Run a branch:/i.test(l));
  return line?.match(/`([^`]+)`/)?.[1].trim() || null;
}

// The Run a branch command, run in a prepared copy instead of a worktree of its own: <branch>
// filled in, the steps up to the `git worktree add <dir>` that makes its worktree dropped (the
// copy is that worktree), `cd <dir>` steps dropped and <dir> read as the copy (`.`). The last step
// left starts the app; the ones before it are the project's build, which preparing runs.
// A command with no worktree step runs whole. → {build: [...], start} or null for none.
export function runBranchSteps(command, branch) {
  if (!command) return null;
  if (typeof branch !== "string" || !SAFE_BRANCH.test(branch)) throw new Error(`not a shell-safe branch name: ${JSON.stringify(branch)}`);
  const filled = command.replaceAll("<branch>", branch);
  const steps = filled.split(/\s*&&\s*/).map((x) => x.trim()).filter(Boolean);
  const at = steps.findIndex((x) => /^git\s+worktree\s+add\s/.test(x));
  if (at === -1) return { build: [], start: filled };
  const dir = steps[at].replace(/^git\s+worktree\s+add\s+/, "").split(/\s+/).find((w) => !w.startsWith("-"));
  const rest = steps.slice(at + 1).filter((x) => x !== `cd ${dir}`).map((x) => x.split(dir).join("."));
  if (!rest.length) return { build: [], start: null };
  return { build: rest.slice(0, -1), start: rest.at(-1) };
}

// A preparer runs the PR's own code (its install and build scripts), so it gets builderEnv's
// variables without any credential: no GitHub token (the pass's is the shift's), no SSH agent, no
// Claude login.
const COPY_DROPS = new Set(["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "CLAUDE_CODE_OAUTH_TOKEN", "SHIP_BUILDER_MARKERS"]);
export function copyEnv(env = process.env) {
  return Object.fromEntries(Object.entries(builderEnv(env)).filter(([k]) => !COPY_DROPS.has(k) && !k.startsWith("ANTHROPIC_")));
}

// `/ship:shift try`'s argument: <owner/repo>#<pr>.
export function parseTryTarget(arg) {
  const m = String(arg ?? "").match(/^([^#\s]+)#(\d+)$/);
  if (!m || !isRepo(m[1]) || !PR_NUMBER.test(m[2])) throw new Error(`try takes <owner/repo>#<pr>: ${JSON.stringify(arg ?? null)}`);
  return { repo: m[1], pr: Number(m[2]) };
}

// The answer to `/ship:shift try <repo>#<pr>`. gathered: the PR as copyPlan takes it (null: no such
// open PR); copy: its record or null; shipping: the default branch's shipping.md; managed: whether
// the shift looks after the repo. → {ready: true, path, command (the Run a branch command to start
// in the copy, or null for none), stale, message} or {ready: false, why, message}.
export function tryAnswer({ repo, pr, gathered, copy, shipping, managed = true, alive = pidAlive }) {
  const no = (why, message) => ({ ready: false, why, message: `${repo}#${pr}: no prepared copy: ${message}` });
  if (!managed) return no("unmanaged", `the shift doesn't look after ${repo} (\`/ship:shift add ${repo}\`)`);
  if (!gathered) return no("closed", "it isn't an open PR");
  const e = copyEligibility(repo, gathered);
  if (!e.eligible) {
    const tail = { unflagged: ": its PR is tried from the Try it section instead", previewed: ": try that instead", "not-ready": ": a copy is prepared once it is ready", closed: "" }[e.why] ?? "";
    return no(e.why, `${e.reason}${tail}.`);
  }
  if (!copy) return no("not-prepared", "not prepared yet: a pass prepares it in a free Mac slot, after the builds. Try again in a few minutes.");
  if (copy.state === "preparing") {
    if (alive(copy.pid)) return no("preparing", `it is being prepared (since ${copy.started_at ?? "a moment ago"}; output in ${copy.log ?? "its log"}).`);
    return no("not-prepared", "its preparer stopped before finishing: the next pass prepares it again.");
  }
  if (copy.state === "failed") return no("failed", `preparing it failed: ${copy.error ?? "unknown error"} (output in ${copy.log ?? "its log"}). It is prepared again when the branch moves.`);
  const steps = runBranchSteps(runBranch(shipping), gathered.head);
  const stale = copy.headSha !== gathered.sha;
  return {
    ready: true, path: copy.path, command: steps?.start ?? null, stale,
    message: `${repo}#${pr}: prepared copy at ${copy.path}${stale ? " (the branch has moved since: a pass refreshes it)" : ""}.`,
  };
}

// --- prepared copies: the records (~/.ship/shift/copies/<owner>-<repo>-<pr>.json, one per copy,
// so a preparer and a pass never write the same file) and the side effects

const copiesDir = (env) => join(shiftDirs(env).dir, "copies");
const copyFile = (repo, pr, env) => join(copiesDir(env), `${checkRepo(repo).replace("/", "-")}-${Number(pr)}`);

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
  const dirs = shiftDirs(env);
  for (const d of [dirs.home, dirs.dir, copiesDir(env)]) {
    mkdirSync(d, { recursive: true, mode: PRIVATE_DIR });
    chmodSync(d, PRIVATE_DIR);
  }
  const file = `${copyFile(copy.repo, copy.pr, env)}.json`;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(copy, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, file);
  return dirs;
}

// git itself gets the Mac runner's variables (a private repo's fetch needs the credentials); only
// the PR's own code, Setup and the build steps, runs with copyEnv.
const git = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: builderEnv(process.env) });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${scrub((r.stderr || r.error?.message || "").trim().split("\n").at(-1) ?? "")}`);
  return r.stdout;
};

// Removes a copy: its worktree from ship's clone (or the folder, the clone gone), then its record.
function removeCopy({ repo, pr }, env) {
  const path = copyPath(repo, pr, env);
  const { clone } = shipDirs(repo, env);
  if (existsSync(join(clone, ".git"))) {
    try { git(["worktree", "remove", "--force", path], clone); } catch { /* not a worktree any more */ }
    try { git(["worktree", "prune"], clone); } catch { /* nothing to prune */ }
  }
  try { unlinkSync(`${copyFile(repo, pr, env)}.json`); } catch { /* gone */ }
}

// Starts a detached preparer for the copy, recorded `preparing` with its pid.
function startPreparer(item, env) {
  const log = `${copyFile(item.repo, item.pr, env)}.log`;
  writeCopy({ ...item, state: "preparing", pid: null, started_at: new Date().toISOString(), ended_at: null, error: null, log }, env);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "prepare-copy", "--repo", item.repo, "--pr", String(item.pr)],
    { detached: true, stdio: "ignore", env: { ...builderEnv(env), ...(env.SHIP_HOME ? { SHIP_HOME: env.SHIP_HOME } : {}) } });
  child.unref();
  writeCopy({ ...item, state: "preparing", pid: child.pid ?? null, started_at: new Date().toISOString(), ended_at: null, error: null, log }, env);
}

// The pass's copies step: the plan, then its removes and preparers.
export function applyCopies(input, { env = process.env, planOnly = false } = {}) {
  const config = readConfig(env);
  const records = Object.fromEntries((input?.repos ?? []).filter((r) => isRepo(r?.repo)).map((r) => [r.repo, readRecords(r.repo, env)]));
  const plan = copyPlan(input, { managed: config.repos, copies: readCopies(env), records, env });
  if (planOnly) return plan;
  for (const c of plan.remove) removeCopy(c, env);
  for (const c of [...plan.refresh, ...plan.prepare]) startPreparer(c, env);
  return plan;
}

// How long one Setup or build command of a preparer may run.
export const COPY_STEP_TIMEOUT_MS = 60 * 60_000;

// The preparer: at low priority, the PR's branch into the copy's worktree, then Setup and the
// build steps, each in the copy with copyEnv. Records the copy ready or failed.
export function prepareCopy(repo, pr, env = process.env) {
  try { setPriority(10); } catch { /* keeps the default priority */ }
  const file = `${copyFile(repo, pr, env)}.json`;
  const copy = JSON.parse(readFileSync(file, "utf8"));
  const finish = (patch) => writeCopy({ ...copy, pid: process.pid, ended_at: new Date().toISOString(), ...patch }, env);
  const fd = openSync(copy.log, "a", PRIVATE_FILE);
  const say = (line) => writeFileSync(fd, `${new Date().toISOString()} ${line}\n`);
  try {
    if (!SAFE_BRANCH.test(copy.branch)) throw new Error(`not a shell-safe branch name: ${copy.branch}`);
    const path = copyPath(repo, pr, env);
    const { clone } = shipDirs(repo, env);
    if (!existsSync(join(clone, ".git"))) {
      mkdirSync(dirname(clone), { recursive: true, mode: PRIVATE_DIR });
      git(["clone", "--quiet", "--", env.SHIP_COPY_REMOTE || `https://github.com/${repo}.git`, clone]);
    }
    git(["fetch", "--quiet", "--prune", "origin"], clone);
    git(["fetch", "--quiet", "origin", `refs/heads/${copy.branch}`], clone);
    const sha = git(["rev-parse", "FETCH_HEAD"], clone).trim();
    if (existsSync(join(path, ".git"))) git(["checkout", "--quiet", "--detach", "--force", sha], path);
    else {
      mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR });
      git(["worktree", "prune"], clone);
      git(["worktree", "add", "--quiet", "--detach", path, sha], clone);
    }
    say(`${repo}#${pr}: ${copy.branch} at ${sha} in ${path}`);
    // The rules come from the default branch, never the PR's copy (untrusted-input.md rule 5).
    const shipping = git(["show", "origin/HEAD:docs/agents/shipping.md"], clone);
    const steps = [...parseBuildEnvironment(shipping).setup, ...(runBranchSteps(runBranch(shipping), copy.branch)?.build ?? [])];
    for (const step of steps) {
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

// --- the command line (shift.mjs hands these over)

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
      return print(applyCopies(input, { planOnly: rest.includes("--plan-only") }));
    }
    case "prepare-copy": {
      const pr = flag(rest, "--pr");
      if (!PR_NUMBER.test(pr ?? "")) throw new Error("prepare-copy takes --repo <owner/repo> --pr <n>");
      return prepareCopy(checkRepo(flag(rest, "--repo")), Number(pr));
    }
    case "try": {
      const { repo, pr } = parseTryTarget(rest[0]);
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      const copy = readCopies().find((c) => sameRepo(c.repo, repo) && c.pr === pr) ?? null;
      return print(tryAnswer({ repo, pr, gathered: input.pr ?? null, copy, shipping: input.shipping ?? "", managed: isManaged(readConfig(), repo) }));
    }
    default:
      throw new Error("usage: copies.mjs copies [--plan-only]|prepare-copy --repo <owner/repo> --pr <n>|try <owner/repo>#<pr>");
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
