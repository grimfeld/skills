// node --test skills/build-spec/scripts/decisions.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDecisions, renderDecisions } from "./select-feedback.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "select-feedback.mjs");

const SECTION = `<!-- build:decisions:start -->
## Decisions made during the build
- D1: **Store the count in the PR body** — the morning page already reads it.
  - b: A separate comment — one more API call per PR.
  - c: A label — labels can't hold a number.
- D2: **Number from 1 per PR** (chosen by the owner, was Number across the night)
  - b: Number across the night — numbers stop being local to the PR.
- Review finding left unfixed: the retry loop has no cap.
<!-- build:decisions:end -->
`;

const ENTRIES = [
  {
    n: 1, choice: "Store the count in the PR body", why: "the morning page already reads it.", was: null,
    alternatives: [
      { letter: "b", text: "A separate comment", tradeoff: "one more API call per PR." },
      { letter: "c", text: "A label", tradeoff: "labels can't hold a number." },
    ],
  },
  {
    n: 2, choice: "Number from 1 per PR", why: null, was: "Number across the night",
    alternatives: [{ letter: "b", text: "Number across the night", tradeoff: "numbers stop being local to the PR." }],
  },
  { line: "Review finding left unfixed: the retry loop has no cap." },
];

test("parses a numbered section into choices, reasons, lettered alternatives and the owner's pick", () => {
  assert.deepEqual(parseDecisions(SECTION), ENTRIES);
});

test("renders entries as the full section, markers and heading included", () => {
  assert.equal(renderDecisions(ENTRIES), SECTION);
});

test("render then parse gives back the entries; parse then render gives back the text", () => {
  assert.deepEqual(parseDecisions(renderDecisions(ENTRIES)), ENTRIES);
  assert.equal(renderDecisions(parseDecisions(SECTION)), SECTION);
});

test("a decision with no reason and no alternatives renders as the bold choice alone", () => {
  const entries = [{ n: 1, choice: "Keep it", why: null, alternatives: [], was: null }];
  const text = renderDecisions(entries);
  assert.match(text, /^- D1: \*\*Keep it\*\*$/m);
  assert.deepEqual(parseDecisions(text), entries);
});

test("no entries renders the heading between the markers and nothing else", () => {
  assert.equal(renderDecisions([]), "<!-- build:decisions:start -->\n## Decisions made during the build\n<!-- build:decisions:end -->\n");
  assert.deepEqual(parseDecisions(renderDecisions([])), []);
});

test("an old unnumbered section parses to one line entry per bullet, wrapped lines joined", () => {
  const old = `Intro text.

<!-- build:decisions:start -->
## Decisions made during the build
- Used a plain object for the cache — no dependency needed.
- Kept the old flag name
  for compatibility with existing scripts.
<!-- build:decisions:end -->

## Testing
- not a decision
`;
  assert.deepEqual(parseDecisions(old), [
    { line: "Used a plain object for the cache — no dependency needed." },
    { line: "Kept the old flag name for compatibility with existing scripts." },
  ]);
});

test("a section mixing finding lines with numbered decisions keeps their order", () => {
  const mixed = `<!-- build:decisions:start -->
## Decisions made during the build
- Finding: the parser accepts tabs.
- D1: **Use tabs** — the file already does.
  - b: Spaces — reformats the whole file.
- Decided by the owner: keep the old name.
<!-- build:decisions:end -->`;
  assert.deepEqual(parseDecisions(mixed), [
    { line: "Finding: the parser accepts tabs." },
    { n: 1, choice: "Use tabs", why: "the file already does.", was: null, alternatives: [{ letter: "b", text: "Spaces", tradeoff: "reformats the whole file." }] },
    { line: "Decided by the owner: keep the old name." },
  ]);
});

test("text without the markers is parsed whole", () => {
  assert.deepEqual(parseDecisions("## Decisions made during the build\n- D3: **Ship it**\n  - b: Wait\n"), [
    { n: 3, choice: "Ship it", why: null, was: null, alternatives: [{ letter: "b", text: "Wait", tradeoff: null }] },
  ]);
});

test("empty or odd input gives an empty list, never an error", () => {
  assert.deepEqual(parseDecisions(""), []);
  assert.deepEqual(parseDecisions(undefined), []);
  assert.deepEqual(parseDecisions("<!-- build:decisions:start -->\n<!-- build:decisions:end -->"), []);
  assert.deepEqual(parseDecisions("stray prose\n  - b: orphan alternative"), []);
});

const cli = (args, input) => spawnSync(process.execPath, [script, ...args], { input, encoding: "utf8" });

test("CLI decisions: reads the section on stdin, prints the entries and the count of numbered ones", () => {
  const out = cli(["decisions"], SECTION);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { decisions: ENTRIES, numbered: 2 });
});

test("CLI render-decisions: reads entries as JSON on stdin, prints the section markdown", () => {
  const out = cli(["render-decisions"], JSON.stringify(ENTRIES));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, SECTION);
});

test("CLI render-decisions: input that is not a JSON list fails with a message", () => {
  const out = cli(["render-decisions"], "{}");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /select-feedback:/);
});

test("an owner's pick with a why keeps both, with a parenthesis in the why", () => {
  const line = "- D1: **X** (chosen by the owner, was Y) — why (see #3)";
  const [e] = parseDecisions(line);
  assert.equal(e.choice, "X");
  assert.equal(e.was, "Y");
  assert.equal(e.why, "why (see #3)");
  const rendered = renderDecisions([e]);
  assert.match(rendered, /^- D1: \*\*X\*\* \(chosen by the owner, was Y\) — why \(see #3\)$/m);
  assert.deepEqual(parseDecisions(rendered), [e]);
  assert.equal(renderDecisions(parseDecisions(rendered)), rendered);
});
