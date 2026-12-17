import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAll, check, routingModels, splitFrontMatter } from "./lens-agents.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

test("the committed lens agents match their lenses, the finding format and the routing table", () => {
  assert.deepEqual(check(ROOT), [], "run: node skills/pr-review/scripts/lens-agents.mjs write");
});

test("every lens gets an agent, with the routing table's model", () => {
  const skill = readFileSync(join(ROOT, "skills/pr-review/SKILL.md"), "utf8");
  const models = routingModels(skill);
  for (const b of buildAll(ROOT)) {
    const { fm, body } = splitFrontMatter(b.text);
    assert.equal(fm.name, `pr-lens-${b.lens}`);
    assert.equal(fm.tools, "Read, Grep, Glob, Bash");
    assert.equal(fm.model ?? "default", models[b.lens]);
    assert.match(fm.description, new RegExp(`\\(brief ${b.hash}\\)`));
    assert.match(body, /## Your brief/);
    assert.match(body, /## Finding format/);
  }
});

test("routingModels reads the lens rows of the routing table only", () => {
  const md = [
    "| Lens | Runs when | Model |",
    "|---|---|---|",
    "| `standards-and-spec` | always | default |",
    "| `performance` | server code changed | `sonnet` |",
    "| under 200 | `standards-and-spec`, `quality` |",
  ].join("\n");
  assert.deepEqual(routingModels(md), { "standards-and-spec": "default", performance: "sonnet" });
});

// A minimal plugin root with one lens.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lens-agents-"));
  mkdirSync(join(root, "skills/pr-review/lenses"), { recursive: true });
  mkdirSync(join(root, "skills/pr-review/references"), { recursive: true });
  mkdirSync(join(root, "agents"));
  writeFileSync(join(root, "skills/pr-review/SKILL.md"), "| `quality` | code changed | default |\n");
  writeFileSync(join(root, "skills/pr-review/references/finding-format.md"), "# Finding format\n");
  writeFileSync(join(root, "skills/pr-review/lenses/quality.md"), "---\nlens: quality\nsource: code-review-and-quality\n---\n\n# Lens: quality\nBrief.\n");
  writeFileSync(join(root, "agents/pr-lens-reviewer.md"), "kept\n");
  return root;
}

const write = (root) => buildAll(root).forEach((b) => writeFileSync(b.file, b.text));

test("check reports a missing, a stale and a left-over agent, never pr-lens-reviewer", () => {
  const root = fixture();
  assert.deepEqual(check(root), ["missing: agents/pr-lens-quality.md"]);
  write(root);
  assert.deepEqual(check(root), []);
  writeFileSync(join(root, "skills/pr-review/lenses/quality.md"), "---\nlens: quality\nsource: code-review-and-quality\n---\n\n# Lens: quality\nSynced brief.\n");
  assert.deepEqual(check(root), ["stale: agents/pr-lens-quality.md"]);
  write(root);
  writeFileSync(join(root, "agents/pr-lens-gone.md"), "old\n");
  assert.deepEqual(check(root), ["left over: agents/pr-lens-gone.md"]);
  assert.ok(existsSync(join(root, "agents/pr-lens-reviewer.md")));
});

test("the brief hash changes with the brief, the format and the model", () => {
  const root = fixture();
  const first = buildAll(root)[0].hash;
  writeFileSync(join(root, "skills/pr-review/references/finding-format.md"), "# Finding format\nMore.\n");
  const second = buildAll(root)[0].hash;
  writeFileSync(join(root, "skills/pr-review/SKILL.md"), "| `quality` | code changed | `sonnet` |\n");
  const third = buildAll(root)[0].hash;
  assert.equal(new Set([first, second, third]).size, 3);
});

test("a lens with no routing row or no source is refused", () => {
  const root = fixture();
  writeFileSync(join(root, "skills/pr-review/lenses/extra.md"), "---\nlens: extra\nsource: local\n---\nx\n");
  assert.throws(() => buildAll(root), /no row for `extra`/);
  writeFileSync(join(root, "skills/pr-review/lenses/extra.md"), "---\nlens: extra\n---\nx\n");
  writeFileSync(join(root, "skills/pr-review/SKILL.md"), "| `quality` | x | default |\n| `extra` | x | default |\n");
  assert.throws(() => buildAll(root), /no source/);
});
