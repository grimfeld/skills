import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dependsOn, depState, due } from "./waiting.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "waiting.mjs");

test("dependsOn: the numbers on Depends on lines, none for 'none'", () => {
  assert.deepEqual(dependsOn("## Slicing\n- **Depends on:** #12\n"), [12]);
  assert.deepEqual(dependsOn("- **Depends on:** #3, #1 and #3"), [1, 3]);
  assert.deepEqual(dependsOn("**Depends on**: #7"), [7]);
  assert.deepEqual(dependsOn("- **Depends on:** none"), []);
  assert.deepEqual(dependsOn("This spec depends on #9 in passing."), []);
  assert.deepEqual(dependsOn(undefined), []);
});

const issue = (number, labels, state = "open", state_reason = null) => ({ number, labels, state, state_reason });
const pr = (number, head, draft = false) => ({ number, head, draft });

test("depState: merged, ready with its branch, or unbuilt", () => {
  assert.equal(depState(issue(5, [], "closed", "completed"), []).state, "merged");
  assert.equal(depState(issue(5, [], "closed", "not_planned"), []).state, "unbuilt");
  assert.deepEqual(depState(issue(5, ["spec:in-review"]), [pr(9, "spec/5-thing")]), { state: "ready", label: "spec:in-review", branch: "spec/5-thing" });
  assert.equal(depState(issue(5, ["spec:in-review"]), [pr(9, "spec/5-thing", true)]).state, "unbuilt");
  assert.equal(depState(issue(5, ["spec:in-review"]), [pr(9, "spec/50-other")]).state, "unbuilt");
  assert.deepEqual(depState(issue(5, ["spec:stuck"]), []), { state: "unbuilt", label: "spec:stuck", branch: null });
  assert.equal(depState(null, []).state, "unbuilt");
});

test("due: all merged or ready, at most one unmerged, stacked on that one", () => {
  const m = { state: "merged", branch: null };
  const r = (b) => ({ state: "ready", branch: b });
  const u = { state: "unbuilt", branch: null };
  assert.deepEqual(due([]), { due: true, base: null });
  assert.deepEqual(due([m, m]), { due: true, base: null });
  assert.deepEqual(due([m, r("spec/5-a")]), { due: true, base: "spec/5-a" });
  assert.deepEqual(due([r("spec/5-a"), r("spec/6-b")]), { due: false, base: null });
  assert.deepEqual(due([m, u]), { due: false, base: null });
});

// A gh stand-in: answers by the api path from $FAKE_GH_MAP, logs each call to $FAKE_GH_LOG.
function fakeGh(map) {
  const dir = mkdtempSync(join(tmpdir(), "waiting-gh-"));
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
const PULLS = "repos/acme/app/pulls?state=open&per_page=100";
const WAITING_LIST = "repos/acme/app/issues?state=open&labels=spec:waiting&per_page=100";
const spec = (number, deps, labels = ["spec:waiting"], state = "open", state_reason = null) =>
  ({ number, state, state_reason, pr: false, body: `## Problem\n\n## Slicing\n- **Depends on:** ${deps}\n`, labels });

test("cli check: stacks on a ready dependency, waits on an unbuilt one", () => {
  const gh = fakeGh({
    [PULLS]: [pr(20, "spec/10-base")],
    "repos/acme/app/issues/11": spec(11, "#10"),
    "repos/acme/app/issues/12": spec(12, "#11"),
    "repos/acme/app/issues/10": spec(10, "none", ["spec:in-review"]),
  });
  const ready = run(gh, "check", "--repo", "acme/app", "11");
  assert.equal(ready.status, 0, ready.stderr);
  assert.deepEqual(JSON.parse(ready.stdout), { number: 11, due: true, base: "spec/10-base", on: [{ number: 10, state: "ready", label: "spec:in-review", branch: "spec/10-base" }] });
  const waits = JSON.parse(run(gh, "check", "--repo", "acme/app", "#12").stdout);
  assert.equal(waits.due, false);
  assert.equal(waits.on[0].label, "spec:waiting");
});

test("cli promote: relabels only the due specs, waiting removed before ready is added", () => {
  const gh = fakeGh({
    [PULLS]: [pr(20, "spec/10-base")],
    [WAITING_LIST]: [{ number: 11, body: spec(11, "#10").body }, { number: 12, body: spec(12, "#11").body }, { number: 13, body: spec(13, "#30").body }],
    "repos/acme/app/issues/10": spec(10, "none", ["spec:in-review"]),
    "repos/acme/app/issues/11": spec(11, "#10"),
    "repos/acme/app/issues/30": spec(30, "none", [], "closed", "completed"),
    "DELETE repos/acme/app/issues/11/labels/spec:waiting": [],
    "POST repos/acme/app/issues/11/labels": [],
    "DELETE repos/acme/app/issues/13/labels/spec:waiting": [],
  });
  const out = run(gh, "promote", "--repo", "acme/app");
  assert.equal(out.status, 0, out.stderr);
  const res = JSON.parse(out.stdout);
  assert.deepEqual(res.promoted, [{ number: 11, base: "spec/10-base" }]);
  assert.deepEqual(res.waiting, [{ number: 12, on: [{ number: 11, state: "unbuilt", label: "spec:waiting" }] }]);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].number, 13);
  const writes = gh.calls().filter((a) => a.includes("DELETE") || a.includes("-f")).map((a) => a.find((x) => x.startsWith("repos/")));
  assert.deepEqual(writes, ["repos/acme/app/issues/11/labels/spec:waiting", "repos/acme/app/issues/11/labels", "repos/acme/app/issues/13/labels/spec:waiting", "repos/acme/app/issues/13/labels", "repos/acme/app/issues/13/labels"]);
  assert.match(res.errors[0].error, /not restored/);
});

test("cli: refuses a repo that isn't owner/name", () => {
  const gh = fakeGh({});
  assert.equal(run(gh, "promote", "--repo", "acme/app;ls").status, 1);
  assert.equal(run(gh, "promote").status, 1);
});
