// node --test skills/shift/scripts/snapshot.test.mjs
process.env.TZ = "UTC";
import { test } from "node:test";
import assert from "node:assert/strict";
import { stuckQuestion, snapshotDoc, snapshotComment, writeSnapshot, exposesPrivate } from "./snapshot.mjs";
import { parseConfig } from "./config.mjs";
import { validSnapshot, shiftSnapshot, isShiftHome, SHIFT_HOME_MARK as SHIFT_HOME_MARKER } from "../../dashboard/scripts/board.mjs";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const NOW = new Date("2026-12-08T12:00:00Z");
const ago = (h) => new Date(NOW.getTime() - h * 3600_000).toISOString();

// --- the Stuck section's crucial question

const BODY = [
  "## Summary", "Does things.", "",
  "## Stuck",
  "The build stopped on a crucial question.",
  "**Question:** Should old rows be dropped or migrated?",
  "**Category:** Irreversible data changes",
  "**Options:**",
  "- **A** Migrate them (recommended): keeps every row",
  "- **B** Drop them: faster",
  "Tickets left unbuilt: #12.",
  "",
  "<!-- pr-review:start -->", "- **Q:** not this", "<!-- pr-review:end -->",
].join("\n");

test("stuckQuestion: the question, its category and its options, the recommended one marked", () => {
  assert.deepEqual(stuckQuestion(BODY), {
    question: "Should old rows be dropped or migrated?",
    category: "Irreversible data changes",
    options: [
      { key: "a", text: "Migrate them: keeps every row", recommended: true },
      { key: "b", text: "Drop them: faster", recommended: false },
    ],
  });
});

test("stuckQuestion: unmarked options take the first as recommended, keyed by place", () => {
  const body = "### Stuck\nShould we X? crucial (Security and access)\nOptions:\n1. Keep the check\n2. Drop it\n\n### Decisions\n- 1. ignored";
  assert.deepEqual(stuckQuestion(body), {
    question: "Should we X? crucial (Security and access)",
    category: "Security and access",
    options: [{ key: "1", text: "Keep the check", recommended: true }, { key: "2", text: "Drop it", recommended: false }],
  });
});

test("stuckQuestion: a section it can't read gives its first line and no options; none gives null", () => {
  assert.deepEqual(stuckQuestion("## Stuck\nA red check after two rounds.\n- tried x"), { question: "A red check after two rounds.", category: "", options: [] });
  assert.equal(stuckQuestion("## Summary\nno stuck here"), null);
  assert.equal(stuckQuestion(null), null);
  assert.equal(stuckQuestion("## Stuck\n\n"), null);
});

// --- the snapshot

const config = parseConfig(JSON.stringify({ repos: ["o/a", "o/b"], caps: { day: 1, night: 4 }, hours: { dayStart: "08:00", dayEnd: "20:30" } }));
const state = (over = {}) => ({
  now: NOW, capNow: 1, lastPass: { at: ago(0.1) }, config, notified: {},
  repos: [{ repo: "o/a", issues: [{ number: 3, title: "Three" }], stuck: [{ number: 5, title: "Five" }] }],
  builds: [
    { repo: "o/a", number: 3, host: "mac", since: ago(2), state: "running" },
    { repo: "o/a", number: 4, host: "cloud", since: ago(1), state: "limit", reset: ago(-1) },
    { repo: "o/a", number: 6, host: "cloud", since: ago(1), state: "ready" },
  ],
  events: [
    { event: "recovery", at: ago(24), repo: "o/a", number: 5, did: "resume", cause: "crashed", why: "its session ended" },
    { event: "recovery", at: ago(24 * 8), repo: "o/a", number: 5, did: "nudge", cause: "stalled", why: "old" },
    { event: "dispatched", at: ago(1), repo: "o/a", number: 3 },
  ],
  decisions: [{ repo: "o/a", number: 5, at: ago(3), why: "crucial (Security and access): who sees it", pr: 9, body: BODY }],
  copies: [{ repo: "o/a", pr: 9, state: "ready" }, { repo: "o/a", pr: 10, state: "preparing" }],
  ...over,
});

test("snapshotDoc: every field of the dashboard's contract, and the dashboard reads it", () => {
  const doc = snapshotDoc(state());
  assert.ok(validSnapshot(doc), "validSnapshot accepts it");
  assert.equal(doc.passAt, ago(0.1));
  assert.equal(doc.nextPassAt, new Date(Date.parse(ago(0.1)) + 600_000).toISOString());
  assert.deepEqual(doc.cap, { now: 1, day: 1, night: 4, dayHours: [8, 20] });
  assert.deepEqual(doc.token, { ok: true, expiresAt: null, unreachable: ["o/b"] });
  assert.deepEqual(doc.builds, [
    { repo: "o/a", spec: 3, title: "Three", host: "mac", startedAt: ago(2), state: "running" },
    { repo: "o/a", spec: 4, title: "", host: "cloud", startedAt: ago(1), state: "limit", resumesAt: ago(-1) },
  ]);
  assert.deepEqual(doc.recoveries, [{ repo: "o/a", spec: 5, at: ago(24), cause: "crashed", action: "resumed", outcome: "its session ended" }]);
  assert.deepEqual(doc.decisions, [{
    repo: "o/a", spec: 5, pr: 9, question: "Should old rows be dropped or migrated?", category: "Irreversible data changes",
    options: [{ key: "a", text: "Migrate them: keeps every row", recommended: true }, { key: "b", text: "Drop them: faster", recommended: false }],
    since: ago(3),
  }]);
  assert.deepEqual(doc.tryCopies, [{ repo: "o/a", pr: 9, command: "/ship:shift try o/a#9" }]);
});

test("snapshotDoc: a decision without a readable Stuck section is its status reason, with no options", () => {
  const doc = snapshotDoc(state({ decisions: [{ repo: "o/a", number: 5, at: ago(3), why: "crucial (Money): pay?", pr: null, body: null }] }));
  assert.deepEqual(doc.decisions, [{ repo: "o/a", spec: 5, pr: null, question: "crucial (Money): pay?", category: "Money", options: [], since: ago(3) }]);
  assert.ok(validSnapshot(doc));
});

test("snapshotDoc: a failing token, and no last pass yet (now stands in)", () => {
  const doc = snapshotDoc(state({ notified: { token: { state: "expired" } }, lastPass: null, decisions: [], copies: [] }));
  assert.equal(doc.token.ok, false);
  assert.equal(doc.passAt, NOW.toISOString());
  assert.ok(validSnapshot(doc));
});


// --- the snapshot comment on the home repo's Ship shift issue

const MARKED = /^<!-- ship:shift-snapshot (.*?) -->\n/s;
const parsed = (body) => JSON.parse(body.match(MARKED)[1]);

test("snapshotComment: the marker holds the document; text with --> or -- can't close it, and JSON.parse undoes the escape", () => {
  const doc = snapshotDoc(state({ events: [{ event: "recovery", at: ago(1), repo: "o/a", number: 5, did: "resume", cause: "a --> b -- c --- d", why: "x-->y" }] }));
  const body = snapshotComment(doc);
  assert.ok(body.startsWith("<!-- ship:shift-snapshot {"));
  assert.equal(body.indexOf("-->"), body.indexOf(" -->\n") + 1, "the only --> closes the marker");
  assert.equal(body.match(MARKED)[1].includes("--"), false);
  assert.deepEqual(parsed(body), doc);
  assert.ok(validSnapshot(parsed(body)));
});

test("snapshotComment: over GitHub's limit, the oldest recoveries go first, the rest kept in order; nothing fits → null", () => {
  const recovery = (h, why) => ({ event: "recovery", at: ago(h), repo: "o/a", number: 5, did: "resume", cause: "crashed", why });
  const long = "x".repeat(150);
  const doc = snapshotDoc(state({ events: [recovery(5, `b${long}`), recovery(50, `a${long}`), recovery(1, `c${long}`)] }));
  const full = snapshotComment(doc);
  assert.deepEqual(parsed(full), doc);
  const oneLess = snapshotComment(doc, full.length - 1);
  assert.ok(oneLess.length <= full.length - 1);
  assert.deepEqual(parsed(oneLess).recoveries.map((r) => r.outcome[0]), ["b", "c"]);
  const twoLess = snapshotComment(doc, oneLess.length - 1);
  assert.deepEqual(parsed(twoLess).recoveries.map((r) => r.outcome[0]), ["c"]);
  assert.ok(validSnapshot(parsed(twoLess)));
  assert.equal(snapshotComment(doc, 100), null);
  assert.ok(snapshotComment(doc).length <= 65536);
});

test("snapshotComment round trip: the dashboard's shiftSnapshot reads back the document the shift wrote", () => {
  const doc = snapshotDoc(state());
  const withText = { ...doc, builds: doc.builds.map((b) => ({ ...b, title: "a -- b --> <!-- x" })) };
  const comment = { id: 1, user: { login: "Owner" }, body: snapshotComment(withText), created_at: ago(1), updated_at: ago(0) };
  assert.deepEqual(shiftSnapshot([comment], "owner"), { exists: true, data: withText });
  assert.ok(validSnapshot(withText));
});

// A GitHub in memory behind gh(args, input), as `gh api` answers the calls writeSnapshot makes:
// issues and comments as the API lists them, the writes applied.
function fakeGitHub({ login = "owner", issues = [], comments = {}, fail = [] } = {}) {
  const calls = [];
  let next = 100;
  const gh = (args, input) => {
    const path = args.find((x) => /^(repos\/|user$)/.test(x)).replace(/\?.*$/, "");
    const method = args.includes("PATCH") ? "PATCH" : input != null ? "POST" : "GET";
    calls.push({ method, path, input: input == null ? undefined : JSON.parse(input) });
    if (fail.includes(`${method} ${path}`)) return { status: 1, stdout: "" };
    const lines = (xs) => ({ status: 0, stdout: xs.map((x) => JSON.stringify(x) + "\n").join("") });
    let m;
    if (path === "user") return { status: 0, stdout: `${login}\n` };
    if ((m = path.match(/^repos\/o\/a\/issues$/))) {
      if (method === "GET") return lines(issues.map((i) => ({ number: i.number, user: i.user, body: i.body, pr: !!i.pr })));
      const issue = { number: next++, user: login, ...JSON.parse(input) };
      issues.push(issue);
      return { status: 0, stdout: `${issue.number}\n` };
    }
    if ((m = path.match(/^repos\/o\/a\/issues\/(\d+)\/comments$/))) {
      const list = (comments[m[1]] ??= []);
      if (method === "GET") return lines(list.map((c) => ({ id: c.id, user: c.user, body: c.body })));
      list.push({ id: next++, user: login, body: JSON.parse(input).body });
      return { status: 0, stdout: `${list.at(-1).id}\n` };
    }
    if ((m = path.match(/^repos\/o\/a\/issues\/comments\/(\d+)$/)) && method === "PATCH") {
      const c = Object.values(comments).flat().find((x) => x.id === Number(m[1]));
      if (!c) return { status: 1, stdout: "" };
      c.body = JSON.parse(input).body;
      return { status: 0, stdout: `${c.id}\n` };
    }
    return { status: 1, stdout: "" };
  };
  return { gh, calls, issues, comments };
}
const BODY_1 = "<!-- ship:shift-snapshot {\"passAt\":\"1\"} -->\nfirst\n";
const BODY_2 = "<!-- ship:shift-snapshot {\"passAt\":\"2\"} -->\nsecond\n";
const snapshotsOn = (comments, n) => (comments[n] ?? []).filter((c) => c.body.startsWith("<!-- ship:shift-snapshot "));

test("writeSnapshot: with no Ship shift issue it creates one, titled, explained and marked, and posts the comment", () => {
  const hub = fakeGitHub();
  assert.deepEqual(writeSnapshot("o/a", BODY_1, hub.gh), { issue: 100, comment: 101, edited: false });
  assert.equal(hub.issues.length, 1);
  assert.equal(hub.issues[0].title, "Ship shift");
  assert.ok(hub.issues[0].body.includes(SHIFT_HOME_MARKER));
  assert.match(hub.issues[0].body, /snapshot/i);
  assert.ok(isShiftHome({ state: "open", user: { login: "owner" }, body: hub.issues[0].body }, "owner"), "the dashboard finds the issue it created");
  assert.deepEqual(snapshotsOn(hub.comments, 100).map((c) => c.body), [BODY_1]);
});

test("writeSnapshot: two passes leave exactly one snapshot comment, edited in place by the second", () => {
  const hub = fakeGitHub();
  writeSnapshot("o/a", BODY_1, hub.gh);
  assert.deepEqual(writeSnapshot("o/a", BODY_2, hub.gh), { issue: 100, comment: 101, edited: true });
  assert.equal(hub.issues.length, 1, "the issue is reused");
  assert.deepEqual(snapshotsOn(hub.comments, 100).map((c) => [c.id, c.body]), [[101, BODY_2]]);
});

test("writeSnapshot: an issue by another author or without the marker is ignored, never found by title", () => {
  const issues = [
    { number: 1, user: "mallory", title: "Ship shift", body: `x ${SHIFT_HOME_MARKER}` },
    { number: 2, user: "owner", title: "Ship shift", body: "no marker" },
    { number: 3, user: "owner", title: "Ship shift", body: `marked ${SHIFT_HOME_MARKER}`, pr: true },
  ];
  const hub = fakeGitHub({ issues, comments: { 1: [{ id: 7, user: "mallory", body: BODY_1 }] } });
  assert.equal(writeSnapshot("o/a", BODY_2, hub.gh).issue, 100);
  assert.equal(hub.issues.length, 4);
  assert.deepEqual(hub.comments[1], [{ id: 7, user: "mallory", body: BODY_1 }]);
});

test("writeSnapshot: on its own issue, another author's snapshot comment is left and the shift posts its own", () => {
  const issues = [{ number: 4, user: "Owner", title: "Anything", body: `${SHIFT_HOME_MARKER}\nhi` }];
  const hub = fakeGitHub({ issues, comments: { 4: [{ id: 8, user: "mallory", body: BODY_1 }, { id: 9, user: "owner", body: "plain" }] } });
  assert.deepEqual(writeSnapshot("o/a", BODY_2, hub.gh), { issue: 4, comment: 100, edited: false });
  assert.deepEqual(hub.comments[4].map((c) => c.body), [BODY_1, "plain", BODY_2]);
  assert.deepEqual(writeSnapshot("o/a", BODY_1, hub.gh), { issue: 4, comment: 100, edited: true });
  assert.deepEqual(hub.comments[4].map((c) => c.body), [BODY_1, "plain", BODY_1]);
});

test("writeSnapshot: each failed call is a fixed why, never GitHub's text", () => {
  for (const [fail, why] of [
    ["GET user", "couldn't read the token's login"],
    ["GET repos/o/a/issues", "couldn't list o/a's issues"],
    ["POST repos/o/a/issues", "couldn't create the Ship shift issue in o/a"],
    ["GET repos/o/a/issues/100/comments", "couldn't read the Ship shift issue's comments"],
    ["POST repos/o/a/issues/100/comments", "couldn't post the snapshot comment"],
  ]) {
    assert.deepEqual(writeSnapshot("o/a", BODY_1, fakeGitHub({ fail: [fail] }).gh), { why }, fail);
  }
  const hub = fakeGitHub();
  writeSnapshot("o/a", BODY_1, hub.gh);
  const again = fakeGitHub({ issues: hub.issues, comments: hub.comments, fail: ["PATCH repos/o/a/issues/comments/101"] });
  assert.deepEqual(writeSnapshot("o/a", BODY_2, again.gh), { why: "couldn't edit the snapshot comment" });
});

// --- a public home repo never carries private repos' builds

// gh answering `repos/<r> --jq .private` from a map (a repo missing from it fails).
const visibility = (map) => {
  const calls = [];
  const gh = (args) => {
    const repo = args[0].replace(/^repos\//, "");
    calls.push(repo);
    return repo in map ? { status: 0, stdout: `${map[repo]}\n` } : { status: 1, stdout: "" };
  };
  return { gh, calls };
};
const PUBLIC_WHY = "o/a is public and the shift manages private repos";

test("exposesPrivate: a private home repo, or a public one with only public managed repos → null", () => {
  const priv = visibility({ "o/a": true });
  assert.equal(exposesPrivate("o/a", ["o/a", "o/b"], priv.gh), null);
  assert.deepEqual(priv.calls, ["o/a"], "a private home needs no other read");
  assert.equal(exposesPrivate("o/a", ["O/A", "o/b"], visibility({ "o/a": false, "o/b": false }).gh), null);
});

test("exposesPrivate: a public home repo with a private managed repo, or one whose visibility can't be read → why", () => {
  assert.equal(exposesPrivate("o/a", ["o/a", "o/b"], visibility({ "o/a": false, "o/b": true }).gh), PUBLIC_WHY);
  assert.equal(exposesPrivate("o/a", ["o/a", "o/b"], visibility({ "o/a": false }).gh), PUBLIC_WHY, "unknown counts as private");
  assert.equal(exposesPrivate("o/a", ["o/a"], visibility({}).gh), "couldn't read o/a's visibility");
});

// --- the command: one line, and the pass goes on

const shiftScript = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");
function runSnapshot(config, ghScript, dir = mkdtempSync(join(tmpdir(), "snapshot-"))) {
  const home = join(dir, "ship");
  mkdirSync(join(home, "shift"), { recursive: true });
  writeFileSync(join(home, "shift", "config.json"), JSON.stringify(config));
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\n${ghScript}\n`, { mode: 0o755 });
  return spawnSync(process.execPath, [shiftScript, "snapshot"], { encoding: "utf8", input: '{"repos":[]}', env: { ...process.env, SHIP_HOME: home, SHIP_GH: gh } });
}

test("cli: snapshot with no home repo (an old config's dashboard link included) prints the install line and calls no gh", () => {
  const out = runSnapshot({ repos: ["o/a"], dashboard: "https://claude.ai/artifact/x" }, "echo called >&2; exit 1");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "No home repo in the config (`/ship:shift install` sets it): no snapshot written.\n");
  assert.equal(out.stderr, "");
});

test("cli: snapshot that can't reach GitHub prints exactly one Snapshot not written line and exits 0", () => {
  const out = runSnapshot({ repos: ["o/a"], home: "o/a" }, "echo 'secret text from github' >&2; exit 1");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "Snapshot not written: couldn't read o/a's visibility\n");
});

// gh as a script over a JSON file of issues and comments: `api` calls only, as writeSnapshot makes them.
const FAKE_GH = `const fs = require("fs"); const f = process.env.FAKE_STATE; const s = JSON.parse(fs.readFileSync(f, "utf8"));
const a = process.argv.slice(2); const path = a.find((x) => /^(repos\\/|user$)/.test(x)).replace(/\\?.*$/, "");
const input = a.includes("--input") ? JSON.parse(fs.readFileSync(0, "utf8")) : null; let m; const out = (x) => process.stdout.write(x + "\\n");
if (path === "user") out("owner");
else if (path.split("/").length === 3) { const p = (s.private ?? {})[path.slice(6)]; if (p == null) process.exit(1); out(p); }
else if (path === "repos/o/a/issues" && !input) s.issues.forEach((i) => out(JSON.stringify({ number: i.number, user: "owner", body: i.body, pr: false })));
else if (path === "repos/o/a/issues") { s.issues.push({ number: 1 + s.issues.length, ...input, comments: [] }); out(s.issues.length); }
else if ((m = path.match(/issues\\/(\\d+)\\/comments$/)) && !input) s.issues[m[1] - 1].comments.forEach((c) => out(JSON.stringify({ id: c.id, user: "owner", body: c.body })));
else if ((m = path.match(/issues\\/(\\d+)\\/comments$/))) { const id = 500 + s.issues[m[1] - 1].comments.length; s.issues[m[1] - 1].comments.push({ id, body: input.body }); out(id); }
else if ((m = path.match(/issues\\/comments\\/(\\d+)$/))) { s.issues.flatMap((i) => i.comments).find((c) => c.id == m[1]).body = input.body; out(m[1]); }
else process.exit(1);
fs.writeFileSync(f, JSON.stringify(s));`;

test("cli: two passes post the snapshot comment, then edit it: one issue, one comment the dashboard reads", () => {
  const dir = mkdtempSync(join(tmpdir(), "snapshot-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ issues: [], private: { "o/a": false } }));
  writeFileSync(join(dir, "fake-gh.cjs"), FAKE_GH);
  const script = `FAKE_STATE=${state} exec "${process.execPath}" ${join(dir, "fake-gh.cjs")} "$@"`;
  const first = runSnapshot({ repos: ["o/a"], home: "o/a" }, script, dir);
  assert.equal(first.stdout, "Snapshot written to o/a#1 (comment 500, posted).\n", first.stderr);
  const second = runSnapshot({ repos: ["o/a"], home: "o/a" }, script, dir);
  assert.equal(second.stdout, "Snapshot written to o/a#1 (comment 500, edited).\n", second.stderr);
  const { issues } = JSON.parse(readFileSync(state, "utf8"));
  assert.equal(issues.length, 1);
  assert.equal(issues[0].comments.length, 1);
  assert.ok(validSnapshot(JSON.parse(issues[0].comments[0].body.match(MARKED)[1])));
});

test("cli: a public home repo with a private managed repo writes nothing and says so", () => {
  const dir = mkdtempSync(join(tmpdir(), "snapshot-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ issues: [], private: { "o/a": false, "o/b": true } }));
  writeFileSync(join(dir, "fake-gh.cjs"), FAKE_GH);
  const script = `FAKE_STATE=${state} exec "${process.execPath}" ${join(dir, "fake-gh.cjs")} "$@"`;
  const out = runSnapshot({ repos: ["o/a", "o/b"], home: "o/a" }, script, dir);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "Snapshot not written: o/a is public and the shift manages private repos\n");
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).issues, [], "no issue or comment");
});
