// node --test skills/setup-ship/scripts/render.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "render.mjs");
const templates = join(here, "..", "templates");
const repo = join(here, "..", "..", "..", "..");
const thisRepo = join(here, "this-repo.values.json");

const render = (template, values) => spawnSync("node", [script, template, values], { encoding: "utf8" });

function valuesFile(values) {
  const file = join(mkdtempSync(join(tmpdir(), "render-")), "values.json");
  writeFileSync(file, JSON.stringify(values));
  return file;
}

function templateFile(text) {
  const file = join(mkdtempSync(join(tmpdir(), "render-")), "template.md");
  writeFileSync(file, text);
  return file;
}

// This repo upgrades through /swe-factory:setup-ship like any other, after the PR that bumps the
// template lands: its files are checked against the template of the version they declare, which
// is the current version or the one before it, never older.
const versionOf = (file) => {
  const m = /^# ship\.yml version: (\d+)/m.exec(readFileSync(file, "utf8"));
  assert.ok(m, `${file} has no "# ship.yml version: <n>" line`);
  return Number(m[1]);
};
const installedVersion = () => versionOf(join(repo, ".github", "workflows", "ship.yml"));
const currentVersion = () => versionOf(join(templates, "ship.yml"));
const installedTemplate = (file) => {
  const v = installedVersion();
  if (v === currentVersion()) return join(templates, file);
  const [name, ext] = file.split(".");
  return join(templates, "history", `${name}.v${v}.${ext}`);
};

test("this repo is at the template's current version or the one before it", () => {
  const [installed, current] = [installedVersion(), currentVersion()];
  assert.ok(installed === current || installed === current - 1,
    `.github/workflows/ship.yml is at version ${installed}, the template at ${current}: run /swe-factory:setup-ship to upgrade it`);
});

test("this repo's ship.yml is its installed version's template rendered with this repo's values", () => {
  const out = render(installedTemplate("ship.yml"), thisRepo);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, readFileSync(join(repo, ".github", "workflows", "ship.yml"), "utf8"),
    "re-render .github/workflows/ship.yml, or fix skills/setup-ship/scripts/this-repo.values.json");
});

test("this repo's shipping.md is its installed version's template rendered with this repo's values", () => {
  const out = render(installedTemplate("shipping.md"), thisRepo);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, readFileSync(join(repo, "docs", "agents", "shipping.md"), "utf8"),
    "re-render docs/agents/shipping.md, or fix skills/setup-ship/scripts/this-repo.values.json");
});

test("a string value is inserted as it is, everywhere its placeholder appears", () => {
  const out = render(templateFile("to __DEFAULT_BRANCH__, on `__DEFAULT_BRANCH__`: __CD_SUMMARY__\n"),
    valuesFile({ DEFAULT_BRANCH: "trunk", CD_SUMMARY: "Deploys $& on `push`." }));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "to trunk, on `trunk`: Deploys $& on `push`.\n");
});

test("list values are formatted by setup-ship's rules", () => {
  const template = "Required: __REQUIRED_CHECKS__, and `ship`.\nLocal: __LOCAL_CHECKS__\n\n__BOOKKEEPING_FILES__\n";
  const full = render(templateFile(template), valuesFile({
    REQUIRED_CHECKS: ["lint", "test"],
    LOCAL_CHECKS: ["npm test", "npm run lint"],
    BOOKKEEPING_FILES: ["README.md", "docs/*.md"],
  }));
  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.stdout,
    "Required: `lint`, `test`, and `ship`.\nLocal: `npm test`, `npm run lint`\n\n- `README.md`\n- `docs/*.md`\n");

  const empty = render(templateFile(template), valuesFile({ REQUIRED_CHECKS: [], LOCAL_CHECKS: [], BOOKKEEPING_FILES: [] }));
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "Required: no CI checks, and `ship`.\nLocal: none\n\n- none\n");
});

test("a placeholder with no value fails, naming it", () => {
  const out = render(templateFile("__DEFAULT_BRANCH__ and __MERGE_METHOD__\n"), valuesFile({ DEFAULT_BRANCH: "main" }));
  assert.notEqual(out.status, 0);
  assert.equal(out.stdout, "");
  assert.match(out.stderr, /no value for __MERGE_METHOD__/);
});

test("a placeholder left after rendering fails, with its line", () => {
  const out = render(templateFile("one\n__SCREENS__\n"), valuesFile({ SCREENS: "run __OTHER__" }));
  assert.notEqual(out.status, 0);
  assert.equal(out.stdout, "");
  assert.match(out.stderr, /2: run __OTHER__/);
});

test("a value of the wrong type fails", () => {
  const out = render(templateFile("__MERGE_METHOD__\n"), valuesFile({ MERGE_METHOD: ["merge"] }));
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /MERGE_METHOD/);
});

test("the version line and the rest of the template are kept as they are", () => {
  const out = execFileSync("node", [script, join(templates, "ship.yml"), valuesFile({ DEFAULT_BRANCH: "develop" })],
    { encoding: "utf8" });
  const template = readFileSync(join(templates, "ship.yml"), "utf8");
  assert.equal(out.split("\n")[0], template.split("\n")[0]);
  assert.equal(out, template.replaceAll("__DEFAULT_BRANCH__", "develop"));
});

test("the Try it values fill shipping.md's Try it section as they are", () => {
  const values = JSON.parse(readFileSync(thisRepo, "utf8"));
  const run = "`git fetch origin <branch> && git worktree add ../try-<branch> FETCH_HEAD && cd ../try-<branch> && npm run dev`";
  const out = render(join(templates, "shipping.md"),
    valuesFile({ ...values, TRY_PREVIEWS: "Vercel preview deployments on every PR", TRY_RUN: run }));
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\n## Try it\n/);
  assert.ok(out.stdout.includes("\n- **Previews:** Vercel preview deployments on every PR\n"));
  assert.ok(out.stdout.includes(`\n- **Run a branch:** ${run}\n`));

  const none = render(join(templates, "shipping.md"), valuesFile({ ...values, TRY_PREVIEWS: "none", TRY_RUN: "none" }));
  assert.equal(none.status, 0, none.stderr);
  assert.ok(none.stdout.includes("\n- **Previews:** none\n- **Run a branch:** none\n"));
});

test("a values file without the Try it values fails on shipping.md", () => {
  const { TRY_PREVIEWS, TRY_RUN, ...older } = JSON.parse(readFileSync(thisRepo, "utf8"));
  const out = render(join(templates, "shipping.md"), valuesFile(older));
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /no value for __TRY_PREVIEWS__/);
  assert.match(out.stderr, /no value for __TRY_RUN__/);
});

const V7 = ["BUILDS", "MAC_BUILDS_AT_ONCE", "BUILD_IMAGE", "BUILD_SETUP", "BUILD_CHECK", "BUILD_MAC_ONLY"];
// This repo's values plus the Mac lines versions 7 to 9 fill (version 10 dropped them).
const oldValues = () => ({ ...JSON.parse(readFileSync(thisRepo, "utf8")), BUILDS: "`cloud`", MAC_BUILDS_AT_ONCE: "1", BUILD_MAC_ONLY: [] });

test("the Build environment's command lists are formatted like the local checks", () => {
  const template = "Setup: __BUILD_SETUP__\nCheck: __BUILD_CHECK__\nMac only: __BUILD_MAC_ONLY__\n";
  const full = render(templateFile(template), valuesFile({
    BUILD_SETUP: ["npm ci", "npx cypress install"], BUILD_CHECK: ["npx cypress verify"], BUILD_MAC_ONLY: ["cargo tauri build"],
  }));
  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.stdout, "Setup: `npm ci`, `npx cypress install`\nCheck: `npx cypress verify`\nMac only: `cargo tauri build`\n");

  const empty = render(templateFile(template), valuesFile({ BUILD_SETUP: [], BUILD_CHECK: [], BUILD_MAC_ONLY: [] }));
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "Setup: none\nCheck: none\nMac only: none\n");
});

const BUILD = ["BUILD_IMAGE", "BUILD_SETUP", "BUILD_CHECK"];

test("shipping.md has the Build environment section, filled from the values, with no Mac lines", () => {
  const values = JSON.parse(readFileSync(thisRepo, "utf8"));
  const out = render(join(templates, "shipping.md"), valuesFile({
    ...values, BUILD_IMAGE: "`ghcr.io/acme/build:1`", BUILD_SETUP: ["npm ci"], BUILD_CHECK: ["node --version"],
  }));
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\n## Build environment\n/);
  assert.ok(out.stdout.includes(["- **Image:** `ghcr.io/acme/build:1`", "- **Setup:** `npm ci`", "- **Check:** `node --version`"].join("\n")));
  assert.doesNotMatch(out.stdout, /Builds:|Mac builds at once|Mac only/);
});

test("a values file without the Build environment values fails on shipping.md", () => {
  const values = JSON.parse(readFileSync(thisRepo, "utf8"));
  for (const key of BUILD) delete values[key];
  const out = render(join(templates, "shipping.md"), valuesFile(values));
  assert.notEqual(out.status, 0);
  for (const key of BUILD) assert.match(out.stderr, new RegExp(`no value for __${key}__`));
});

const v7Values = () => {
  const { TRY_SERVE, ...values } = oldValues();
  return values;
};

test("the Serve line fills shipping.md's Try it section, after Run a branch", () => {
  const values = JSON.parse(readFileSync(thisRepo, "utf8"));
  const serve = "`npm run dev` at `http://localhost:5173`";
  const out = render(join(templates, "shipping.md"), valuesFile({ ...values, TRY_RUN: "none", TRY_SERVE: serve }));
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes(`\n- **Run a branch:** none\n- **Serve:** ${serve}\n`));

  const none = render(join(templates, "shipping.md"), valuesFile({ ...values, TRY_RUN: "none", TRY_SERVE: "none" }));
  assert.equal(none.status, 0, none.stderr);
  assert.ok(none.stdout.includes("\n- **Run a branch:** none\n- **Serve:** none\n"));
});

test("a values file without the Serve value fails on shipping.md", () => {
  const out = render(join(templates, "shipping.md"), valuesFile(v7Values()));
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /no value for __TRY_SERVE__/);
});

test("ship.yml version 8 changes only its version line from version 7", () => {
  const yml7 = readFileSync(join(templates, "history", "ship.v7.yml"), "utf8");
  const yml8 = readFileSync(join(templates, "history", "ship.v8.yml"), "utf8");
  assert.equal(yml7.split("\n")[0], "# ship.yml version: 7");
  assert.equal(yml8.split("\n")[0], "# ship.yml version: 8");
  assert.equal(yml7.split("\n").slice(1).join("\n"), yml8.split("\n").slice(1).join("\n"));
});

test("version 7 renders from history as released: version 8 without its Serve line", () => {
  const values = oldValues();
  const v8 = render(join(templates, "history", "shipping.v8.md"), valuesFile({ ...values, TRY_SERVE: "none" }));
  assert.equal(v8.status, 0, v8.stderr);
  const v7 = render(join(templates, "history", "shipping.v7.md"), valuesFile(v7Values()));
  assert.equal(v7.status, 0, v7.stderr);
  assert.ok(!v7.stdout.includes("**Serve:**"));
  const withoutServe = v8.stdout.replace("\n- **Serve:** none\n", "\n");
  assert.notEqual(withoutServe, v8.stdout);
  const tryIt = (text) => text.match(/\n## Try it\n[\s\S]*?(?=\n## )/)[0];
  assert.equal(v7.stdout.replace(tryIt(v7.stdout), ""), withoutServe.replace(tryIt(withoutServe), ""));
  assert.equal(tryIt(v7.stdout).split("\n").filter((l) => l.startsWith("- ")).join("\n"),
    tryIt(withoutServe).split("\n").filter((l) => l.startsWith("- ")).join("\n"));

  const yml7 = render(join(templates, "history", "ship.v7.yml"), valuesFile(v7Values()));
  assert.equal(yml7.status, 0, yml7.stderr);
  assert.equal(yml7.stdout.split("\n")[0], "# ship.yml version: 7");
});

test("version 6 renders from history as released: version 7 without its Build environment section", () => {
  const values = v7Values();
  for (const key of V7) delete values[key];
  const v6 = render(join(templates, "history", "shipping.v6.md"), valuesFile(values));
  assert.equal(v6.status, 0, v6.stderr);
  const v7 = render(join(templates, "history", "shipping.v7.md"), valuesFile(v7Values()));
  assert.equal(v7.status, 0, v7.stderr);
  assert.equal(v6.stdout, v7.stdout.replace(/\n## Build environment\n[\s\S]*?(?=\n## )/, ""));

  const yml6 = render(join(templates, "history", "ship.v6.yml"), valuesFile(values));
  assert.equal(yml6.status, 0, yml6.stderr);
  const yml7 = render(join(templates, "history", "ship.v7.yml"), valuesFile(v7Values()));
  assert.equal(yml7.status, 0, yml7.stderr);
  assert.equal(yml6.stdout.split("\n")[0], "# ship.yml version: 6");
  assert.equal(yml7.stdout.split("\n")[0], "# ship.yml version: 7");
  assert.equal(yml6.stdout.split("\n").slice(1).join("\n"), yml7.stdout.split("\n").slice(1).join("\n"));
});

test("shipping.md version 10 has the Shift section: the cloud environment, then the line reading running", () => {
  const out = render(join(templates, "history", "shipping.v10.md"), thisRepo);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\n## Shift\n[\s\S]*`paused` makes `\/ship:shift` skip this repository[\s\S]*\n- \*\*Cloud environment:\*\* `env_[^\n]*\n- \*\*Shift:\*\* running\n\n## Spec labels\n/);
  assert.doesNotMatch(out.stdout, /night-shift|day-shift|Night builds|Day builds|build:mac|build:cloud/);
});

test("ship.yml versions 9, 10 and 11 each change only the version line", () => {
  const read = (f) => readFileSync(join(templates, f), "utf8");
  const [yml8, yml9, yml10, yml11] = [read("history/ship.v8.yml"), read("history/ship.v9.yml"), read("history/ship.v10.yml"), read("history/ship.v11.yml")];
  assert.deepEqual([yml8, yml9, yml10, yml11].map((y) => y.split("\n")[0]), ["# ship.yml version: 8", "# ship.yml version: 9", "# ship.yml version: 10", "# ship.yml version: 11"]);
  const body = (y) => y.split("\n").slice(1).join("\n");
  assert.equal(body(yml8), body(yml9));
  assert.equal(body(yml9), body(yml10));
  assert.equal(body(yml10), body(yml11));
});

// Version 12 renames the plugin ship → swe-factory: its commands' prefix and its name in shipping.md's header.
// Labels, the `ship` status, comment markers and the files' names stay.
const renamed = (text) => text.replaceAll("/ship:", "/swe-factory:").replace("`ship` plugin's skills", "`swe-factory` plugin's skills");

test("version 12 changes only the plugin's name: ship.yml's comments and shipping.md's commands", () => {
  const read = (f) => readFileSync(join(templates, f), "utf8");
  const [yml11, yml12] = [read("history/ship.v11.yml"), read("ship.yml")];
  assert.equal(yml12.split("\n")[0], "# ship.yml version: 12");
  const body = (y) => y.split("\n").slice(1).join("\n");
  assert.equal(body(yml12), renamed(body(yml11)));
  assert.doesNotMatch(yml12, /\/ship:/);
  const [md11, md12] = [read("history/shipping.v11.md"), read("shipping.md")];
  assert.equal(md12, renamed(md11));
  assert.doesNotMatch(md12, /\/ship:|`ship` plugin/);
});

test("shipping.md from version 11: the Build cap line under Shift, approval pinned to a commit, the queued label", () => {
  const v11 = render(join(templates, "shipping.md"), thisRepo);
  assert.equal(v11.status, 0, v11.stderr);
  assert.match(v11.stdout, /\n- \*\*Shift:\*\* running\n- \*\*Build cap:\*\* 3\n\n\*\*Build cap\*\* is how many specs build at once/);
  assert.match(v11.stdout, /The label approves the PR as it was when you added it\./);
  assert.doesNotMatch(v11.stdout, /not a commit/);
  assert.match(v11.stdout, /`spec:queued`/);
  // Version 10 is version 11 without these, as released.
  const v10 = render(join(templates, "history", "shipping.v10.md"), thisRepo);
  assert.equal(v10.status, 0, v10.stderr);
  assert.doesNotMatch(v10.stdout, /Build cap|spec:queued/);
  assert.match(v10.stdout, /The label approves the PR, not a commit/);
});

test("this repo's own shipping.md and ship.yml are the current templates rendered with its values", () => {
  const root = join(templates, "..", "..", "..", "..");
  assert.equal(render(join(templates, "shipping.md"), thisRepo).stdout, readFileSync(join(root, "docs", "agents", "shipping.md"), "utf8"));
  assert.equal(readFileSync(join(root, ".github", "workflows", "ship.yml"), "utf8").split("\n")[0], "# ship.yml version: 12");
});

test("version 8 renders from history as released: version 9 without its Shift section", () => {
  const v9 = render(join(templates, "history", "shipping.v9.md"), valuesFile(oldValues()));
  assert.equal(v9.status, 0, v9.stderr);
  const v8 = render(join(templates, "history", "shipping.v8.md"), valuesFile(oldValues()));
  assert.equal(v8.status, 0, v8.stderr);
  assert.ok(!v8.stdout.includes("**Shift:**"));
  const withoutShift = v9.stdout.replace(/\n## Shift\n[\s\S]*?(?=\n## )/, "");
  assert.notEqual(withoutShift, v9.stdout);
  assert.equal(v8.stdout, withoutShift);
});

test("version 9 renders from history with its Night builds, Day builds and Mac lines, which version 10 drops", () => {
  const v9 = render(join(templates, "history", "shipping.v9.md"), valuesFile(oldValues()));
  assert.equal(v9.status, 0, v9.stderr);
  for (const line of ["## Night builds", "## Day builds", "- **Builds:** `cloud`", "- **Mac only:** none"]) assert.ok(v9.stdout.includes(line), line);
  const v10 = render(join(templates, "shipping.md"), thisRepo);
  assert.equal(v10.status, 0, v10.stderr);
  for (const line of ["## Night builds", "## Day builds", "**Builds:**", "**Mac only:**"]) assert.ok(!v10.stdout.includes(line), line);
});
