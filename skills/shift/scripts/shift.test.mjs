// node --test skills/shift/scripts/shift.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, parseConfig, addRepo, removeRepo, shiftPaused, listLines, passArgv, renderPlist, renderWrapper, shiftDirs, acquireLock, releaseLock, isManaged } from "./shift.mjs";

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

// --- the pass's command line

test("pass: claude runs the skill headless in dontAsk mode, never with --bare", () => {
  const argv = passArgv();
  assert.deepEqual(argv.slice(0, 4), ["-p", "/ship:shift", "--permission-mode", "dontAsk"]);
  assert.ok(!argv.includes("--bare"));
  assert.ok(!argv.some((a) => /--bare/.test(a)));
});

test("pass: an extra argument can't add --bare", () => {
  assert.deepEqual(passArgv(["--model", "opus"]).slice(-2), ["--model", "opus"]);
  assert.throws(() => passArgv(["--bare"]), /--bare/);
  assert.throws(() => passArgv(["--bare=true"]), /--bare/);
});

// --- the launchd job

// The plist's top-level dict as {key: value}: strings, integers, booleans, arrays of strings and
// one level of nested dict. Enough to read back what renderPlist wrote, without a plist library.
function readPlist(xml) {
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE plist /);
  const body = xml.match(/<plist version="1\.0">\s*<dict>([\s\S]*)<\/dict>\s*<\/plist>\s*$/);
  assert.ok(body, "a plist with one top-level dict");
  const unescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  const value = /<key>([^<]*)<\/key>\s*(<string>([^<]*)<\/string>|<integer>(\d+)<\/integer>|<(true|false)\/>|<array>([\s\S]*?)<\/array>|<dict>([\s\S]*?)<\/dict>)/g;
  const read = (text) => {
    const out = {};
    for (const m of text.matchAll(value)) {
      const [, key, , str, int, bool, arr, dict] = m;
      out[unescape(key)] = str !== undefined ? unescape(str)
        : int !== undefined ? Number(int)
        : bool !== undefined ? bool === "true"
        : arr !== undefined ? [...arr.matchAll(/<string>([^<]*)<\/string>/g)].map((x) => unescape(x[1]))
        : read(dict);
    }
    return out;
  };
  return read(body[1]);
}

const job = {
  label: "ship.shift",
  programArgs: ["/bin/sh", "/Users/o/.ship/shift/pass.sh"],
  workingDirectory: "/Users/o/.ship/shift",
  log: "/Users/o/.ship/shift/launchd.log",
  env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: "/Users/o" },
};

test("plist: the job runs the wrapper every 600 seconds from the shift's directory, logging there", () => {
  const p = readPlist(renderPlist(job));
  assert.deepEqual(p, {
    Label: "ship.shift",
    ProgramArguments: ["/bin/sh", "/Users/o/.ship/shift/pass.sh"],
    WorkingDirectory: "/Users/o/.ship/shift",
    StartInterval: 600,
    RunAtLoad: true,
    StandardOutPath: "/Users/o/.ship/shift/launchd.log",
    StandardErrorPath: "/Users/o/.ship/shift/launchd.log",
    EnvironmentVariables: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: "/Users/o" },
  });
});

test("plist: values are escaped, so a path with & or < stays one string", () => {
  const p = readPlist(renderPlist({ ...job, workingDirectory: "/Users/o/a & <b>", interval: 900 }));
  assert.equal(p.WorkingDirectory, "/Users/o/a & <b>");
  assert.equal(p.StartInterval, 900);
});

test("plist: refuses a relative path or a missing field", () => {
  assert.throws(() => renderPlist({ ...job, workingDirectory: "shift" }), /absolute/);
  assert.throws(() => renderPlist({ ...job, label: "" }), /label/);
});

test("plist: plutil -lint accepts the rendered job", (t) => {
  if (spawnSync("plutil", ["-help"]).error) return t.skip("plutil isn't here (it ships with macOS)");
  const file = join(mkdtempSync(join(tmpdir(), "shift-plist-")), "ship.shift.plist");
  writeFileSync(file, renderPlist({ ...job, workingDirectory: "/Users/o/a & <b>" }));
  const out = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stdout + out.stderr);
});

// --- the wrapper the job runs

test("wrapper: reads the token from the Keychain into GH_TOKEN and runs one pass, never --bare", () => {
  const sh = renderWrapper({ claude: "/Users/o/.local/bin/claude", dir: "/Users/o/.ship/shift" });
  assert.match(sh, /^#!\/bin\/sh\n/);
  assert.match(sh, /GH_TOKEN="\$\(\/usr\/bin\/security find-generic-password -s ship-shift -a github -w\)"/);
  assert.match(sh, /export GH_TOKEN/);
  assert.match(sh, /^cd '\/Users\/o\/\.ship\/shift' \|\| exit 1$/m);
  const run = sh.split("\n").find((l) => l.startsWith("exec "));
  assert.equal(run, `exec '/Users/o/.local/bin/claude' ${passArgv().map((a) => `'${a}'`).join(" ")}`);
  assert.ok(!sh.includes("--bare"));
});

test("wrapper: with no token in the Keychain it says so and starts no pass", () => {
  const dir = mkdtempSync(join(tmpdir(), "shift-wrap-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // A claude stand-in that records it ran; security is /usr/bin/security, absent off a Mac or failing without the item.
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho ran > '${dir}/ran'\n`, { mode: 0o755 });
  const sh = renderWrapper({ claude: join(bin, "claude"), dir });
  writeFileSync(join(dir, "pass.sh"), sh);
  const out = spawnSync("/bin/sh", [join(dir, "pass.sh")], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
  if (out.status === 0) return; // a Mac whose Keychain has the item: nothing to check here
  assert.match(out.stderr, /no shift token in the Keychain/);
  assert.throws(() => readFileSync(join(dir, "ran")));
});

test("wrapper: quotes paths with spaces and quotes; refuses relative ones", () => {
  const sh = renderWrapper({ claude: "/Users/o'b/bin/claude", dir: "/Users/o'b/my ship" });
  assert.match(sh, /^cd '\/Users\/o'\\''b\/my ship' \|\| exit 1$/m);
  assert.throws(() => renderWrapper({ claude: "claude", dir: "/x" }), /absolute/);
});

// --- the pass lock

const lockDirs = () => shiftDirs({ SHIP_HOME: join(mkdtempSync(join(tmpdir(), "shift-lock-")), "ship") });
const deadPid = () => spawnSync("node", ["-e", ""]).pid;

test("lock: the first pass takes it, private; a second while the first lives doesn't, and learns its pid", () => {
  const dirs = lockDirs();
  assert.deepEqual(acquireLock(dirs, process.pid), { acquired: true, pid: process.pid });
  assert.equal(statSync(dirs.lock).mode & 0o777, 0o600);
  assert.equal(statSync(dirs.dir).mode & 0o777, 0o700);
  assert.deepEqual(acquireLock(dirs, process.pid + 1), { acquired: false, pid: process.pid });
});

test("lock: a lock whose pass has died is taken over", () => {
  const dirs = lockDirs();
  const dead = deadPid();
  assert.equal(acquireLock(dirs, dead).acquired, true);
  assert.deepEqual(acquireLock(dirs, process.pid), { acquired: true, pid: process.pid });
});

test("lock: an unreadable lock file is taken over", () => {
  const dirs = lockDirs();
  acquireLock(dirs, process.pid);
  writeFileSync(dirs.lock, "garbage");
  assert.equal(acquireLock(dirs, process.pid).acquired, true);
});

test("unlock: only the pass holding the lock releases it", () => {
  const dirs = lockDirs();
  acquireLock(dirs, process.pid);
  assert.deepEqual(releaseLock(dirs, process.pid + 1), { released: false, pid: process.pid });
  assert.deepEqual(releaseLock(dirs, process.pid), { released: true, pid: process.pid });
  assert.deepEqual(releaseLock(dirs, process.pid), { released: false, pid: null });
  assert.equal(acquireLock(dirs, process.pid + 1).acquired, true);
});

// --- cli: lock, install-files, plist, paths

const cliEnv = (home, user, ...argv) =>
  spawnSync("node", [script, ...argv], { encoding: "utf8", env: { ...process.env, SHIP_HOME: home, HOME: user } });

test("cli: lock and unlock by pid, as JSON", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  let out = cli(home, "lock", "--pid", String(process.pid));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { acquired: true, pid: process.pid });
  out = cli(home, "lock", "--pid", "1");
  assert.deepEqual(JSON.parse(out.stdout), { acquired: false, pid: process.pid });
  out = cli(home, "unlock", "--pid", String(process.pid));
  assert.deepEqual(JSON.parse(out.stdout), { released: true, pid: process.pid });
  out = cli(home, "lock");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^shift: lock takes --pid/);
});

test("cli: install-files writes the wrapper in the shift's directory and the job in LaunchAgents", () => {
  const root = mkdtempSync(join(tmpdir(), "shift-"));
  const home = join(root, "ship");
  const user = join(root, "user");
  const claude = join(root, "claude");
  writeFileSync(claude, "#!/bin/sh\n", { mode: 0o755 });
  const out = cliEnv(home, user, "install-files", "--claude", claude);
  assert.equal(out.status, 0, out.stderr);
  const r = JSON.parse(out.stdout);
  assert.equal(r.label, "ship.shift");
  assert.equal(r.plist, join(user, "Library", "LaunchAgents", "ship.shift.plist"));
  assert.equal(r.wrapper, join(home, "shift", "pass.sh"));
  assert.equal(statSync(r.wrapper).mode & 0o777, 0o700);
  assert.match(readFileSync(r.wrapper, "utf8"), /find-generic-password -s ship-shift -a github -w/);
  const p = readPlist(readFileSync(r.plist, "utf8"));
  assert.deepEqual(p.ProgramArguments, ["/bin/sh", r.wrapper]);
  assert.equal(p.WorkingDirectory, join(home, "shift"));
  assert.equal(p.StartInterval, 600);
  assert.equal(p.StandardOutPath, join(home, "shift", "launchd.log"));
  assert.equal(p.EnvironmentVariables.HOME, user);
  assert.ok(!readFileSync(r.wrapper, "utf8").includes("--bare"));
});

test("cli: install-files refuses a claude that isn't an absolute path to a file", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  for (const args of [[], ["--claude", "claude"], ["--claude", "/nonexistent/claude"]]) {
    const out = cli(home, "install-files", ...args);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /^shift: .*claude/);
  }
});

test("cli: plist prints the job; paths names its files", () => {
  const root = mkdtempSync(join(tmpdir(), "shift-"));
  const [home, user] = [join(root, "ship"), join(root, "user")];
  const out = cliEnv(home, user, "plist");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readPlist(out.stdout).Label, "ship.shift");
  const paths = JSON.parse(cliEnv(home, user, "paths").stdout);
  assert.deepEqual(paths, {
    label: "ship.shift", dir: join(home, "shift"), plist: join(user, "Library", "LaunchAgents", "ship.shift.plist"),
    wrapper: join(home, "shift", "pass.sh"), launchdLog: join(home, "shift", "launchd.log"),
  });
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
