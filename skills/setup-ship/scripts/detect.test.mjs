// node --test skills/setup-ship/scripts/detect.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "detect.mjs");

// A fixture repo: { "path/in/repo": "contents" }, written to a fresh temp folder.
function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "detect-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

// The proposal for a fixture repo, with its reasons.
function propose(files) {
  const out = spawnSync("node", [script, fixture(files)], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const proposal = JSON.parse(out.stdout);
  assert.ok(Array.isArray(proposal.reasons));
  return proposal;
}

function detect(files) {
  const { reasons, ...proposal } = propose(files);
  return proposal;
}

const pkg = (deps = {}, devDependencies = {}, scripts = {}) =>
  JSON.stringify({ name: "app", scripts, dependencies: deps, devDependencies });

const RUSTUP = "command -v cargo >/dev/null || (curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y)";
const NONE = { setup: [], check: [], image: null, macOnly: [] };

test("an empty repo proposes nothing", () => {
  assert.deepEqual(detect({}), NONE);
});

test("Cargo.toml proposes a rustup setup and cargo --version", () => {
  assert.deepEqual(detect({ "Cargo.toml": '[package]\nname = "cli"\n\n[dependencies]\nserde = "1"\n' }),
    { ...NONE, setup: [RUSTUP], check: ["cargo --version"] });
});

test("cypress in package.json proposes its install and verify, after the package install", () => {
  assert.deepEqual(detect({ "package.json": pkg({}, { cypress: "^13" }), "package-lock.json": "{}" }), {
    ...NONE, setup: ["npm ci", "npx cypress install"], check: ["node --version", "npx cypress verify"],
  });
});

test("playwright in package.json proposes its browsers' install", () => {
  for (const name of ["playwright", "@playwright/test"]) {
    assert.deepEqual(detect({ "package.json": pkg({}, { [name]: "^1" }), "package-lock.json": "{}" }), {
      ...NONE, setup: ["npm ci", "npx playwright install --with-deps"], check: ["node --version", "npx playwright --version"],
    }, name);
  }
});

const PLAYWRIGHT = { setup: ["npm ci", "npx playwright install --with-deps"], check: ["node --version", "npx playwright --version"] };
// A project with UI that doesn't depend on Playwright gets the pinned commands.
const PINNED = { setup: ["npm ci", "npx --yes playwright@1.63.0 install --with-deps"], check: ["node --version", "npx --yes playwright@1.63.0 --version"] };
// A project with a web UI also gets ffmpeg, to record demo videos of interaction steps: a Setup line
// only, since a failing Check stops the whole build and a missing ffmpeg never blocks one.
const FFMPEG_SETUP = "command -v ffmpeg >/dev/null || (apt-get update && apt-get install -y ffmpeg)";
const WEB = { setup: [...PINNED.setup, FFMPEG_SETUP], check: PINNED.check };

test("a project with UI proposes Playwright, to capture its screens", () => {
  for (const name of ["react", "vue", "svelte", "next", "@angular/core", "vite", "lit"]) {
    const { reasons, ...proposal } = propose({ "package.json": pkg({ [name]: "^1" }), "package-lock.json": "{}" });
    assert.deepEqual(proposal, { ...NONE, ...WEB }, name);
    assert.ok(reasons.some((r) => r.startsWith(`\`${name}\` in package.json (a project with UI)`) && r.includes("capture its screens")), reasons.join("\n"));
    assert.ok(reasons.some((r) => r.startsWith(`\`${name}\` in package.json (a project with UI)`) && r.includes("ffmpeg, to record demo videos")), reasons.join("\n"));
    assert.ok(!proposal.check.some((c) => c.includes("ffmpeg")), `${name}: ffmpeg is never a Check line`);
  }
});

test("a project with UI that already has Playwright gets one Playwright proposal", () => {
  const { reasons, ...proposal } = propose({ "package.json": pkg({ react: "^18" }, { "@playwright/test": "^1" }), "package-lock.json": "{}" });
  assert.deepEqual(proposal, {
    ...NONE, setup: [...PLAYWRIGHT.setup, FFMPEG_SETUP], check: PLAYWRIGHT.check,
  });
  assert.equal(reasons.filter((r) => r.includes("playwright install")).length, 1, reasons.join("\n"));
});

test("a package.json without UI gets no Playwright or ffmpeg proposal", () => {
  assert.deepEqual(detect({ "package.json": pkg({ express: "^4" }), "package-lock.json": "{}" }),
    { ...NONE, setup: ["npm ci"], check: ["node --version"] });
});

test("a Tauri app with a package.json is a project with UI", () => {
  const { reasons, ...proposal } = propose({
    "package.json": pkg({}, { "@tauri-apps/cli": "^2" }),
    "package-lock.json": "{}",
    "src-tauri/tauri.conf.json": "{}",
  });
  assert.deepEqual(proposal, { ...NONE, ...PINNED, macOnly: ["cargo tauri build"] });
  assert.ok(reasons.some((r) => r.includes("(a project with UI)")), reasons.join("\n"));
});

test("a Tauri-only app gets no ffmpeg proposal (desktop apps get no demo videos)", () => {
  const { setup, check } = detect({
    "package.json": pkg({}, { "@tauri-apps/cli": "^2" }),
    "package-lock.json": "{}",
    "src-tauri/tauri.conf.json": "{}",
  });
  assert.ok(!setup.some((c) => c.includes("ffmpeg")) && !check.some((c) => c.includes("ffmpeg")), [...setup, ...check].join("\n"));
});

test("package.json without a lockfile proposes npm install", () => {
  assert.deepEqual(detect({ "package.json": pkg() }), { ...NONE, setup: ["npm install"], check: ["node --version"] });
});

test("each supported lockfile proposes its package manager's install", () => {
  const cases = {
    "package-lock.json": [["npm ci"], ["node --version"]],
    "yarn.lock": [["command -v yarn >/dev/null || npm install -g yarn", "yarn install --frozen-lockfile"], ["yarn --version"]],
    "pnpm-lock.yaml": [["command -v pnpm >/dev/null || npm install -g pnpm", "pnpm install --frozen-lockfile"], ["pnpm --version"]],
    "bun.lock": [["command -v bun >/dev/null || npm install -g bun", "bun install --frozen-lockfile"], ["bun --version"]],
    "bun.lockb": [["command -v bun >/dev/null || npm install -g bun", "bun install --frozen-lockfile"], ["bun --version"]],
    "poetry.lock": [["command -v poetry >/dev/null || pipx install poetry", "poetry install"], ["poetry --version"]],
    "uv.lock": [["command -v uv >/dev/null || pipx install uv", "uv sync"], ["uv --version"]],
    "Pipfile.lock": [["command -v pipenv >/dev/null || pipx install pipenv", "pipenv install --deploy"], ["pipenv --version"]],
    "Gemfile.lock": [["bundle install"], ["bundle --version"]],
    "composer.lock": [["composer install"], ["composer --version"]],
    "go.sum": [["go mod download"], ["go version"]],
  };
  for (const [lockfile, [setup, check]] of Object.entries(cases)) {
    const files = { [lockfile]: "" };
    if (["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"].includes(lockfile)) files["package.json"] = pkg();
    assert.deepEqual(detect(files), { ...NONE, setup, check }, lockfile);
  }
});

test("a Dockerfile proposes its final stage's base image", () => {
  const dockerfile = "FROM node:20 AS build\nRUN npm ci\n\nFROM --platform=linux/amd64 ghcr.io/acme/runtime:1.2\nCOPY --from=build /app /app\n";
  assert.deepEqual(detect({ Dockerfile: dockerfile }), { ...NONE, image: "ghcr.io/acme/runtime:1.2" });
});

test("a Dockerfile whose final stage builds on an earlier one proposes that stage's base", () => {
  assert.deepEqual(detect({ Dockerfile: "FROM rust:1.80 AS base\nFROM base AS test\nRUN cargo test\n" }),
    { ...NONE, image: "rust:1.80" });
});

test("a devcontainer proposes its image", () => {
  assert.deepEqual(detect({ ".devcontainer/devcontainer.json": '{\n  // the dev image\n  "image": "mcr.microsoft.com/devcontainers/rust:1"\n}\n' }),
    { ...NONE, image: "mcr.microsoft.com/devcontainers/rust:1" });
  assert.deepEqual(detect({ ".devcontainer.json": '{ "image": "mcr.microsoft.com/devcontainers/base:ubuntu" }' }),
    { ...NONE, image: "mcr.microsoft.com/devcontainers/base:ubuntu" });
});

test("a devcontainer built from a Dockerfile proposes that Dockerfile's base image", () => {
  assert.deepEqual(detect({
    ".devcontainer/devcontainer.json": '{ "build": { "dockerfile": "Dockerfile" } }',
    ".devcontainer/Dockerfile": "FROM mcr.microsoft.com/devcontainers/python:3.12\n",
  }), { ...NONE, image: "mcr.microsoft.com/devcontainers/python:3.12" });
});

test("an image that isn't an image name is not proposed, and the reasons say why", () => {
  for (const files of [{ Dockerfile: "FROM alpine;id\n" }, { ".devcontainer.json": '{ "image": "alpine $(id)" }' }]) {
    const { image, reasons } = propose(files);
    assert.equal(image, null, JSON.stringify(files));
    assert.match(reasons.join("\n"), /not an image name/, JSON.stringify(files));
  }
});

test("an Image is proposed only for a Dockerfile or a devcontainer", () => {
  assert.equal(detect({ "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n" }).image, null);
  assert.equal(detect({ "Cargo.toml": '[package]\nname = "x"\n', "package.json": pkg({}, { cypress: "1" }) }).image, null);
});

test("a Tauri config proposes the Tauri build as Mac only, and no Playwright without a package.json", () => {
  assert.deepEqual(detect({ "src-tauri/tauri.conf.json": "{}", "src-tauri/Cargo.toml": '[dependencies]\ntauri = "2"\n' }),
    { ...NONE, setup: [RUSTUP], check: ["cargo --version"], macOnly: ["cargo tauri build"] });
});

test("a Tauri app with a package.json script proposes that script as Mac only", () => {
  assert.deepEqual(detect({
    "package.json": pkg({}, { "@tauri-apps/cli": "^2" }, { tauri: "tauri", "build:desktop": "tauri build" }),
    "package-lock.json": "{}",
    "src-tauri/tauri.conf.json": "{}",
    "src-tauri/Cargo.toml": '[dependencies]\ntauri = { version = "2" }\n',
  }), {
    ...NONE,
    setup: [RUSTUP, "npm ci", "npx --yes playwright@1.63.0 install --with-deps"],
    check: ["cargo --version", "node --version", "npx --yes playwright@1.63.0 --version"],
    macOnly: ["npm run build:desktop"],
  });
});

test("a desktop Rust build proposes its release build as Mac only", () => {
  for (const toml of ['[dependencies]\neframe = "0.29"\n', "[dependencies.iced]\nversion = \"0.13\"\n"]) {
    assert.deepEqual(detect({ "Cargo.toml": `[package]\nname = "gui"\n\n${toml}` }),
      { ...NONE, setup: [RUSTUP], check: ["cargo --version"], macOnly: ["cargo build --release"] }, toml);
  }
});

test("a Rust build with no desktop crate proposes no Mac only", () => {
  assert.deepEqual(detect({ "Cargo.toml": '[dependencies]\n# not tauri = "2"\nserde = "1"\n' }).macOnly, []);
});

test("every proposed line says which file it came from", () => {
  const out = spawnSync("node", [script, fixture({ "Cargo.toml": "", Dockerfile: "FROM rust:1\n" })], { encoding: "utf8" });
  const { reasons } = JSON.parse(out.stdout);
  assert.ok(reasons.some((r) => r.includes("Cargo.toml")), reasons.join("\n"));
  assert.ok(reasons.some((r) => r.includes("Dockerfile")), reasons.join("\n"));
});

test("a missing folder fails", () => {
  const out = spawnSync("node", [script, join(tmpdir(), "no-such-repo-folder-323")], { encoding: "utf8" });
  assert.notEqual(out.status, 0);
  assert.equal(out.stdout, "");
});
