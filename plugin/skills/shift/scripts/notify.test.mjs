// node --test skills/shift/scripts/notify.test.mjs
process.env.TZ = "UTC";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tokenState, checkToken, isDecision, decisionWaits, notifyPlan, tokenPlan, notificationArgv, holdForToken, tokenFailing, NOTIFY_SCRIPT, STARTS, pushMessage, decisionCategory, decisionKind } from "./notify.mjs";
import { renderStatus, tokenLines } from "./supervise.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");
const NOW = new Date("2026-12-08T12:00:00Z");
const ago = (min) => new Date(NOW.getTime() - min * 60_000).toISOString();
const marked = (json, created_at, author_association = "OWNER") => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\ntext`, created_at, author_association });
const stuckIssue = (number, reason, at = ago(30), association = "OWNER") => ({ number, labels: [{ name: "spec:stuck" }], comments: [marked({ status: "stuck", reason }, at, association)] });

// --- the token's health

// A gh stand-in for checkToken ($SHIP_GH): records its arguments, then runs `body`.
function fakeGh(body) {
  const dir = mkdtempSync(join(tmpdir(), "shift-gh-"));
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/bin/sh\necho "$@" > "${dir}/args"\n${body}\n`, { mode: 0o755 });
  return { bin, args: () => readFileSync(join(dir, "args"), "utf8") };
}
const NOT_LOGGED_IN = `echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2; exit 4`;

test("token: a check that succeeds is ok; gh with no login is missing; a 401 is expired", () => {
  assert.deepEqual(tokenState({ hasToken: true, status: 0, stderr: "" }), { state: "ok", why: "" });
  assert.deepEqual(tokenState({ hasToken: false }), { state: "missing", why: "gh isn't logged in" });
  assert.equal(tokenState({ hasToken: true, status: 1, stderr: "gh: Bad credentials (HTTP 401)\n" }).state, "expired");
  assert.equal(tokenState({ hasToken: true, status: 1, stderr: "HTTP 401: Unauthorized" }).state, "expired");
});

test("token: checkToken asks the owner's gh login (`gh api user`), with no GH_TOKEN needed", () => {
  const ok = fakeGh("echo octocat");
  const env = { PATH: process.env.PATH, SHIP_GH: ok.bin };
  assert.deepEqual(checkToken(env), { state: "ok", why: "" });
  assert.equal(ok.args(), "api user --jq .login\n");
  assert.deepEqual(checkToken({ ...env, SHIP_GH: fakeGh(NOT_LOGGED_IN).bin }), { state: "missing", why: "gh isn't logged in" });
  assert.deepEqual(checkToken({ ...env, SHIP_GH: fakeGh(`echo "error: not logged in to github.com" >&2; exit 1`).bin }).state, "missing");
  const expired = checkToken({ ...env, SHIP_GH: fakeGh(`echo "gh: Bad credentials (HTTP 401)" >&2; exit 1`).bin });
  assert.deepEqual(expired, { state: "expired", why: "gh: Bad credentials (HTTP 401)" });
  assert.equal(checkToken({ ...env, SHIP_GH: fakeGh(`echo "error connecting to api.github.com" >&2; exit 1`).bin }).state, "unknown");
});

test("token: another failure (the network, GitHub down) is unknown, not a token failure", () => {
  const s = tokenState({ hasToken: true, status: 1, stderr: "error connecting to api.github.com\n" });
  assert.equal(s.state, "unknown");
  assert.equal(s.why, "error connecting to api.github.com");
});

test("token: the reason never carries a token-shaped string", () => {
  const s = tokenState({ hasToken: true, status: 1, stderr: "gh: bad github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz (HTTP 401)" });
  assert.ok(!s.why.includes("github_pat_11ABCDEFG"), s.why);
});

test("token: notifies on the first failing check, not again while it keeps failing, and again after it worked", () => {
  const first = tokenPlan({}, { state: "expired", why: "HTTP 401" }, NOW);
  assert.equal(first.send.length, 1);
  assert.equal(first.send[0].title, "Ship: the shift's GitHub login failed");
  assert.match(first.send[0].message, /expired/);
  assert.match(first.send[0].message, /gh auth login/);
  assert.equal(tokenPlan({}, { state: "missing", why: "gh isn't logged in" }, NOW).send[0].message, "gh isn't logged in: nothing is dispatched. Run gh auth login.");
  assert.equal(first.next.token.state, "expired");
  assert.equal(first.next.token.since, NOW.toISOString());

  const later = new Date(NOW.getTime() + 600_000);
  const again = tokenPlan(first.next, { state: "expired", why: "HTTP 401" }, later);
  assert.equal(again.send.length, 0);
  assert.equal(again.next.token.since, NOW.toISOString(), "the episode keeps its start");

  const missing = tokenPlan(again.next, { state: "missing", why: "no token" }, later);
  assert.equal(missing.send.length, 0, "missing after expired is the same episode");

  const ok = tokenPlan(missing.next, { state: "ok", why: "" }, later);
  assert.equal(ok.send.length, 0);
  assert.equal(ok.next.token.state, "ok");
  assert.equal(tokenPlan(ok.next, { state: "expired", why: "HTTP 401" }, later).send.length, 1, "a new episode notifies");
});

test("token: an unknown check keeps the last state and notifies nothing", () => {
  const failing = { token: { state: "expired", since: ago(20), why: "HTTP 401" } };
  assert.deepEqual(tokenPlan(failing, { state: "unknown", why: "offline" }, NOW), { send: [], next: failing });
  assert.deepEqual(tokenPlan({}, { state: "unknown", why: "offline" }, NOW).send, []);
});

test("token: a failing one holds the pass's starts: no dispatch, no copy, no recovery", () => {
  const failing = { token: { state: "missing", since: ago(5), why: "no token" } };
  assert.equal(tokenFailing(failing), true);
  assert.equal(tokenFailing({ token: { state: "ok" } }), false);
  assert.equal(tokenFailing({}), false);
  const plan = { cap: 4, inFlight: 1, dispatch: [{ repo: "a/b", number: 1 }], uncommented: [], skipped: [] };
  assert.deepEqual(holdForToken(plan, failing), { ...plan, dispatch: [], token: "missing" });
  assert.equal(holdForToken(plan, {}), plan);
  const copies = { prepare: [{ pr: 1 }], refresh: [{ pr: 2 }], remove: [{ pr: 3 }] };
  assert.deepEqual(holdForToken(copies, failing), { ...copies, prepare: [], refresh: [], token: "missing" });
  const recoveries = { recover: [{ number: 7 }], report: [{ number: 8 }] };
  assert.deepEqual(holdForToken(recoveries, failing), { ...recoveries, recover: [], token: "missing" });
});

// --- crucial decisions waiting

test("decision: a stuck reason naming a crucial question, a person's sign-off or the spec is a decision", () => {
  for (const r of ["crucial (security and access): who may see drafts", "contradicts the spec's 'no new deps'", "needs-person finding: auth change", "crucial (money or the outside world): needs sign-off", "a decision for the owner: which store", "question: drop the old table?"]) {
    assert.equal(isDecision(r), true, r);
  }
});

test("decision: a mechanical stuck reason is not", () => {
  for (const r of ["depends on #315, which is stuck", "red check after 2 fix rounds", "review head mismatch", "ticket #12 couldn't be built", "session check: ship plugin missing", ""]) {
    assert.equal(isDecision(r), false, r);
  }
});

test("decision: the stuck specs waiting on one, keyed by repo, number and the stuck comment's time; untrusted comments don't count", () => {
  const repos = [{ repo: "acme/app", stuck: [stuckIssue(4, "crucial (data): drop the column?"), stuckIssue(5, "red check after 2 fix rounds"), stuckIssue(6, "crucial (x): y", ago(10), "NONE")] }];
  assert.deepEqual(decisionWaits(repos), [{ key: "acme/app#4", repo: "acme/app", number: 4, at: ago(30), why: "crucial (data): drop the column?" }]);
});

test("decision: a later environment status replaces the stuck decision: nothing to notify", () => {
  const issue = stuckIssue(4, "crucial (data): drop the column?", ago(60));
  issue.comments.push(marked({ status: "environment", reason: "node: node --version failed" }, ago(30)));
  assert.deepEqual(decisionWaits([{ repo: "acme/app", stuck: [issue] }]), []);
});

test("decision: notified once per decision, not every pass; a new stuck on the same spec is a new one", () => {
  const repos = [{ repo: "acme/app", stuck: [stuckIssue(4, "crucial (data): drop the column?")] }];
  const first = notifyPlan({}, repos);
  assert.equal(first.send.length, 1);
  assert.equal(first.send[0].title, "Ship: a decision waits for you");
  assert.match(first.send[0].message, /^acme\/app#4: crucial \(data\): drop the column\?$/);
  assert.equal(notifyPlan(first.next, repos).send.length, 0);
  const restuck = [{ repo: "acme/app", stuck: [stuckIssue(4, "crucial (data): still?", ago(1))] }];
  assert.equal(notifyPlan(first.next, restuck).send.length, 1);
});

test("decision: a settled one is forgotten; a repo left out of the pass keeps what was notified", () => {
  const prev = { decisions: { "acme/app#4": ago(30), "acme/other#9": ago(50) } };
  const { next } = notifyPlan(prev, [{ repo: "acme/app", stuck: [] }]);
  assert.deepEqual(next.decisions, { "acme/other#9": ago(50) });
});

test("decision: the token state is kept when decisions are planned", () => {
  const prev = { token: { state: "expired", since: ago(5) }, decisions: {} };
  assert.deepEqual(notifyPlan(prev, []).next.token, prev.token);
});

test("decision: the message is one short line, with no line break or markup", () => {
  const repos = [{ repo: "acme/app", stuck: [stuckIssue(4, "crucial: a\nb <!-- c -->" + "x".repeat(300))] }];
  const [n] = notifyPlan({}, repos).send;
  assert.ok(!n.message.includes("\n"));
  assert.ok(!n.message.includes("<"));
  assert.ok(n.message.length <= 160, n.message.length);
});

// --- the phone message (PushNotification)

test("push: a decision's phone message leads with what to do and carries only the repo, number and category", () => {
  const repos = [{ repo: "acme/app", stuck: [stuckIssue(4, "crucial (Data migration): drop the column? <!-- ghp_abcdefghijklmnop123 -->")] }];
  const [n] = notifyPlan({}, repos).send;
  assert.equal(n.push, "Decide acme/app#4: a crucial question (data migration) waits on the Ship dashboard.");
  assert.doesNotMatch(n.push, /column|ghp_|<!--/);
});

test("push: a category that isn't a few plain words is left out, and the message stays one line under 200 characters", () => {
  for (const reason of ["crucial (<b>x</b>): y", "crucial (a`b): y", "crucial (" + "x".repeat(60) + "): y"]) {
    const [n] = notifyPlan({}, [{ repo: "acme/app", stuck: [stuckIssue(4, reason)] }]).send;
    assert.equal(n.push, "Decide acme/app#4: a crucial question waits on the Ship dashboard.", reason);
  }
  const long = pushMessage({ kind: "decision", repo: `${"o".repeat(39)}/${"r".repeat(100)}`, number: 1234567890, wait: { kind: "question", category: "c".repeat(40) } });
  assert.ok(long.length < 200 && !long.includes("\n"), long.length);
  assert.equal(decisionCategory("crucial (scope): which?"), "scope");
  assert.equal(pushMessage({ kind: "decision", repo: "not a repo", number: 4 }), null);
});

test("push: the message names the real kind of wait: a crucial question, a review finding for a person, a sign-off", () => {
  const push = (reason) => notifyPlan({}, [{ repo: "acme/app", stuck: [stuckIssue(4, reason)] }]).send[0].push;
  assert.equal(push("crucial (scope): which archive?"), "Decide acme/app#4: a crucial question (scope) waits on the Ship dashboard.");
  assert.equal(push("needs-person finding: F2 the cache key\nnext line"), "Decide acme/app#4: a review finding that needs a person waits on the Ship dashboard.");
  assert.equal(push("crucial (security and access): needs sign-off"), "Decide acme/app#4: a sign-off (security and access) waits on the Ship dashboard.");
  assert.equal(push("choose between the two layouts"), "Decide acme/app#4: a decision waits on the Ship dashboard.");
  assert.deepEqual(decisionKind("contradicts the spec's 'x': needs a person"), { kind: "finding", category: null });
});

test("push: one per failing-login episode, as the desktop notification", () => {
  const first = tokenPlan({}, { state: "expired", why: "HTTP 401" }, NOW);
  assert.equal(first.send[0].push, "Run gh auth login: the shift's gh login expired, so it starts nothing.");
  assert.equal(tokenPlan({}, { state: "missing", why: "" }, NOW).send[0].push, "Run gh auth login: the shift's gh isn't logged in, so it starts nothing.");
  assert.equal(tokenPlan(first.next, { state: "expired", why: "HTTP 401" }, NOW).send.length, 0);
});

// --- raising it on the Mac

test("notification: osascript gets the text as arguments, never inside the script it runs", () => {
  const argv = notificationArgv({ title: 'T "x"', message: 'say "hi" & do shell script "rm -rf ~"' });
  assert.equal(argv[0], "/usr/bin/osascript");
  assert.deepEqual(argv.slice(1, 3), ["-e", NOTIFY_SCRIPT]);
  assert.deepEqual(argv.slice(3), ['T "x"', 'say "hi" & do shell script "rm -rf ~"']);
  assert.ok(!NOTIFY_SCRIPT.includes("hi"));
  assert.match(NOTIFY_SCRIPT, /on run argv/);
});

// --- status

test("status: a failing login is said first, then the rest", () => {
  const text = renderStatus({ repos: [{ repo: "acme/app", builds: [], waits: [] }], lastPass: { at: ago(4) }, now: NOW, token: { state: "expired", since: ago(30), why: "HTTP 401" } });
  const lines = text.split("\n");
  assert.equal(lines[0], "The shift's GitHub login failed at 11:30 (expired: HTTP 401): no pass dispatches until it works. Run `gh auth login` on the Mac.");
  assert.match(lines[1], /^Last pass 11:56; next pass about 12:06\.$/);
  assert.match(text, /acme\/app: nothing building/);
});

test("status: a working or never-checked token says nothing", () => {
  assert.deepEqual(tokenLines(null, NOW), []);
  assert.deepEqual(tokenLines({ state: "ok" }, NOW), []);
  assert.equal(tokenLines({ state: "missing", since: ago(3), why: "gh isn't logged in" }, NOW)[0], "The shift's GitHub login failed at 11:57 (missing: gh isn't logged in): no pass dispatches until it works. Run `gh auth login` on the Mac.");
});

// --- the command line

const run = (args, home, input = "", env = {}) => spawnSync(process.execPath, [script, ...args], { input, encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, SHIP_HOME: join(home, ".ship"), SHIP_NO_NOTIFY: "1", ...env } });

test("cli: `token` with gh not logged in records the failure, notifies once, and queue then dispatches nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-notify-"));
  const loggedOut = { SHIP_GH: fakeGh(NOT_LOGGED_IN).bin };
  const first = run(["token"], home, "", loggedOut);
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.state, "missing");
  assert.equal(out.notified, true);
  assert.deepEqual(out.push, ["Run gh auth login: the shift's gh isn't logged in, so it starts nothing."]);
  const file = join(home, ".ship", "shift", "notified.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const second = JSON.parse(run(["token"], home, "", loggedOut).stdout);
  assert.deepEqual([second.notified, second.push], [false, []]);

  writeFileSync(join(home, ".ship", "shift", "config.json"), JSON.stringify({ repos: ["acme/app"] }));
  const pass = { repos: [{ repo: "acme/app", shipping: "", issues: [{ number: 1, title: "x", labels: [{ name: "spec:ready" }], created_at: ago(60), comments: [] }] }] };
  const q = run(["queue"], home, JSON.stringify(pass));
  assert.equal(q.status, 0, q.stderr);
  const plan = JSON.parse(q.stdout);
  assert.deepEqual(plan.dispatch, []);
  assert.equal(plan.token, "missing");
});

test("cli: `token` checks the owner's gh login, and never prints a token", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-notify-"));
  const gh = fakeGh(`echo "gh: Bad credentials (HTTP 401)" >&2; exit 1`);
  const r = run(["token"], home, "", { SHIP_GH: gh.bin, GH_TOKEN: "github_pat_SECRET0123456789abcdef" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes("SECRET") && !r.stderr.includes("SECRET"));
  assert.equal(JSON.parse(r.stdout).state, "expired");
  assert.ok(!readFileSync(join(home, ".ship", "shift", "notified.json"), "utf8").includes("SECRET"));
  assert.equal(gh.args(), "api user --jq .login\n");
  const ok = run(["token"], home, "", { SHIP_GH: fakeGh("echo octocat").bin });
  assert.deepEqual([JSON.parse(ok.stdout).ok, JSON.parse(ok.stdout).state], [true, "ok"]);
});

test("cli: `notify` notifies each crucial decision once", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-notify-"));
  const pass = JSON.stringify({ repos: [{ repo: "acme/app", stuck: [stuckIssue(4, "crucial (data): drop it?")] }] });
  const first = JSON.parse(run(["notify"], home, pass).stdout);
  assert.deepEqual(first.sent.map((s) => s.message), ["acme/app#4: crucial (data): drop it?"]);
  assert.deepEqual(first.push, ["Decide acme/app#4: a crucial question (data) waits on the Ship dashboard."]);
  assert.equal(first.waiting, 1);
  const again = JSON.parse(run(["notify"], home, pass).stdout);
  assert.deepEqual([again.sent, again.push], [[], []]);
});

test("cli: while the login fails, shift.mjs refuses every start (prepare-copy), and recover acts on nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-notify-"));
  assert.equal(run(["token"], home, "", { SHIP_GH: fakeGh(NOT_LOGGED_IN).bin }).status, 0);
  assert.deepEqual(STARTS, ["prepare-copy"]);
  const r0 = run(["prepare-copy", "--repo", "acme/app", "--pr", "4"], home);
  assert.equal(r0.status, 1);
  assert.match(r0.stderr, /^shift: your gh login is missing: prepare-copy starts nothing until it works/);
  // A cloud build quiet for 5 hours would get a nudge; held, none.
  const at = new Date(Date.now() - 300 * 60_000).toISOString();
  const issue = { number: 7, labels: [{ name: "spec:building" }], created_at: at, comments: [{ body: `<!-- night-shift ${JSON.stringify({ status: "dispatched", shift: "shift", host: "cloud", session: "cse_1" })} -->\nx`, created_at: at, author_association: "OWNER" }] };
  const r = run(["recover"], home, JSON.stringify({ repos: [{ repo: "acme/app", issues: [issue], stuck: [], prs: [] }] }));
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.deepEqual(plan.recover, []);
  assert.equal(plan.token, "missing");
});
