// The build and land routines set up before the rename curl their instructions from
// grimfeld/skills' main at skills/shift/templates/<kind>-trigger.md. Copies stay at that old path
// until every managed repo has run `/swe-factory:shift setup` again (README, "Moving from ship"),
// and they must be the plugin's own templates byte for byte, so old and new routines follow the same steps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

for (const name of ["build-trigger.md", "land-trigger.md"]) {
  test(`skills/shift/templates/${name} is plugin/skills/shift/templates/${name}, byte for byte`, () => {
    const old = readFileSync(join(root, "skills", "shift", "templates", name));
    const current = readFileSync(join(root, "plugin", "skills", "shift", "templates", name));
    assert.ok(old.equals(current), `copy plugin/skills/shift/templates/${name} to skills/shift/templates/${name}`);
  });
}
