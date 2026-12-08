#!/usr/bin/env node
// Proposes a project's Build environment section (shipping.md version 7) from its files.
//
//   detect.mjs <repo folder>
//     Prints JSON: { setup: [cmd], check: [cmd], image: string|null, macOnly: [cmd], reasons: [text] }.
//     setup, check and macOnly fill BUILD_SETUP, BUILD_CHECK and BUILD_MAC_ONLY as they are;
//     image is a bare image name (render.mjs's BUILD_IMAGE wants it in backticks), null for "none".
//     reasons says, line by line, which file proposed what, for setup-ship's plan.
//     Exits non-zero, printing nothing, when the folder doesn't exist.
//
// It only reads files at the repo's root, in src-tauri/ and in .devcontainer/. A proposal, not a
// decision: setup-ship shows it and writes only what the user accepts.
//   Cargo.toml (root or src-tauri/)  -> rustup if cargo is missing; check `cargo --version`
//   a lockfile                       -> its package manager's install (package.json alone: npm install)
//   cypress in package.json          -> `npx cypress install`; check `npx cypress verify`
//   playwright in package.json       -> `npx playwright install --with-deps`; check `npx playwright --version`
//   else a project with UI           -> Playwright pinned to PLAYWRIGHT_VERSION, to capture its screens:
//                                       `npx --yes playwright@<version> install --with-deps`; check `npx --yes playwright@<version> --version`.
//                                       A UI_PACKAGES package in package.json, or a Tauri app with a package.json
//   a UI_PACKAGES package in package.json -> also ffmpeg, to record demo videos of interaction steps (not for a
//                                       Tauri-only app: desktop apps get no media): Setup `command -v ffmpeg >/dev/null ||
//                                       (apt-get update && apt-get install -y ffmpeg)` and no Check, since a failing
//                                       Check stops the whole build and a missing ffmpeg never blocks one
//   a devcontainer, else a Dockerfile -> Image: the devcontainer's image, or the (final stage's) base image, when it is an image name
//   a Tauri config or dependency     -> Mac only: the package.json script running `tauri build`, else `cargo tauri build`
//   a desktop GUI crate (no Tauri)   -> Mac only: `cargo build --release`

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const RUSTUP = "command -v cargo >/dev/null || (curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y)";

// Lockfile -> [package manager, setup commands, check commands]. Order is the order they're tried.
const LOCKFILES = [
  ["package-lock.json", "npm", ["npm ci"], ["node --version"]],
  ["yarn.lock", "yarn", ["command -v yarn >/dev/null || npm install -g yarn", "yarn install --frozen-lockfile"], ["yarn --version"]],
  ["pnpm-lock.yaml", "pnpm", ["command -v pnpm >/dev/null || npm install -g pnpm", "pnpm install --frozen-lockfile"], ["pnpm --version"]],
  ["bun.lock", "bun", ["command -v bun >/dev/null || npm install -g bun", "bun install --frozen-lockfile"], ["bun --version"]],
  ["bun.lockb", "bun", ["command -v bun >/dev/null || npm install -g bun", "bun install --frozen-lockfile"], ["bun --version"]],
  ["poetry.lock", "poetry", ["command -v poetry >/dev/null || pipx install poetry", "poetry install"], ["poetry --version"]],
  ["uv.lock", "uv", ["command -v uv >/dev/null || pipx install uv", "uv sync"], ["uv --version"]],
  ["Pipfile.lock", "pipenv", ["command -v pipenv >/dev/null || pipx install pipenv", "pipenv install --deploy"], ["pipenv --version"]],
  ["Gemfile.lock", "bundler", ["bundle install"], ["bundle --version"]],
  ["composer.lock", "composer", ["composer install"], ["composer --version"]],
  ["go.sum", "go", ["go mod download"], ["go version"]],
];
// What cloud-setup.sh will pull: an image name, never shell.
const IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const JS_MANAGERS = new Set(["npm", "yarn", "pnpm", "bun"]);
const RUN = { npm: "npm run", yarn: "yarn", pnpm: "pnpm run", bun: "bun run" };

// Web UI frameworks and bundlers: a package.json naming one is a project with UI.
const UI_PACKAGES = ["react", "react-dom", "vue", "svelte", "@sveltejs/kit", "next", "nuxt", "@angular/core", "solid-js", "preact", "astro", "@remix-run/react", "vite", "lit"];
// The Playwright proposed for a project with UI that doesn't depend on it. Pinned because the Setup
// command runs as root, non-interactively, at every cloud session start: an unpinned `npx playwright`
// would run whatever is newest on npm. A project that depends on Playwright keeps its lockfile's version.
const PLAYWRIGHT_VERSION = "1.63.0";
// For a project with a web UI: build-spec records its interaction steps and converts them to a GIF and an MP4.
const FFMPEG = "command -v ffmpeg >/dev/null || (apt-get update && apt-get install -y ffmpeg)";
const DESKTOP_CRATES = ["eframe", "egui", "iced", "gtk", "gtk4", "slint", "druid", "winit", "wry", "dioxus-desktop", "fltk", "relm4"];
const TAURI_CONFIGS = ["tauri.conf.json", "tauri.conf.json5", "Tauri.toml"].flatMap((f) => [f, `src-tauri/${f}`]);

function read(dir, path) {
  const file = join(dir, path);
  return existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : null;
}

// The dependency names a Cargo.toml declares, in any [*dependencies] table.
export function cargoDependencies(toml) {
  const names = new Set();
  let inDeps = false;
  for (const raw of toml.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    const header = line.match(/^\[+([^\]]+)\]+$/);
    if (header) {
      const table = header[1].trim();
      const sub = table.match(/(?:^|\.)(?:dev-|build-)?dependencies\.("?)([^".]+)\1$/);
      if (sub) names.add(sub[2]);
      inDeps = /(?:^|\.)(?:dev-|build-)?dependencies$/.test(table);
      continue;
    }
    const key = inDeps && line.match(/^"?([A-Za-z0-9_-]+)"?\s*=/);
    if (key) names.add(key[1]);
  }
  return names;
}

// The image a Dockerfile builds on: its final stage's base, following stage names back. null if none is pullable.
export function dockerfileBase(text) {
  const stages = new Map();
  let last = null;
  for (const line of text.split("\n")) {
    const from = line.trim().match(/^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i);
    if (!from) continue;
    const image = stages.get(from[1].toLowerCase()) ?? from[1];
    if (from[2]) stages.set(from[2].toLowerCase(), image);
    last = image;
  }
  if (!last || last === "scratch" || last.includes("$")) return null;
  return last;
}

// The image a devcontainer names, or its Dockerfile's base: { image (null if none), source file }, or null without one.
function devcontainerImage(dir) {
  for (const [path, base] of [[".devcontainer/devcontainer.json", ".devcontainer"], [".devcontainer.json", "."]]) {
    const text = read(dir, path);
    if (text === null) continue;
    const image = text.match(/"image"\s*:\s*"([^"]+)"/);
    if (image) return { image: image[1], source: path };
    const dockerfile = text.match(/"dockerfile"\s*:\s*"([^"]+)"/);
    const docker = dockerfile && read(dir, join(base, dockerfile[1]));
    if (docker) return { image: dockerfileBase(docker), source: join(base, dockerfile[1]) };
    return { image: null, source: path };
  }
  return null;
}

export function detect(dir) {
  const setup = [], check = [], macOnly = [], reasons = [];
  let image = null;
  const add = (from, s, c, why = "") => {
    for (const cmd of s) if (!setup.includes(cmd)) setup.push(cmd);
    for (const cmd of c) if (!check.includes(cmd)) check.push(cmd);
    reasons.push(`${from}: Setup ${s.map((x) => `\`${x}\``).join(", ") || "none"}; Check ${c.map((x) => `\`${x}\``).join(", ") || "none"}${why}`);
  };

  // Rust.
  const cargoFiles = ["Cargo.toml", "src-tauri/Cargo.toml"].filter((p) => read(dir, p) !== null);
  const crates = new Set(cargoFiles.flatMap((p) => [...cargoDependencies(read(dir, p))]));
  if (cargoFiles.length) add(cargoFiles[0], [RUSTUP], ["cargo --version"]);

  // Package managers.
  let pkg = null;
  const pkgText = read(dir, "package.json");
  if (pkgText !== null) {
    try { pkg = JSON.parse(pkgText); } catch { pkg = {}; reasons.push("package.json: not valid JSON, read as empty"); }
  }
  let jsManager = null;
  for (const [lockfile, manager, s, c] of LOCKFILES) {
    if (read(dir, lockfile) === null) continue;
    if (JS_MANAGERS.has(manager)) {
      if (!pkg || jsManager) continue;
      jsManager = manager;
    }
    add(lockfile, s, c);
  }
  if (pkg && !jsManager) {
    jsManager = "npm";
    add("package.json (no lockfile)", ["npm install"], ["node --version"]);
  }

  // Browser test runners.
  const deps = pkg ? { ...pkg.dependencies, ...pkg.devDependencies } : {};
  if ("cypress" in deps) add("cypress in package.json", ["npx cypress install"], ["npx cypress verify"]);
  const playwright = ["npx playwright install --with-deps"], playwrightCheck = ["npx playwright --version"];
  const tauriConfig = TAURI_CONFIGS.find((p) => read(dir, p) !== null);
  const tauri = tauriConfig ?? (crates.has("tauri") ? "tauri in Cargo.toml" : "@tauri-apps/cli" in deps ? "@tauri-apps/cli in package.json" : null);
  // A web UI package: a project with UI that build-spec can capture and record.
  const ui = UI_PACKAGES.find((name) => name in deps);
  if ("playwright" in deps || "@playwright/test" in deps) {
    add("playwright in package.json", playwright, playwrightCheck);
  } else if (pkg) {
    // A project with UI: Playwright, to capture its screens. Needs a package.json, since npx comes with Node.
    const from = ui ? `\`${ui}\` in package.json` : tauri;
    if (from) {
      add(`${from} (a project with UI)`, [`npx --yes playwright@${PLAYWRIGHT_VERSION} install --with-deps`],
        [`npx --yes playwright@${PLAYWRIGHT_VERSION} --version`], " (Playwright, pinned, to capture its screens)");
    }
  }
  // A web UI only (a Tauri-only desktop app gets no media): ffmpeg, to record demo videos. Setup
  // only, no Check: a failing Check stops the whole build, and a missing ffmpeg never blocks one.
  if (ui) add(`\`${ui}\` in package.json (a project with UI)`, [FFMPEG], [], " (ffmpeg, to record demo videos of interaction steps; no Check, since a missing ffmpeg never blocks a build)");

  // Image: a devcontainer says what the project develops in; else the Dockerfile's base.
  const docker = read(dir, "Dockerfile");
  const found = devcontainerImage(dir) ?? (docker === null ? null : { image: dockerfileBase(docker), source: "Dockerfile" });
  if (found) {
    // The setup script pulls only an image name, so nothing else is proposed.
    if (found.image && IMAGE_NAME.test(found.image)) image = found.image;
    const why = !found.image ? "no pullable image found" : `\`${found.image}\` is not an image name`;
    reasons.push(`${found.source}: Image ${image ? `\`${image}\`` : `none (${why})`}`);
  }

  // Mac only: desktop builds.
  if (tauri) {
    const script = Object.entries(pkg?.scripts ?? {}).find(([, cmd]) => /\btauri\s+build\b/.test(String(cmd)));
    const cmd = script ? `${RUN[jsManager ?? "npm"]} ${script[0]}` : "cargo tauri build";
    macOnly.push(cmd);
    reasons.push(`${tauri}: Mac only \`${cmd}\` (a Tauri build); it must also be a local check`);
  } else {
    const gui = DESKTOP_CRATES.find((c) => crates.has(c));
    if (gui) {
      macOnly.push("cargo build --release");
      reasons.push(`${gui} in Cargo.toml: Mac only \`cargo build --release\` (a desktop Rust build); it must also be a local check`);
    }
  }

  return { setup, check, image, macOnly, reasons };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const dir = process.argv[2];
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`usage: detect.mjs <repo folder>${dir ? ` (no folder at ${dir})` : ""}`);
    process.exit(2);
  }
  console.log(JSON.stringify(detect(dir), null, 2));
}
