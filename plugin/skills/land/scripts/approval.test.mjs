import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decide, headAt, labelledAt, landShas, refusalComment } from "./approval.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "approval.mjs");
const sha = (c) => c.repeat(40);
const A = sha("a"), B = sha("b"), C = sha("c"), M = sha("d"), F = sha("e"), X = sha("f");
const T = "2026-12-17T10:00:00Z";
const at = (min) => new Date(Date.parse(T) + min * 60_000).toISOString();

test("labelledAt: the latest ship label still on; removed since is none", () => {
  assert.equal(labelledAt([{ event: "labeled", created_at: at(-60) }, { event: "unlabeled", created_at: at(-30) }, { event: "labeled", created_at: T }]), T);
  assert.equal(labelledAt([{ event: "labeled", created_at: T }, { event: "unlabeled", created_at: at(1) }]), null);
  assert.equal(labelledAt([]), null);
});

test("headAt: the head after the last push at or before the label, ignoring deletions", () => {
  const pushes = [{ after: B, timestamp: at(5) }, { after: A, timestamp: T }, { after: C, timestamp: at(-10) }, { after: sha("0"), timestamp: at(-1) }];
  assert.equal(headAt(pushes, T), A);
  assert.equal(headAt(pushes, at(-5)), C);
  assert.equal(headAt(pushes, at(-20)), null, "no push that old: fall back");
});

test("landShas: land's trusted markers after the label, never message text or other authors", () => {
  const c = (marker, author_association = "OWNER", created_at = at(2)) => ({ marker, author_association, created_at });
  const shas = landShas([
    c(`<!-- land {"status":"merged-in","sha":"${M}"} -->`),
    c(`<!-- land {"status":"fixed","check":"test","sha":"${F}"} -->`, "COLLABORATOR"),
    c(`<!-- land {"status":"fixed","sha":"${X}"} -->`, "CONTRIBUTOR"),
    c(`<!-- land {"status":"merged-in","sha":"${C}"} -->`, "OWNER", at(-5)),
    c(`land: merged main in ${B}`),
    c(`<!-- land {"status":"stopped","reason":"check"} -->`),
  ], T);
  assert.deepEqual([...shas].sort(), [M, F].sort());
});

test("decide: the approved head is the head, or only land's commits came after it", () => {
  assert.equal(decide({ labelled: T, approved: A, head: A }).verdict, "approved");
  const onBranch = [{ sha: A, date: at(-20) }, { sha: M, date: at(2) }, { sha: F, date: at(3) }];
  const d = decide({ labelled: T, approved: A, head: F, since: { status: "ahead", shas: [M, sha("1"), F] }, onBranch, land: new Set([M, F]) });
  assert.equal(d.verdict, "approved", "the default branch's commits (1…) and land's merge and fix don't count");
  assert.equal(d.by, "push-history");
});

test("decide: a commit pushed after the label is refused, listing it, whatever its date says", () => {
  const onBranch = [{ sha: A, date: at(-20) }, { sha: B, date: at(-600), author: "dev" }, { sha: M, date: at(2) }];
  const d = decide({ labelled: T, approved: A, head: B, since: { status: "ahead", shas: [M, B] }, onBranch, land: new Set([M]) });
  assert.deepEqual([d.verdict, d.reason, d.commits], ["refused", "pushed-after-approval", [{ sha: B, author: "dev" }]]);
});

test("decide: a head that no longer contains the approved one was force-pushed", () => {
  const d = decide({ labelled: T, approved: A, head: B, since: { status: "diverged", shas: [B] }, onBranch: [{ sha: B, date: at(-1) }] });
  assert.deepEqual([d.verdict, d.reason, d.commits.map((c) => c.sha)], ["refused", "force-pushed", [B]]);
});

test("decide: without push history, commit dates and force-push events can refuse, never approve", () => {
  const onBranch = [{ sha: A, date: at(-20) }, { sha: M, date: at(2) }, { sha: B, date: at(3) }];
  const d = decide({ labelled: T, approved: null, head: B, onBranch, land: new Set([M]) });
  assert.deepEqual([d.verdict, d.by, d.commits.map((c) => c.sha)], ["refused", "commit-dates", [B]]);
  assert.equal(decide({ labelled: T, approved: null, head: M, onBranch: onBranch.slice(0, 2), land: new Set([M]) }).verdict, "unknown", "an old-dated commit may have been pushed late");
  assert.equal(decide({ labelled: T, approved: null, head: A, onBranch: onBranch.slice(0, 1), forcePushes: [at(1)] }).reason, "force-pushed");
  assert.equal(decide({ labelled: T, approved: null, head: A, onBranch: onBranch.slice(0, 1), forcePushes: [at(-1)] }).verdict, "unknown");
});

test("decide: a comparison GitHub cut short is unknown, not a partial list", () => {
  const onBranch = [{ sha: A, date: at(-20) }];
  assert.equal(decide({ labelled: T, approved: A, head: B, since: { status: "ahead", shas: [B], total: 300 }, onBranch: [{ sha: B, date: at(1) }] }).verdict, "unknown");
  assert.equal(decide({ labelled: T, approved: A, head: B, since: { status: "ahead", shas: [], total: 0 }, onBranch, onBranchTotal: 251 }).verdict, "unknown");
  assert.equal(decide({ labelled: T, approved: A, head: A, onBranch, onBranchTotal: 900 }).verdict, "approved", "the approved head itself needs no list");
});

test("decide: no label event is unknown", () => {
  assert.deepEqual([decide({ labelled: null }).verdict, decide({ labelled: null }).by], ["unknown", null]);
});

test("refusalComment: the land marker first, SHAs and logins only", () => {
  const body = refusalComment("acme/app", 12, { reason: "pushed-after-approval", approved: A, by: "push-history", labelled_at: T, commits: [{ sha: B, author: "dev" }, { sha: C, author: "x y" }] });
  const [first] = body.split("\n");
  assert.deepEqual(JSON.parse(first.match(/^<!-- land (\{.*\}) -->$/)[1]), { status: "refused", reason: "pushed-after-approval", approved: A, commits: [B, C] });
  assert.match(body, /the branch's head then was aaaaaaa/);
  assert.match(body, /- \[bbbbbbb\]\(https:\/\/github\.com\/acme\/app\/pull\/12\/commits\/b{40}\) by dev\n- \[ccccccc\]\(https:\/\/github\.com\/acme\/app\/pull\/12\/commits\/c{40}\)\n/);
  assert.match(body, /add `ship` again/);
  assert.doesNotMatch(body, /@/);
});

// A gh stand-in: answers by the api path from its map.
function fakeGh(map) {
  const dir = mkdtempSync(join(tmpdir(), "approval-gh-"));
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
if (!(path in map)) { process.stderr.write("HTTP 404: " + path); process.exit(1); }
const v = map[path];
process.stdout.write(Array.isArray(v) && args.includes("--paginate") ? v.map((x) => JSON.stringify(x)).join("\\n") + "\\n" : JSON.stringify(v));
`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [] };
}
const run = (gh, ...args) => spawnSync("node", [script, ...args], { encoding: "utf8", env: { ...process.env, SHIP_GH: gh.bin } });
const R = "repos/acme/app";

test("cli check: push history pins the head; a later push is refused with the comment to post", () => {
  const gh = fakeGh({
    [`${R}/issues/12/events`]: [{ event: "labeled", created_at: T }],
    [`${R}/pulls/12`]: { ref: "spec/5-x" },
    [`${R}/activity?ref=refs/heads/spec/5-x&per_page=100`]: [{ after: B, timestamp: at(9) }, { after: M, timestamp: at(2) }, { after: A, timestamp: at(-30) }],
    [`${R}/compare/main...${B}`]: { total: 3, commits: [{ sha: A, date: at(-31) }, { sha: M, date: at(2) }, { sha: B, date: at(-100), author: "dev" }] },
    [`${R}/compare/${A}...${B}`]: { status: "ahead", total: 3, shas: [sha("1"), M, B] },
    [`${R}/issues/12/comments`]: [{ author_association: "OWNER", created_at: at(2), marker: `<!-- land {"status":"merged-in","sha":"${M}"} -->` }],
  });
  const out = run(gh, "check", "--repo", "acme/app", "12", "--head", B, "--default", "main");
  assert.equal(out.status, 0, out.stderr);
  const res = JSON.parse(out.stdout);
  assert.deepEqual([res.verdict, res.by, res.approved, res.commits], ["refused", "push-history", A, [{ sha: B, author: "dev" }]]);
  assert.match(res.comment, /^<!-- land \{"status":"refused"/);
  for (const call of gh.calls()) assert.ok(call.includes("--jq"), `projected: ${call.join(" ")}`);
});

test("cli check: approved when only land's merge came after; unknown by dates alone when activity is refused", () => {
  const map = {
    [`${R}/issues/12/events`]: [{ event: "labeled", created_at: T }],
    [`${R}/pulls/12`]: { ref: "spec/5-x" },
    [`${R}/activity?ref=refs/heads/spec/5-x&per_page=100`]: [{ after: M, timestamp: at(2) }, { after: A, timestamp: at(-30) }],
    [`${R}/compare/main...${M}`]: { total: 2, commits: [{ sha: A, date: at(-31) }, { sha: M, date: at(2) }] },
    [`${R}/compare/${A}...${M}`]: { status: "ahead", total: 1, shas: [M] },
    [`${R}/issues/12/comments`]: [{ author_association: "MEMBER", created_at: at(2), marker: `<!-- land {"status":"merged-in","sha":"${M}"} -->` }],
  };
  const res = JSON.parse(run(fakeGh(map), "check", "--repo", "acme/app", "#12", "--head", M, "--default", "main").stdout);
  assert.deepEqual([res.verdict, res.by, res.comment], ["approved", "push-history", null]);
  delete map[`${R}/activity?ref=refs/heads/spec/5-x&per_page=100`];
  const dates = JSON.parse(run(fakeGh(map), "check", "--repo", "acme/app", "#12", "--head", M, "--default", "main").stdout);
  assert.deepEqual([dates.verdict, dates.by], ["unknown", "commit-dates"]);
});

test("cli check: no ship label event is unknown; bad arguments and an unsafe branch fail", () => {
  const gh = fakeGh({ [`${R}/issues/12/events`]: [] });
  assert.equal(JSON.parse(run(gh, "check", "--repo", "acme/app", "12", "--head", A, "--default", "main").stdout).verdict, "unknown");
  assert.equal(run(gh, "check", "--repo", "acme/app", "12", "--head", "abc", "--default", "main").status, 1);
  assert.equal(run(gh, "check", "--repo", "acme/app;x", "12", "--head", A, "--default", "main").status, 1);
  const bad = fakeGh({ [`${R}/issues/12/events`]: [{ event: "labeled", created_at: T }], [`${R}/pulls/12`]: { ref: "$(x)" } });
  const r = run(bad, "check", "--repo", "acme/app", "12", "--head", A, "--default", "main");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /isn't safe/);
});
