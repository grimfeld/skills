// node --test skills/setup-ship/scripts/cloud-setup.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "cloud-setup.sh");
const repo = join(here, "..", "..", "..");

// A temp folder holding shipping.md with the given Build environment lines (null: no section).
function project(lines) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-setup-"));
  const section = lines === null ? "" : `## Build environment\n\nWhat a build needs.\n\n${lines.join("\n")}\n\n`;
  writeFileSync(join(dir, "shipping.md"),
    `# Shipping\n\n## Checks\n\n- **Setup:** \`touch ${join(dir, "outside")}\`\n\n${section}## Spec labels\n\n- **Image:** \`not/this\`\n`);
  return dir;
}

function run(dir, env = {}, path = process.env.PATH) {
  return spawnSync("bash", [script, join(dir, "shipping.md")], {
    encoding: "utf8",
    env: { PATH: path, HOME: process.env.HOME, ...env },
  });
}

const remote = { CLAUDE_CODE_REMOTE: "true" };

test("does nothing unless CLAUDE_CODE_REMOTE is true", () => {
  const dir = project([]);
  const marker = join(dir, "a");
  writeFileSync(join(dir, "shipping.md"), `## Build environment\n\n- **Setup:** \`touch ${marker}\`\n`);
  for (const env of [{}, { CLAUDE_CODE_REMOTE: "false" }, { CLAUDE_CODE_REMOTE: "1" }]) {
    const out = run(dir, env);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(existsSync(marker), false, JSON.stringify(env));
  }
});

let scratch;
function dir0() { return (scratch ??= mkdtempSync(join(tmpdir(), "cloud-setup-"))); }

test("runs every Setup command in a cloud session, and only the section's", () => {
  const dir = project(null);
  const [a, b] = [join(dir, "a"), join(dir, "b")];
  writeFileSync(join(dir, "shipping.md"), readFileSync(join(dir, "shipping.md"), "utf8").replace("## Spec labels",
    `## Build environment\n\n- **Builds:** \`cloud\`\n- **Image:** none\n- **Setup:** \`touch ${a}\`, \`command -v true >/dev/null || exit 1; echo hi > ${b}\`\n- **Check:** \`touch ${join(dir, "check")}\`\n\n## Spec labels`));
  const out = run(dir, remote);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(existsSync(a), "first Setup command ran");
  assert.equal(readFileSync(b, "utf8"), "hi\n", "second Setup command ran whole");
  assert.equal(existsSync(join(dir, "check")), false, "Check commands are the builder's, not setup's");
  assert.equal(existsSync(join(dir, "outside")), false, "a Setup line outside the section is ignored");
});

test("a failing Setup command is printed, the others still run, and it exits 0", () => {
  const dir = project([]);
  const [a, c] = [join(dir, "a"), join(dir, "c")];
  writeFileSync(join(dir, "shipping.md"),
    `## Build environment\n\n- **Setup:** \`touch ${a}\`, \`exit 3\`, \`touch ${c}\`\n`);
  const out = run(dir, remote);
  assert.equal(out.status, 0);
  assert.ok(existsSync(a) && existsSync(c), "commands before and after the failing one ran");
  assert.match(out.stdout, /failed \(exit 3\): `exit 3`/);
});

test("without a Build environment section it exits 0 doing nothing", () => {
  const dir = project(null);
  const out = run(dir, remote);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(join(dir, "outside")), false);
  assert.equal(out.stdout, "");
});

test("without a shipping.md it exits 0 doing nothing", () => {
  const out = spawnSync("bash", [script, join(dir0(), "missing.md")], { encoding: "utf8", env: { ...process.env, ...remote } });
  assert.equal(out.status, 0, out.stderr);
});

test("Setup none runs nothing", () => {
  const dir = project(["- **Image:** none", "- **Setup:** none"]);
  const out = run(dir, remote);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "");
});

test("an Image is pulled before the Setup commands, and a failed pull is printed", () => {
  const dir = project([]);
  const bin = join(dir, "bin");
  const log = join(dir, "log");
  mkdirSync(bin);
  // A stand-in for docker: logs its arguments, fails to pull bad/image.
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "docker $*" >> ${log}\n[ "$2" != bad/image ]\n`);
  chmodSync(join(bin, "docker"), 0o755);
  const path = `${bin}:${process.env.PATH}`;

  writeFileSync(join(dir, "shipping.md"),
    `## Build environment\n\n- **Image:** \`ghcr.io/acme/build:1.2\`\n- **Setup:** \`echo setup >> ${log}\`\n`);
  let out = run(dir, remote, path);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readFileSync(log, "utf8"), "docker pull ghcr.io/acme/build:1.2\nsetup\n");

  writeFileSync(log, "");
  writeFileSync(join(dir, "shipping.md"),
    `## Build environment\n\n- **Image:** \`bad/image\`\n- **Setup:** \`echo setup >> ${log}\`\n`);
  out = run(dir, remote, path);
  assert.equal(out.status, 0);
  assert.equal(readFileSync(log, "utf8"), "docker pull bad/image\nsetup\n");
  assert.match(out.stdout, /failed \(exit 1\): `docker pull bad\/image`/);
});

test("reads docs/agents/shipping.md under CLAUDE_PROJECT_DIR when given no path", () => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-setup-"));
  mkdirSync(join(dir, "docs", "agents"), { recursive: true });
  const marker = join(dir, "a");
  writeFileSync(join(dir, "docs", "agents", "shipping.md"), `## Build environment\n\n- **Setup:** \`touch ${marker}\`\n`);
  const out = spawnSync("bash", [script], { encoding: "utf8", env: { ...process.env, ...remote, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(out.status, 0, out.stderr);
  assert.ok(existsSync(marker));
});

test("this repo's committed setup script is the template, and its hook runs it", () => {
  assert.equal(readFileSync(join(repo, ".claude", "hooks", "ship-cloud-setup.sh"), "utf8"), readFileSync(script, "utf8"),
    "copy skills/setup-ship/scripts/cloud-setup.sh to .claude/hooks/ship-cloud-setup.sh");
  const settings = JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"));
  const commands = (settings.hooks?.SessionStart ?? []).flatMap((m) => m.hooks ?? []).map((h) => h.command);
  assert.deepEqual(commands.filter((c) => c.includes(".claude/hooks/ship-cloud-setup.sh")).length, 1);
  assert.equal(settings.enabledPlugins?.["ship@grimfeld"], true);
  assert.ok(settings.extraKnownMarketplaces?.grimfeld);
});
