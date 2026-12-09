import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { STOP_RETRY_MS, approved, landStatus, landable, lastStop, stopStands } from "./land.mjs";
import { landPrompt } from "./shift.mjs";

const SHIFT = fileURLToPath(new URL("./shift.mjs", import.meta.url));
const H = 3600_000;

test("land: landStatus reads the land marker's status, null otherwise", () => {
  assert.equal(landStatus('<!-- land {"status":"stopped","reason":"check"} -->\nland: …'), "stopped");
  assert.equal(landStatus('<!-- land {"status":"resolved"} -->'), "resolved");
  assert.equal(landStatus('<!-- night-shift {"status":"stopped"} -->'), null);
  assert.equal(landStatus("<!-- land {not json} -->"), null);
  assert.equal(landStatus(undefined), null);
});

test("land: lastStop takes the latest trusted stop, ignoring other statuses and untrusted authors", () => {
  const stop = (author_association, created_at, status = "stopped") => ({ author_association, created_at, body: `<!-- land {"status":"${status}"} -->` });
  assert.equal(lastStop([]), null);
  assert.equal(lastStop([stop("NONE", "2026-12-09T10:00:00Z")]), null);
  assert.equal(lastStop([stop("OWNER", "2026-12-09T10:00:00Z", "resolved")]), null);
  assert.equal(lastStop([stop("OWNER", "2026-12-09T09:00:00Z"), stop("MEMBER", "2026-12-09T11:00:00Z"), stop("CONTRIBUTOR", "2026-12-09T12:00:00Z")]), Date.parse("2026-12-09T11:00:00Z"));
});

test("land: a stop stands until a push after it, or for 24 hours", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  assert.equal(stopStands({ stoppedAt: null, headAt: null, now }), false);
  assert.equal(stopStands({ stoppedAt: now - H, headAt: now - 2 * H, now }), true);
  assert.equal(stopStands({ stoppedAt: now - H, headAt: now - H / 2, now }), false);
  assert.equal(stopStands({ stoppedAt: now - STOP_RETRY_MS, headAt: now - 2 * STOP_RETRY_MS, now }), false);
  assert.equal(stopStands({ stoppedAt: now - H, headAt: NaN, now }), true);
});

test("land: approved keeps non-draft PRs carrying ship from the repo itself", () => {
  const prs = [
    { number: 1, draft: false, labels: ["ship"], head_repo: "Acme/App" },
    { number: 2, draft: true, labels: ["ship"], head_repo: "acme/app" },
    { number: 3, draft: false, labels: ["pr-reviewed"], head_repo: "acme/app" },
    { number: 4, draft: false, labels: ["ship"], head_repo: "fork/app" },
    { number: 5, draft: false, labels: ["ship"], head_repo: null },
  ];
  assert.deepEqual(approved("acme/app", prs).map((p) => p.number), [1]);
});

// A fake gh answering the three reads landable makes, from a JSON fixture.
function fakeGh(fixture) {
  const dir = mkdtempSync(join(tmpdir(), "land-"));
  writeFileSync(join(dir, "fixture.json"), JSON.stringify(fixture));
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/usr/bin/env node
const f = require(${JSON.stringify(join(dir, "fixture.json"))});
const url = process.argv.find((a) => a.startsWith("repos/")) || "";
if (f.fail) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
let m;
if (/\\/pulls\\?/.test(url)) for (const p of f.prs) console.log(JSON.stringify(p));
else if ((m = url.match(/issues\\/(\\d+)\\/comments/))) for (const c of f.comments[m[1]] || []) console.log(JSON.stringify(c));
else if ((m = url.match(/commits\\/([0-9a-f]{40})/))) console.log(JSON.stringify({ date: f.commits[m[1]] }));
`);
  chmodSync(bin, 0o755);
  return bin;
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const FIXTURE = {
  prs: [
    { number: 10, draft: false, labels: ["ship"], head_repo: "acme/app", sha: SHA_A },
    { number: 11, draft: false, labels: ["ship"], head_repo: "acme/app", sha: SHA_B },
    { number: 12, draft: false, labels: ["ship"], head_repo: "acme/app", sha: SHA_A },
    { number: 13, draft: false, labels: [], head_repo: "acme/app", sha: SHA_A },
  ],
  comments: {
    10: [{ author_association: "OWNER", created_at: "2026-12-09T10:00:00Z", body: '<!-- land {"status":"stopped","reason":"check"} -->' }],
    11: [{ author_association: "OWNER", created_at: "2026-12-09T10:00:00Z", body: '<!-- land {"status":"stopped","reason":"contradiction"} -->' }],
  },
  commits: { [SHA_A]: "2026-12-09T09:00:00Z", [SHA_B]: "2026-12-09T11:00:00Z" },
};

test("land: landable reads the repo and holds back a PR whose last stop stands", () => {
  const env = { ...process.env, SHIP_GH: fakeGh(FIXTURE) };
  const out = landable("acme/app", { env, now: Date.parse("2026-12-09T12:00:00Z") });
  assert.deepEqual(out.landable, [11, 12]);
  assert.deepEqual(out.waiting.map((w) => w.number), [10]);
  const later = landable("acme/app", { env, now: Date.parse("2026-12-10T10:30:00Z") });
  assert.deepEqual(later.landable, [10, 11, 12]);
});

test("land: landable throws when gh fails, and refuses a bad repo", () => {
  assert.throws(() => landable("acme/app", { env: { ...process.env, SHIP_GH: fakeGh({ fail: true }) } }), /gh api repos\/acme\/app\/pulls.* failed: HTTP 502/);
  assert.throws(() => landable("not a repo"), /repo/);
});

test("cli: landable prints the result; a gh failure exits 1", () => {
  const ok = spawnSync("node", [SHIFT, "landable", "--repo", "acme/app"], { encoding: "utf8", env: { ...process.env, SHIP_GH: fakeGh({ ...FIXTURE, prs: [FIXTURE.prs[3]] }) } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { repo: "acme/app", landable: [], waiting: [] });
  const bad = spawnSync("node", [SHIFT, "landable", "--repo", "acme/app"], { encoding: "utf8", env: { ...process.env, SHIP_GH: fakeGh({ fail: true }) } });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^shift: gh api/);
});

test("land-prompt: names the repo, runs land with no arguments, refuses a bad repo", () => {
  const p = landPrompt("acme/app");
  assert.match(p, /landing session for acme\/app/);
  assert.match(p, /skills\/land\/SKILL\.md/);
  assert.match(p, /\*\*no arguments\*\*/);
  assert.doesNotMatch(p, /\{\{/);
  assert.throws(() => landPrompt("nope"), /repo/);
  const cli = spawnSync("node", [SHIFT, "land-prompt", "--repo", "acme/app"], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout, p);
});
