// node --test skills/build-spec/scripts/owner-picks.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ownerPicks, applyPicks, parseDecisions } from "./select-feedback.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "select-feedback.mjs");

const BODY = `Some summary.

<!-- build:decisions:start -->
## Decisions made during the build
- D1: **Store the count in the PR body** — the morning page already reads it.
  - b: A separate comment — one more API call per PR.
  - c: A label — labels can't hold a number.
- D2: **Number from 1 per PR** — numbers stay local.
  - b: Number across the night — numbers stop being local to the PR.
- Review finding left unfixed: the retry loop has no cap.
<!-- build:decisions:end -->
`;
const ENTRIES = parseDecisions(BODY);
const fb = (id, body) => ({ id, body, url: `https://example.test/c/${id}`, at: `2026-12-08T0${id}:00:00Z` });

test("a letter picks that decision's alternative", () => {
  assert.deepEqual(ownerPicks([fb(1, "D1: b")], ENTRIES), {
    numbered: true,
    picks: [{ n: 1, value: "b", choice: "A separate comment", letter: "b", same: false, feedback_id: 1, url: "https://example.test/c/1" }],
    unknown: [],
  });
});

test("free text becomes the new choice, verbatim", () => {
  const { picks } = ownerPicks([fb(1, "D2: Number per spec, not per PR")], ENTRIES);
  assert.deepEqual(picks, [{ n: 2, value: "Number per spec, not per PR", choice: "Number per spec, not per PR", letter: null, same: false, feedback_id: 1, url: "https://example.test/c/1" }]);
});

test("a keeps the current choice and is recorded as the same", () => {
  const { picks } = ownerPicks([fb(1, "d1: A.")], ENTRIES);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].choice, "Store the count in the PR body");
  assert.equal(picks[0].letter, "a");
  assert.equal(picks[0].same, true);
});

test("letters ignore case and a trailing . or )", () => {
  const { picks } = ownerPicks([fb(1, "D1: C)")], ENTRIES);
  assert.equal(picks[0].choice, "A label");
  assert.equal(picks[0].letter, "c");
});

test("a D<n> with no such decision goes to unknown", () => {
  assert.deepEqual(ownerPicks([fb(1, "D7: b")], ENTRIES), {
    numbered: true, picks: [], unknown: [{ n: 7, value: "b", feedback_id: 1, reason: "no D7" }],
  });
});

test("a letter with no such alternative goes to unknown", () => {
  assert.deepEqual(ownerPicks([fb(1, "D2: c")], ENTRIES), {
    numbered: true, picks: [], unknown: [{ n: 2, value: "c", feedback_id: 1, reason: "no alternative c" }],
  });
});

test("a later line for the same decision overrides an earlier one", () => {
  const { picks } = ownerPicks([fb(1, "D1: b"), fb(2, "D1: c\nD1: Keep it in a file")], ENTRIES);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].choice, "Keep it in a file");
  assert.equal(picks[0].feedback_id, 2);
});

test("an old unnumbered section interprets nothing", () => {
  const old = parseDecisions("- Stored the count in the PR body — the page reads it.");
  assert.deepEqual(ownerPicks([fb(1, "D1: b")], old), { numbered: false, picks: [], unknown: [] });
});

test("a D<n>: line among other text in a comment is still read", () => {
  const body = "Thanks, looks good.\n\n  D2: b  \nAlso please fix the typo in D1's text.";
  const { picks, unknown } = ownerPicks([fb(1, body)], ENTRIES);
  assert.deepEqual(picks.map((p) => [p.n, p.choice]), [[2, "Number across the night"]]);
  assert.deepEqual(unknown, []);
});

test("applyPicks swaps a picked letter with the old choice, keeping letters stable", () => {
  const before = structuredClone(ENTRIES);
  const { picks } = ownerPicks([fb(1, "D1: c")], ENTRIES);
  const after = applyPicks(ENTRIES, picks);
  assert.deepEqual(ENTRIES, before, "no mutation");
  assert.deepEqual(after[0], {
    n: 1, choice: "A label", was: "Store the count in the PR body", why: null,
    alternatives: [
      { letter: "b", text: "A separate comment", tradeoff: "one more API call per PR." },
      { letter: "c", text: "Store the count in the PR body", tradeoff: "the morning page already reads it." },
    ],
  });
  assert.deepEqual(after.slice(1), ENTRIES.slice(1));
});

test("applyPicks with free text keeps the alternatives unchanged", () => {
  const { picks } = ownerPicks([fb(1, "D2: Number per spec")], ENTRIES);
  const [, d2] = applyPicks(ENTRIES, picks);
  assert.deepEqual(d2, { n: 2, choice: "Number per spec", was: "Number from 1 per PR", why: null, alternatives: ENTRIES[1].alternatives });
});

test("applyPicks leaves a decision picked as a unchanged", () => {
  const { picks } = ownerPicks([fb(1, "D1: a")], ENTRIES);
  assert.deepEqual(applyPicks(ENTRIES, picks), ENTRIES);
});

test("a second pick sets was to the choice it replaces", () => {
  const once = applyPicks(ENTRIES, ownerPicks([fb(1, "D1: b")], ENTRIES).picks);
  const twice = applyPicks(once, ownerPicks([fb(2, "D1: c")], once).picks);
  assert.equal(twice[0].choice, "A label");
  assert.equal(twice[0].was, "A separate comment");
  assert.deepEqual(twice[0].alternatives.map((a) => a.text), ["Store the count in the PR body", "A separate comment"]);
});

const cli = (input) => spawnSync(process.execPath, [script, "picks"], { input: JSON.stringify(input), encoding: "utf8" });

test("CLI picks prints the picks and the rewritten section", () => {
  const run = cli({ feedback: [fb(1, "D1: c\nD9: b")], body: BODY });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.numbered, true);
  assert.deepEqual(out.picks.map((p) => [p.n, p.choice]), [[1, "A label"]]);
  assert.deepEqual(out.unknown, [{ n: 9, value: "b", feedback_id: 1, reason: "no D9" }]);
  assert.match(out.section, /^- D1: \*\*A label\*\* \(chosen by the owner, was Store the count in the PR body\)$/m);
  assert.match(out.section, /^  - c: Store the count in the PR body — the morning page already reads it\.$/m);
  assert.match(out.section, /^<!-- build:decisions:start -->\n## Decisions made during the build\n/);
});

test("CLI picks prints no section when nothing changes or the section is old", () => {
  const same = JSON.parse(cli({ feedback: [fb(1, "D1: a")], body: BODY }).stdout);
  assert.equal(same.section, null);
  assert.equal(same.picks.length, 1);
  const old = JSON.parse(cli({ feedback: [fb(1, "D1: b")], body: "<!-- build:decisions:start -->\n- An old line\n<!-- build:decisions:end -->" }).stdout);
  assert.deepEqual(old, { numbered: false, picks: [], unknown: [], section: null });
});
