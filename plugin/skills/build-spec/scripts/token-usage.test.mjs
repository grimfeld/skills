// node --test skills/build-spec/scripts/token-usage.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "token-usage.mjs");
const run = (argv, input) => JSON.parse(execFileSync("node", [script, ...argv], { input, encoding: "utf8" }));

const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 } };
const one = { in: 10, out: 100, cache_read: 1000, cache_write_5m: 20, cache_write_1h: 30 };
const times = (k) => Object.fromEntries(Object.entries(one).map(([f, v]) => [f, v * k]));
const msg = (id, gitBranch, cwd, { model = "claude-opus-5-5", u = usage, content = [] } = {}) =>
  JSON.stringify({ type: "assistant", gitBranch, cwd, message: { id, model, usage: u, content } });
const spawn = (toolUseId) => [{ type: "tool_use", id: toolUseId, name: "Agent", input: {} }];

function fixture() {
  const projects = mkdtempSync(join(tmpdir(), "token-usage-"));
  const dir = join(projects, "-home-user-repo");
  const subs = join(dir, "s1", "subagents");
  mkdirSync(subs, { recursive: true });
  const wt = "/home/user/repo/.claude/worktrees";
  writeFileSync(join(dir, "s1.jsonl"), [
    msg("m1", "spec/602-tie", `${wt}/spec-602-tie`),
    msg("m1", "spec/602-tie", `${wt}/spec-602-tie`), // the same message, another streamed block
    msg("m2", "spec/602-tie", `${wt}/spec-602-tie`, { content: spawn("tu-impl") }), // starts the implementer
    msg("m3", "main", "/home/user/repo"),
    msg("m4", "spec/999-other", "/x"), // a spec not in this session: shared
    msg("m5", "main", "/home/user/repo", { content: spawn("tu-review") }), // starts a subagent from no spec
    msg("m6", "main", "/home/user/repo", { u: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 } }),
    '{"type":"user"}',
    "not json",
  ].join("\n"));
  // Implementer on its own ticket branch and agent worktree: counts toward #602, its parent's spec.
  writeFileSync(join(subs, "agent-impl.jsonl"), [
    msg("s1", "ticket/1", `${wt}/agent-abc`, { content: spawn("tu-nested") }),
    msg("s2", "ticket/1", `${wt}/agent-abc`, { model: "claude-haiku-5-5" }),
  ].join("\n"));
  writeFileSync(join(subs, "agent-impl.meta.json"), JSON.stringify({ toolUseId: "tu-impl" }));
  // Nested: started by the implementer, so #602 too.
  writeFileSync(join(subs, "agent-nested.jsonl"), msg("n1", "HEAD", "/tmp/x"));
  writeFileSync(join(subs, "agent-nested.meta.json"), JSON.stringify({ toolUseId: "tu-nested" }));
  // Started from no spec, but this message runs in #603's worktree: #603.
  writeFileSync(join(subs, "agent-review.jsonl"), [msg("r1", "HEAD", `${wt}/spec-603-sugg`), msg("r2", "main", "/home/user/repo")].join("\n"));
  writeFileSync(join(subs, "agent-review.meta.json"), JSON.stringify({ toolUseId: "tu-review" }));
  return projects;
}

test("count attributes messages by branch, worktree and parent spec, once each", () => {
  const out = run(["count", "--specs", "#602 #603", "--session", "s1", "--projects", fixture()]);
  assert.equal(out.session, "s1");
  assert.deepEqual(out.specs["602"], { "claude-opus-5-5": times(4), "claude-haiku-5-5": one });
  assert.deepEqual(out.specs["603"], { "claude-opus-5-5": one });
  // m3, m4, m5, r2, and m6 whose cache writes have no 5m/1h split (all counted 5m).
  assert.deepEqual(out.shared, { "claude-opus-5-5": { in: 50, out: 500, cache_read: 5000, cache_write_5m: 130, cache_write_1h: 120 } });
  assert.deepEqual(out.unmatched, []);
});

test("count prints null and lists a spec no message matched, warns on stderr, and still exits 0", () => {
  const r = spawnSync("node", [script, "count", "--specs", "602,603,604,605", "--session", "s1", "--projects", fixture()], { encoding: "utf8" });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.specs["604"], null);
  assert.equal(out.specs["605"], null);
  assert.deepEqual(out.unmatched, ["604", "605"]);
  assert.deepEqual(out.specs["603"], { "claude-opus-5-5": one });
  assert.match(r.stderr, /#604/);
  assert.match(r.stderr, /#605/);
  assert.equal(r.stderr.trim().split("\n").length, 2);
});

test("count fails clearly without specs", () => {
  assert.throws(() => execFileSync("node", [script, "count"], { stdio: "pipe" }), /count needs --specs/);
});

test("price marks unpriced models and specs that never reported", () => {
  const rows = [
    { spec: 602, session: "a", tokens: { "claude-opus-5-5": one, "claude-mystery-9": one }, session_shared: { "claude-opus-5-5": one } },
    { spec: 603, session: "a", tokens: null },
    { spec: 604, session: "__proto__", tokens: { constructor: one } },
    { spec: 605, session: "a", tokens: {} },
  ];
  const out = run(["price"], JSON.stringify(rows));
  // Opus: 10×4 + 100×20 + 1000×0.2 + 20×5 + 30×8 = 2580 per million.
  assert.deepEqual(out.specs["602"], { usd: 0.0026, out: 200, fresh_in: 120, cache_read: 2000, unpriced: ["claude-mystery-9"] });
  assert.equal(out.specs["603"], null);
  assert.deepEqual(out.specs["604"].unpriced, ["constructor"]);
  assert.equal(out.specs["605"], null); // {} reads as not reported, like null
  assert.deepEqual(out.sessions.a.not_reported, [603, 605]);
  assert.equal(out.sessions.a.total.usd, 0.0052);
  assert.deepEqual(out.sessions.__proto__.specs, [604]);
  assert.deepEqual(out.night.not_reported, [603, 605]);
  assert.deepEqual(out.night.unpriced.sort(), ["claude-mystery-9", "constructor"]);
});

test("mark validates and echoes the spec number on one line", () => {
  assert.equal(execFileSync("node", [script, "mark", "602"], { encoding: "utf8" }), '{"mark":"602"}\n');
  assert.deepEqual(run(["mark", "#602"]), { mark: "602" });
  for (const bad of [[], ["abc"], ["60x"]]) {
    const r = spawnSync("node", [script, "mark", ...bad], { encoding: "utf8" });
    assert.equal(r.status, 1, bad.join(" "));
    assert.match(r.stderr, /usage: token-usage\.mjs mark <n>/);
  }
});

const bash = (command, id = `tu-${command.length}-${Math.random()}`) => [{ type: "tool_use", id, name: "Bash", input: { command } }];
const tu = "node /tmp/swe-factory/plugin/skills/build-spec/scripts/token-usage.mjs";

function markedFixture() {
  const projects = mkdtempSync(join(tmpdir(), "token-usage-marks-"));
  const dir = join(projects, "-home-user-repo");
  const subs = join(dir, "s2", "subagents");
  mkdirSync(subs, { recursive: true });
  const b = "spec/602-first"; // the branch never leaves #602
  writeFileSync(join(dir, "s2.jsonl"), [
    JSON.stringify({ type: "user", message: { content: `Run ${tu} mark 603 first` } }), // the prompt quoting it: not a mark
    msg("a1", b, "/repo", { content: [{ type: "text", text: `I will run ${tu} mark 603` }] }), // before any mark: shared
    msg("a2", b, "/repo", { content: bash(`cd /repo && ${tu} mark 602`) }),
    msg("a3", b, "/repo"),
    msg("a4", b, "/repo", { content: bash(`${tu} mark "#603" 2>&1`) }),
    msg("a5", b, "/repo", { content: spawn("tu-a") }), // starts a subagent while on #603
    msg("a6", b, "/repo", { content: bash(`${tu} mark 602`) }), // back to #602
    msg("a7", b, "/repo"),
    msg("a8", b, "/repo", { content: bash(`${tu} mark 999`) }), // a spec not in --specs: shared
    msg("a9", b, "/repo", { content: spawn("tu-late") }), // starts a subagent under mark 999
  ].join("\n"));
  // Started under a mark for a spec not counted: its own branch decides (#603 here).
  writeFileSync(join(subs, "agent-late.jsonl"), [
    msg("l1", "spec/603-second", "/repo"),
    msg("l2", "main", "/repo", { content: bash(`${tu} mark 602`) }), // a mark in a subagent moves nothing
    msg("l3", "main", "/repo"),
  ].join("\n"));
  writeFileSync(join(subs, "agent-late.meta.json"), JSON.stringify({ toolUseId: "tu-late" }));
  // On #602's branch and a ticket worktree, but started after mark 603: #603.
  writeFileSync(join(subs, "agent-a.jsonl"), [
    msg("s1", b, "/repo/.claude/worktrees/spec-602-first", { content: spawn("tu-n") }),
    msg("s2", "ticket/7", "/repo/.claude/worktrees/agent-xyz"),
  ].join("\n"));
  writeFileSync(join(subs, "agent-a.meta.json"), JSON.stringify({ toolUseId: "tu-a" }));
  writeFileSync(join(subs, "agent-n.jsonl"), msg("n1", "spec/602-first", "/repo"));
  writeFileSync(join(subs, "agent-n.meta.json"), JSON.stringify({ toolUseId: "tu-n" }));
  return projects;
}

test("count splits a session by its marks, and subagents follow the mark of their Agent call", () => {
  const out = run(["count", "--specs", "602,603", "--session", "s2", "--projects", markedFixture()]);
  assert.deepEqual(out.specs["602"], { "claude-opus-5-5": times(4) }); // a2, a3, a6, a7
  assert.deepEqual(out.specs["603"], { "claude-opus-5-5": times(6) }); // a4, a5, s1, s2, n1, l1
  assert.deepEqual(out.shared, { "claude-opus-5-5": times(5) }); // a1, a8, a9, l2, l3
  assert.deepEqual(out.unmatched, []);
});

const ns = (json, line = "night-shift: …") => `<!-- night-shift ${JSON.stringify(json)} -->\n${line}`;
const c = (id, at, body, author_association = "OWNER") => ({ id, created_at: `2026-11-${at}Z`, author_association, body });

function rowsFixture() {
  const dir = mkdtempSync(join(tmpdir(), "token-usage-rows-"));
  const tok = { "claude-opus-5-5": one };
  const write = (n, comments) => writeFileSync(join(dir, `${n}.json`), JSON.stringify(comments));
  // Dispatched, then ready with tokens and the session's shared bucket.
  write(650, [
    c(1, "24T20:00:00", ns({ status: "dispatched", routine: "r1", session: "sess-a" })),
    c(2, "24T20:01:00", "a person's comment"),
    c(3, "25T03:00:00", ns({ status: "ready", pr: 700, reason: "", decisions: 2, rounds: 1, tokens: tok, session_shared: tok })),
    // Forged by someone without write access: ignored.
    c(5, "25T08:00:00", ns({ status: "dispatched", routine: "x", session: "forged" }), "NONE"),
    c(6, "25T08:01:00", ns({ status: "ready", pr: 700, tokens: { "claude-opus-5-5": times(99) } }), "CONTRIBUTOR"),
    { id: 7, created_at: "2026-11-25T08:02:00Z", body: ns({ status: "ready", pr: 700, tokens: { "claude-opus-5-5": times(99) } }) }, // no author_association
    c(4, "25T07:00:00", "<!-- ship:morning-page -->\nReviewed on this morning's page: https://claude.ai/x"),
  ]);
  // Dispatched only: still building.
  write(651, [c(10, "24T20:00:00", ns({ status: "dispatched", routine: "r1", session: "sess-a" }))]);
  // Last night's tokens, before tonight's dispatched: null, not last night's numbers.
  write(652, [
    c(20, "23T20:00:00", ns({ status: "dispatched", routine: "r2", session: "old" })),
    c(21, "24T03:00:00", ns({ status: "stuck", pr: null, reason: "x", decisions: 0, rounds: 0, tokens: tok })),
    c(22, "24T20:00:00", ns({ status: "dispatched", routine: "r2", session: "sess-b" })),
    c(23, "25T02:00:00", ns({ status: "stuck", pr: null, reason: "depends on #651", decisions: 0, rounds: 0 })),
  ]);
  // Posted without tokens, then re-posted with them: the newest wins. Listed out of order.
  write(653, [
    c(32, "25T04:00:00", ns({ status: "ready", pr: 701, reason: "", decisions: 1, rounds: 0, tokens: { "claude-opus-5-5": times(2) } })),
    c(30, "24T20:00:00", ns({ status: "dispatched", routine: "r3", session: "sess-c" })),
    c(31, "25T03:00:00", ns({ status: "ready", pr: 701, reason: "", decisions: 1, rounds: 0, tokens: tok })),
  ]);
  // The builder's count failed: its newest comment says null, which wins over an older count.
  write(654, [
    c(40, "24T20:00:00", ns({ status: "dispatched", routine: "r4", session: "sess-d" })),
    c(41, "25T03:00:00", ns({ status: "ready", pr: 702, reason: "", decisions: 0, rounds: 0, tokens: tok })),
    c(42, "25T05:00:00", ns({ status: "ready", pr: 702, reason: "", decisions: 0, rounds: 0, tokens: null })),
  ]);
  return { dir, tok };
}

test("rows builds price's input from each spec's comments after its newest dispatched", () => {
  const { dir, tok } = rowsFixture();
  const rows = run(["rows", "--specs", "650,#651 652,653,654", "--from", dir]);
  assert.deepEqual(rows, [
    { spec: 650, session: "sess-a", tokens: tok, session_shared: tok },
    { spec: 651, session: "sess-a", tokens: null, status: "building" },
    { spec: 652, session: "sess-b", tokens: null },
    { spec: 653, session: "sess-c", tokens: { "claude-opus-5-5": times(2) } },
    { spec: 654, session: "sess-d", tokens: null },
  ]);
});

test("rows | price gives what the hand-written rows give", () => {
  const { dir, tok } = rowsFixture();
  const rows = execFileSync("node", [script, "rows", "--specs", "650,651,652,653,654", "--from", dir], { encoding: "utf8" });
  const byHand = [
    { spec: 650, session: "sess-a", tokens: tok, session_shared: tok },
    { spec: 651, session: "sess-a", tokens: null },
    { spec: 652, session: "sess-b", tokens: null },
    { spec: 653, session: "sess-c", tokens: { "claude-opus-5-5": times(2) } },
    { spec: 654, session: "sess-d", tokens: null },
  ];
  assert.deepEqual(run(["price"], rows), run(["price"], JSON.stringify(byHand)));
});

test("rows reads an environment failure as a report, not as building", () => {
  const dir = mkdtempSync(join(tmpdir(), "token-usage-rows-"));
  const tok = { "claude-opus-5-5": one };
  writeFileSync(join(dir, "660.json"), JSON.stringify([
    c(50, "24T20:00:00", ns({ status: "dispatched", routine: "r1", session: "sess-e" })),
    c(51, "24T20:04:00", ns({ status: "environment", host: "cloud", pr: null, reason: "node: node --version failed", output: "x", decisions: 0, rounds: 0, tokens: tok })),
  ]));
  writeFileSync(join(dir, "661.json"), JSON.stringify([
    c(52, "24T20:00:00", ns({ status: "dispatched", routine: "r1", session: "sess-e" })),
    c(53, "24T20:04:00", ns({ status: "environment", host: "mac", pr: null, reason: "npm: npm ci failed", output: "x", decisions: 0, rounds: 0 })),
  ]));
  assert.deepEqual(run(["rows", "--specs", "660,661", "--from", dir]), [
    { spec: 660, session: "sess-e", tokens: tok },
    { spec: 661, session: "sess-e", tokens: null },
  ]);
});

test("rows fails clearly without specs", () => {
  assert.throws(() => execFileSync("node", [script, "rows"], { stdio: "pipe" }), /rows needs --specs/);
});

test("rows takes a Mac dispatch's session from its record, so a Mac chain prices as one session", () => {
  const dir = mkdtempSync(join(tmpdir(), "token-usage-rows-"));
  const rec = { id: "20261208T230102Z-0-670-671", log: "~/.ship/builds/o-r/20261208T230102Z-0-670-671.log" };
  writeFileSync(join(dir, "670.json"), JSON.stringify([c(60, "24T20:00:00", ns({ status: "dispatched", shift: "night", host: "mac", record: rec }))]));
  writeFileSync(join(dir, "671.json"), JSON.stringify([c(61, "24T20:00:00", ns({ status: "dispatched", shift: "night", host: "mac", record: rec }))]));
  assert.deepEqual(run(["rows", "--specs", "670,671", "--from", dir]), [
    { spec: 670, session: `mac:${rec.id}`, tokens: null, status: "building" },
    { spec: 671, session: `mac:${rec.id}`, tokens: null, status: "building" },
  ]);
});

test("rows reads an adjust that found no feedback as a report", () => {
  const dir = mkdtempSync(join(tmpdir(), "token-usage-rows-"));
  writeFileSync(join(dir, "680.json"), JSON.stringify([
    c(70, "24T20:00:00", ns({ status: "dispatched", shift: "day", host: "mac", record: { id: "20261208T230102Z-0-680", log: "~/x.log" } })),
    c(71, "24T20:04:00", ns({ status: "no-feedback", pr: 412 })),
  ]));
  assert.deepEqual(run(["rows", "--specs", "680", "--from", dir]), [{ spec: 680, session: "mac:20261208T230102Z-0-680", tokens: null }]);
});

test("mark takes an optional phase, and refuses one that isn't a short lowercase word", () => {
  assert.deepEqual(run(["mark", "602", "fix-1"]), { mark: "602", phase: "fix-1" });
  for (const bad of [["602", "Fix"], ["602", "a b"], ["602", "x", "y"]]) {
    const r = spawnSync("node", [script, "mark", ...bad], { encoding: "utf8" });
    assert.equal(r.status, 1, bad.join(" "));
  }
});

test("count splits a marked spec by phase, with turns, cold cache writes and subagents by type", () => {
  const projects = mkdtempSync(join(tmpdir(), "token-usage-phases-"));
  const dir = join(projects, "-home-user-repo");
  const subs = join(dir, "s3", "subagents");
  mkdirSync(subs, { recursive: true });
  const bs = "node /tmp/swe-factory/plugin/skills/build-spec/scripts/build-spec.mjs";
  const cold = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 60000 };
  writeFileSync(join(dir, "s3.jsonl"), [
    msg("p1", "main", "/repo", { content: bash(`${bs} start 602 --mode build`) }),
    msg("p2", "main", "/repo", { u: cold }),
    msg("p3", "main", "/repo", { content: bash(`${tu} mark 602 build`) }),
    msg("p4", "main", "/repo", { content: spawn("tu-i") }),
    msg("p5", "main", "/repo", { content: bash(`${tu} mark 602 fix-1 && git status`) }),
    msg("p6", "main", "/repo", { content: bash(`${bs} finish 602 --status ready`) }),
    msg("p7", "main", "/repo", { content: bash(`${tu} mark 602`) }),
  ].join("\n"));
  writeFileSync(join(subs, "agent-i.jsonl"), [msg("i1", "ticket/1", "/wt"), msg("i2", "ticket/1", "/wt", { model: "claude-sonnet-5-5" })].join("\n"));
  writeFileSync(join(subs, "agent-i.meta.json"), JSON.stringify({ toolUseId: "tu-i", agentType: "swe-factory:implementer" }));
  const out = run(["count", "--specs", "602", "--session", "s3", "--projects", projects]);
  const p = out.phases["602"];
  assert.deepEqual(Object.keys(p).sort(), ["build", "finish", "fix-1", "start", "work"]);
  assert.equal(p.start.turns, 2);
  assert.equal(p.start.cold_writes, 1);
  assert.equal(p.build.turns, 2); // p3, p4; the implementer's messages aren't turns
  assert.deepEqual(p.build.tokens, { "claude-opus-5-5": times(3), "claude-sonnet-5-5": one });
  assert.equal(p["fix-1"].turns, 1);
  assert.equal(p.finish.turns, 1);
  assert.equal(p.work.turns, 1);
  assert.deepEqual(out.agents["602"], { "swe-factory:implementer": { "claude-opus-5-5": one, "claude-sonnet-5-5": one } });
});

test("count without marks has no phases", () => {
  const out = run(["count", "--specs", "602", "--session", "s1", "--projects", fixture()]);
  assert.deepEqual(out.phases, {});
  assert.deepEqual(out.agents, {});
});
