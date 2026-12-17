import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { admitVerdict, buildCap, claimOf, holders, promotePick } from "./queue.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "queue.mjs");

test("buildCap: the Build cap line, none for no cap, 3 without a usable line", () => {
  assert.deepEqual(buildCap("## Shift\n\n- **Shift:** running\n- **Build cap:** 5\n"), { cap: 5, note: null });
  assert.deepEqual(buildCap("- **Build cap:** `2`"), { cap: 2, note: null });
  assert.deepEqual(buildCap("- **Build cap:** none"), { cap: null, note: null });
  assert.deepEqual(buildCap("## Shift\n- **Shift:** running\n"), { cap: 3, note: null });
  assert.deepEqual(buildCap(""), { cap: 3, note: null });
  for (const bad of ["0", "three", "-1", "2.5"]) {
    const r = buildCap(`- **Build cap:** ${bad}`);
    assert.equal(r.cap, 3, bad);
    assert.match(r.note, /isn't a whole number/);
  }
});

test("claimOf: the latest dispatch by comment id, ended by a later report or not-started", () => {
  assert.deepEqual(claimOf([]), { dispatch: null, ended: false });
  assert.deepEqual(claimOf([{ id: 5, status: "dispatched" }]), { dispatch: 5, ended: false });
  assert.deepEqual(claimOf([{ id: 9, status: "ready" }, { id: 5, status: "dispatched" }]), { dispatch: 5, ended: true });
  assert.deepEqual(claimOf([{ id: 5, status: "dispatched" }, { id: 6, status: "not-started" }, { id: 8, status: "dispatched" }]), { dispatch: 8, ended: false });
});

test("holders: building specs (no dispatch: 0) and ready specs with a live dispatch, never me", () => {
  const issues = [
    { number: 1, labels: ["spec:building"], claim: { dispatch: 40, ended: false } },
    { number: 2, labels: ["spec:building"], claim: { dispatch: null, ended: false } },
    { number: 3, labels: ["spec:ready"], claim: { dispatch: 50, ended: false } },
    { number: 4, labels: ["spec:ready"], claim: { dispatch: 30, ended: true } },
    { number: 5, labels: ["spec:ready"], claim: { dispatch: null, ended: false } },
    { number: 6, labels: ["spec:ready"], claim: { dispatch: 60, ended: false } },
  ];
  assert.deepEqual(holders(issues, 6), [{ number: 1, at: 40 }, { number: 2, at: 0 }, { number: 3, at: 50 }]);
});

test("admitVerdict: only claims before mine count; no cap admits all", () => {
  const held = [{ number: 1, at: 10 }, { number: 2, at: 20 }, { number: 3, at: 40 }];
  assert.deepEqual(admitVerdict({ cap: 3, mine: 30, held }), { admitted: true, ahead: [1, 2] });
  assert.deepEqual(admitVerdict({ cap: 2, mine: 30, held }), { admitted: false, ahead: [1, 2] });
  assert.deepEqual(admitVerdict({ cap: 2, mine: null, held }), { admitted: false, ahead: [1, 2, 3] }, "no claim of my own: behind every claim");
  assert.equal(admitVerdict({ cap: null, mine: 30, held }).admitted, true);
});

test("admitVerdict: two sessions racing for the last slot, whatever each one sees, at most one builds", () => {
  // Cap 3, two builds running (claims 1 and 2). A claims 10, B claims 11.
  const running = [{ number: 1, at: 1 }, { number: 2, at: 2 }];
  // A may or may not see B's claim yet; B always sees A's, posted before its own.
  for (const aSeesB of [false, true]) {
    const a = admitVerdict({ cap: 3, mine: 10, held: aSeesB ? [...running, { number: 21, at: 11 }] : running });
    const b = admitVerdict({ cap: 3, mine: 11, held: [...running, { number: 20, at: 10 }] });
    assert.equal(a.admitted, true);
    assert.equal(b.admitted, false);
  }
});

test("promotePick: priority:high first, then the oldest, only with a free slot", () => {
  const queued = [{ number: 9, labels: ["spec:queued"] }, { number: 4, labels: ["spec:queued"] }, { number: 12, labels: ["spec:queued", "priority:high"] }];
  assert.equal(promotePick({ cap: 3, used: 2, queued }), 12);
  assert.equal(promotePick({ cap: 3, used: 2, queued: queued.slice(0, 2) }), 4);
  assert.equal(promotePick({ cap: 3, used: 3, queued }), null);
  assert.equal(promotePick({ cap: null, used: 30, queued }), 12);
  assert.equal(promotePick({ cap: 3, used: 0, queued: [] }), null);
});

// A gh stand-in: answers by the api path from its map, logs each call.
function fakeGh(map) {
  const dir = mkdtempSync(join(tmpdir(), "queue-gh-"));
  const mapFile = join(dir, "map.json");
  const log = join(dir, "log");
  writeFileSync(mapFile, JSON.stringify(map));
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const map = JSON.parse(fs.readFileSync(${JSON.stringify(mapFile)}, "utf8"));
const path = args.find((a) => a.startsWith("repos/"));
const key = (args.includes("DELETE") ? "DELETE " : args.includes("-f") ? "POST " : "") + path;
if (!(key in map)) { process.stderr.write("HTTP 404: " + key); process.exit(1); }
const v = map[key];
process.stdout.write(Array.isArray(v) ? v.map((x) => JSON.stringify(x)).join("\\n") + "\\n" : JSON.stringify(v));
`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [] };
}

const run = (gh, ...args) => spawnSync("node", [script, ...args], { encoding: "utf8", env: { ...process.env, SHIP_GH: gh.bin } });
const list = (label) => `repos/acme/app/issues?state=open&labels=${label}&per_page=100`;
const status = (id, s) => ({ id, body: `<!-- night-shift ${JSON.stringify({ status: s })} -->\ntext` });
const SHIPPING = "repos/acme/app/contents/docs/agents/shipping.md";
const shipping = (text) => Buffer.from(text).toString("base64");
const writes = (gh) => gh.calls().filter((a) => a.includes("DELETE") || a.includes("-f")).map((a) => [a.includes("DELETE") ? "DELETE" : "POST", a.find((x) => x.startsWith("repos/")), a.find((x) => x.startsWith("labels[]=")) ?? null]);

test("cli admit: a slot free, it builds and writes nothing", () => {
  const gh = fakeGh({
    [SHIPPING]: shipping("- **Build cap:** 2\n"),
    [list("spec:building")]: [{ number: 1, labels: ["spec:building"] }],
    [list("spec:ready")]: [{ number: 7, labels: ["spec:ready"] }],
    "repos/acme/app/issues/1/comments": [status(10, "dispatched")],
    "repos/acme/app/issues/7/comments": [status(20, "dispatched")],
  });
  const out = run(gh, "admit", "--repo", "acme/app", "7");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { number: 7, cap: 2, admitted: true, ahead: [1] });
  assert.deepEqual(writes(gh), []);
});

test("cli admit: no room, it posts not-started and moves spec:ready to spec:queued, ready removed first", () => {
  const gh = fakeGh({
    [SHIPPING]: shipping("- **Build cap:** 2\n"),
    [list("spec:building")]: [{ number: 1, labels: ["spec:building"] }, { number: 2, labels: ["spec:building"] }],
    [list("spec:ready")]: [{ number: 7, labels: ["spec:ready"] }, { number: 8, labels: ["spec:ready"] }],
    "repos/acme/app/issues/1/comments": [],
    "repos/acme/app/issues/2/comments": [status(10, "dispatched")],
    "repos/acme/app/issues/7/comments": [status(20, "dispatched")],
    "repos/acme/app/issues/8/comments": [status(30, "dispatched")],
    "POST repos/acme/app/issues/7/comments": { id: 21 },
    "DELETE repos/acme/app/issues/7/labels/spec:ready": [],
    "POST repos/acme/app/issues/7/labels": [],
  });
  const out = run(gh, "admit", "--repo", "acme/app", "#7");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { number: 7, cap: 2, admitted: false, ahead: [1, 2], queued: true });
  assert.deepEqual(writes(gh), [
    ["POST", "repos/acme/app/issues/7/comments", null],
    ["DELETE", "repos/acme/app/issues/7/labels/spec:ready", null],
    ["POST", "repos/acme/app/issues/7/labels", "labels[]=spec:queued"],
  ]);
  const body = gh.calls().find((a) => a.includes("repos/acme/app/issues/7/comments") && a.includes("-f")).find((a) => a.startsWith("body="));
  assert.match(body, /^body=<!-- night-shift \{"status":"not-started","host":"cloud","reason":"queued: 2 builds already running \(build cap 2\)"\} -->/);
});

test("cli admit: comments by people without write access don't count as claims", () => {
  const gh = fakeGh({
    [SHIPPING]: shipping("- **Build cap:** 1\n"),
    [list("spec:building")]: [],
    [list("spec:ready")]: [{ number: 7, labels: ["spec:ready"] }, { number: 8, labels: ["spec:ready"] }],
    "repos/acme/app/issues/7/comments": [status(20, "dispatched")],
    "repos/acme/app/issues/8/comments": [],
  });
  const out = JSON.parse(run(gh, "admit", "--repo", "acme/app", "7").stdout);
  assert.equal(out.admitted, true);
  const jq = gh.calls().find((a) => a.includes("repos/acme/app/issues/8/comments")).at(-1);
  assert.match(jq, /author_association == "OWNER"/);
});

test("cli admit: Build cap none admits without reading anything else", () => {
  const gh = fakeGh({ [SHIPPING]: shipping("- **Build cap:** none\n") });
  assert.deepEqual(JSON.parse(run(gh, "admit", "--repo", "acme/app", "7").stdout), { number: 7, cap: null, admitted: true, ahead: [] });
  assert.equal(gh.calls().length, 1);
});

test("cli promote: the priority spec with a free slot, queued removed before ready is added", () => {
  const gh = fakeGh({
    [SHIPPING]: shipping("no cap line: 3"),
    [list("spec:queued")]: [{ number: 4, labels: ["spec:queued"] }, { number: 12, labels: ["spec:queued", "priority:high"] }],
    [list("spec:building")]: [{ number: 1, labels: ["spec:building"] }],
    [list("spec:ready")]: [{ number: 2, labels: ["spec:ready"] }],
    "DELETE repos/acme/app/issues/12/labels/spec:queued": [],
    "POST repos/acme/app/issues/12/labels": [],
  });
  const out = run(gh, "promote", "--repo", "acme/app");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { cap: 3, used: 2, queued: [4, 12], promoted: 12, errors: [] });
  assert.deepEqual(writes(gh), [["DELETE", "repos/acme/app/issues/12/labels/spec:queued", null], ["POST", "repos/acme/app/issues/12/labels", "labels[]=spec:ready"]]);
});

test("cli promote: no free slot or nothing queued promotes nothing", () => {
  const full = fakeGh({
    [SHIPPING]: shipping("- **Build cap:** 2"),
    [list("spec:queued")]: [{ number: 4, labels: ["spec:queued"] }],
    [list("spec:building")]: [{ number: 1, labels: ["spec:building"] }],
    [list("spec:ready")]: [{ number: 2, labels: ["spec:ready"] }],
  });
  assert.deepEqual(JSON.parse(run(full, "promote", "--repo", "acme/app").stdout), { cap: 2, used: 2, queued: [4], promoted: null, errors: [] });
  const none = fakeGh({ [SHIPPING]: shipping(""), [list("spec:queued")]: [] });
  assert.deepEqual(JSON.parse(run(none, "promote", "--repo", "acme/app").stdout), { cap: 3, used: 0, queued: [], promoted: null, errors: [] });
});

test("cli promote: a failed add puts spec:queued back and reports it", () => {
  const gh = fakeGh({
    [SHIPPING]: shipping(""),
    [list("spec:queued")]: [{ number: 4, labels: ["spec:queued"] }],
    [list("spec:building")]: [],
    [list("spec:ready")]: [],
    "DELETE repos/acme/app/issues/4/labels/spec:queued": [],
  });
  const out = JSON.parse(run(gh, "promote", "--repo", "acme/app").stdout);
  assert.equal(out.promoted, null);
  assert.match(out.errors[0].error, /not restored/);
});

test("cli: refuses a repo that isn't owner/name, and admit without a number", () => {
  const gh = fakeGh({});
  assert.equal(run(gh, "promote", "--repo", "acme/app;ls").status, 1);
  assert.equal(run(gh, "admit", "--repo", "acme/app").status, 1);
});
