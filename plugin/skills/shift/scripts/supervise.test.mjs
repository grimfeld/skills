// node --test skills/shift/scripts/supervise.test.mjs
process.env.TZ = "UTC"; // status prints local times: pin them
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { trustedStatuses } from "./statuses.mjs";
import { buildPr, waitingOnCi, classifyBuild, classifyBuilds, ownerWaits, queuedLines, renderStatus, nextPass, STALL_MS, START_GRACE_MS, CLOUD_QUIET_MS, HEARTBEAT_DEAD_MS, readerLogin } from "./supervise.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");
const NOW = new Date("2026-12-08T12:00:00Z");
const ago = (min) => new Date(NOW.getTime() - min * 60_000).toISOString();
const marked = (json, created_at, author_association = "OWNER") => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\ntext`, created_at, author_association });
const cloudDispatch = (min, shift = "shift", session = "cse_1") => marked({ status: "dispatched", shift, host: "cloud", session }, ago(min));
// An older build's dispatch, from before Mac builds were dropped.
const macDispatch = (min, id = "r1", shift = "shift") => marked({ status: "dispatched", shift, host: "mac", record: { id, log: "~/l" } }, ago(min));
const issue = (number, labels, comments) => ({ number, title: `Spec ${number}`, labels: labels.map((name) => ({ name })), created_at: ago(600), comments });
const classify = (i, ctx = {}) => classifyBuild({ repo: "acme/app", issue: i, now: NOW, ...ctx });

// --- which builds: any trusted dispatch comment

test("supervise: an issue no build was dispatched for is not a build", () => {
  assert.equal(classify(issue(1, ["spec:ready"], [])), null);
});

test("supervise: builds are picked up from their dispatched comments, older ones' `shift` field ignored", () => {
  for (const shift of ["night", "day", "shift"]) {
    const b = classify(issue(2, ["spec:building"], [cloudDispatch(20, shift)]));
    assert.equal(b.shift, undefined);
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
  // not-started: the session ended before building; the spec is back in the queue, no build.
  assert.equal(classify(issue(4, ["spec:ready"], [cloudDispatch(90), marked({ status: "not-started" }, ago(80))])), null);
  // A status before the dispatch is an earlier build's.
  assert.equal(classify(issue(4, ["spec:building"], [marked({ status: "stuck" }, ago(200)), cloudDispatch(90)])).state, "running");
});

test("supervise: a label set by hand reports it too: spec:stuck is stuck, spec:in-review is ready", () => {
  assert.equal(classify(issue(5, ["spec:stuck"], [cloudDispatch(90)])).state, "stuck");
  assert.equal(classify(issue(5, ["spec:in-review"], [cloudDispatch(90)])).state, "ready");
});

// --- an older Mac build

test("supervise: an older Mac dispatch still in flight reads as a build the pass can't check, never crashing", () => {
  const b = classify(issue(10, ["spec:building"], [macDispatch(120, "elsewhere")]));
  assert.equal(b.host, "mac");
  assert.equal(b.state, "running");
  assert.equal(b.checked, false);
  assert.equal(b.record, undefined);
});

test("supervise: no session activity for 45 minutes is stalled, unless the build's PR is waiting on CI", () => {
  const quiet = { state: "running", updatedAt: ago(46) };
  const b = classify(issue(7, ["spec:building"], [cloudDispatch(120)]), { session: quiet });
  assert.equal(b.state, "stalled");
  const pr = { number: 70, head: "spec/7-thing", draft: true, checks: [{ name: "check", status: "in_progress", conclusion: null }] };
  const waiting = classify(issue(7, ["spec:building"], [cloudDispatch(120)]), { session: quiet, pr });
  assert.equal(waiting.state, "running");
  assert.equal(waiting.phase, "ci");
  assert.equal(waiting.pr, 70);
  assert.equal(STALL_MS, 45 * 60_000);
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

// A builder's dispatch whose heartbeat.mjs last refreshed `beat` minutes ago.
const beating = (min, beat, author_association = "MEMBER", login = "owner") => ({ ...marked({ status: "dispatched", shift: "shift", host: "cloud", session: "cse_1", heartbeat: ago(beat) }, ago(min), author_association), login });
// The shift reads as `owner`, the login the build routines post as.
const classifyAs = (i, ctx = {}) => classify(i, { login: "owner", ...ctx });

test("supervise: a cloud build with a fresh heartbeat is running, checked, whatever its age", () => {
  assert.equal(HEARTBEAT_DEAD_MS, 60 * 60_000);
  const b = classifyAs(issue(20, ["spec:building"], [beating(180, 15)]));
  assert.equal(b.state, "running");
  assert.equal(b.checked, true);
  assert.match(b.why, /heartbeat 15 min ago/);
  // Still spec:ready (slicing, or a long Setup): its heartbeat shows it started.
  assert.equal(classifyAs(issue(20, ["spec:ready"], [beating(90, 10)])).state, "running");
  // Alive but quiet for 4 hours is still stalled, as before.
  assert.equal(classifyAs(issue(20, ["spec:building"], [beating(300, 10)])).state, "stalled");
});

test("supervise: a cloud build whose heartbeat is over an hour old, with no push, status or CI since, is crashed", () => {
  const b = classifyAs(issue(21, ["spec:building"], [beating(180, 61)]));
  assert.equal(b.state, "crashed");
  assert.equal(b.checked, true);
  assert.match(b.why, /no heartbeat for 61 min/);
  assert.equal(classifyAs(issue(21, ["spec:building"], [beating(180, 59)])).state, "running");
  // Still spec:ready: crashed too, not "may not have started".
  assert.equal(classifyAs(issue(21, ["spec:ready"], [beating(180, 90)])).state, "crashed");
  // Waiting on CI: running.
  const pr = { number: 40, head: "spec/21-x", updated_at: ago(120), checks: [{ name: "test", status: "in_progress" }] };
  assert.equal(classifyAs(issue(21, ["spec:building"], [beating(180, 90)]), { pr }).phase, "ci");
  // A push since: running.
  assert.equal(classifyAs(issue(21, ["spec:building"], [beating(180, 90)]), { pr: { ...pr, updated_at: ago(30), checks: [] } }).state, "running");
  // The shift recovered it since: its clock restarts.
  assert.equal(classifyAs(issue(21, ["spec:building"], [beating(180, 90)]), { recoveredAt: ago(20) }).state, "running");
  // A report since: the report.
  assert.equal(classifyAs(issue(21, ["spec:building"], [beating(180, 90), marked({ status: "ready", pr: 40 }, ago(80))])).state, "ready");
});

test("supervise: a heartbeat counts only in a trusted dispatch; without one, the 4-hour rule stays", () => {
  // An untrusted author's dispatched comment is no build at all, heartbeat or not.
  assert.equal(classifyAs(issue(22, ["spec:building"], [beating(180, 90, "NONE")])), null);
  // A trusted dispatch with no heartbeat field (an older builder): a guess until 4 hours, then stalled; never crashed.
  const old = classifyAs(issue(22, ["spec:building"], [cloudDispatch(180)]));
  assert.equal(old.state, "running");
  assert.equal(old.checked, false);
  assert.equal(classifyAs(issue(22, ["spec:building"], [cloudDispatch(241)])).state, "stalled");
  // A later dispatch without a heartbeat replaces an older one's stale heartbeat.
  assert.equal(classifyAs(issue(22, ["spec:building"], [beating(300, 200), cloudDispatch(30)])).checked, false);
  // A forged stale heartbeat: another collaborator's (or member's) dispatched comment, GitHub naming its author.
  // It never reads as crashed: no recovery, and the dispatch keeps the 4-hour rule.
  for (const assoc of ["COLLABORATOR", "MEMBER", "OWNER"]) {
    const forged = classifyAs(issue(22, ["spec:building"], [beating(180, 170, assoc, "mallory")]));
    assert.equal(forged.state, "running", assoc);
    assert.equal(forged.checked, false, assoc);
    assert.equal(classifyAs(issue(22, ["spec:building"], [beating(300, 290, assoc, "mallory")])).state, "stalled", assoc);
  }
  // Its login is GitHub's, never the comment's text: a body claiming a login changes nothing.
  const claims = { ...beating(180, 170, "COLLABORATOR", "mallory"), body: `<!-- night-shift ${JSON.stringify({ status: "dispatched", host: "cloud", session: "cse_1", heartbeat: ago(170), login: "owner" })} -->` };
  assert.equal(classifyAs(issue(22, ["spec:building"], [claims])).checked, false);
  // A comment with no login, or a reader whose login gh can't give: no heartbeat counts.
  assert.equal(classifyAs(issue(22, ["spec:building"], [{ ...beating(180, 170), login: undefined }])).checked, false);
  assert.equal(classify(issue(22, ["spec:building"], [beating(180, 170)]), { login: () => null }).checked, false);
  // The login may come as a function, asked only when a heartbeat needs it.
  assert.equal(classify(issue(22, ["spec:building"], [beating(180, 170)]), { login: () => "owner" }).state, "crashed");
  // A heartbeat that isn't a time is no heartbeat.
  const bad = marked({ status: "dispatched", host: "cloud", session: "cse_1", heartbeat: "soon" }, ago(180));
  assert.equal(classifyAs(issue(22, ["spec:building"], [bad])).checked, false);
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

test("supervise: classifyBuilds classifies every dispatched build of every repo, from issues, stuck issues, PRs, the log and sessions", () => {
  const input = { repos: [{
    repo: "acme/app",
    issues: [issue(1, ["spec:ready"], []), issue(2, ["spec:building"], [cloudDispatch(60, "shift", "cse_2")]), issue(3, ["bug", "spec:building"], [cloudDispatch(10)])],
    stuck: [issue(4, ["spec:stuck"], [cloudDispatch(300, "night"), marked({ status: "stuck", reason: "decision" }, ago(100))]), issue(5, ["spec:stuck"], [])],
    prs: [{ number: 30, head: "fix/3-x", draft: true, checks: [] }],
  }] };
  const out = classifyBuilds(input, { now: NOW, lines: [], sessions: { cse_2: { state: "running", updatedAt: ago(50) } } });
  assert.deepEqual(out.map((b) => [b.number, b.kind, b.state]), [[2, "spec", "stalled"], [3, "bug", "running"], [4, "spec", "stuck"]]);
  assert.equal(out[1].pr, 30);
});

// --- status

test("status: the next pass is the last one plus the loop's interval; overdue says so", () => {
  assert.deepEqual(nextPass({ at: ago(4) }, NOW, 600), { at: "2026-12-08T12:06:00.000Z", overdue: false });
  assert.equal(nextPass({ at: ago(25) }, NOW, 600).overdue, true);
  assert.equal(nextPass(null, NOW, 600), null);
});

test("status: with no repos it says to run add, and nothing else", () => {
  assert.equal(renderStatus({ repos: [], now: NOW }), "No repos yet: run `/swe-factory:shift add <owner/repo>`\n");
});

test("status: with no pass yet it says to start the `/loop /swe-factory:shift` session first, then the repos", () => {
  const text = renderStatus({ repos: [{ repo: "acme/app", builds: [], waits: [] }], now: NOW });
  const lines = text.split("\n");
  assert.equal(lines[0], "No pass has run yet: start the shift with `/loop /swe-factory:shift` in a session of its own.");
  assert.ok(lines.includes("acme/app: nothing building, nothing waits for you."));
  assert.doesNotMatch(text, /install/);
});

test("status: per repo, the builds (host, since when, state) and what waits for the owner, then the next pass", () => {
  const builds = [
    { number: 2, kind: "spec", host: "cloud", since: ago(65), state: "stalled", why: "no session activity for 50 min", checked: true },
    { number: 3, kind: "bug", host: "cloud", since: ago(10), state: "running", why: "session not checked", checked: false },
    { number: 6, kind: "spec", host: "cloud", since: ago(5), state: "running", phase: "ci", checked: true },
    { number: 4, kind: "spec", host: "cloud", since: ago(300), state: "stuck", why: "decision" },
  ];
  const waits = [{ number: 4, what: "stuck", why: "decision" }, { number: 40, pr: true, spec: 7, what: "review" }];
  const text = renderStatus({ repos: [{ repo: "acme/app", builds, waits }], lastPass: { at: ago(4) }, now: NOW });
  assert.equal(text, [
    "Last pass 11:56; next pass about 12:06.",
    "",
    "acme/app",
    "  Building (3):",
    "    #2 in the cloud since 10:55 (1h 5m): stalled (no session activity for 50 min)",
    "    #3 (bug) in the cloud since 11:50 (10m): running (session not checked)",
    "    #6 in the cloud since 11:55 (5m): running (waiting on CI)",
    "  Waits for you (2):",
    "    #4: stuck (decision)",
    "    PR #40 (#7): ready for your review",
    "",
  ].join("\n"));
});

test("status: an overdue pass and an unreachable repo are said", () => {
  const text = renderStatus({ repos: [{ repo: "acme/app", reachable: false, builds: [], waits: [] }], lastPass: { at: ago(40) }, now: NOW });
  assert.match(text, /^Last pass 11:20; a pass is overdue: is the `\/loop \/swe-factory:shift` session still running, and the Mac awake\?\n/);
  assert.match(text, /^acme\/app: your gh login can't reach it$/m);
  assert.match(renderStatus({ repos: [{ repo: "a/b", builds: [], waits: [] }], now: NOW }), /^No pass has run yet/);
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

test("status: a stuck status followed by an environment status shows the environment failure", () => {
  const env = { status: "environment", mode: "build", reason: "node: node --version failed", tool: "node", command: "node --version", output: "node: command not found" };
  const stuck = [
    issue(4, ["spec:stuck"], [marked({ status: "stuck", reason: "pick a name" }, ago(200)), marked(env, ago(100))]),
    issue(5, ["spec:stuck"], [marked(env, ago(100))]),
  ];
  assert.deepEqual(ownerWaits({ stuck, prs: [] }).map((w) => w.why), ["environment failure: node: node - -version failed", "environment failure: node: node - -version failed"]);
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
  assert.equal(s.stdout, "No repos yet: run `/swe-factory:shift add <owner/repo>`\n");

  spawnSync(process.execPath, [script, "add", "acme/app"], { env });
  const lock = spawnSync(process.execPath, [script, "lock", "--pid", String(process.pid)], { env, encoding: "utf8" });
  assert.equal(JSON.parse(lock.stdout).acquired, true);
  spawnSync(process.execPath, [script, "unlock", "--pid", String(process.pid)], { env });
  const t = spawnSync(process.execPath, [script, "status", "--status", passFile], { env, encoding: "utf8" });
  assert.equal(t.status, 0, t.stderr);
  const lines = t.stdout.split("\n");
  assert.match(lines[0], /^Last pass \d\d:\d\d; next pass about \d\d:\d\d\.$/);
  assert.doesNotMatch(t.stdout, /install/);
  assert.ok(t.stdout.includes("    #3 in the cloud since"), t.stdout);
});

test("trusted statuses carry a status's PR number", () => {
  const [s] = trustedStatuses({ comments: [marked({ status: "stuck", pr: 12 }, ago(1))] });
  assert.equal(s.pr, 12);
  assert.equal(trustedStatuses({ comments: [marked({ status: "stuck", pr: "x" }, ago(1))] })[0].pr, null);
});

test("supervise: the reader's login is pass.json's, else the shift's own gh api user, asked once and only when needed", () => {
  assert.equal(readerLogin({ login: "owner" })(), "owner");
  const dir = mkdtempSync(join(tmpdir(), "supervise-gh-"));
  const bin = join(dir, "gh");
  const count = join(dir, "calls");
  writeFileSync(bin, `#!/bin/sh\necho x >> ${count}\n[ "$2" = user ] && echo owner && exit 0\nexit 1\n`, { mode: 0o755 });
  const get = readerLogin({}, { ...process.env, SHIP_GH: bin });
  assert.equal(get(), "owner");
  assert.equal(get(), "owner");
  assert.equal(readFileSync(count, "utf8").trim().split("\n").length, 1);
  writeFileSync(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.equal(readerLogin({}, { ...process.env, SHIP_GH: bin })(), null);
});

test("status: the specs the Build cap holds back, priority:high first, then the oldest", () => {
  assert.deepEqual(queuedLines([]), []);
  assert.deepEqual(queuedLines([{ number: 9, labels: [] }, { number: 4, labels: [{ name: "spec:queued" }] }, { number: 12, labels: ["priority:high"] }]),
    ["  Queued (3), over the build cap: #12, #4, #9"]);
  const text = renderStatus({ repos: [{ repo: "acme/app", builds: [], waits: [], queued: [{ number: 4, labels: [] }] }], now: NOW });
  assert.match(text, /^acme\/app\n  Queued \(1\), over the build cap: #4$/m);
  assert.doesNotMatch(text, /nothing building/);
});
