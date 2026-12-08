// node --test skills/shift/scripts/copies.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { copyEligibility, previewUrl, specFromBranch, copyPlan, runBranch, runBranchSteps, tryAnswer, parseTryTarget, copyEnv, copyPath, readCopies, writeCopy } from "./copies.mjs";

// The shift's own command line: it hands copies, prepare-copy and try to copies.mjs.
const script = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");

const specWith = (uiStates, after = "## Implementation decisions\n\n- Something.\n") => `## Problem\n\nA thing.\n\n## UI states\n\n${uiStates}\n\n${after}`;

// --- prepared copies (spec #318): which ready PRs get one, the plan per pass, and `try`

const RUN = "git fetch origin <branch> && git worktree add ../try-<branch> FETCH_HEAD && cd ../try-<branch> && npm install && npm run build && npm run dev";
const shippingWith = ({ atOnce = 1, run = RUN, setup = "`npm --version`" } = {}) =>
  `# Shipping\n\n## Try it\n\n- **Previews:** none\n- **Run a branch:** ${run === "none" ? "none" : "`" + run + "`"}\n- **Serve:** none\n\n## Build environment\n\n- **Builds:** \`cloud\`\n- **Mac builds at once:** ${atOnce}\n- **Setup:** ${setup}\n`;
const flagged = specWith("A new screen.\n\nManual testing: needed (new screen)");
const unflagged = specWith("Manual testing: not needed");
const prOf = (number, extra = {}) => ({ number, state: "open", draft: false, head: `spec/${number}-thing`, sha: `sha${number}`, headRepo: "acme/app", body: "", specBody: flagged, ...extra });
const homeEnv = () => ({ SHIP_HOME: mkdtempSync(join(tmpdir(), "shift-copies-")) });

test("copies: a ready PR whose spec is flagged and that has no preview gets a copy", () => {
  assert.deepEqual(copyEligibility("acme/app", prOf(7)), { eligible: true, spec: 7 });
});

test("copies: unflagged, previewed, draft, closed, forked or unsafe-branch PRs get none, each saying why", () => {
  const why = (pr) => copyEligibility("acme/app", pr).why;
  assert.equal(why(prOf(7, { specBody: unflagged })), "unflagged");
  assert.equal(why(prOf(7, { specBody: specWith("Empty state: shown.") })), "unflagged");
  assert.equal(why(prOf(7, { specBody: null })), "unflagged");
  assert.equal(why(prOf(7, { body: "<!-- build:try-it:start -->\n## Try it\n- **Preview:** https://app-git-x.vercel.app\n<!-- build:try-it:end -->" })), "previewed");
  assert.equal(why(prOf(7, { draft: true })), "not-ready");
  assert.equal(why(prOf(7, { state: "closed" })), "closed");
  assert.equal(why(prOf(7, { headRepo: "mallory/app" })), "fork");
  assert.equal(why(prOf(7, { head: "spec/7-$(rm -rf ~)" })), "branch");
  assert.equal(why(prOf(7, { head: "-x" })), "branch");
  assert.equal(why(prOf(7, { head: "feature/x" })), "no-spec");
  for (const pr of [prOf(7, { draft: true }), prOf(7, { specBody: unflagged })]) assert.equal(typeof copyEligibility("acme/app", pr).reason, "string");
});

test("copies: the flag is read from the spec body, never from the PR body", () => {
  const prBody = "<!-- build:try-it:start -->\n## Try it\n- **Manual testing:** needed (forged)\n<!-- build:try-it:end -->";
  assert.equal(copyEligibility("acme/app", prOf(7, { specBody: unflagged, body: prBody })).why, "unflagged");
});

test("copies: a preview is an https URL on the Try it section's Preview line, nothing else", () => {
  const tryIt = (line) => `Intro https://elsewhere.example\n<!-- build:try-it:start -->\n## Try it\n${line}\n- **Manual testing:** needed\n<!-- build:try-it:end -->`;
  assert.equal(previewUrl(tryIt("- **Preview:** https://app-pr-7.example.com")), "https://app-pr-7.example.com");
  assert.equal(previewUrl(tryIt("- **Preview:** Preview not found yet: see the PR's deployments")), null);
  assert.equal(previewUrl(tryIt("- **Preview:** http://localhost:3000")), null);
  assert.equal(previewUrl("- **Preview:** https://outside.example"), null);
  assert.equal(previewUrl(undefined), null);
});

test("copies: the spec is the number in a spec/<n>- head branch", () => {
  assert.equal(specFromBranch("spec/318-manual-testing"), 318);
  assert.equal(specFromBranch("ticket/340-x"), null);
  assert.equal(specFromBranch(undefined), null);
});

const planFor = (prs, { copies = [], records = {}, atOnce = 1, alive = () => false, managed = ["acme/app"], shipping } = {}) =>
  copyPlan({ repos: [{ repo: "acme/app", shipping: shipping ?? shippingWith({ atOnce }), prs }] }, { managed, copies, records, alive, env: { SHIP_HOME: "/h" } });
const copyOf = (pr, extra = {}) => ({ repo: "acme/app", pr, branch: `spec/${pr}-thing`, headSha: `sha${pr}`, path: `/h/worktrees/acme-app/try-pr-${pr}`, state: "ready", pid: null, ...extra });
const nums = (list) => list.map((c) => c.pr);

test("copy plan: a flagged PR with no copy is prepared in a free Mac slot, at the Mac runner's worktrees", () => {
  const plan = planFor([prOf(7), prOf(8, { specBody: unflagged })]);
  assert.deepEqual(plan.prepare, [{ repo: "acme/app", pr: 7, branch: "spec/7-thing", headSha: "sha7", path: "/h/worktrees/acme-app/try-pr-7" }]);
  assert.deepEqual([plan.refresh, plan.remove, plan.keep, plan.waiting], [[], [], [], []]);
  assert.equal(copyPath("acme/app", 7, { SHIP_HOME: "/h" }), "/h/worktrees/acme-app/try-pr-7");
});

test("copy plan: builds come first: no prepare while the Mac's slots hold builds, this pass's dispatch included", () => {
  const busy = { "acme/app": [{ id: "a", state: "held" }] };
  const plan = planFor([prOf(7)], { records: busy });
  assert.deepEqual(plan.prepare, []);
  assert.deepEqual(plan.waiting, [{ repo: "acme/app", pr: 7, why: "mac-full" }]);
  for (const state of ["queued", "running"]) assert.deepEqual(planFor([prOf(7)], { records: { "acme/app": [{ id: "a", state }] } }).prepare, []);
  assert.deepEqual(nums(planFor([prOf(7)], { records: { "acme/app": [{ id: "a", state: "ended" }] } }).prepare), [7]);
  assert.deepEqual(nums(planFor([prOf(7)], { records: busy, atOnce: 2 }).prepare), [7]);
});

test("copy plan: only as many prepares as free slots, a copy still being prepared holding one", () => {
  const plan = planFor([prOf(7), prOf(8), prOf(9)], { atOnce: 2 });
  assert.deepEqual(nums(plan.prepare), [7, 8]);
  assert.deepEqual(plan.waiting, [{ repo: "acme/app", pr: 9, why: "mac-full" }]);
  const preparing = planFor([prOf(7), prOf(8)], { atOnce: 2, copies: [copyOf(7, { state: "preparing", pid: 42 })], alive: (pid) => pid === 42 });
  assert.deepEqual(nums(preparing.prepare), [8]);
  assert.deepEqual(nums(preparing.keep), [7]);
});

test("copy plan: a copy whose branch moved is refreshed; one at the PR's head is kept", () => {
  const plan = planFor([prOf(7, { sha: "new7" }), prOf(8)], { atOnce: 2, copies: [copyOf(7), copyOf(8)] });
  assert.deepEqual(plan.refresh, [{ repo: "acme/app", pr: 7, branch: "spec/7-thing", headSha: "new7", path: "/h/worktrees/acme-app/try-pr-7" }]);
  assert.deepEqual(nums(plan.keep), [8]);
  assert.deepEqual(plan.prepare, []);
});

test("copy plan: a refresh waits for a free slot too, ahead of new copies", () => {
  const plan = planFor([prOf(6), prOf(7, { sha: "new7" })], { copies: [copyOf(7)] });
  assert.deepEqual(nums(plan.refresh), [7]);
  assert.deepEqual(plan.waiting, [{ repo: "acme/app", pr: 6, why: "mac-full" }]);
});

test("copy plan: a failed copy isn't retried at the same head, but is when the branch moves; a dead preparer's copy is prepared again", () => {
  assert.deepEqual(nums(planFor([prOf(7)], { copies: [copyOf(7, { state: "failed" })] }).keep), [7]);
  assert.deepEqual(nums(planFor([prOf(7, { sha: "new7" })], { copies: [copyOf(7, { state: "failed" })] }).refresh), [7]);
  assert.deepEqual(nums(planFor([prOf(7)], { copies: [copyOf(7, { state: "preparing", pid: 42 })] }).refresh), [7]);
});

test("copy plan: a copy is removed when its PR merges or closes, or no longer qualifies", () => {
  const copies = [copyOf(5), copyOf(6), copyOf(7), copyOf(8)];
  const plan = planFor([prOf(6, { specBody: unflagged }), prOf(7, { draft: true }), prOf(8, { state: "closed" })], { copies, atOnce: 4 });
  assert.deepEqual(plan.remove.map((c) => [c.pr, c.why]), [[5, "closed"], [6, "unflagged"], [7, "not-ready"], [8, "closed"]]);
  assert.equal(plan.remove[0].path, "/h/worktrees/acme-app/try-pr-5");
});

test("copy plan: a copy still being prepared is never removed under its preparer; it goes once that ends", () => {
  const plan = planFor([], { copies: [copyOf(7, { state: "preparing", pid: 42 })], alive: () => true });
  assert.deepEqual(nums(plan.keep), [7]);
  assert.deepEqual(plan.remove, []);
});

test("copy plan: a repo left out of this pass (unreachable) keeps its copies; an unmanaged repo's go", () => {
  const other = { ...copyOf(3), repo: "acme/other", path: "/h/worktrees/acme-other/try-pr-3" };
  const gone = { ...copyOf(4), repo: "acme/gone", path: "/h/worktrees/acme-gone/try-pr-4" };
  const plan = planFor([], { copies: [other, gone], managed: ["acme/app", "acme/other"] });
  assert.deepEqual(plan.keep.map((c) => c.repo), ["acme/other"]);
  assert.deepEqual(plan.remove.map((c) => [c.repo, c.why]), [["acme/gone", "unmanaged"]]);
});

test("copy plan: a paused repo prepares nothing new but still removes and keeps", () => {
  const shipping = shippingWith() + "\n## Shift\n\n- **Shift:** paused\n";
  const plan = planFor([prOf(7), prOf(8, { state: "closed" })], { shipping, copies: [copyOf(8)] });
  assert.deepEqual(plan.prepare, []);
  assert.deepEqual(nums(plan.remove), [8]);
});

test("run a branch: the command's steps after the worktree it makes, run in the copy: build steps, then the start", () => {
  assert.equal(runBranch(shippingWith()), RUN);
  assert.equal(runBranch(shippingWith({ run: "none" })), null);
  assert.equal(runBranch("# no section"), null);
  assert.deepEqual(runBranchSteps(RUN, "spec/7-x"), { build: ["npm install", "npm run build"], start: "npm run dev" });
  const own = "git fetch origin <branch> && git worktree add ../try-<branch> FETCH_HEAD && claude --plugin-dir ../try-<branch>";
  assert.deepEqual(runBranchSteps(own, "spec/7-x"), { build: [], start: "claude --plugin-dir ." });
  assert.deepEqual(runBranchSteps("make run BRANCH=<branch>", "spec/7-x"), { build: [], start: "make run BRANCH=spec/7-x" });
  assert.equal(runBranchSteps(null, "spec/7-x"), null);
  assert.throws(() => runBranchSteps(RUN, "x;rm -rf ~"), /branch/);
});

test("copy env: the preparer's environment drops GitHub and Claude credentials", () => {
  const env = copyEnv({ PATH: "/bin", HOME: "/h", GH_TOKEN: "t", GITHUB_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k", SSH_AUTH_SOCK: "/s", SECRET: "x", LC_ALL: "C" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h", LC_ALL: "C" });
});

test("try: the target is <owner/repo>#<pr>", () => {
  assert.deepEqual(parseTryTarget("acme/app#7"), { repo: "acme/app", pr: 7 });
  for (const bad of ["acme/app", "acme#7", "acme/app#x", "acme/app#7;ls", undefined]) assert.throws(() => parseTryTarget(bad), /owner\/repo>#<pr>/);
});

const answer = (pr, copy, extra = {}) => tryAnswer({ repo: "acme/app", pr: 7, gathered: pr, copy, shipping: shippingWith(), managed: true, alive: () => false, ...extra });

test("try: a ready copy gives its folder and the Run a branch command to start there", () => {
  const a = answer(prOf(7), copyOf(7));
  assert.equal(a.ready, true);
  assert.equal(a.path, "/h/worktrees/acme-app/try-pr-7");
  assert.equal(a.command, "npm run dev");
  assert.equal(a.stale, false);
  assert.equal(answer(prOf(7, { sha: "new7" }), copyOf(7)).stale, true);
  const none = answer(prOf(7), copyOf(7), { shipping: shippingWith({ run: "none" }) });
  assert.equal(none.ready, true);
  assert.equal(none.command, null);
});

test("try: with no copy it says so and why: unflagged, previewed, not ready, closed, not prepared yet, preparing, failed, unmanaged", () => {
  const why = (pr, copy, extra) => answer(pr, copy, extra);
  const cases = [
    [why(prOf(7, { specBody: unflagged }), null), "unflagged", /Manual testing/],
    [why(prOf(7, { body: "<!-- build:try-it:start -->\n- **Preview:** https://p.example\n<!-- build:try-it:end -->" }), null), "previewed", /https:\/\/p\.example/],
    [why(prOf(7, { draft: true }), null), "not-ready", /draft/],
    [why(prOf(7, { state: "closed" }), null), "closed", /closed/],
    [why(null, null), "closed", /open PR/],
    [why(prOf(7), null), "not-prepared", /free Mac slot/],
    [why(prOf(7), copyOf(7, { state: "preparing", pid: 42 }), { alive: () => true }), "preparing", /being prepared/],
    [why(prOf(7), copyOf(7, { state: "failed", error: "npm install exited 1", log: "/h/x.log" })), "failed", /npm install exited 1/],
    [why(prOf(7), null, { managed: false }), "unmanaged", /shift add/],
  ];
  for (const [a, w, msg] of cases) {
    assert.equal(a.ready, false, w);
    assert.equal(a.why, w);
    assert.match(a.message, msg);
  }
});

test("copies: records live in the shift's directory, one file per copy, private", () => {
  const env = homeEnv();
  assert.deepEqual(readCopies(env), []);
  writeCopy(copyOf(7, { path: "/x" }), env);
  writeCopy({ ...copyOf(7, { path: "/x" }), state: "failed" }, env);
  const all = readCopies(env);
  assert.equal(all.length, 1);
  assert.equal(all[0].state, "failed");
  const dir = join(env.SHIP_HOME, "shift", "copies");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, readdirSync(dir)[0])).mode & 0o777, 0o600);
});

test("cli: copies --plan-only prints the plan from the pass's JSON and changes nothing", () => {
  const env = homeEnv();
  mkdirSync(join(env.SHIP_HOME, "shift"), { recursive: true });
  writeFileSync(join(env.SHIP_HOME, "shift", "config.json"), JSON.stringify({ repos: ["acme/app"] }));
  const input = JSON.stringify({ repos: [{ repo: "acme/app", shipping: shippingWith(), prs: [prOf(7)] }] });
  const out = spawnSync("node", [script, "copies", "--plan-only"], { encoding: "utf8", input, env: { ...process.env, ...env } });
  assert.equal(out.status, 0, out.stderr);
  const plan = JSON.parse(out.stdout);
  assert.deepEqual(nums(plan.prepare), [7]);
  assert.equal(plan.prepare[0].path, join(env.SHIP_HOME, "worktrees", "acme-app", "try-pr-7"));
  assert.equal(existsSync(join(env.SHIP_HOME, "shift", "copies")), false);
});

test("cli: try prints why there is no copy, from the PR gathered on stdin", () => {
  const env = homeEnv();
  mkdirSync(join(env.SHIP_HOME, "shift"), { recursive: true });
  writeFileSync(join(env.SHIP_HOME, "shift", "config.json"), JSON.stringify({ repos: ["acme/app"] }));
  const input = JSON.stringify({ shipping: shippingWith(), pr: prOf(7, { specBody: unflagged }) });
  const out = spawnSync("node", [script, "try", "acme/app#7"], { encoding: "utf8", input, env: { ...process.env, ...env } });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).why, "unflagged");
  const bad = spawnSync("node", [script, "try", "acme/app#7;ls"], { encoding: "utf8", input, env: { ...process.env, ...env } });
  assert.equal(bad.status, 1);
});

test("cli: prepare-copy puts the PR's branch in the copy and runs Setup and the build steps there without the token; copies removes it once the PR closes", () => {
  const env = homeEnv();
  const g = (args, cwd) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const src = mkdtempSync(join(tmpdir(), "shift-src-"));
  g(["init", "--quiet", "-b", "main", src]);
  for (const kv of [["user.email", "t@example.com"], ["user.name", "t"]]) g(["config", ...kv], src);
  mkdirSync(join(src, "docs", "agents"), { recursive: true });
  const run = "git fetch origin <branch> && git worktree add ../try-<branch> FETCH_HEAD && cd ../try-<branch> && echo built > built.txt && npm run dev";
  writeFileSync(join(src, "docs", "agents", "shipping.md"), shippingWith({ run, setup: "`echo \"token=${GH_TOKEN:-none}\" > setup.txt`" }));
  g(["add", "."], src);
  g(["commit", "--quiet", "-m", "main"], src);
  g(["switch", "--quiet", "-c", "spec/7-thing"], src);
  writeFileSync(join(src, "feature.txt"), "x");
  g(["add", "."], src);
  g(["commit", "--quiet", "-m", "feature"], src);
  const sha = g(["rev-parse", "HEAD"], src);
  g(["switch", "--quiet", "main"], src);

  const path = copyPath("acme/app", 7, env);
  writeCopy({ repo: "acme/app", pr: 7, branch: "spec/7-thing", headSha: sha, path, state: "preparing", pid: null, log: join(env.SHIP_HOME, "shift", "copies", "acme-app-7.log") }, env);
  const full = { ...process.env, ...env, SHIP_COPY_REMOTE: src, GH_TOKEN: "secret" };
  const out = spawnSync("node", [script, "prepare-copy", "--repo", "acme/app", "--pr", "7"], { encoding: "utf8", env: full });
  assert.equal(out.status, 0, out.stderr);
  const [copy] = readCopies(env);
  assert.equal(copy.state, "ready", copy.error);
  assert.equal(copy.headSha, sha);
  assert.equal(readFileSync(join(path, "feature.txt"), "utf8"), "x");
  assert.equal(readFileSync(join(path, "setup.txt"), "utf8"), "token=none\n");
  assert.equal(readFileSync(join(path, "built.txt"), "utf8"), "built\n");

  writeFileSync(join(env.SHIP_HOME, "shift", "config.json"), JSON.stringify({ repos: ["acme/app"] }));
  const input = JSON.stringify({ repos: [{ repo: "acme/app", shipping: shippingWith(), prs: [prOf(7, { state: "closed" })] }] });
  const removed = spawnSync("node", [script, "copies"], { encoding: "utf8", input, env: full });
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(JSON.parse(removed.stdout).remove.map((c) => [c.pr, c.why]), [[7, "closed"]]);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readCopies(env), []);
});
