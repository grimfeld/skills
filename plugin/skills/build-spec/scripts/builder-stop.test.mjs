// node --test skills/build-spec/scripts/builder-stop.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { decide, missingSpecs, MAX_BLOCKS_IN_A_ROW } from "./builder-stop.mjs";
import { reportOf } from "../../shift/scripts/statuses.mjs";
import { writeMarker, readMarker, handBack, recordWait } from "./builder-marker.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const stopHook = join(here, "builder-stop.mjs");
const markerCli = join(here, "builder-marker.mjs");

const WRITTEN = "2026-12-08T22:00:00.000Z";
const comment = (json, { at = "2026-12-08T23:00:00Z", by = "OWNER", text = "night-shift: ready for review" } = {}) => ({
  created_at: at,
  author_association: by,
  body: `<!-- night-shift ${JSON.stringify(json)} -->\n${text}`,
});
const ready = (extra = {}) => ({ status: "ready", host: "cloud", pr: 400, reason: "", decisions: 2, rounds: 1, ...extra });
const marker = (extra = {}) => ({ session: "s1", specs: [314], mode: "build", pr: null, cwd: "/repo", written_at: WRITTEN, ...extra });
const stop = (extra = {}) => ({ session_id: "s1", stop_hook_active: false, cwd: "/repo", hook_event_name: "Stop", ...extra });
const fetchFrom = (bySpec) => (spec) => bySpec[spec] ?? [];

test("the shared reportOf reads a trusted report's JSON, or null", () => {
  const owner = (body) => ({ author_association: "OWNER", body });
  assert.equal(reportOf(comment(ready())).status, "ready");
  assert.equal(reportOf(owner("<!-- night-shift {not json} -->")), null);
  assert.equal(reportOf(owner('<!-- night-shift {"status":"building"} -->')), null);
  assert.equal(reportOf(owner("just a comment")), null);
  assert.equal(reportOf({ ...comment(ready()), author_association: "NONE" }), null);
  for (const status of ["ready", "stuck", "no-feedback", "environment"]) assert.equal(reportOf(comment(ready({ status }))).status, status);
});

test("a spec with a status comment posted after the marker is done", () => {
  assert.deepEqual(missingSpecs(marker(), fetchFrom({ 314: [comment(ready())] })), []);
});

test("a spec without one is missing: none, an older one, or one by an outsider", () => {
  assert.deepEqual(missingSpecs(marker(), fetchFrom({})), [314]);
  assert.deepEqual(missingSpecs(marker(), fetchFrom({ 314: [comment(ready(), { at: "2026-12-07T23:00:00Z" })] })), [314]);
  for (const by of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR"]) {
    assert.deepEqual(missingSpecs(marker(), fetchFrom({ 314: [comment(ready(), { by })] })), [314], by);
  }
  for (const by of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    assert.deepEqual(missingSpecs(marker(), fetchFrom({ 314: [comment(ready(), { by })] })), [], by);
  }
});

test("a comment a minute before written_at still counts (clock skew)", () => {
  assert.deepEqual(missingSpecs(marker(), fetchFrom({ 314: [comment(ready(), { at: "2026-12-08T21:59:00Z" })] })), []);
});

test("a chain needs every spec's comment", () => {
  const m = marker({ specs: [303, 305, 304] });
  assert.deepEqual(missingSpecs(m, fetchFrom({ 303: [comment(ready())], 304: [comment(ready({ status: "stuck" }))] })), [305]);
});

test("specs handed back (no Agent tool) need no comment", () => {
  assert.deepEqual(missingSpecs(marker({ specs: [303, 305], handed_back: [305] }), fetchFrom({ 303: [comment(ready())] })), []);
});

test("an adjust needs a comment carrying its PR", () => {
  const m = marker({ mode: "adjust", pr: 400 });
  assert.deepEqual(missingSpecs(m, fetchFrom({ 314: [comment(ready())] })), [314]);
  assert.deepEqual(missingSpecs(m, fetchFrom({ 314: [comment(ready({ adjust: 399 }))] })), [314]);
  assert.deepEqual(missingSpecs(m, fetchFrom({ 314: [comment(ready({ status: "no-feedback", adjust: 400 }))] })), []);
});

test("decide blocks with the missing specs named", () => {
  const result = decide(stop(), { marker: marker({ specs: [303, 305] }), fetchComments: fetchFrom({ 303: [comment(ready())] }) });
  assert.match(result.reason, /^ship builder stop:/);
  assert.match(result.reason, /#305/);
  assert.doesNotMatch(result.reason, /#303/);
});

test("decide allows: posted, no marker, empty marker, a failed lookup", () => {
  assert.equal(decide(stop(), { marker: marker(), fetchComments: fetchFrom({ 314: [comment(ready())] }) }), null);
  assert.equal(decide(stop(), { marker: null, fetchComments: () => assert.fail("no lookup without a marker") }), null);
  assert.equal(decide(stop(), { marker: {}, fetchComments: () => assert.fail("no lookup for an unreadable marker") }), null);
  assert.equal(decide(stop(), { marker: marker(), fetchComments: () => null }), null);
});

test("decide keeps blocking on a second and third stop in a row while the comment is missing", () => {
  const none = fetchFrom({});
  assert.ok(decide(stop({ stop_hook_active: true }), { marker: marker({ stop_blocks: 1 }), fetchComments: none }));
  const third = decide(stop({ stop_hook_active: true }), { marker: marker({ stop_blocks: 2 }), fetchComments: none });
  assert.equal(third.blocks, 3);
  assert.equal(decide(stop(), { marker: marker({ stop_blocks: 4 }), fetchComments: none }).blocks, 1, "a fresh stop counts from 1");
});

test("an open wait lets the turn end without a lookup; an expired one doesn't", () => {
  const now = Date.parse("2026-12-08T23:00:00Z");
  assert.equal(decide(stop(), { marker: marker({ waiting_until: "2026-12-08T23:20:00Z" }), fetchComments: () => assert.fail("no lookup"), now }), null);
  assert.ok(decide(stop(), { marker: marker({ waiting_until: "2026-12-08T22:59:00Z" }), fetchComments: fetchFrom({}), now }));
  assert.ok(decide(stop(), { marker: marker({ waiting_until: "not a time" }), fetchComments: fetchFrom({}), now }));
});

test("the block message says how to wait, and that the wait expires", () => {
  const { reason } = decide(stop(), { marker: marker(), fetchComments: fetchFrom({}) });
  assert.match(reason, /builder-marker\.mjs wait --minutes/);
  assert.match(reason, /expires/);
});

test("a loop is impossible: after MAX_BLOCKS_IN_A_ROW blocks in a row, ending is allowed", () => {
  const m = marker({ stop_blocks: MAX_BLOCKS_IN_A_ROW });
  assert.equal(decide(stop({ stop_hook_active: true }), { marker: m, fetchComments: fetchFrom({}) }), null);
});

test("handBack records specs in the marker, once each", () => {
  const env = { SHIP_BUILDER_MARKERS: mkdtempSync(join(tmpdir(), "markers-")) };
  writeMarker({ session: "s1", specs: [303, 305] }, env);
  handBack("s1", [305], env);
  handBack("s1", [305, 303], env);
  assert.deepEqual(readMarker("s1", env).handed_back, [305, 303]);
  assert.equal(handBack("nobody", [1], env), null);
});

// End to end: the script as Claude Code runs it, with `gh` stubbed on PATH.
function setup({ specs = [314], ghFails = false, comments = {}, noGh = false } = {}) {
  const markers = mkdtempSync(join(tmpdir(), "markers-"));
  const bin = mkdtempSync(join(tmpdir(), "bin-"));
  const data = mkdtempSync(join(tmpdir(), "gh-data-"));
  for (const [spec, list] of Object.entries(comments)) {
    writeFileSync(join(data, `${spec}.jsonl`), list.map((c) => JSON.stringify(c)).join("\n") + "\n");
  }
  if (!noGh) {
    // Prints <data>/<issue>.jsonl for `gh api …/issues/<issue>/comments…`, as the --jq projection would.
    writeFileSync(
      join(bin, "gh"),
      `#!${process.execPath}\nconst fs = require("fs");\nif (process.env.GH_STUB_FAIL) { console.error("HTTP 502"); process.exit(1); }\n` +
        `const n = (process.argv.join(" ").match(/issues\\/(\\d+)\\/comments/) || [])[1];\n` +
        `const f = require("path").join(process.env.GH_STUB_DATA, n + ".jsonl");\nif (fs.existsSync(f)) process.stdout.write(fs.readFileSync(f, "utf8"));\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
  }
  const env = {
    ...process.env,
    SHIP_BUILDER_MARKERS: markers,
    PATH: noGh ? bin : `${bin}:${process.env.PATH}`,
    GH_STUB_DATA: data,
    ...(ghFails ? { GH_STUB_FAIL: "1" } : {}),
  };
  const run = (input) => spawnSync(process.execPath, [stopHook], { input: typeof input === "string" ? input : JSON.stringify(input), env, encoding: "utf8" });
  const mark = (extra = {}) => writeMarker({ session: "s1", specs, cwd: tmpdir(), now: WRITTEN, ...extra }, { SHIP_BUILDER_MARKERS: markers });
  return { run, mark, env, markers };
}

test("e2e: without the marker, ending is allowed and gh is never called", () => {
  const { run } = setup({ ghFails: true });
  const r = run(stop());
  assert.equal(r.status, 0);
  assert.equal(r.stderr, "");
});

test("e2e: with the marker and no status comment, exit 2 telling the builder to post it", () => {
  const { run, mark } = setup();
  mark();
  const r = run(stop());
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ship builder stop: .*#314/);
  assert.match(r.stderr, /status comment/);
});

test("e2e: with the marker and the status comment, ending is allowed", () => {
  const { run, mark } = setup({ comments: { 314: [comment(ready({ status: "stuck" }))] } });
  mark();
  assert.equal(run(stop()).status, 0);
});

test("e2e: an environment comment counts", () => {
  const { run, mark } = setup({ comments: { 314: [comment({ status: "environment", host: "cloud", pr: null, reason: "node: node --version failed", output: "", decisions: 0, rounds: 0 })] } });
  mark();
  assert.equal(run(stop()).status, 0);
});

test("e2e: a stop right after a block is blocked again, and the count is kept in the marker", () => {
  const { run, mark, markers } = setup();
  mark();
  assert.equal(run(stop()).status, 2);
  assert.equal(run(stop({ stop_hook_active: true })).status, 2);
  assert.equal(readMarker("s1", { SHIP_BUILDER_MARKERS: markers }).stop_blocks, 2);
});

test("e2e: builder-marker.mjs wait lets the turn end; unwait blocks again", () => {
  const { run, mark, env } = setup();
  mark();
  const cli = (...args) => spawnSync(process.execPath, [markerCli, ...args], { env: { ...env, CLAUDE_CODE_SESSION_ID: "s1" }, encoding: "utf8" });
  assert.equal(cli("wait", "--minutes", "30").status, 0);
  assert.equal(run(stop()).status, 0);
  assert.equal(run(stop({ stop_hook_active: true })).status, 0);
  assert.equal(cli("unwait").status, 0);
  assert.equal(run(stop()).status, 2);
});

test("e2e: an expired wait blocks", () => {
  const { run, mark, markers } = setup();
  mark();
  recordWait("s1", 5, { SHIP_BUILDER_MARKERS: markers }, Date.now() - 10 * 60_000);
  assert.equal(run(stop()).status, 2);
});

test("e2e: fails open when gh fails, is missing, or the input is unreadable", () => {
  const failing = setup({ ghFails: true });
  failing.mark();
  assert.equal(failing.run(stop()).status, 0);
  const missing = setup({ noGh: true });
  missing.mark();
  assert.equal(missing.run(stop()).status, 0);
  assert.equal(failing.run("not json").status, 0);
});

test("e2e: a handed-back spec doesn't block (builder-marker.mjs handback)", () => {
  const { run, mark, env } = setup();
  mark();
  const r = spawnSync(process.execPath, [markerCli, "handback", "--specs", "#314"], { env: { ...env, CLAUDE_CODE_SESSION_ID: "s1" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(run(stop()).status, 0);
});
