// node --test skills/shift/scripts/shift.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, parseConfig, addRepo, removeRepo, shiftPaused, listLines, isManaged } from "./shift.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");

// --- config

test("config: a missing or empty file is the defaults: no repos, 1 build 08:00–20:00, 4 otherwise", () => {
  const defaults = { version: 1, repos: [], caps: { day: 1, night: 4 }, hours: { dayStart: "08:00", dayEnd: "20:00" } };
  assert.deepEqual(DEFAULT_CONFIG, defaults);
  assert.deepEqual(parseConfig(undefined), { ...defaults, warnings: [] });
  assert.deepEqual(parseConfig(""), { ...defaults, warnings: [] });
});

test("config: missing keys take their defaults, set ones are kept", () => {
  assert.deepEqual(parseConfig('{"repos":["acme/app"],"caps":{"night":6}}'), {
    version: 1, repos: ["acme/app"], caps: { day: 1, night: 6 }, hours: { dayStart: "08:00", dayEnd: "20:00" }, warnings: [],
  });
  assert.deepEqual(parseConfig('{"hours":{"dayStart":"07:30"}}').hours, { dayStart: "07:30", dayEnd: "20:00" });
});

test("config: a malformed value takes its default, with a warning naming it", () => {
  const c = parseConfig('{"repos":["acme/app","not a repo",3],"caps":{"day":-1,"night":"x"},"hours":{"dayStart":"8am","dayEnd":"24:00"}}');
  assert.deepEqual(c.repos, ["acme/app"]);
  assert.deepEqual(c.caps, { day: 1, night: 4 });
  assert.deepEqual(c.hours, { dayStart: "08:00", dayEnd: "20:00" });
  assert.equal(c.warnings.length, 6);
  assert.match(c.warnings.join("\n"), /not a repo/);
  assert.match(c.warnings.join("\n"), /caps\.day/);
  assert.match(c.warnings.join("\n"), /hours\.dayEnd/);
});

test("config: a file that isn't a JSON object fails, so add never overwrites it", () => {
  assert.throws(() => parseConfig("{oops"), /config\.json is not JSON/);
  assert.throws(() => parseConfig("[]"), /config\.json is not a JSON object/);
});

// --- repos

const config = (repos) => ({ ...parseConfig(""), repos });

test("add: appends a new repo, keeping the rest of the config", () => {
  const before = { ...config(["acme/app"]), caps: { day: 2, night: 5 } };
  const { added, config: after } = addRepo(before, "acme/site");
  assert.equal(added, true);
  assert.deepEqual(after.repos, ["acme/app", "acme/site"]);
  assert.deepEqual(after.caps, { day: 2, night: 5 });
  assert.deepEqual(before.repos, ["acme/app"]);
});

test("add: a repo already there, in any letter case, isn't added twice", () => {
  const { added, config: after } = addRepo(config(["Acme/App"]), "acme/app");
  assert.equal(added, false);
  assert.deepEqual(after.repos, ["Acme/App"]);
});

test("add: refuses a name that isn't owner/repo", () => {
  for (const bad of ["acme", "acme/app/x", "../x/y", "acme/..", "a b/c", "", "-x/y"]) {
    assert.throws(() => addRepo(config([]), bad), /not a repo \(owner\/name\)/, bad);
  }
});

test("remove: drops the repo in any letter case; one not there is reported, not an error", () => {
  const { removed, config: after } = removeRepo(config(["acme/app", "acme/site"]), "ACME/app");
  assert.equal(removed, true);
  assert.deepEqual(after.repos, ["acme/site"]);
  const none = removeRepo(config(["acme/site"]), "acme/app");
  assert.equal(none.removed, false);
  assert.deepEqual(none.config.repos, ["acme/site"]);
  assert.throws(() => removeRepo(config([]), "nope"), /not a repo/);
});

// --- Shift: paused

test("paused: the template's line reads paused when it says paused, in bold or not, any case", () => {
  assert.equal(shiftPaused("## Shift\n\n- **Shift:** paused\n"), true);
  assert.equal(shiftPaused("Shift: Paused"), true);
  assert.equal(shiftPaused("- **Shift:** PAUSED  \n"), true);
});

test("paused: running, a missing line, another value or no file is running", () => {
  assert.equal(shiftPaused("## Shift\n\n- **Shift:** running\n"), false);
  assert.equal(shiftPaused("# Shipping\n\nNothing about the shift.\n"), false);
  assert.equal(shiftPaused("- **Shift:** paused until Monday\n"), false);
  assert.equal(shiftPaused("- **Day shift:** paused\n"), false);
  assert.equal(shiftPaused(null), false);
});

// --- list

test("list: no repos says to run /ship:shift add", () => {
  assert.equal(listLines(config([]), {}), "No repos yet: run `/ship:shift add <owner/repo>`\n");
});

test("list: one line per repo, flagging the ones the token can't reach and the paused ones", () => {
  const status = {
    "acme/app": { reachable: true, shipping: "- **Shift:** running\n" },
    "acme/site": { reachable: true, shipping: "- **Shift:** paused\n" },
    "acme/gone": { reachable: false, shipping: null },
  };
  assert.equal(listLines(config(["acme/app", "acme/site", "acme/gone"]), status), [
    "acme/app",
    "acme/site: paused (its shipping.md says `Shift: paused`)",
    "acme/gone: the shift's token can't reach it",
    "",
  ].join("\n"));
});

test("list: status is matched in any letter case; a repo with no status gets no flag", () => {
  assert.equal(listLines(config(["Acme/App", "acme/new"]), { "acme/app": { reachable: false } }),
    "Acme/App: the shift's token can't reach it\nacme/new\n");
});

// --- managed (night-shift and day-shift refuse a managed repo)

test("managed: a listed repo is managed in any letter case; another, or none listed, is not", () => {
  assert.equal(isManaged(config(["Acme/App"]), "acme/app"), true);
  assert.equal(isManaged(config(["acme/app"]), "ACME/APP"), true);
  assert.equal(isManaged(config(["acme/app"]), "acme/site"), false);
  assert.equal(isManaged(config([]), "acme/app"), false);
});

// --- the command line, on a temporary SHIP_HOME

function cli(home, ...argv) {
  return spawnSync("node", [script, ...argv], { encoding: "utf8", env: { ...process.env, SHIP_HOME: home } });
}

test("cli: add, list, remove keep the config in SHIP_HOME/shift, private", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  let out = cli(home, "list");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "No repos yet: run `/ship:shift add <owner/repo>`\n");

  out = cli(home, "add", "acme/app");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { added: true, repo: "acme/app", repos: ["acme/app"] });
  assert.deepEqual(JSON.parse(cli(home, "add", "ACME/app").stdout), { added: false, repo: "ACME/app", repos: ["acme/app"] });
  cli(home, "add", "acme/site");

  const file = join(home, "shift", "config.json");
  assert.equal(statSync(join(home, "shift")).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).repos, ["acme/app", "acme/site"]);

  const statusFile = join(home, "status.json");
  writeFileSync(statusFile, JSON.stringify({ "acme/site": { reachable: true, shipping: "- **Shift:** paused" } }));
  out = cli(home, "list", "--status", statusFile);
  assert.equal(out.stdout, "acme/app\nacme/site: paused (its shipping.md says `Shift: paused`)\n");

  assert.deepEqual(JSON.parse(cli(home, "remove", "acme/app").stdout), { removed: true, repo: "acme/app", repos: ["acme/site"] });
  const config = JSON.parse(cli(home, "config").stdout);
  assert.equal(config.file, file);
  assert.deepEqual(config.repos, ["acme/site"]);
  assert.deepEqual(config.caps, { day: 1, night: 4 });
});

test("cli: a bad name or a broken config fails with shift: on stderr, leaving the file as it was", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  let out = cli(home, "add", "nope");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^shift: not a repo \(owner\/name\): nope/);

  mkdirSync(join(home, "shift"), { recursive: true });
  writeFileSync(join(home, "shift", "config.json"), "{oops");
  out = cli(home, "add", "acme/app");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^shift: .*config\.json is not JSON/);
  assert.equal(readFileSync(join(home, "shift", "config.json"), "utf8"), "{oops");

  out = cli(home, "frobnicate");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^shift: usage:/);
});

test("cli: managed prints whether the config lists the repo, in any letter case; no config file is false", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  let out = cli(home, "managed", "acme/app");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { managed: false, repo: "acme/app" });

  cli(home, "add", "Acme/App");
  out = cli(home, "managed", "acme/app");
  assert.deepEqual(JSON.parse(out.stdout), { managed: true, repo: "acme/app" });
  assert.deepEqual(JSON.parse(cli(home, "managed", "acme/site").stdout), { managed: false, repo: "acme/site" });

  out = cli(home, "managed", "nope");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^shift: not a repo \(owner\/name\): nope/);
});
