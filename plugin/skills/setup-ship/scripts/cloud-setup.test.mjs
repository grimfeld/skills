// node --test skills/setup-ship/scripts/cloud-setup.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseBuildEnvironment } from "../../build-spec/scripts/environment-check.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "cloud-setup.sh");
const repo = join(here, "..", "..", "..", "..");

// A temp folder holding shipping.md. md is its text, or a function of the folder giving it (for marker paths).
function project(md) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-setup-"));
  writeFileSync(join(dir, "shipping.md"), typeof md === "function" ? md(dir) : md);
  return dir;
}

// shipping.md holding only a Build environment section with these lines.
const environment = (...lines) => `## Build environment\n\n${lines.join("\n")}\n`;

function run(dir, env = {}, path = process.env.PATH) {
  return spawnSync("bash", [script, join(dir, "shipping.md")], {
    encoding: "utf8",
    env: { PATH: path, HOME: process.env.HOME, ...env },
  });
}

const remote = { CLAUDE_CODE_REMOTE: "true" };

test("does nothing unless CLAUDE_CODE_REMOTE is true", () => {
  const dir = project((d) => environment(`- **Setup:** \`touch ${join(d, "a")}\``));
  for (const env of [{}, { CLAUDE_CODE_REMOTE: "false" }, { CLAUDE_CODE_REMOTE: "1" }]) {
    const out = run(dir, env);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(existsSync(join(dir, "a")), false, JSON.stringify(env));
  }
});

test("runs every Setup command in a cloud session, and only the section's", () => {
  const dir = project((d) => `# Shipping\n\n## Checks\n\n- **Setup:** \`touch ${join(d, "outside")}\`\n\n` +
    environment("- **Builds:** `cloud`", "- **Image:** none",
      `- **Setup:** \`touch ${join(d, "a")}\`, \`command -v true >/dev/null || exit 1; echo hi > ${join(d, "b")}\``,
      `- **Check:** \`touch ${join(d, "check")}\``) +
    "\n## Spec labels\n\n- **Image:** `not/this`\n");
  const out = run(dir, remote);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(existsSync(join(dir, "a")), "first Setup command ran");
  assert.equal(readFileSync(join(dir, "b"), "utf8"), "hi\n", "second Setup command ran whole");
  assert.equal(existsSync(join(dir, "check")), false, "Check commands are the builder's, not setup's");
  assert.equal(existsSync(join(dir, "outside")), false, "a Setup line outside the section is ignored");
});

test("a failing Setup command is printed, the others still run, and it exits 0", () => {
  const dir = project((d) => environment(`- **Setup:** \`touch ${join(d, "a")}\`, \`exit 3\`, \`touch ${join(d, "c")}\``));
  const out = run(dir, remote);
  assert.equal(out.status, 0);
  assert.ok(existsSync(join(dir, "a")) && existsSync(join(dir, "c")), "commands before and after the failing one ran");
  assert.match(out.stdout, /failed \(exit 3\): `exit 3`/);
});

test("without a Build environment section it exits 0 doing nothing", () => {
  const dir = project((d) => `# Shipping\n\n## Checks\n\n- **Setup:** \`touch ${join(d, "outside")}\`\n`);
  const out = run(dir, remote);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(join(dir, "outside")), false);
  assert.equal(out.stdout, "");
});

test("without a shipping.md it exits 0 doing nothing", () => {
  const missing = join(mkdtempSync(join(tmpdir(), "cloud-setup-")), "missing.md");
  const out = spawnSync("bash", [script, missing], { encoding: "utf8", env: { ...process.env, ...remote } });
  assert.equal(out.status, 0, out.stderr);
});

test("Setup none runs nothing", () => {
  const dir = project(environment("- **Image:** none", "- **Setup:** none"));
  const out = run(dir, remote);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "");
});

test("an Image is pulled before the Setup commands, and a failed pull is printed", () => {
  const dir = project("");
  const bin = join(dir, "bin");
  const log = join(dir, "log");
  mkdirSync(bin);
  // A stand-in for docker: logs its arguments, fails to pull bad/image.
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "docker $*" >> ${log}\n[ "$2" != bad/image ]\n`);
  chmodSync(join(bin, "docker"), 0o755);
  const path = `${bin}:${process.env.PATH}`;

  writeFileSync(join(dir, "shipping.md"), environment("- **Image:** `ghcr.io/acme/build:1.2`", `- **Setup:** \`echo setup >> ${log}\``));
  let out = run(dir, remote, path);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readFileSync(log, "utf8"), "docker pull ghcr.io/acme/build:1.2\nsetup\n");

  writeFileSync(log, "");
  writeFileSync(join(dir, "shipping.md"), environment("- **Image:** `bad/image`", `- **Setup:** \`echo setup >> ${log}\``));
  out = run(dir, remote, path);
  assert.equal(out.status, 0);
  assert.equal(readFileSync(log, "utf8"), "docker pull bad/image\nsetup\n");
  assert.match(out.stdout, /failed \(exit 1\): `docker pull bad\/image`/);
});

test("a command that installs into ~/.cargo/bin puts it on the PATH of later commands", () => {
  const dir = project((d) => environment(
    `- **Setup:** \`mkdir -p ${d}/.cargo/bin && printf '#!/bin/sh\\necho cargo 1.0\\n' > ${d}/.cargo/bin/cargo && chmod +x ${d}/.cargo/bin/cargo\`, ` +
    `\`cargo --version > ${join(d, "version")}\``));
  const out = run(dir, { ...remote, HOME: dir }, "/usr/bin:/bin");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /0 failed/);
  assert.equal(readFileSync(join(dir, "version"), "utf8"), "cargo 1.0\n");
});

test("an Image that isn't an image name is skipped, not run", () => {
  const dir = project((d) => environment(`- **Image:** \`a;touch ${join(d, "marker")}\``, `- **Setup:** \`touch ${join(d, "setup")}\``));
  const out = run(dir, remote);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(join(dir, "marker")), false, "the Image ran as shell");
  assert.ok(existsSync(join(dir, "setup")), "Setup still ran");
  assert.match(out.stdout, /skipped the Image `a;touch /);
});

// What the script would run for a shipping.md, without running it: a stand-in `bash` on the PATH
// logs each command the script hands it. Returns them as parseBuildEnvironment names them.
function planned(md) {
  const dir = project(md);
  const bin = join(dir, "bin");
  const log = join(dir, "log");
  mkdirSync(bin);
  writeFileSync(join(bin, "bash"), `#!/bin/sh\nprintf '%s\\n' "$2" >> ${log}\n`);
  chmodSync(join(bin, "bash"), 0o755);
  const out = spawnSync(realBash, [script, join(dir, "shipping.md")], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, ...remote },
  });
  assert.equal(out.status, 0, out.stderr);
  const ran = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1) : [];
  const pull = ran[0]?.startsWith("docker pull ") ? ran.shift().slice("docker pull ".length) : null;
  return { image: pull, setup: ran };
}
const realBash = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();

const fixtures = {
  "lowercase heading": "## build environment\n\n- **Setup:** `a`\n",
  "heading with spaces around": "  ## Build environment  \n\n- **Setup:** `a`\n",
  "star bullets and bold before the colon": "## Build environment\n\n* **Setup:** `a`, `b`\n* **Image**: `alpine:3`\n",
  "no bullet, no bold, any case": "## Build environment\n\nSetup: `a`\nimage: `ghcr.io/x/y@sha256:abc`\n",
  "indented bullet": "## Build environment\n\n  - **Setup:** `a`\n",
  "** inside a command": "## Build environment\n\n- **Setup:** `ls **/*.rs`, `npx prettier --check \"**/*.md\"`\n",
  "the last line with commands wins": "## Build environment\n\n- **Setup:** `a`\n- **Setup:** `b`, `c`\n- **Setup:** none\n",
  "blank spans and spaces are dropped": "## Build environment\n\n- **Setup:** `  `, ` a `\n",
  "only the first section counts": "## Build environment\n\n- **Setup:** `a`\n\n## Checks\n\n- **Setup:** `x`\n\n## Build environment\n\n- **Setup:** `y`\n",
  "other labels are not Setup": "## Build environment\n\n- **Setup only:** `x`\n- **Check:** `y`\n- **Mac only:** `z`\n- **Setup:** `a`\n",
  "an Image that isn't an image name": "## Build environment\n\n- **Image:** `alpine;id`\n- **Setup:** `a`\n",
  "this repo's shipping.md": readFileSync(join(repo, "docs", "agents", "shipping.md"), "utf8"),
};

for (const [name, md] of Object.entries(fixtures)) {
  test(`reads the section as setup-ship's parser does: ${name}`, () => {
    const { image, setup } = parseBuildEnvironment(md);
    assert.ok(setup.length, "the fixture has Setup commands");
    assert.deepEqual(planned(md), { image, setup });
  });
}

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
  assert.equal(settings.enabledPlugins?.["swe-factory@grimfeld"], true);
  assert.ok(settings.extraKnownMarketplaces?.grimfeld);
});
