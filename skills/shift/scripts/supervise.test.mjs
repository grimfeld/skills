// node --test skills/shift/scripts/supervise.test.mjs
process.env.TZ = "UTC"; // status prints local times: pin them
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { trustedStatuses } from "../../day-shift/scripts/day-shift.mjs";
import { queueBuilds } from "../../day-shift/scripts/mac-runner.mjs";
import { isClaudeUsageLimit } from "./log.mjs";
import { buildPr, waitingOnCi, classifyBuild, classifyBuilds, ownerWaits, renderStatus, nextPass, gatherMac, macRecordIds, STALL_MS, START_GRACE_MS, CLOUD_QUIET_MS } from "./supervise.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");
const NOW = new Date("2026-12-08T12:00:00Z");
const ago = (min) => new Date(NOW.getTime() - min * 60_000).toISOString();
const marked = (json, created_at, author_association = "OWNER") => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\ntext`, created_at, author_association });
const cloudDispatch = (min, shift = "shift", session = "cse_1") => marked({ status: "dispatched", shift, host: "cloud", session }, ago(min));
const macDispatch = (min, id = "r1", shift = "shift") => marked({ status: "dispatched", shift, host: "mac", record: { id, log: "~/l" } }, ago(min));
const issue = (number, labels, comments) => ({ number, title: `Spec ${number}`, labels: labels.map((name) => ({ name })), created_at: ago(600), comments });
const classify = (i, ctx = {}) => classifyBuild({ repo: "acme/app", issue: i, now: NOW, ...ctx });

// --- which builds: dispatched by the shift, night-shift or day-shift

test("supervise: an issue no build was dispatched for is not a build", () => {
  assert.equal(classify(issue(1, ["spec:ready"], [])), null);
});

test("supervise: night-shift and day-shift builds are picked up from their dispatched comments, any shift", () => {
  for (const shift of ["night", "day", "shift"]) {
    const b = classify(issue(2, ["spec:building"], [cloudDispatch(20, shift)]));
    assert.equal(b.shift, shift);
    assert.equal(b.host, "cloud");
    assert.equal(b.session, "cse_1");
    assert.equal(b.since, ago(20));
    assert.equal(b.state, "running");
  }
  // A dispatch comment by someone without write access is no build.
  assert.equal(classify(issue(2, ["spec:building"], [marked({ status: "dispatched", shift: "night", session: "x" }, ago(5), "NONE")])), null);
});

test("supervise: a start only shift.log has (its comment not posted yet) is a build, from the log", () => {
  const logged = { at: ago(3), event: "dispatched", repo: "acme/app", number: 3, host: "cloud", session: "cse_9" };
  const b = classify(issue(3, ["spec:ready"], []), { logged });
  assert.equal(b.state, "running");
  assert.equal(b.session, "cse_9");
  assert.equal(b.source, "log");
  // An uncertain start (timed out) isn't one: the queue holds it.
  assert.equal(classify(issue(3, ["spec:ready"], []), { logged: { ...logged, event: "uncertain" } }), null);
});

// --- reported

test("supervise: a later ready, stuck or environment status is the build's report", () => {
  for (const status of ["ready", "stuck", "environment"]) {
    const b = classify(issue(4, ["spec:building"], [cloudDispatch(90), marked({ status, pr: 40, reason: "a decision" }, ago(10))]));
    assert.equal(b.state, status, status);
    assert.equal(b.reportedAt, ago(10));
  }
  const stuck = classify(issue(4, ["spec:stuck"], [cloudDispatch(90), marked({ status: "stuck", pr: 40, reason: "needs an answer --> x" }, ago(10))]));
  assert.equal(stuck.pr, 40);
  assert.equal(stuck.why, "needs an answer - -&gt; x");
  // An adjust that found no feedback reports its PR ready.
  assert.equal(classify(issue(4, ["spec:in-review"], [cloudDispatch(90), marked({ status: "no-feedback" }, ago(10))])).state, "ready");
  // not-started: night-shift's session ended before building; the spec is back in the queue, no build.
  assert.equal(classify(issue(4, ["spec:ready"], [cloudDispatch(90), marked({ status: "not-started" }, ago(80))])), null);
  // A status before the dispatch is an earlier build's.
  assert.equal(classify(issue(4, ["spec:building"], [marked({ status: "stuck" }, ago(200)), cloudDispatch(90)])).state, "running");
});

test("supervise: a label set by hand reports it too: spec:stuck is stuck, spec:in-review is ready", () => {
  assert.equal(classify(issue(5, ["spec:stuck"], [cloudDispatch(90)])).state, "stuck");
  assert.equal(classify(issue(5, ["spec:in-review"], [cloudDispatch(90)])).state, "ready");
});

// --- Mac builds

const mac = (extra) => ({ state: "running", activityAt: ago(5), limit: null, error: null, ...extra });

test("supervise: a Mac build whose process runs and whose output grew in the last 45 minutes is running", () => {
  const b = classify(issue(6, ["spec:building"], [macDispatch(120)]), { mac: mac() });
  assert.equal(b.state, "running");
  assert.equal(b.record, "r1");
  assert.equal(b.checked, true);
});

test("supervise: a Mac build queued or held on the runner is running, queued", () => {
  const b = classify(issue(6, ["spec:ready"], [macDispatch(120)]), { mac: mac({ state: "queued", activityAt: null }) });
  assert.equal(b.state, "running");
  assert.equal(b.phase, "queued");
});

test("supervise: no output for 45 minutes is stalled, unless the build's PR is waiting on CI", () => {
  const quiet = mac({ activityAt: ago(46) });
  const b = classify(issue(7, ["spec:building"], [macDispatch(120)]), { mac: quiet });
  assert.equal(b.state, "stalled");
  assert.match(b.why, /no output for 46 min/);
  assert.equal(classify(issue(7, ["spec:building"], [macDispatch(120)]), { mac: mac({ activityAt: ago(44) }) }).state, "running");
  const pr = { number: 70, head: "spec/7-thing", draft: true, checks: [{ name: "check", status: "in_progress", conclusion: null }] };
  const waiting = classify(issue(7, ["spec:building"], [macDispatch(120)]), { mac: quiet, pr });
  assert.equal(waiting.state, "running");
  assert.equal(waiting.phase, "ci");
  assert.equal(waiting.pr, 70);
  assert.equal(STALL_MS, 45 * 60_000);
});

test("supervise: a Mac process gone without a status comment is crashed, with the record's error", () => {
  const b = classify(issue(8, ["spec:building"], [macDispatch(120)]), { mac: mac({ state: "crashed", error: "stopped at the time limit (5 h)" }) });
  assert.equal(b.state, "crashed");
  assert.match(b.why, /time limit/);
  assert.equal(classify(issue(8, ["spec:building"], [macDispatch(120)]), { mac: mac({ state: "crashed" }) }).why, "its process ended without a report");
});

test("supervise: a Mac build whose output ends on the usage limit is limit, with its reset", () => {
  const b = classify(issue(9, ["spec:building"], [macDispatch(120)]), { mac: mac({ state: "crashed", limit: { reset: "2026-12-08T15:00:00.000Z" } }) });
  assert.equal(b.state, "limit");
  assert.equal(b.reset, "2026-12-08T15:00:00.000Z");
  assert.equal(b.limitFrom, "output");
});

test("supervise: only claude's own usage-limit message, as its output's last line, is a usage limit", () => {
  for (const l of ["Claude AI usage limit reached|1796745600", "You've hit your limit · resets 3pm (Europe/Paris)", "5-hour limit reached ∙ resets 1:30am", "Claude usage limit reached. Your limit will reset at 3pm."]) assert.equal(isClaudeUsageLimit(l), true, l);
  for (const l of ['  expect(out).toContain("limit reached")', "rate limit reached on the test API", "error: usage limit reached for npm", ""]) assert.equal(isClaudeUsageLimit(l), false, l);
});

test("supervise: a Mac build with no record on this Mac is unchecked, running", () => {
  const b = classify(issue(10, ["spec:building"], [macDispatch(120, "elsewhere")]), { mac: null });
  assert.equal(b.state, "running");
  assert.equal(b.checked, false);
  assert.match(b.why, /no record elsewhere on this Mac/);
});

// --- cloud builds

test("supervise: a cloud build with no session state is running, unchecked: a pass has no route to its session", () => {
  const b = classify(issue(11, ["spec:building"], [cloudDispatch(120)]));
  assert.equal(b.state, "running");
  assert.equal(b.checked, false);
});

test("supervise: a cloud build still spec:ready 30 minutes after its dispatch is stalled: its session may never have started", () => {
  assert.equal(START_GRACE_MS, 30 * 60_000);
  assert.equal(classify(issue(12, ["spec:ready"], [cloudDispatch(29)])).state, "running");
  const b = classify(issue(12, ["spec:ready"], [cloudDispatch(31)]));
  assert.equal(b.state, "stalled");
  assert.match(b.why, /still spec:ready/);
});

test("supervise: a spec:building cloud build with no status and no PR push for 4 hours is stalled, checked", () => {
  assert.equal(CLOUD_QUIET_MS, 4 * 3600_000);
  assert.equal(classify(issue(11, ["spec:building"], [cloudDispatch(239)])).checked, false);
  const quiet = classify(issue(11, ["spec:building"], [cloudDispatch(241)]));
  assert.equal(quiet.state, "stalled");
  assert.equal(quiet.checked, true);
  assert.match(quiet.why, /no status and no push for 4 h/);
  // Its PR moved in the last 4 hours: still a guess, running.
  const pr = { number: 40, head: "spec/11-x", updated_at: ago(60) };
  assert.equal(classify(issue(11, ["spec:building"], [cloudDispatch(300)]), { pr }).state, "running");
  assert.equal(classify(issue(11, ["spec:building"], [cloudDispatch(300)]), { pr: { ...pr, updated_at: ago(250) } }).state, "stalled");
  // Waiting on CI is not stalled.
  const ci = { ...pr, updated_at: ago(250), checks: [{ name: "test", status: "in_progress" }] };
  assert.equal(classify(issue(11, ["spec:building"], [cloudDispatch(300)]), { pr: ci }).phase, "ci");
});

test("supervise: a cloud build dispatched before a usage-limit stop in shift.log, with no report since, is limit", () => {
  const limits = [{ at: ago(30), event: "usage-limit", reset: "2026-12-08T14:00:00.000Z" }];
  const b = classify(issue(13, ["spec:building"], [cloudDispatch(60)]), { limits });
  assert.equal(b.state, "limit");
  assert.equal(b.reset, "2026-12-08T14:00:00.000Z");
  // A stop before the dispatch is an earlier one's.
  assert.equal(classify(issue(13, ["spec:building"], [cloudDispatch(20)]), { limits }).state, "running");
});

test("supervise: a cloud session's state, when the pass has one, decides: ended is crashed, quiet is stalled", () => {
  const i = issue(14, ["spec:building"], [cloudDispatch(120)]);
  assert.equal(classify(i, { session: { state: "ended", updatedAt: ago(10) } }).state, "crashed");
  assert.equal(classify(i, { session: { state: "running", updatedAt: ago(50) } }).state, "stalled");
  const live = classify(i, { session: { state: "running", updatedAt: ago(5) } });
  assert.equal(live.state, "running");
  assert.equal(live.checked, true);
  assert.equal(classify(i, { session: { state: "limit", reset: "2026-12-08T13:00:00Z" } }).state, "limit");
  assert.equal(classify(i, { session: { state: "limit", reset: "2026-12-08T13:00:00Z" } }).limitFrom, "session");
});

// --- the build's PR and CI

test("supervise: a build's PR is the open PR on spec/<n>-… (a bug's: fix/<n>-…)", () => {
  const prs = [{ number: 1, head: "spec/12-x" }, { number: 2, head: "spec/123-y" }, { number: 3, head: "fix/12-z" }];
  assert.equal(buildPr("spec", 12, prs).number, 1);
  assert.equal(buildPr("bug", 12, prs).number, 3);
  assert.equal(buildPr("spec", 1, prs), null);
});

test("supervise: waiting on CI is a check not completed on the PR's head, the ship gate aside", () => {
  assert.equal(waitingOnCi({ checks: [{ name: "check", status: "queued" }] }), true);
  assert.equal(waitingOnCi({ checks: [{ name: "check", status: "completed", conclusion: "success" }, { name: "gate", status: "in_progress" }] }), false);
  assert.equal(waitingOnCi(null), false);
  assert.equal(waitingOnCi({}), false);
});

// --- a pass's classification, every repo

test("supervise: classifyBuilds classifies every dispatched build of every repo, from issues, stuck issues, PRs, the log and the Mac", () => {
  const input = { repos: [{
    repo: "acme/app",
    issues: [issue(1, ["spec:ready"], []), issue(2, ["spec:building"], [macDispatch(60, "r2")]), issue(3, ["bug", "spec:building"], [cloudDispatch(10)])],
    stuck: [issue(4, ["spec:stuck"], [cloudDispatch(300, "night"), marked({ status: "stuck", reason: "decision" }, ago(100))]), issue(5, ["spec:stuck"], [])],
    prs: [{ number: 30, head: "fix/3-x", draft: true, checks: [] }],
  }] };
  const out = classifyBuilds(input, { now: NOW, lines: [], mac: { "acme/app": { r2: mac({ activityAt: ago(50) }) } } });
  assert.deepEqual(out.map((b) => [b.number, b.kind, b.state]), [[2, "spec", "stalled"], [3, "bug", "running"], [4, "spec", "stuck"]]);
  assert.equal(out[1].pr, 30);
});

// --- status

test("status: the next pass is the last one plus the job's interval; overdue says so", () => {
  assert.deepEqual(nextPass({ at: ago(4) }, NOW, 600), { at: "2026-12-08T12:06:00.000Z", overdue: false });
  assert.equal(nextPass({ at: ago(25) }, NOW, 600).overdue, true);
  assert.equal(nextPass(null, NOW, 600), null);
});

test("status: with no repos it says to run add, and nothing else", () => {
  assert.equal(renderStatus({ repos: [], installed: true, now: NOW }), "No repos yet: run `/ship:shift add <owner/repo>`\n");
});

test("status: with the job not installed it says to run install first, then the repos", () => {
  const text = renderStatus({ repos: [{ repo: "acme/app", builds: [], waits: [] }], installed: false, now: NOW });
  const lines = text.split("\n");
  assert.equal(lines[0], "The shift isn't installed: run `/ship:shift install` on your Mac.");
  assert.ok(lines.includes("acme/app: nothing building, nothing waits for you."));
});

test("status: per repo, the builds (host, since when, state) and what waits for the owner, then the next pass", () => {
  const builds = [
    { number: 2, kind: "spec", host: "mac", since: ago(65), state: "stalled", why: "no output for 50 min", checked: true },
    { number: 3, kind: "bug", host: "cloud", since: ago(10), state: "running", why: "session not checked", checked: false },
    { number: 6, kind: "spec", host: "mac", since: ago(5), state: "running", phase: "queued", checked: true },
    { number: 4, kind: "spec", host: "cloud", since: ago(300), state: "stuck", why: "decision" },
  ];
  const waits = [{ number: 4, what: "stuck", why: "decision" }, { number: 40, pr: true, spec: 7, what: "review" }];
  const text = renderStatus({ repos: [{ repo: "acme/app", builds, waits }], installed: true, lastPass: { at: ago(4) }, now: NOW });
  assert.equal(text, [
    "Last pass 11:56; next pass about 12:06.",
    "",
    "acme/app",
    "  Building (3):",
    "    #2 on the Mac since 10:55 (1h 5m): stalled (no output for 50 min)",
    "    #3 (bug) in the cloud since 11:50 (10m): running (session not checked)",
    "    #6 on the Mac since 11:55 (5m): queued",
    "  Waits for you (2):",
    "    #4: stuck (decision)",
    "    PR #40 (#7): ready for your review",
    "",
  ].join("\n"));
});

test("status: an overdue pass and an unreachable repo are said", () => {
  const text = renderStatus({ repos: [{ repo: "acme/app", reachable: false, builds: [], waits: [] }], installed: true, lastPass: { at: ago(40) }, now: NOW });
  assert.match(text, /^Last pass 11:20; a pass is overdue: is the Mac awake and the job loaded\?/);
  assert.match(text, /acme\/app: the shift's token can't reach it/);
  assert.match(renderStatus({ repos: [{ repo: "a/b", builds: [], waits: [] }], installed: true, now: NOW }), /^No pass has run yet/);
});

test("status: what waits for the owner is stuck specs and ready build PRs; changes-requested and ship PRs don't", () => {
  const stuck = [issue(4, ["spec:stuck"], [cloudDispatch(300), marked({ status: "stuck", reason: "pick a name" }, ago(100))]), issue(5, ["spec:stuck"], [])];
  const prs = [
    { number: 40, head: "spec/7-a", draft: false, labels: [] },
    { number: 41, head: "spec/8-b", draft: false, labels: ["ship"] },
    { number: 42, head: "spec/9-c", draft: false, labels: [{ name: "changes-requested" }] },
    { number: 43, head: "spec/10-d", draft: true, labels: [] },
    { number: 44, head: "dependabot/x", draft: false, labels: [] },
  ];
  assert.deepEqual(ownerWaits({ stuck, prs }), [
    { number: 4, what: "stuck", why: "pick a name" },
    { number: 5, what: "stuck", why: "" },
    { number: 40, pr: true, spec: 7, what: "review" },
  ]);
});

test("status: the stuck reason is one line, scrubbed, and can't open a comment or a link", () => {
  const stuck = [issue(4, ["spec:stuck"], [marked({ status: "stuck", reason: "line one\nline <!-- two -->" }, ago(100))])];
  assert.equal(ownerWaits({ stuck, prs: [] })[0].why, "line one line &lt;!- - two - -&gt;");
});

// --- the Mac's side, gathered by the script

test("supervise: gatherMac reads each record's process, its output's age (log or session transcript) and a usage-limit end", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-supervise-"));
  const env = { SHIP_HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude") };
  const [file] = queueBuilds("acme/app", "shift", [{ specs: [6] }, { specs: [7] }], { env, now: new Date(ago(60)) });
  const id = file.split("/").at(-1).replace(/\.json$/, "");
  const recDir = dirname(file);
  const files = spawnSync("ls", [recDir]).stdout.toString().trim().split("\n").filter((f) => f.endsWith(".json"));
  const other = files.map((f) => f.replace(/\.json$/, "")).find((x) => x !== id);
  // The first ran and ended on the usage limit; the second runs now (this test's pid), its transcript fresh.
  const set = (rid, patch) => {
    const p = join(recDir, `${rid}.json`);
    const r = JSON.parse(spawnSync("cat", [p]).stdout.toString());
    writeFileSync(p, JSON.stringify({ ...r, ...patch }));
  };
  set(id, { state: "ended", started_at: ago(55), ended_at: ago(20), exit_code: 1, session: "s-a" });
  writeFileSync(join(recDir, `${id}.log`), "working\nClaude AI usage limit reached|1796745600\n");
  set(other, { state: "running", started_at: ago(50), pid: process.pid, session: "s-b" });
  writeFileSync(join(recDir, `${other}.log`), "");
  const old = new Date(ago(50));
  utimesSync(join(recDir, `${other}.log`), old, old);
  mkdirSync(join(home, "claude", "projects", "-x-wt"), { recursive: true });
  writeFileSync(join(home, "claude", "projects", "-x-wt", "s-b.jsonl"), "{}\n");
  const fresh = new Date(ago(2));
  utimesSync(join(home, "claude", "projects", "-x-wt", "s-b.jsonl"), fresh, fresh);

  const got = gatherMac("acme/app", [id, other, "missing"], { env, now: NOW, issues: [] });
  assert.equal(got[id].state, "crashed");
  assert.equal(got[id].limit.reset, new Date(1796745600 * 1000).toISOString());
  assert.equal(got[other].state, "running");
  assert.equal(got[other].activityAt, ago(2));
  assert.equal(got.missing, undefined);
});

test("supervise: the pass reads only the Mac records of builds in flight, from their dispatches", () => {
  const input = { repos: [{ repo: "acme/app", issues: [issue(1, ["spec:building"], [macDispatch(30, "r1")]), issue(2, ["spec:building"], [cloudDispatch(30)])], stuck: [issue(3, ["spec:stuck"], [macDispatch(90, "r3")])] }, { repo: "acme/web", issues: [issue(9, ["spec:ready"], [])] }] };
  const lines = [JSON.stringify({ at: ago(5), event: "dispatched", repo: "acme/web", number: 9, host: "mac", record: { id: "r9", log: "~/l" } })];
  assert.deepEqual(macRecordIds(input, lines), { "acme/app": ["r1", "r3"], "acme/web": ["r9"] });
  assert.deepEqual(gatherMac("acme/app", [], { env: { HOME: mkdtempSync(join(tmpdir(), "shift-sup-")), SHIP_HOME: mkdtempSync(join(tmpdir(), "shift-sup-")) }, now: NOW }), {});
});

// --- the command line

test("cli: classify prints the pass's builds; status prints the text, with no repos saying to add", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-supervise-cli-"));
  const env = { ...process.env, SHIP_HOME: home, HOME: home };
  // The command runs at the real time: dispatched 10 minutes before it.
  const pass = { repos: [{ repo: "acme/app", issues: [issue(3, ["spec:building"], [marked({ status: "dispatched", shift: "shift", host: "cloud", session: "cse_1" }, new Date(Date.now() - 10 * 60_000).toISOString())])], stuck: [], prs: [] }] };
  const passFile = join(home, "pass.json");
  writeFileSync(passFile, JSON.stringify(pass));
  const c = spawnSync(process.execPath, [script, "classify"], { input: JSON.stringify(pass), env, encoding: "utf8" });
  assert.equal(c.status, 0, c.stderr);
  assert.deepEqual(JSON.parse(c.stdout).builds.map((b) => [b.number, b.state]), [[3, "running"]]);

  const s = spawnSync(process.execPath, [script, "status", "--status", passFile], { env, encoding: "utf8" });
  assert.equal(s.status, 0, s.stderr);
  assert.equal(s.stdout, "No repos yet: run `/ship:shift add <owner/repo>`\n");

  spawnSync(process.execPath, [script, "add", "acme/app"], { env });
  const lock = spawnSync(process.execPath, [script, "lock", "--pid", String(process.pid)], { env, encoding: "utf8" });
  assert.equal(JSON.parse(lock.stdout).acquired, true);
  spawnSync(process.execPath, [script, "unlock", "--pid", String(process.pid)], { env });
  const t = spawnSync(process.execPath, [script, "status", "--status", passFile], { env, encoding: "utf8" });
  assert.equal(t.status, 0, t.stderr);
  const lines = t.stdout.split("\n");
  assert.equal(lines[0], "The shift isn't installed: run `/ship:shift install` on your Mac.");
  assert.match(lines[1], /^Last pass \d\d:\d\d; none is scheduled until it is installed\.$/);
  assert.ok(t.stdout.includes("    #3 in the cloud since"), t.stdout);
});

test("trusted statuses carry a status's PR number", () => {
  const [s] = trustedStatuses({ comments: [marked({ status: "stuck", pr: 12 }, ago(1))] });
  assert.equal(s.pr, 12);
  assert.equal(trustedStatuses({ comments: [marked({ status: "stuck", pr: "x" }, ago(1))] })[0].pr, null);
});
