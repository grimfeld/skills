// node --test skills/build-spec/scripts/skill-references.test.mjs
// build-spec's SKILL.md holds what every build needs and points at references/*.md for the rarer cases. Each
// reference is read only when its case occurs, so a file nothing points at is never read, and a pointer to a
// missing file stops a build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..");
const REFS = join(SKILL, "references");
const skill = readFileSync(join(SKILL, "SKILL.md"), "utf8");
const files = readdirSync(REFS).filter((f) => f.endsWith(".md")).sort();
const read = (f) => readFileSync(join(REFS, f), "utf8");
const pointers = (text) => [...text.matchAll(/\$\{CLAUDE_SKILL_DIR\}\/references\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]);

test("build-spec references: every file SKILL.md or a reference points to exists", () => {
  for (const [from, text] of [["SKILL.md", skill], ...files.map((f) => [`references/${f}`, read(f)])]) {
    for (const p of pointers(text)) assert.ok(existsSync(join(REFS, p)), `${from} points to references/${p}, which doesn't exist`);
  }
});

test("build-spec references: SKILL.md points to every reference file", () => {
  assert.ok(files.length > 0);
  const named = new Set(pointers(skill));
  for (const f of files) assert.ok(named.has(f), `references/${f} isn't pointed to from SKILL.md, so no build reads it`);
});

test("build-spec references: each one says when to read it, first", () => {
  for (const f of files) {
    const first = read(f).split("\n").filter((l) => l.trim() && !l.startsWith("#"))[0] ?? "";
    assert.match(first, /^Read (when|with) /, `references/${f} should open with the line saying when to read it`);
  }
});

test("build-spec references: the never-list stays whole in SKILL.md, and only there", () => {
  const list = skill.match(/You must never:\n((?:- .+\n)+)/);
  assert.ok(list, "SKILL.md has its never-list");
  assert.deepEqual(list[1].trim().split("\n").map((l) => l.slice(2).split(/[ ,:]/)[0]), ["merge", "add", "push", "force-push", "touch"]);
  for (const f of files) assert.doesNotMatch(read(f), /You must never/, `references/${f} holds a never-list`);
});
