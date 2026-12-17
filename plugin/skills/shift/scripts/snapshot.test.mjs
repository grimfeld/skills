// node --test skills/shift/scripts/snapshot.test.mjs
process.env.TZ = "UTC";
import { test } from "node:test";
import assert from "node:assert/strict";
import { stuckQuestion, snapshotDoc } from "./snapshot.mjs";
import { parseConfig } from "./config.mjs";
import { validSnapshot } from "../../dashboard/scripts/board.mjs";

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
  assert.deepEqual(doc.tryCopies, [{ repo: "o/a", pr: 9, command: "/swe-factory:shift try o/a#9" }]);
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

// --- the dashboard in the config

test("config: the dashboard's URL is kept when it is a claude.ai artifact link, else dropped with a warning", () => {
  assert.equal(parseConfig("").dashboard, null);
  assert.equal(parseConfig(JSON.stringify({ dashboard: "https://claude.ai/artifact/abc-123" })).dashboard, "https://claude.ai/artifact/abc-123");
  assert.equal(parseConfig(JSON.stringify({ dashboard: "https://claude.ai/code/artifact/0f1e-2d" })).dashboard, "https://claude.ai/code/artifact/0f1e-2d");
  const bad = parseConfig(JSON.stringify({ dashboard: "https://evil.example/artifact/x" }));
  assert.equal(bad.dashboard, null);
  assert.match(bad.warnings.join("\n"), /dashboard/);
});

test("snapshotDoc: the specs the Build cap holds back, an extra field the dashboard's check allows", () => {
  const doc = snapshotDoc(state({ repos: [{ repo: "o/a", issues: [], stuck: [], queued: [{ number: 7, title: "Seven <b>" }, { number: "x" }] }] }));
  assert.deepEqual(doc.queued, [{ repo: "o/a", spec: 7, title: "Seven <b>" }]);
  assert.ok(validSnapshot(doc));
  assert.deepEqual(snapshotDoc(state()).queued, []);
});
