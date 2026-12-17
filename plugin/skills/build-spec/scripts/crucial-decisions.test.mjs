// node --test skills/build-spec/scripts/crucial-decisions.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseCrucialAlso } from "./crucial-decisions.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "crucial-decisions.mjs");

test("absent line, or no text at all, gives an empty list", () => {
  assert.deepEqual(parseCrucialAlso("# Shipping\n\nDay shift: ≤200 lines, 1 behaviour\n"), []);
  assert.deepEqual(parseCrucialAlso(), []);
});

test("present: the comma-separated items, trimmed, in order", () => {
  const md = "# Shipping\n\nCrucial decisions also: database schema, public API, pricing\n\nMore text\n";
  assert.deepEqual(parseCrucialAlso(md), ["database schema", "public API", "pricing"]);
});

test("bold label, list markers and any letter case are read the same", () => {
  const want = ["auth", "billing"];
  assert.deepEqual(parseCrucialAlso("**Crucial decisions also:** auth, billing"), want);
  assert.deepEqual(parseCrucialAlso("- **Crucial decisions also:** auth, billing"), want);
  assert.deepEqual(parseCrucialAlso("* Crucial decisions also: auth, billing"), want);
  assert.deepEqual(parseCrucialAlso("  - crucial DECISIONS also: auth, billing"), want);
});

test("an empty list, or only commas and spaces, gives an empty list", () => {
  assert.deepEqual(parseCrucialAlso("Crucial decisions also:"), []);
  assert.deepEqual(parseCrucialAlso("Crucial decisions also:   "), []);
  assert.deepEqual(parseCrucialAlso("Crucial decisions also: , ,"), []);
});

test("a trailing period on the line is dropped", () => {
  assert.deepEqual(parseCrucialAlso("Crucial decisions also: auth, billing."), ["auth", "billing"]);
  assert.deepEqual(parseCrucialAlso("Crucial decisions also: ."), []);
});

test("duplicates are kept once, at their first place", () => {
  assert.deepEqual(parseCrucialAlso("Crucial decisions also: auth, billing, auth, billing"), ["auth", "billing"]);
});

test("whitespace around items and at line ends is trimmed", () => {
  assert.deepEqual(parseCrucialAlso("Crucial decisions also:    auth  ,\tbilling   \r\n"), ["auth", "billing"]);
});

test("the first matching line wins", () => {
  assert.deepEqual(parseCrucialAlso("Crucial decisions also: auth\n\nCrucial decisions also: billing\n"), ["auth"]);
  assert.deepEqual(parseCrucialAlso("Crucial decisions also:\nCrucial decisions also: billing\n"), []);
});

const cli = (input) => spawnSync("node", [script], { input, encoding: "utf8" });

test("CLI: reads shipping.md on stdin and prints {also}", () => {
  const r = cli("# Shipping\n\n- **Crucial decisions also:** auth, billing.\n");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { also: ["auth", "billing"] });
});

test("CLI: no line, or empty stdin, prints an empty list", () => {
  for (const input of ["# Shipping\n", ""]) {
    const r = cli(input);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { also: [] });
  }
});
