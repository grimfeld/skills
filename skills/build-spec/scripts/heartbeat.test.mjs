// node --test skills/build-spec/scripts/heartbeat.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BEAT_MS, openDispatch, withHeartbeat, beatOnce, startHeartbeat, ensureHeartbeat, readState, statePath, run } from "./heartbeat.mjs";
import { statusJson } from "../../shift/scripts/statuses.mjs";

const script = join(fileURLToPath(new URL(".", import.meta.url)), "heartbeat.mjs");
const marker = (json, rest = "\nship: building now in the cloud.") => `<!-- night-shift ${JSON.stringify(json)} -->${rest}`;
const dispatched = { status: "dispatched", shift: "shift", host: "cloud", reason: "label spec:ready", session: "cse_1" };
const comment = (id, json, created_at, { login = "builder", author_association = "MEMBER" } = {}) => ({ id, created_at, author_association, login, body: marker(json) });

test("heartbeat: beats every 20 minutes", () => {
  assert.equal(BEAT_MS, 20 * 60_000);
});

test("heartbeat: the open dispatch is this login's latest trusted dispatched comment with nothing ending it", () => {
  const d = comment(2, dispatched, "2026-12-08T10:00:00Z");
  assert.equal(openDispatch([comment(1, { status: "stuck" }, "2026-12-08T09:00:00Z"), d], "builder").id, 2);
  // Another login's dispatch is never edited; a dispatch by this login without write access isn't one.
  assert.equal(openDispatch([d], "someone-else"), null);
  assert.equal(openDispatch([comment(2, dispatched, "2026-12-08T10:00:00Z", { author_association: "NONE" })], "builder"), null);
  // A report or not-started after it ends it; so does a later dispatch, even another login's.
  for (const status of ["ready", "stuck", "environment", "no-feedback", "not-started"]) {
    assert.equal(openDispatch([d, comment(3, { status }, "2026-12-08T11:00:00Z")], "builder"), null, status);
  }
  assert.equal(openDispatch([d, comment(3, dispatched, "2026-12-08T11:00:00Z", { login: "owner" })], "builder"), null);
  // An untrusted comment after it ends nothing.
  assert.equal(openDispatch([d, comment(3, { status: "ready" }, "2026-12-08T11:00:00Z", { author_association: "NONE" })], "builder").id, 2);
  assert.equal(openDispatch([], "builder"), null);
  assert.equal(openDispatch([d], null), null);
});

test("heartbeat: the marker gains a heartbeat field and keeps everything else, the rest of the body byte for byte", () => {
  const body = marker(dispatched, "\nship: building now in the cloud.\r\n\nmore");
  const next = withHeartbeat(body, "2026-12-08T10:20:00.000Z");
  assert.deepEqual(statusJson(next), { ...dispatched, heartbeat: "2026-12-08T10:20:00.000Z" });
  assert.equal(next.slice(next.indexOf("\n")), "\nship: building now in the cloud.\r\n\nmore");
  // Refreshing replaces it.
  assert.equal(statusJson(withHeartbeat(next, "2026-12-08T10:40:00.000Z")).heartbeat, "2026-12-08T10:40:00.000Z");
  // Only a dispatched marker on the first line.
  assert.equal(withHeartbeat(marker({ status: "ready" }), "x"), null);
  assert.equal(withHeartbeat(`text\n${marker(dispatched)}`, "x"), null);
  // A field can't close the comment.
  assert.doesNotMatch(withHeartbeat(marker({ ...dispatched, reason: "a --> b" }), "x").split("\n")[0].slice(0, -4), /-->/);
});

function fakeApi(byIssue) {
  const bodies = new Map();
  for (const list of Object.values(byIssue)) for (const c of list) bodies.set(c.id, c.body);
  const patched = [];
  return {
    patched,
    comments: (n) => { if (byIssue[n] === "fail") throw new Error("HTTP 502"); return (byIssue[n] ?? []).map((c) => ({ ...c, body: bodies.get(c.id).split("\n")[0] })); },
    body: (id) => bodies.get(id),
    patch: (id, body) => { bodies.set(id, body); patched.push(id); },
  };
}

test("heartbeat: one beat refreshes each open dispatch, counts what is still open, and survives a failed read", () => {
  const api = fakeApi({
    5: [comment(10, dispatched, "2026-12-08T10:00:00Z")],
    6: [comment(20, dispatched, "2026-12-08T10:00:00Z"), comment(21, { status: "ready" }, "2026-12-08T11:00:00Z")],
    7: "fail",
  });
  const r = beatOnce({ specs: [5, 6, 7], me: "builder", api, now: new Date("2026-12-08T11:30:00Z") });
  assert.deepEqual(r.beat, [5]);
  assert.equal(r.open, 2); // #5, and #7 unread
  assert.match(r.errors[0], /#7: HTTP 502/);
  assert.deepEqual(api.patched, [10]);
  assert.equal(statusJson(api.body(10)).heartbeat, "2026-12-08T11:30:00.000Z");
});

const tmpEnv = () => ({ SHIP_BUILDER_MARKERS: join(mkdtempSync(join(tmpdir(), "heartbeat-")), "m") });

test("heartbeat: start records the run and launches the loop once; ensure relaunches only a loop that died before ending", () => {
  const env = tmpEnv();
  const launched = [];
  const launch = () => { launched.push(1); return 999_999_99; }; // a pid nothing has
  assert.deepEqual(startHeartbeat({ specs: [5], repo: "acme/app", session: "s1", env, launch }), { heartbeat: statePath("s1", env) });
  const s = readState("s1", env);
  assert.deepEqual([s.repo, s.specs, s.pid, s.ended], ["acme/app", [5], 999_999_99, null]);
  assert.equal(launched.length, 1);
  // Dead: ensure starts it again.
  assert.equal(ensureHeartbeat({ session: "s1", env, launch }), true);
  assert.equal(launched.length, 2);
  // Alive (this process stands in for the loop): nothing.
  startHeartbeat({ specs: [6], repo: "acme/app", session: "s1", env, launch: () => process.pid });
  assert.equal(ensureHeartbeat({ session: "s1", env, launch }), false);
  // A loop that is alive keeps running and picks the new specs up.
  startHeartbeat({ specs: [7], repo: "acme/app", session: "s1", env, launch });
  assert.deepEqual(readState("s1", env).specs, [5, 6, 7]);
  assert.equal(readState("s1", env).pid, process.pid);
  assert.equal(launched.length, 2);
  // No state (this session never started one), or an ended one: nothing.
  assert.equal(ensureHeartbeat({ session: "other", env, launch }), false);
});

test("heartbeat: start is off without a session id, a repo, or with SHIP_HEARTBEAT=off", () => {
  const env = tmpEnv();
  const launch = () => assert.fail("launched");
  assert.equal(startHeartbeat({ specs: [5], repo: "acme/app", session: "", env, launch }).heartbeat, null);
  assert.equal(startHeartbeat({ specs: [5], repo: "nope", session: "s1", env, launch }).heartbeat, null);
  assert.equal(startHeartbeat({ specs: [5], repo: "acme/app", session: "s1", env: { ...env, SHIP_HEARTBEAT: "off" }, launch }).heartbeat, null);
});

test("heartbeat: the loop beats until the build reports, then ends and says why", async () => {
  const env = tmpEnv();
  startHeartbeat({ specs: [5], repo: "acme/app", session: "s1", env, launch: () => null });
  const issue5 = [comment(10, dispatched, "2026-12-08T10:00:00Z")];
  const api = fakeApi({ 5: issue5 });
  let beats = 0;
  const wait = async () => {
    beats++;
    if (beats === 2) { const r = comment(11, { status: "ready" }, "2026-12-08T12:00:00Z"); issue5.push(r); api.patch(11, r.body); api.patched.pop(); }
  };
  const why = await run({ session: "s1", env, api, me: "builder", wait, now: () => new Date("2026-12-08T11:00:00Z") });
  assert.match(why, /no open dispatch/);
  assert.deepEqual(api.patched, [10, 10]);
  const s = readState("s1", env);
  assert.match(s.ended, /no open dispatch/);
  assert.equal(s.beat_at, "2026-12-08T11:00:00.000Z");
  // Ended: ensure leaves it.
  assert.equal(ensureHeartbeat({ session: "s1", env, launch: () => assert.fail("launched") }), false);
});

test("heartbeat: a loop another one replaced stops", async () => {
  const env = tmpEnv();
  startHeartbeat({ specs: [5], repo: "acme/app", session: "s1", env, launch: () => null });
  const api = fakeApi({ 5: [comment(10, dispatched, "2026-12-08T10:00:00Z")] });
  const wait = async () => {
    const path = statePath("s1", env);
    const s = readState("s1", env);
    (await import("node:fs")).writeFileSync(path, JSON.stringify({ ...s, pid: 1 }));
  };
  assert.equal(await run({ session: "s1", env, api, me: "builder", wait }), "replaced");
});

test("heartbeat cli: start with SHIP_HEARTBEAT=off prints a null heartbeat; a bad command exits 2", () => {
  const env = { ...process.env, ...tmpEnv(), CLAUDE_CODE_SESSION_ID: "s1", SHIP_HEARTBEAT: "off" };
  const r = spawnSync(process.execPath, [script, "start", "--specs", "5", "--repo", "acme/app"], { env, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).heartbeat, null);
  assert.equal(spawnSync(process.execPath, [script, "nope"], { env, encoding: "utf8" }).status, 2);
});

test("heartbeat cli: start launches a detached loop that edits the dispatched comment through gh and ends after the report", async () => {
  const { writeFileSync, readFileSync, chmodSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "heartbeat-gh-"));
  const store = join(dir, "comments.json");
  writeFileSync(store, JSON.stringify([{ id: 10, created_at: "2026-12-08T10:00:00Z", author_association: "MEMBER", login: "builder", body: marker(dispatched) }]));
  const bin = join(dir, "gh");
  // A fake gh: the user, the issue's comments (first lines), one comment's body, and a PATCH that also posts the
  // build's report, so the next beat finds nothing open.
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
const store = ${JSON.stringify(store)};
const comments = JSON.parse(fs.readFileSync(store, "utf8"));
if (a[1] === "user") { process.stdout.write(JSON.stringify({ login: "builder" })); process.exit(0); }
const path = a.find((x) => x.startsWith("repos/"));
if (a.includes("PATCH")) {
  const body = JSON.parse(fs.readFileSync(0, "utf8")).body;
  comments.find((c) => c.id === 10).body = body;
  comments.push({ id: 11, created_at: "2026-12-08T12:00:00Z", author_association: "MEMBER", login: "builder", body: '<!-- night-shift {"status":"ready"} -->' });
  fs.writeFileSync(store, JSON.stringify(comments));
  process.stdout.write("10"); process.exit(0);
}
if (path.includes("/issues/comments/")) { process.stdout.write(JSON.stringify({ body: comments.find((c) => c.id === 10).body })); process.exit(0); }
if (path.includes("/issues/5/comments")) { process.stdout.write(comments.map((c) => JSON.stringify({ ...c, body: c.body.split("\\n")[0] })).join("\\n") + "\\n"); process.exit(0); }
process.stderr.write("HTTP 404"); process.exit(1);
`);
  chmodSync(bin, 0o755);
  const env = { ...process.env, ...tmpEnv(), CLAUDE_CODE_SESSION_ID: "s-cli", SHIP_GH: bin, SHIP_HEARTBEAT_SECONDS: "1" };
  delete env.SHIP_HEARTBEAT;
  const r = spawnSync(process.execPath, [script, "start", "--specs", "5", "--repo", "acme/app"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).heartbeat);
  let state = null;
  for (let i = 0; i < 100 && !state?.ended; i++) { await new Promise((ok) => setTimeout(ok, 100)); state = readState("s-cli", env); }
  assert.match(state?.ended ?? "", /no open dispatch/);
  const edited = JSON.parse(readFileSync(store, "utf8")).find((c) => c.id === 10).body;
  assert.equal(statusJson(edited).heartbeat, state.beat_at);
  assert.match(edited, /\nship: building now in the cloud\.$/);
});

test("heartbeat: a token-usage mark and every build-spec.mjs command but start restart a dead loop", async () => {
  const { writeFileSync, mkdirSync } = await import("node:fs");
  for (const [cli, args] of [["token-usage.mjs", ["mark", "5", "build"]], ["build-spec.mjs", ["ci-log", "x"]], ["build-spec.mjs", ["open-pr", "x"]]]) {
    const env = { ...process.env, ...tmpEnv(), CLAUDE_CODE_SESSION_ID: "s-revive" };
    delete env.SHIP_HEARTBEAT;
    mkdirSync(env.SHIP_BUILDER_MARKERS, { recursive: true, mode: 0o700 });
    // A loop that died before ending; its repo is unusable, so the restarted loop exits at once.
    writeFileSync(statePath("s-revive", env), JSON.stringify({ session: "s-revive", repo: "-", specs: [5], pid: 999_999_99, ended: null }));
    spawnSync(process.execPath, [join(dirname(script), cli), ...args], { env, encoding: "utf8" });
    const pid = readState("s-revive", env).pid;
    assert.ok(Number.isInteger(pid) && pid !== 999_999_99, `${cli} ${args[0]} restarted the loop`);
  }
});
