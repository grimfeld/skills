// node --test skills/build-spec/scripts/spec-flags.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { manualTesting } from "./spec-flags.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "spec-flags.mjs");
const specWith = (uiStates, after = "## Implementation decisions\n\n- Something.\n") => `## Problem\n\nA thing.\n\n## UI states\n\n${uiStates}\n\n${after}`;

test("manual testing: a spec without the line reads as not needed", () => {
  assert.deepEqual(manualTesting(specWith("Empty, loading, error: shown.")), { needed: false, reason: "" });
  assert.deepEqual(manualTesting(""), { needed: false, reason: "" });
  assert.deepEqual(manualTesting(undefined), { needed: false, reason: "" });
});

test("manual testing: needed, with its reason", () => {
  assert.deepEqual(manualTesting(specWith("A new settings screen.\n\nManual testing: needed (new settings screen)")), { needed: true, reason: "new settings screen" });
  assert.deepEqual(manualTesting(specWith("Manual testing: Needed")), { needed: true, reason: "" });
});

test("manual testing: not needed, and anything but needed, reads as not needed", () => {
  assert.deepEqual(manualTesting(specWith("Manual testing: not needed (no new screens).")), { needed: false, reason: "no new screens" });
  assert.deepEqual(manualTesting(specWith("Manual testing: maybe")), { needed: false, reason: "" });
});

test("manual testing: the bold and list forms are read", () => {
  assert.deepEqual(manualTesting(specWith("**Manual testing: needed** (a new card)")), { needed: true, reason: "a new card" });
  assert.deepEqual(manualTesting(specWith("- **Manual testing:** needed (drag and drop)")), { needed: true, reason: "drag and drop" });
  assert.deepEqual(manualTesting(specWith("- Manual testing: not needed (copy only)")), { needed: false, reason: "copy only" });
});

test("manual testing: only the line under UI states counts", () => {
  const body = "## Acceptance criteria\n\n- Manual testing: needed (outside)\n\n" + specWith("No UI", "## Implementation decisions\n\nManual testing: needed (also outside)\n");
  assert.deepEqual(manualTesting(body), { needed: false, reason: "" });
  assert.deepEqual(manualTesting("## UI states\r\n\r\nManual testing: needed (crlf)\r\n"), { needed: true, reason: "crlf" });
});

test("cli: manual-testing reads the spec body on stdin and prints the JSON", () => {
  const out = spawnSync("node", [script, "manual-testing"], { encoding: "utf8", input: specWith("Manual testing: needed (new screen)") });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { needed: true, reason: "new screen" });
  const bad = spawnSync("node", [script, "nope"], { encoding: "utf8", input: "" });
  assert.equal(bad.status, 1);
});
