// node --test skills/shift/scripts/shift.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { trustedStatuses } from "../../day-shift/scripts/day-shift.mjs";
import { queueBuilds } from "../../day-shift/scripts/mac-runner.mjs";
import { DEFAULT_CONFIG, parseConfig, addRepo, removeRepo, shiftPaused, listLines, passArgv, renderPlist, renderWrapper, shiftDirs, acquireLock, releaseLock, takeOverLock, isManaged, capFor, dispatchedComment, queue, isUsageLimit, resetFrom, limitReset, logEvent, passPlan, lastDispatchedRepo, cloudPrompt, startedSession, passTools, manualTesting, copyEligibility, previewUrl, specFromBranch, copyPlan, runBranch, runBranchSteps, tryAnswer, parseTryTarget, copyEnv, copyPath, readCopies, writeCopy, greenChoice, greenMarker, parseGreen, greenComment, greenSection, greenPlan, greenArgv, GREEN_TOOLS, readGreenJobs, fixRoundsToday } from "./shift.mjs";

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

// The pass's tools for a plugin at /p and a shift directory under /h, as install renders them.
const TOOLS = passTools({ root: "/p", tmp: "/h/.ship/shift/tmp" });

// Whether a Bash command matches one of the pass's Bash(<prefix>:*) rules.
const passAllows = (cmd, tools = TOOLS) => tools.some((t) => {
  const m = t.match(/^Bash\((.*):\*\)$/);
  return m && (cmd === m[1] || cmd.startsWith(`${m[1]} `));
});

test("pass: the tools allow every command dispatch runs, and claude only through shift.mjs start-cloud", () => {
  for (const cmd of [
    "node /p/skills/shift/scripts/shift.mjs queue",
    "node /p/skills/shift/scripts/shift.mjs start-cloud --repo acme/app --spec 12",
    "node /p/skills/day-shift/scripts/mac-runner.mjs start --repo acme/app --shift shift --no-run",
    "node /p/skills/day-shift/scripts/mac-runner.mjs launch --repo acme/app --records 20261208T220000Z-0-5",
    "node /p/skills/shift/scripts/shift.mjs log",
    "node /p/skills/shift/scripts/shift.mjs comment",
    "node /p/skills/day-shift/scripts/day-shift.mjs stuck-comment --spec 12",
    "gh api repos/acme/app/issues?labels=spec:ready",
    "gh api repos/acme/app/labels -f name=priority:high",
  ]) assert.ok(passAllows(cmd), cmd);
  assert.ok(TOOLS.includes("Read"));
  // A pass never runs claude itself: start-cloud spawns `claude --cloud` with a fixed argument list.
  assert.equal(passAllows("claude --cloud x"), false);
  assert.equal(passAllows("claude -p x"), false);
});

test("pass: no Keychain, no other node code, and files written only in the shift's tmp folder", () => {
  for (const cmd of [
    "security find-generic-password -s ship-shift -a github -w",
    "node -e 1",
    "node /p/skills/other/scripts/x.mjs",
    "node /elsewhere/skills/shift/scripts/shift.mjs queue",
    "mktemp -d",
  ]) assert.equal(passAllows(cmd), false, cmd);
  assert.ok(TOOLS.includes("Edit(//h/.ship/shift/tmp/**)"));
  for (const tool of ["Write", "Edit", "Bash(node:*)"]) assert.equal(TOOLS.includes(tool), false, tool);
  // The installed plugin's own scripts, by default.
  assert.ok(passAllows(`node ${join(dirname(script), "shift.mjs")} queue`, passTools({ tmp: "/h/tmp" })));
});

test("pass: refuses a plugin or tmp path a rule can't hold", () => {
  for (const root of ["/my plugins/ship", "/a,b", "/a(b)", "relative"]) assert.throws(() => passTools({ root, tmp: "/h/tmp" }), /path/, root);
  assert.throws(() => passTools({ root: "/p", tmp: "/h a/tmp" }), /path/);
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

const aged = (file, seconds) => { const t = Date.now() / 1000 - seconds; utimesSync(file, t, t); };

test("lock: an unreadable lock file is taken over once it is a few seconds old", () => {
  const dirs = lockDirs();
  acquireLock(dirs, process.pid);
  writeFileSync(dirs.lock, "garbage");
  aged(dirs.lock, 10);
  assert.equal(acquireLock(dirs, process.pid).acquired, true);
  assert.deepEqual(readdirSync(dirs.dir).filter((f) => f.startsWith("pass.lock")), ["pass.lock"]);
});

test("lock: a fresh empty lock is a pass still writing its pid: held", () => {
  const dirs = lockDirs();
  acquireLock(dirs, process.pid);
  writeFileSync(dirs.lock, "");
  assert.deepEqual(acquireLock(dirs, process.pid + 1), { acquired: false, pid: null });
  aged(dirs.lock, 10);
  assert.equal(acquireLock(dirs, process.pid + 1).acquired, true);
});

test("lock: a takeover moves aside only the stale lock it judged; a lock another pass made since stays", () => {
  const dirs = lockDirs();
  acquireLock(dirs, deadPid());
  const stale = statSync(dirs.lock);
  // Another pass took the stale lock over first and now holds a new one.
  releaseLock(dirs, JSON.parse(readFileSync(dirs.lock, "utf8")).pid);
  acquireLock(dirs, process.pid);
  assert.equal(takeOverLock(dirs, stale), false);
  assert.equal(JSON.parse(readFileSync(dirs.lock, "utf8")).pid, process.pid);
  assert.deepEqual(readdirSync(dirs.dir).filter((f) => f.startsWith("pass.lock")), ["pass.lock"]);
  assert.equal(takeOverLock(dirs, statSync(dirs.lock)), true);
  assert.equal(existsSync(dirs.lock), false);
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
  assert.deepEqual(JSON.parse(out.stdout), { acquired: true, pid: process.pid, tmp: join(home, "shift", "tmp") });
  assert.equal(statSync(join(home, "shift", "tmp")).mode & 0o777, 0o700);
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

test("cli: paths names the job's files; there is no plist command", () => {
  const root = mkdtempSync(join(tmpdir(), "shift-"));
  const [home, user] = [join(root, "ship"), join(root, "user")];
  assert.match(cliEnv(home, user, "plist").stderr, /^shift: usage:/);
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

// --- dispatch: the cap for a time of day

const at = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return new Date(2026, 11, 8, h, m); };

test("cap: the day cap from dayStart (included) to dayEnd (excluded), the night cap otherwise", () => {
  const c = parseConfig("");
  assert.equal(capFor(at("07:59"), c), 4);
  assert.equal(capFor(at("08:00"), c), 1);
  assert.equal(capFor(at("19:59"), c), 1);
  assert.equal(capFor(at("20:00"), c), 4);
  assert.equal(capFor(at("02:00"), c), 4);
});

test("cap: the config's caps and hours, a day that wraps midnight too", () => {
  const c = parseConfig('{"caps":{"day":2,"night":6},"hours":{"dayStart":"22:00","dayEnd":"06:00"}}');
  assert.equal(capFor(at("23:00"), c), 2);
  assert.equal(capFor(at("05:59"), c), 2);
  assert.equal(capFor(at("06:00"), c), 6);
  assert.equal(capFor(at("12:00"), c), 6);
});

// --- dispatch: the dispatched comment

const marker = (body) => JSON.parse(body.match(/<!-- night-shift (\{.*?\}) -->/)[1]);
// The comment as day-shift's status reader (the queue's) reads it back, posted by the owner.
const readBack = (body) => trustedStatuses({ comments: [{ body, created_at: "2026-12-08T10:00:00Z", author_association: "OWNER" }] })[0] ?? null;

test("dispatched: a cloud build's comment records shift, host, reason and session, then a line", () => {
  const body = dispatchedComment({ host: "cloud", reason: "no Build environment section", session: "session_01abc" });
  assert.deepEqual(marker(body), { status: "dispatched", shift: "shift", host: "cloud", reason: "no Build environment section", session: "session_01abc" });
  assert.equal(body.split("\n")[1], "shift: building in the cloud, session session_01abc (no Build environment section).");
  assert.equal(Object.hasOwn(marker(body), "via"), false);
});

test("dispatched: a Mac build's comment records its runner record in place of a session", () => {
  const record = { id: "20261208T220000Z-0-12", log: "~/.ship/builds/acme-app/20261208T220000Z-0-12.log" };
  const body = dispatchedComment({ host: "mac", reason: "label build:mac", record });
  assert.deepEqual(marker(body), { status: "dispatched", shift: "shift", host: "mac", reason: "label build:mac", record });
  assert.match(body, /queued on the Mac \(record 20261208T220000Z-0-12\)/);
});

test("dispatched: a reason can't close the comment; the marker still parses to the same text", () => {
  const reason = "odd --> reason <!-- x";
  const body = dispatchedComment({ host: "cloud", reason, session: "s1" });
  assert.equal(body.indexOf("-->"), body.indexOf(" -->\n") + 1);
  assert.equal(body.split("\n").length, 3);
  assert.equal(readBack(body).reason, reason);
});

test("dispatched: refuses a cloud build with no session, a Mac one with no record, another host", () => {
  assert.throws(() => dispatchedComment({ host: "cloud", reason: "x" }), /session/);
  assert.throws(() => dispatchedComment({ host: "mac", reason: "x" }), /record/);
  assert.throws(() => dispatchedComment({ host: "routine", reason: "x", session: "s" }), /host/);
});

test("dispatched: day-shift's status reader reads the shift's comment back as the shift's dispatch", () => {
  const mac = readBack(dispatchedComment({ host: "mac", reason: "Builds is `mac`", record: { id: "r1", log: "~/l" } }));
  assert.deepEqual([mac.status, mac.shift, mac.host, mac.record, mac.session], ["dispatched", "shift", "mac", "r1", null]);
  const cloud = readBack(dispatchedComment({ host: "cloud", reason: "x", session: "session_9" }));
  assert.deepEqual([cloud.status, cloud.shift, cloud.host, cloud.session], ["dispatched", "shift", "cloud", "session_9"]);
});

// --- dispatch: the queue

const note = (json, created_at, author_association = "OWNER") => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\ntext`, created_at, author_association });
const issue = (number, { labels = ["spec:ready"], created_at = `2026-12-0${number % 9 + 1}T00:00:00Z`, comments = [] } = {}) =>
  ({ number, title: `t${number}`, labels: labels.map((name) => ({ name })), created_at, comments });
const building = (number, host = "cloud") =>
  issue(number, { labels: ["spec:building"], comments: [note({ status: "dispatched", shift: "shift", host, session: "s" }, "2026-12-08T10:00:00Z")] });
const repoOf = (repo, issues, extra = {}) => ({ repo, shipping: null, issues, ...extra });
const picked = (q) => q.dispatch.map((d) => `${d.repo.split("/")[1]}#${d.number}`);
const MAC_SHIPPING = "## Build environment\n\n- **Builds:** mac\n- **Mac builds at once:** 1\n";

test("queue: fills only the free slots: the cap less the builds in flight across every repo", () => {
  const q = queue([
    repoOf("acme/a", [building(1), issue(2), issue(3)]),
    repoOf("acme/b", [building(4), issue(5)]),
  ], { cap: 3 });
  assert.equal(q.inFlight, 2);
  assert.equal(q.free, 1);
  assert.equal(q.dispatch.length, 1);
  assert.equal(queue([repoOf("acme/a", [building(1), issue(2)])], { cap: 1 }).dispatch.length, 0);
  assert.equal(queue([repoOf("acme/a", [building(1), building(6), issue(2)])], { cap: 1 }).free, 0);
});

test("queue: round-robin across repos, oldest spec:ready first within a repo", () => {
  const repos = [
    repoOf("acme/a", [issue(10, { created_at: "2026-12-05T00:00:00Z" }), issue(11, { created_at: "2026-12-01T00:00:00Z" })]),
    repoOf("acme/b", [issue(20, { created_at: "2026-12-07T00:00:00Z" })]),
  ];
  assert.deepEqual(picked(queue(repos, { cap: 4 })), ["a#11", "b#20", "a#10"]);
  // The rotation starts after the repo the last pass dispatched from, so a cap of 1 doesn't starve b.
  assert.deepEqual(picked(queue(repos, { cap: 1, after: "acme/a" })), ["b#20"]);
  assert.deepEqual(picked(queue(repos, { cap: 4, after: "ACME/B" })), ["a#11", "b#20", "a#10"]);
});

test("queue: a ready_at time, when given, orders a repo's specs instead of created_at", () => {
  const repos = [repoOf("acme/a", [
    { ...issue(10, { created_at: "2026-12-01T00:00:00Z" }), ready_at: "2026-12-08T00:00:00Z" },
    issue(11, { created_at: "2026-12-05T00:00:00Z" }),
  ])];
  assert.deepEqual(picked(queue(repos, { cap: 4 })), ["a#11", "a#10"]);
});

test("queue: priority:high first, across repos, then the rest", () => {
  const repos = [
    repoOf("acme/a", [issue(10, { created_at: "2026-12-01T00:00:00Z" }), issue(11, { labels: ["spec:ready", "priority:high"], created_at: "2026-12-06T00:00:00Z" })]),
    repoOf("acme/b", [issue(20, { created_at: "2026-12-02T00:00:00Z" }), issue(21, { labels: ["spec:ready", "priority:high"], created_at: "2026-12-07T00:00:00Z" })]),
  ];
  assert.deepEqual(picked(queue(repos, { cap: 4 })), ["a#11", "b#21", "a#10", "b#20"]);
  assert.deepEqual(picked(queue(repos, { cap: 1 })), ["a#11"]);
});

test("queue: a paused repo dispatches nothing, but its builds in flight still count", () => {
  const q = queue([repoOf("acme/a", [building(1), issue(2)], { shipping: "## Shift\n\n- **Shift:** paused\n" }), repoOf("acme/b", [issue(3)])], { cap: 2 });
  assert.deepEqual(picked(q), ["b#3"]);
  assert.deepEqual(q.skipped, [{ repo: "acme/a", number: null, why: "paused" }]);
});

test("queue: a spec whose latest trusted night-shift comment is a dispatch is in flight, not dispatched again", () => {
  const queued = issue(5, { comments: [note({ status: "dispatched", shift: "shift", host: "mac", record: { id: "r" } }, "2026-12-08T10:00:00Z")] });
  const reported = issue(6, { comments: [
    note({ status: "dispatched", shift: "night", session: "s" }, "2026-12-07T22:00:00Z"),
    note({ status: "not-started", session: "s", reason: "x" }, "2026-12-07T22:10:00Z"),
  ] });
  const stranger = issue(7, { comments: [note({ status: "dispatched", shift: "shift", session: "s" }, "2026-12-08T10:00:00Z", "NONE")] });
  const q = queue([repoOf("acme/a", [queued, reported, stranger])], { cap: 4 });
  assert.equal(q.inFlight, 1);
  assert.deepEqual(picked(q).sort(), ["a#6", "a#7"]);
});

test("queue: the host is chooseHost's, unless a build:mac or build:cloud label overrides it; each says why", () => {
  const repos = [
    repoOf("acme/a", [issue(1), issue(2, { labels: ["spec:ready", "build:mac"] })]),
    repoOf("acme/m", [issue(3, { labels: ["spec:ready", "build:cloud"] }), issue(4)], { shipping: MAC_SHIPPING.replace("at once:** 1", "at once:** 3") }),
  ];
  const byNumber = Object.fromEntries(queue(repos, { cap: 4 }).dispatch.map((d) => [d.number, [d.host, d.reason]]));
  assert.deepEqual(byNumber, {
    1: ["cloud", "no Build environment section"],
    2: ["mac", "label build:mac"],
    3: ["cloud", "label build:cloud"],
    4: ["mac", "Builds is `mac`"],
  });
});

test("queue: Mac only checks in scope send a spec to the Mac", () => {
  const d = queue([repoOf("acme/a", [issue(1), issue(2)], { macOnly: [2] })], { cap: 4 }).dispatch;
  assert.deepEqual(d.map((x) => x.host), ["cloud", "mac"]);
});

test("queue: a spec stuck on the environment isn't dispatched, and says so", () => {
  const stuck = issue(1, { comments: [note({ status: "environment", host: "mac", reason: "swift: x failed" }, "2026-12-07T23:00:00Z")] });
  const q = queue([repoOf("acme/a", [stuck, issue(2)])], { cap: 4 });
  assert.deepEqual(picked(q), ["a#2"]);
  assert.equal(q.skipped[0].why, "stuck");
  assert.equal(q.skipped[0].number, 1);
});

test("queue: Mac builds also respect their repo's Mac builds at once; a cloud spec behind one still goes", () => {
  const repos = [repoOf("acme/m", [building(1, "mac"), issue(2), issue(3, { labels: ["spec:ready", "build:cloud"] })], { shipping: MAC_SHIPPING })];
  const q = queue(repos, { cap: 4 });
  assert.deepEqual(picked(q), ["m#3"]);
  assert.deepEqual(q.skipped, [{ repo: "acme/m", number: 2, why: "mac-full", reason: "1 Mac build at once" }]);
  const two = queue([repoOf("acme/m", [issue(2), issue(4)], { shipping: MAC_SHIPPING })], { cap: 4 });
  assert.deepEqual(picked(two), ["m#2"]);
});

test("queue: only spec:ready issues are dispatched; a bug is a bug, a bug:specced one a spec", () => {
  const d = queue([repoOf("acme/a", [
    issue(1, { labels: ["spec:in-review"] }),
    issue(2, { labels: ["spec:ready", "bug"] }),
    issue(3, { labels: ["spec:ready", "bug", "bug:specced"] }),
  ])], { cap: 4 }).dispatch;
  assert.deepEqual(d.map((x) => [x.number, x.kind]), [[2, "bug"], [3, "spec"]]);
});

// --- dispatch: a start the log knows of but GitHub doesn't yet

const logLine = (event) => JSON.stringify(event);
const PLAN_NOW = new Date("2026-12-08T23:00:00Z");
const planOf = (repos, lines, now = PLAN_NOW) => passPlan({ repos }, { config: { ...parseConfig(""), caps: { day: 4, night: 4 } }, lines, now });

test("plan: a start logged after the spec's latest status, with no dispatched comment yet, is in flight and its comment is due", () => {
  const lines = [
    logLine({ at: "2026-12-08T22:50:00Z", event: "dispatched", repo: "acme/a", number: 1, host: "cloud", session: "session_1" }),
    logLine({ at: "2026-12-08T22:51:00Z", event: "dispatched", repo: "ACME/A", number: 3, host: "mac", record: { id: "r3", log: "~/l3" } }),
  ];
  const plan = planOf([repoOf("acme/a", [issue(1), issue(2), issue(3, { labels: ["spec:building"] })])], lines);
  assert.equal(plan.inFlight, 2);
  assert.deepEqual(picked(plan), ["a#2"]);
  assert.deepEqual(plan.uncommented, [
    { repo: "acme/a", number: 1, host: "cloud", session: "session_1" },
    { repo: "acme/a", number: 3, host: "mac", record: { id: "r3", log: "~/l3" } },
  ]);
});

test("plan: a logged start a later status has ended, or one whose comment is posted, isn't due again", () => {
  const lines = [
    logLine({ at: "2026-12-08T10:00:00Z", event: "dispatched", repo: "acme/a", number: 1, host: "cloud", session: "s1" }),
    logLine({ at: "2026-12-08T22:00:00Z", event: "dispatched", repo: "acme/a", number: 2, host: "cloud", session: "s2" }),
  ];
  const ended = issue(1, { comments: [note({ status: "ready", pr: 9 }, "2026-12-08T12:00:00Z")] });
  const posted = issue(2, { labels: ["spec:building"], comments: [note({ status: "dispatched", shift: "shift", host: "cloud", session: "s2" }, "2026-12-08T22:00:05Z")] });
  const plan = planOf([repoOf("acme/a", [ended, posted])], lines);
  assert.equal(plan.inFlight, 1);
  assert.deepEqual(plan.uncommented, []);
  assert.deepEqual(picked(plan), ["a#1"]);
});

test("plan: a start that timed out holds its spec for one pass, counted in flight, then frees it", () => {
  const lines = [logLine({ at: "2026-12-08T22:55:00Z", event: "uncertain", repo: "acme/a", number: 1 })];
  const held = planOf([repoOf("acme/a", [issue(1)])], lines);
  assert.equal(held.inFlight, 1);
  assert.deepEqual(held.dispatch, []);
  assert.deepEqual(held.skipped.map((x) => [x.number, x.why]), [[1, "uncertain"]]);
  const later = planOf([repoOf("acme/a", [issue(1)])], lines, new Date("2026-12-08T23:06:00Z"));
  assert.deepEqual(picked(later), ["a#1"]);
  assert.equal(later.inFlight, 0);
});

test("plan: a timed-out start whose spec went spec:building stays in flight until a newer status", () => {
  const lines = [logLine({ at: "2026-12-08T22:00:00Z", event: "uncertain", repo: "acme/a", number: 1 })];
  const building = planOf([repoOf("acme/a", [issue(1, { labels: ["spec:building"] }), issue(2)])], lines);
  assert.equal(building.inFlight, 1);
  assert.deepEqual(picked(building), ["a#2"]);
  assert.deepEqual(building.skipped.map((x) => [x.number, x.why]), [[1, "uncertain"]]);
  const reported = issue(1, { labels: ["spec:building"], comments: [note({ status: "ready", pr: 9 }, "2026-12-08T22:30:00Z")] });
  assert.equal(planOf([repoOf("acme/a", [reported])], lines).inFlight, 0);
});

// --- dispatch: a Mac build logged or commented but never launched

const held = (id, state = "held") => ({ id, state });

test("plan: a Mac start logged but never launched is due its comment and a launch", () => {
  const lines = [logLine({ at: "2026-12-08T22:51:00Z", event: "dispatched", repo: "acme/a", number: 3, host: "mac", record: { id: "r3", log: "~/l3" } })];
  const plan = passPlan({ repos: [repoOf("acme/a", [issue(3)])] }, { config: { ...parseConfig(""), caps: { day: 4, night: 4 } }, lines, now: PLAN_NOW, records: { "acme/a": [held("r3")] } });
  assert.deepEqual(plan.uncommented, [{ repo: "acme/a", number: 3, host: "mac", record: { id: "r3", log: "~/l3" } }]);
  assert.deepEqual(plan.relaunch, [{ repo: "acme/a", number: 3, record: "r3" }]);
});

test("plan: a commented Mac dispatch whose record is still held is relaunched; a released one isn't", () => {
  const dispatched = (n, id) => issue(n, { labels: ["spec:building"], comments: [note({ status: "dispatched", shift: "shift", host: "mac", record: { id, log: `~/${id}` } }, "2026-12-08T22:00:00Z")] });
  const records = { "ACME/A": [held("r1"), held("r2", "queued"), held("r3", "running")] };
  const plan = queue([repoOf("acme/a", [dispatched(1, "r1"), dispatched(2, "r2"), dispatched(3, "r3"), dispatched(4, "r4")])], { cap: 4, records });
  assert.equal(plan.inFlight, 4);
  assert.deepEqual(plan.relaunch, [{ repo: "acme/a", number: 1, record: "r1" }]);
  assert.deepEqual(queue([repoOf("acme/a", [dispatched(1, "r1")])], { cap: 4 }).relaunch, []);
});

test("plan: while a usage-limit reset is ahead, a held Mac build isn't relaunched; it is after the reset", () => {
  const lines = [
    logLine({ at: "2026-12-08T22:51:00Z", event: "dispatched", repo: "acme/a", number: 3, host: "mac", record: { id: "r3", log: "~/l3" } }),
    JSON.stringify({ at: "2026-12-08T22:55:00Z", event: "usage-limit", reset: "2026-12-09T03:00:00Z", parsed: true, message: "x" }),
  ];
  const commented = issue(3, { labels: ["spec:building"], comments: [note({ status: "dispatched", shift: "shift", host: "mac", record: { id: "r3", log: "~/l3" } }, "2026-12-08T22:52:00Z")] });
  const opts = (now) => ({ config: { ...parseConfig(""), caps: { day: 4, night: 4 } }, lines, now, records: { "acme/a": [held("r3")] } });
  const during = passPlan({ repos: [repoOf("acme/a", [commented])] }, opts(PLAN_NOW));
  assert.equal(during.limitReset, "2026-12-09T03:00:00Z");
  assert.deepEqual(during.relaunch, []);
  assert.equal(during.inFlight, 1);
  const later = passPlan({ repos: [repoOf("acme/a", [commented])] }, opts(new Date("2026-12-09T03:10:00Z")));
  assert.equal(later.limitReset, null);
  assert.deepEqual(later.relaunch, [{ repo: "acme/a", number: 3, record: "r3" }]);
});

test("cli: queue reads the Mac runner's records and lists a held one in flight for relaunch", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  const [file] = queueBuilds("acme/app", "shift", [{ specs: [5] }], { env: { SHIP_HOME: home }, hold: true });
  const id = JSON.parse(readFileSync(file, "utf8")).id;
  const commented = issue(5, { labels: ["spec:building"], comments: [note({ status: "dispatched", shift: "shift", host: "mac", record: { id, log: "~/x" } }, "2026-12-08T22:00:00Z")] });
  const out = spawnSync("node", [script, "queue"], { encoding: "utf8", env: { ...process.env, SHIP_HOME: home }, input: JSON.stringify({ repos: [repoOf("acme/app", [commented])] }) });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout).relaunch, [{ repo: "acme/app", number: 5, record: id }]);
});

// --- dispatch: the usage limit and the log

const NOW = new Date(2026, 11, 8, 14, 10); // 14:10 local

test("usage limit: recognised in claude's messages; other failures aren't", () => {
  assert.equal(isUsageLimit("Claude AI usage limit reached|1765238400"), true);
  assert.equal(isUsageLimit("You've hit your limit · resets 3pm (Europe/Paris)"), true);
  assert.equal(isUsageLimit("Error: not logged in"), false);
});

test("usage limit: the reset time from the message: an epoch, a clock time (the next one), an ISO time", () => {
  assert.deepEqual(resetFrom("Claude AI usage limit reached|1765238400", NOW), { reset: new Date(1765238400 * 1000).toISOString(), parsed: true });
  assert.equal(resetFrom("You've hit your limit · resets 3pm (Europe/Paris)", NOW).reset, new Date(2026, 11, 8, 15, 0).toISOString());
  assert.equal(resetFrom("5-hour limit reached ∙ resets 1:30am", NOW).reset, new Date(2026, 11, 9, 1, 30).toISOString());
  assert.equal(resetFrom("limit reached, resets at 2026-12-08T20:00:00Z", NOW).reset, "2026-12-08T20:00:00.000Z");
});

test("usage limit: no readable reset time waits an hour, and says it guessed", () => {
  assert.deepEqual(resetFrom("usage limit reached", NOW), { reset: new Date(NOW.getTime() + 3600_000).toISOString(), parsed: false });
});

test("usage limit: the log's latest stop holds dispatch until its reset; a past one or none doesn't", () => {
  const ev = (at, reset) => JSON.stringify({ at, event: "usage-limit", reset, parsed: true, message: "x" });
  const lines = [ev("2026-12-08T09:00:00Z", "2026-12-08T13:00:00Z"), "not json", ev("2026-12-08T13:30:00Z", "2026-12-08T18:00:00Z"), JSON.stringify({ event: "dispatched", repo: "acme/a" })];
  assert.equal(limitReset(lines, new Date("2026-12-08T14:00:00Z")), "2026-12-08T18:00:00Z");
  assert.equal(limitReset(lines, new Date("2026-12-08T18:00:00Z")), null);
  assert.equal(limitReset([], NOW), null);
});

test("log: an event gets its time; a usage-limit one its reset and a scrubbed one-line message", () => {
  const e = logEvent({ event: "usage-limit", message: "limit reached|1765238400\nGH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 --> x" }, NOW);
  assert.equal(e.at, NOW.toISOString());
  assert.equal(e.reset, new Date(1765238400 * 1000).toISOString());
  assert.equal(e.message.includes("\n"), false);
  assert.equal(e.message.includes("ghp_abc"), false);
  assert.equal(e.message.includes("-->"), false);
  assert.throws(() => logEvent({ repo: "acme/a" }, NOW), /event/);
});

test("log: the repo of the latest dispatch starts the next pass's rotation after it", () => {
  const lines = [JSON.stringify({ event: "dispatched", repo: "acme/a" }), JSON.stringify({ event: "dispatched", repo: "acme/b" }), JSON.stringify({ event: "usage-limit" })];
  assert.equal(lastDispatchedRepo(lines), "acme/b");
  assert.equal(lastDispatchedRepo([]), null);
});

// --- dispatch: starting a cloud build

test("cloud prompt: the session check first, then night-shift's builder prompt for the spec, host cloud", () => {
  const p = cloudPrompt({ repo: "acme/app", kind: "spec", number: 12 });
  assert.ok(p.startsWith("## Session check (first)"));
  assert.match(p, /On each issue of this session \(#12\)/);
  assert.match(p, /You are a night-shift builder for acme\/app/);
  assert.match(p, /This session runs on: cloud\./);
  assert.match(p, /`#12 unattended`/);
  assert.doesNotMatch(p, /Fix these bugs/);
  assert.doesNotMatch(p, /\{\{[A-Z_]+\}\}/);
});

test("cloud prompt: a bug is a bugs-only session run by fix-me", () => {
  const p = cloudPrompt({ repo: "acme/app", kind: "bug", number: 20 });
  assert.match(p, /#20: \/ship:fix-me #20 unattended/);
  assert.doesNotMatch(p, /Build these specs/);
  assert.throws(() => cloudPrompt({ repo: "acme/app; rm", kind: "spec", number: 1 }), /repo/);
});

test("cloud start: the session id from claude's JSON output", () => {
  assert.equal(startedSession('{"session_id":"session_01x","type":"result"}'), "session_01x");
  assert.equal(startedSession('noise\n{"session_id":"session_02"}\n'), "session_02");
  assert.equal(startedSession('{"session":{"id":"session_03"}}'), "session_03");
  assert.equal(startedSession("not json"), null);
});

test("cloud start: an error result, or a bare id, is no session", () => {
  assert.equal(startedSession('{"type":"result","is_error":true,"session_id":"session_01x","result":"boom"}'), null);
  assert.equal(startedSession('{"id":"msg_01"}'), null);
});

test("cli: start-cloud reads an exit-0 error result as a failure: a usage limit stops, another error logs nothing", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-start-")), "ship");
  mkdirSync(home);
  const limit = fakeClaude(`echo '{"type":"result","is_error":true,"session_id":"session_5","result":"Claude AI usage limit reached|4102444800"}'`);
  assert.deepEqual(JSON.parse(startCli(home, limit.bin, "--repo", "acme/app", "--spec", "12").stdout), { started: false, usageLimit: true, reset: "2100-01-01T00:00:00.000Z" });
  const other = join(mkdtempSync(join(tmpdir(), "shift-start-")), "ship");
  mkdirSync(other);
  const boom = fakeClaude(`echo '{"type":"result","is_error":true,"session_id":"session_6","result":"boom"}'`);
  const out = JSON.parse(startCli(other, boom.bin, "--repo", "acme/app", "--spec", "12").stdout);
  assert.equal(out.started, false);
  assert.match(out.error, /boom/);
  assert.equal(existsSync(join(other, "shift", "shift.log")), false);
});

function fakeClaude(script) {
  const dir = mkdtempSync(join(tmpdir(), "shift-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\necho "$@" > "${dir}/args"\n${script}\n`, { mode: 0o755 });
  return { bin, args: () => readFileSync(join(dir, "args"), "utf8") };
}

const startEnv = (home, claude) => ({ ...process.env, SHIP_HOME: home, SHIP_CLAUDE: claude, SHIP_CLOUD_CWD: home });
const startCli = (home, claude, ...argv) => spawnSync("node", [script, "start-cloud", ...argv], { encoding: "utf8", env: startEnv(home, claude) });

test("cli: start-cloud runs claude --cloud with the prompt, prints the session, logs the dispatch", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-start-")), "ship");
  mkdirSync(home);
  const fake = fakeClaude(`echo '{"session_id":"session_77"}'`);
  const r = startCli(home, fake.bin, "--repo", "acme/app", "--spec", "12");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { started: true, session: "session_77" });
  assert.match(fake.args(), /^--cloud ## Session check/);
  assert.match(fake.args(), /--output-format json\n$/);
  const log = readFileSync(join(home, "shift", "shift.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual({ ...log.at(-1), at: undefined }, { at: undefined, event: "dispatched", repo: "acme/app", number: 12, host: "cloud", session: "session_77" });
  assert.equal(statSync(join(home, "shift", "shift.log")).mode & 0o777, 0o600);
});

test("cli: start-cloud on a usage limit logs the stop with its reset, and dispatches nothing until then", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-start-")), "ship");
  mkdirSync(home);
  const fake = fakeClaude(`echo "Claude AI usage limit reached|4102444800" >&2; exit 1`);
  const r = startCli(home, fake.bin, "--repo", "acme/app", "--bug", "20");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { started: false, usageLimit: true, reset: "2100-01-01T00:00:00.000Z" });
  const q = spawnSync("node", [script, "queue"], { encoding: "utf8", env: startEnv(home, fake.bin), input: JSON.stringify({ repos: [repoOf("acme/app", [issue(1)])] }) });
  assert.equal(q.status, 0, q.stderr);
  const out = JSON.parse(q.stdout);
  assert.equal(out.limitReset, "2100-01-01T00:00:00.000Z");
  assert.deepEqual(out.dispatch, []);
});

test("cli: start-cloud with another failure says why, scrubbed, and logs nothing", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-start-")), "ship");
  mkdirSync(home);
  const fake = fakeClaude(`echo "boom GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123" >&2; exit 2`);
  const r = startCli(home, fake.bin, "--repo", "acme/app", "--spec", "12");
  const out = JSON.parse(r.stdout);
  assert.equal(out.started, false);
  assert.match(out.error, /boom/);
  assert.doesNotMatch(out.error, /ghp_/);
  assert.equal(existsSync(join(home, "shift", "shift.log")), false);
  assert.match(startCli(home, fake.bin, "--repo", "acme/app").stderr, /--spec <n> or --bug <n>/);
});

test("cli: start-cloud that times out logs the start as uncertain, so the next pass holds the spec", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-start-")), "ship");
  mkdirSync(home);
  const fake = fakeClaude("sleep 5");
  const r = spawnSync("node", [script, "start-cloud", "--repo", "acme/app", "--spec", "12"], { encoding: "utf8", env: { ...startEnv(home, fake.bin), SHIP_START_TIMEOUT_MS: "300" } });
  const out = JSON.parse(r.stdout);
  assert.equal(out.started, false);
  assert.equal(out.uncertain, true);
  assert.match(out.error, /didn't return/);
  const log = readFileSync(join(home, "shift", "shift.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual({ ...log.at(-1), at: undefined }, { at: undefined, event: "uncertain", repo: "acme/app", number: 12 });
});

test("cli: queue applies the cap for --now, rotates after the log's last dispatch, and log appends an event", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-queue-")), "ship");
  const env = { ...process.env, SHIP_HOME: home };
  const logged = spawnSync("node", [script, "log"], { encoding: "utf8", env, input: JSON.stringify({ event: "dispatched", repo: "acme/a", number: 1, host: "cloud", session: "s" }) });
  assert.equal(logged.status, 0, logged.stderr);
  assert.equal(JSON.parse(logged.stdout).event, "dispatched");
  const input = JSON.stringify({ repos: [repoOf("acme/a", [issue(2)]), repoOf("acme/b", [issue(3)])] });
  const noon = spawnSync("node", [script, "queue", "--now", new Date(2026, 11, 8, 12, 0).toISOString()], { encoding: "utf8", env, input });
  const out = JSON.parse(noon.stdout);
  assert.equal(out.cap, 1);
  assert.equal(out.after, "acme/a");
  assert.deepEqual(picked(out), ["b#3"]);
  const night = JSON.parse(spawnSync("node", [script, "queue", "--now", new Date(2026, 11, 8, 23, 0).toISOString()], { encoding: "utf8", env, input }).stdout);
  assert.equal(night.cap, 4);
  assert.equal(night.dispatch.length, 2);
  assert.match(spawnSync("node", [script, "log"], { encoding: "utf8", env, input: "{}" }).stderr, /shift: log takes/);
});

test("cli: comment prints the dispatched comment from JSON", () => {
  const r = spawnSync("node", [script, "comment"], { encoding: "utf8", input: JSON.stringify({ host: "cloud", reason: "label build:cloud", session: "session_1" }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readBack(r.stdout).session, "session_1");
});

// --- manual testing

const specWith = (uiStates, after = "## Implementation decisions\n\n- Something.\n") => `## Problem\n\nA thing.\n\n## UI states\n\n${uiStates}\n\n${after}`;

test("manual testing: a spec without the line reads as not needed", () => {
  assert.deepEqual(manualTesting(specWith("Empty, loading, error: shown.")), { needed: false, reason: "" });
  assert.deepEqual(manualTesting(""), { needed: false, reason: "" });
  assert.deepEqual(manualTesting(undefined), { needed: false, reason: "" });
});

test("manual testing: needed, with its reason", () => {
  assert.deepEqual(manualTesting(specWith("A new settings screen.\n\nManual testing: needed (new settings screen)")), { needed: true, reason: "new settings screen" });
  assert.deepEqual(manualTesting(specWith("Manual testing: Needed")), { needed: true, reason: "" });
});

test("manual testing: not needed, and anything but needed, reads as not needed", () => {
  assert.deepEqual(manualTesting(specWith("Manual testing: not needed (no new screens).")), { needed: false, reason: "no new screens" });
  assert.deepEqual(manualTesting(specWith("Manual testing: maybe")), { needed: false, reason: "" });
});

test("manual testing: the bold and list forms are read", () => {
  assert.deepEqual(manualTesting(specWith("**Manual testing: needed** (a new card)")), { needed: true, reason: "a new card" });
  assert.deepEqual(manualTesting(specWith("- **Manual testing:** needed (drag and drop)")), { needed: true, reason: "drag and drop" });
  assert.deepEqual(manualTesting(specWith("- Manual testing: not needed (copy only)")), { needed: false, reason: "copy only" });
});

test("manual testing: only the line under UI states counts", () => {
  const body = "## Acceptance criteria\n\n- Manual testing: needed (outside)\n\n" + specWith("No UI", "## Implementation decisions\n\nManual testing: needed (also outside)\n");
  assert.deepEqual(manualTesting(body), { needed: false, reason: "" });
  assert.deepEqual(manualTesting("## UI states\r\n\r\nManual testing: needed (crlf)\r\n"), { needed: true, reason: "crlf" });
});

test("manual testing: the CLI reads the spec body on stdin and prints the JSON", () => {
  const out = spawnSync("node", [script, "manual-testing"], { encoding: "utf8", input: specWith("Manual testing: needed (new screen)") });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { needed: true, reason: "new screen" });
});

// --- prepared copies (spec #318): which ready PRs get one, the plan per pass, and `try`

const RUN = "git fetch origin <branch> && git worktree add ../try-<branch> FETCH_HEAD && cd ../try-<branch> && npm install && npm run build && npm run dev";
const shippingWith = ({ atOnce = 1, run = RUN, setup = "`npm --version`" } = {}) =>
  `# Shipping\n\n## Try it\n\n- **Previews:** none\n- **Run a branch:** ${run === "none" ? "none" : "`" + run + "`"}\n- **Serve:** none\n\n## Build environment\n\n- **Builds:** \`cloud\`\n- **Mac builds at once:** ${atOnce}\n- **Setup:** ${setup}\n`;
const flagged = specWith("A new screen.\n\nManual testing: needed (new screen)");
const unflagged = specWith("Manual testing: not needed");
const prOf = (number, extra = {}) => ({ number, state: "open", draft: false, head: `spec/${number}-thing`, sha: `sha${number}`, headRepo: "acme/app", body: "", specBody: flagged, ...extra });
const homeEnv = () => ({ SHIP_HOME: mkdtempSync(join(tmpdir(), "shift-copies-")) });

test("copies: a ready PR whose spec is flagged and that has no preview gets a copy", () => {
  assert.deepEqual(copyEligibility("acme/app", prOf(7)), { eligible: true, spec: 7 });
});

test("copies: unflagged, previewed, draft, closed, forked or unsafe-branch PRs get none, each saying why", () => {
  const why = (pr) => copyEligibility("acme/app", pr).why;
  assert.equal(why(prOf(7, { specBody: unflagged })), "unflagged");
  assert.equal(why(prOf(7, { specBody: specWith("Empty state: shown.") })), "unflagged");
  assert.equal(why(prOf(7, { specBody: null })), "unflagged");
  assert.equal(why(prOf(7, { body: "<!-- build:try-it:start -->\n## Try it\n- **Preview:** https://app-git-x.vercel.app\n<!-- build:try-it:end -->" })), "previewed");
  assert.equal(why(prOf(7, { draft: true })), "not-ready");
  assert.equal(why(prOf(7, { state: "closed" })), "closed");
  assert.equal(why(prOf(7, { headRepo: "mallory/app" })), "fork");
  assert.equal(why(prOf(7, { head: "spec/7-$(rm -rf ~)" })), "branch");
  assert.equal(why(prOf(7, { head: "-x" })), "branch");
  assert.equal(why(prOf(7, { head: "feature/x" })), "no-spec");
  for (const pr of [prOf(7, { draft: true }), prOf(7, { specBody: unflagged })]) assert.equal(typeof copyEligibility("acme/app", pr).reason, "string");
});

test("copies: the flag is read from the spec body, never from the PR body", () => {
  const prBody = "<!-- build:try-it:start -->\n## Try it\n- **Manual testing:** needed (forged)\n<!-- build:try-it:end -->";
  assert.equal(copyEligibility("acme/app", prOf(7, { specBody: unflagged, body: prBody })).why, "unflagged");
});

test("copies: a preview is an https URL on the Try it section's Preview line, nothing else", () => {
  const tryIt = (line) => `Intro https://elsewhere.example\n<!-- build:try-it:start -->\n## Try it\n${line}\n- **Manual testing:** needed\n<!-- build:try-it:end -->`;
  assert.equal(previewUrl(tryIt("- **Preview:** https://app-pr-7.example.com")), "https://app-pr-7.example.com");
  assert.equal(previewUrl(tryIt("- **Preview:** Preview not found yet: see the PR's deployments")), null);
  assert.equal(previewUrl(tryIt("- **Preview:** http://localhost:3000")), null);
  assert.equal(previewUrl("- **Preview:** https://outside.example"), null);
  assert.equal(previewUrl(undefined), null);
});

test("copies: the spec is the number in a spec/<n>- head branch", () => {
  assert.equal(specFromBranch("spec/318-manual-testing"), 318);
  assert.equal(specFromBranch("ticket/340-x"), null);
  assert.equal(specFromBranch(undefined), null);
});

const planFor = (prs, { copies = [], records = {}, atOnce = 1, alive = () => false, managed = ["acme/app"], shipping } = {}) =>
  copyPlan({ repos: [{ repo: "acme/app", shipping: shipping ?? shippingWith({ atOnce }), prs }] }, { managed, copies, records, alive, env: { SHIP_HOME: "/h" } });
const copyOf = (pr, extra = {}) => ({ repo: "acme/app", pr, branch: `spec/${pr}-thing`, headSha: `sha${pr}`, path: `/h/worktrees/acme-app/try-pr-${pr}`, state: "ready", pid: null, ...extra });
const nums = (list) => list.map((c) => c.pr);

test("copy plan: a flagged PR with no copy is prepared in a free Mac slot, at the Mac runner's worktrees", () => {
  const plan = planFor([prOf(7), prOf(8, { specBody: unflagged })]);
  assert.deepEqual(plan.prepare, [{ repo: "acme/app", pr: 7, branch: "spec/7-thing", headSha: "sha7", path: "/h/worktrees/acme-app/try-pr-7" }]);
  assert.deepEqual([plan.refresh, plan.remove, plan.keep, plan.waiting], [[], [], [], []]);
  assert.equal(copyPath("acme/app", 7, { SHIP_HOME: "/h" }), "/h/worktrees/acme-app/try-pr-7");
});

test("copy plan: builds come first: no prepare while the Mac's slots hold builds, this pass's dispatch included", () => {
  const busy = { "acme/app": [{ id: "a", state: "held" }] };
  const plan = planFor([prOf(7)], { records: busy });
  assert.deepEqual(plan.prepare, []);
  assert.deepEqual(plan.waiting, [{ repo: "acme/app", pr: 7, why: "mac-full" }]);
  for (const state of ["queued", "running"]) assert.deepEqual(planFor([prOf(7)], { records: { "acme/app": [{ id: "a", state }] } }).prepare, []);
  assert.deepEqual(nums(planFor([prOf(7)], { records: { "acme/app": [{ id: "a", state: "ended" }] } }).prepare), [7]);
  assert.deepEqual(nums(planFor([prOf(7)], { records: busy, atOnce: 2 }).prepare), [7]);
});

test("copy plan: only as many prepares as free slots, a copy still being prepared holding one", () => {
  const plan = planFor([prOf(7), prOf(8), prOf(9)], { atOnce: 2 });
  assert.deepEqual(nums(plan.prepare), [7, 8]);
  assert.deepEqual(plan.waiting, [{ repo: "acme/app", pr: 9, why: "mac-full" }]);
  const preparing = planFor([prOf(7), prOf(8)], { atOnce: 2, copies: [copyOf(7, { state: "preparing", pid: 42 })], alive: (pid) => pid === 42 });
  assert.deepEqual(nums(preparing.prepare), [8]);
  assert.deepEqual(nums(preparing.keep), [7]);
});

test("copy plan: a copy whose branch moved is refreshed; one at the PR's head is kept", () => {
  const plan = planFor([prOf(7, { sha: "new7" }), prOf(8)], { atOnce: 2, copies: [copyOf(7), copyOf(8)] });
  assert.deepEqual(plan.refresh, [{ repo: "acme/app", pr: 7, branch: "spec/7-thing", headSha: "new7", path: "/h/worktrees/acme-app/try-pr-7" }]);
  assert.deepEqual(nums(plan.keep), [8]);
  assert.deepEqual(plan.prepare, []);
});

test("copy plan: a refresh waits for a free slot too, ahead of new copies", () => {
  const plan = planFor([prOf(6), prOf(7, { sha: "new7" })], { copies: [copyOf(7)] });
  assert.deepEqual(nums(plan.refresh), [7]);
  assert.deepEqual(plan.waiting, [{ repo: "acme/app", pr: 6, why: "mac-full" }]);
});

test("copy plan: a failed copy isn't retried at the same head, but is when the branch moves; a dead preparer's copy is prepared again", () => {
  assert.deepEqual(nums(planFor([prOf(7)], { copies: [copyOf(7, { state: "failed" })] }).keep), [7]);
  assert.deepEqual(nums(planFor([prOf(7, { sha: "new7" })], { copies: [copyOf(7, { state: "failed" })] }).refresh), [7]);
  assert.deepEqual(nums(planFor([prOf(7)], { copies: [copyOf(7, { state: "preparing", pid: 42 })] }).refresh), [7]);
});

test("copy plan: a copy is removed when its PR merges or closes, or no longer qualifies", () => {
  const copies = [copyOf(5), copyOf(6), copyOf(7), copyOf(8)];
  const plan = planFor([prOf(6, { specBody: unflagged }), prOf(7, { draft: true }), prOf(8, { state: "closed" })], { copies, atOnce: 4 });
  assert.deepEqual(plan.remove.map((c) => [c.pr, c.why]), [[5, "closed"], [6, "unflagged"], [7, "not-ready"], [8, "closed"]]);
  assert.equal(plan.remove[0].path, "/h/worktrees/acme-app/try-pr-5");
});

test("copy plan: a copy still being prepared is never removed under its preparer; it goes once that ends", () => {
  const plan = planFor([], { copies: [copyOf(7, { state: "preparing", pid: 42 })], alive: () => true });
  assert.deepEqual(nums(plan.keep), [7]);
  assert.deepEqual(plan.remove, []);
});

test("copy plan: a repo left out of this pass (unreachable) keeps its copies; an unmanaged repo's go", () => {
  const other = { ...copyOf(3), repo: "acme/other", path: "/h/worktrees/acme-other/try-pr-3" };
  const gone = { ...copyOf(4), repo: "acme/gone", path: "/h/worktrees/acme-gone/try-pr-4" };
  const plan = planFor([], { copies: [other, gone], managed: ["acme/app", "acme/other"] });
  assert.deepEqual(plan.keep.map((c) => c.repo), ["acme/other"]);
  assert.deepEqual(plan.remove.map((c) => [c.repo, c.why]), [["acme/gone", "unmanaged"]]);
});

test("copy plan: a paused repo prepares nothing new but still removes and keeps", () => {
  const shipping = shippingWith() + "\n## Shift\n\n- **Shift:** paused\n";
  const plan = planFor([prOf(7), prOf(8, { state: "closed" })], { shipping, copies: [copyOf(8)] });
  assert.deepEqual(plan.prepare, []);
  assert.deepEqual(nums(plan.remove), [8]);
});

test("run a branch: the command's steps after the worktree it makes, run in the copy: build steps, then the start", () => {
  assert.equal(runBranch(shippingWith()), RUN);
  assert.equal(runBranch(shippingWith({ run: "none" })), null);
  assert.equal(runBranch("# no section"), null);
  assert.deepEqual(runBranchSteps(RUN, "spec/7-x"), { build: ["npm install", "npm run build"], start: "npm run dev" });
  const own = "git fetch origin <branch> && git worktree add ../try-<branch> FETCH_HEAD && claude --plugin-dir ../try-<branch>";
  assert.deepEqual(runBranchSteps(own, "spec/7-x"), { build: [], start: "claude --plugin-dir ." });
  assert.deepEqual(runBranchSteps("make run BRANCH=<branch>", "spec/7-x"), { build: [], start: "make run BRANCH=spec/7-x" });
  assert.equal(runBranchSteps(null, "spec/7-x"), null);
  assert.throws(() => runBranchSteps(RUN, "x;rm -rf ~"), /branch/);
});

test("copy env: the preparer's environment drops GitHub and Claude credentials", () => {
  const env = copyEnv({ PATH: "/bin", HOME: "/h", GH_TOKEN: "t", GITHUB_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k", SSH_AUTH_SOCK: "/s", SECRET: "x", LC_ALL: "C" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h", LC_ALL: "C" });
});

test("try: the target is <owner/repo>#<pr>", () => {
  assert.deepEqual(parseTryTarget("acme/app#7"), { repo: "acme/app", pr: 7 });
  for (const bad of ["acme/app", "acme#7", "acme/app#x", "acme/app#7;ls", undefined]) assert.throws(() => parseTryTarget(bad), /owner\/repo>#<pr>/);
});

const answer = (pr, copy, extra = {}) => tryAnswer({ repo: "acme/app", pr: 7, gathered: pr, copy, shipping: shippingWith(), managed: true, alive: () => false, ...extra });

test("try: a ready copy gives its folder and the Run a branch command to start there", () => {
  const a = answer(prOf(7), copyOf(7));
  assert.equal(a.ready, true);
  assert.equal(a.path, "/h/worktrees/acme-app/try-pr-7");
  assert.equal(a.command, "npm run dev");
  assert.equal(a.stale, false);
  assert.equal(answer(prOf(7, { sha: "new7" }), copyOf(7)).stale, true);
  const none = answer(prOf(7), copyOf(7), { shipping: shippingWith({ run: "none" }) });
  assert.equal(none.ready, true);
  assert.equal(none.command, null);
});

test("try: with no copy it says so and why: unflagged, previewed, not ready, closed, not prepared yet, preparing, failed, unmanaged", () => {
  const why = (pr, copy, extra) => answer(pr, copy, extra);
  const cases = [
    [why(prOf(7, { specBody: unflagged }), null), "unflagged", /Manual testing/],
    [why(prOf(7, { body: "<!-- build:try-it:start -->\n- **Preview:** https://p.example\n<!-- build:try-it:end -->" }), null), "previewed", /https:\/\/p\.example/],
    [why(prOf(7, { draft: true }), null), "not-ready", /draft/],
    [why(prOf(7, { state: "closed" }), null), "closed", /closed/],
    [why(null, null), "closed", /open PR/],
    [why(prOf(7), null), "not-prepared", /free Mac slot/],
    [why(prOf(7), copyOf(7, { state: "preparing", pid: 42 }), { alive: () => true }), "preparing", /being prepared/],
    [why(prOf(7), copyOf(7, { state: "failed", error: "npm install exited 1", log: "/h/x.log" })), "failed", /npm install exited 1/],
    [why(prOf(7), null, { managed: false }), "unmanaged", /shift add/],
  ];
  for (const [a, w, msg] of cases) {
    assert.equal(a.ready, false, w);
    assert.equal(a.why, w);
    assert.match(a.message, msg);
  }
});

test("copies: records live in the shift's directory, one file per copy, private", () => {
  const env = homeEnv();
  assert.deepEqual(readCopies(env), []);
  writeCopy(copyOf(7, { path: "/x" }), env);
  writeCopy({ ...copyOf(7, { path: "/x" }), state: "failed" }, env);
  const all = readCopies(env);
  assert.equal(all.length, 1);
  assert.equal(all[0].state, "failed");
  const dir = join(env.SHIP_HOME, "shift", "copies");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, readdirSync(dir)[0])).mode & 0o777, 0o600);
});

test("cli: copies --plan-only prints the plan from the pass's JSON and changes nothing", () => {
  const env = homeEnv();
  mkdirSync(join(env.SHIP_HOME, "shift"), { recursive: true });
  writeFileSync(join(env.SHIP_HOME, "shift", "config.json"), JSON.stringify({ repos: ["acme/app"] }));
  const input = JSON.stringify({ repos: [{ repo: "acme/app", shipping: shippingWith(), prs: [prOf(7)] }] });
  const out = spawnSync("node", [script, "copies", "--plan-only"], { encoding: "utf8", input, env: { ...process.env, ...env } });
  assert.equal(out.status, 0, out.stderr);
  const plan = JSON.parse(out.stdout);
  assert.deepEqual(nums(plan.prepare), [7]);
  assert.equal(plan.prepare[0].path, join(env.SHIP_HOME, "worktrees", "acme-app", "try-pr-7"));
  assert.equal(existsSync(join(env.SHIP_HOME, "shift", "copies")), false);
});

test("cli: try prints why there is no copy, from the PR gathered on stdin", () => {
  const env = homeEnv();
  mkdirSync(join(env.SHIP_HOME, "shift"), { recursive: true });
  writeFileSync(join(env.SHIP_HOME, "shift", "config.json"), JSON.stringify({ repos: ["acme/app"] }));
  const input = JSON.stringify({ shipping: shippingWith(), pr: prOf(7, { specBody: unflagged }) });
  const out = spawnSync("node", [script, "try", "acme/app#7"], { encoding: "utf8", input, env: { ...process.env, ...env } });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).why, "unflagged");
  const bad = spawnSync("node", [script, "try", "acme/app#7;ls"], { encoding: "utf8", input, env: { ...process.env, ...env } });
  assert.equal(bad.status, 1);
});

test("cli: prepare-copy puts the PR's branch in the copy and runs Setup and the build steps there without the token; copies removes it once the PR closes", () => {
  const env = homeEnv();
  const g = (args, cwd) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const src = mkdtempSync(join(tmpdir(), "shift-src-"));
  g(["init", "--quiet", "-b", "main", src]);
  for (const kv of [["user.email", "t@example.com"], ["user.name", "t"]]) g(["config", ...kv], src);
  mkdirSync(join(src, "docs", "agents"), { recursive: true });
  const run = "git fetch origin <branch> && git worktree add ../try-<branch> FETCH_HEAD && cd ../try-<branch> && echo built > built.txt && npm run dev";
  writeFileSync(join(src, "docs", "agents", "shipping.md"), shippingWith({ run, setup: "`echo \"token=${GH_TOKEN:-none}\" > setup.txt`" }));
  g(["add", "."], src);
  g(["commit", "--quiet", "-m", "main"], src);
  g(["switch", "--quiet", "-c", "spec/7-thing"], src);
  writeFileSync(join(src, "feature.txt"), "x");
  g(["add", "."], src);
  g(["commit", "--quiet", "-m", "feature"], src);
  const sha = g(["rev-parse", "HEAD"], src);
  g(["switch", "--quiet", "main"], src);

  const path = copyPath("acme/app", 7, env);
  writeCopy({ repo: "acme/app", pr: 7, branch: "spec/7-thing", headSha: sha, path, state: "preparing", pid: null, log: join(env.SHIP_HOME, "shift", "copies", "acme-app-7.log") }, env);
  const full = { ...process.env, ...env, SHIP_COPY_REMOTE: src, GH_TOKEN: "secret" };
  const out = spawnSync("node", [script, "prepare-copy", "--repo", "acme/app", "--pr", "7"], { encoding: "utf8", env: full });
  assert.equal(out.status, 0, out.stderr);
  const [copy] = readCopies(env);
  assert.equal(copy.state, "ready", copy.error);
  assert.equal(copy.headSha, sha);
  assert.equal(readFileSync(join(path, "feature.txt"), "utf8"), "x");
  assert.equal(readFileSync(join(path, "setup.txt"), "utf8"), "token=none\n");
  assert.equal(readFileSync(join(path, "built.txt"), "utf8"), "built\n");

  writeFileSync(join(env.SHIP_HOME, "shift", "config.json"), JSON.stringify({ repos: ["acme/app"] }));
  const input = JSON.stringify({ repos: [{ repo: "acme/app", shipping: shippingWith(), prs: [prOf(7, { state: "closed" })] }] });
  const removed = spawnSync("node", [script, "copies"], { encoding: "utf8", input, env: full });
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(JSON.parse(removed.stdout).remove.map((c) => [c.pr, c.why]), [[7, "closed"]]);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readCopies(env), []);
});

// --- keeping ready PRs green (spec #317): the PR-green choice, the shift's marked comments, the job

const SHA = (c) => c.repeat(40);
const readyOf = (number, extra = {}) => ({
  number, state: "open", draft: false, head: `spec/${number}-thing`, sha: SHA("a"), headRepo: "acme/app",
  labels: ["pr-reviewed"], mergeableState: "clean", behindBy: 0, shift: [], ...extra,
});
const choiceOf = (pr, opts = {}) => greenChoice("acme/app", pr, { defaultSha: SHA("d"), ...opts });
const shiftNote = (fields, extra = {}) => ({ marker: greenMarker(fields), created_at: "2026-12-08T10:00:00Z", author_association: "OWNER", ...extra });

test("green: a ready build PR behind the default branch, or conflicting with it, gets the default branch merged in", () => {
  assert.deepEqual(choiceOf(readyOf(7, { behindBy: 3 })), { action: "merge", why: "behind", reason: "3 commits behind the default branch" });
  assert.equal(choiceOf(readyOf(7, { mergeableState: "dirty" })).why, "conflicting");
  assert.equal(choiceOf(readyOf(7, { mergeableState: "dirty", behindBy: 2 })).why, "conflicting");
  assert.equal(choiceOf(readyOf(7, { mergeableState: "behind", behindBy: null })).action, "merge");
  assert.equal(choiceOf(readyOf(7, { head: "fix/7-crash", behindBy: 1 })).action, "merge");
});

test("green: up to date, or not known to be behind, is left alone, saying why", () => {
  assert.deepEqual(choiceOf(readyOf(7)), { action: "none", why: "up-to-date", reason: "it contains the default branch, doesn't conflict, and no check failed" });
  assert.equal(choiceOf(readyOf(7, { behindBy: null, mergeableState: "unknown" })).why, "unknown");
  assert.equal(choiceOf(readyOf(7, { behindBy: "3" })).why, "unknown");
});

test("green: never anything but none for a PR carrying ship or changes-requested, however far behind", () => {
  for (const label of ["ship", "changes-requested"]) {
    for (const extra of [{ behindBy: 5 }, { mergeableState: "dirty" }, { mergeableState: "behind" }]) {
      const c = choiceOf(readyOf(7, { labels: ["pr-reviewed", label], ...extra }));
      assert.equal(c.action, "none", label);
      assert.equal(c.why, label === "ship" ? "approved" : "changes-requested");
    }
  }
  assert.equal(choiceOf(readyOf(7, { labels: [{ name: "ship" }], behindBy: 1 })).action, "none");
});

test("green: drafts, closed PRs, forks, unsafe branches and PRs ship didn't build are left alone", () => {
  const whys = [
    [{ draft: true }, "draft"], [{ state: "closed" }, "closed"], [{ headRepo: "eve/app" }, "fork"],
    [{ head: "spec/7-$(x)" }, "branch"], [{ head: "-x" }, "branch"], [{ head: "feature/x" }, "not-build"],
    [{ sha: "abc; ls" }, "branch"],
  ];
  for (const [extra, why] of whys) assert.deepEqual([choiceOf(readyOf(7, { behindBy: 4, ...extra })).action, choiceOf(readyOf(7, { behindBy: 4, ...extra })).why], ["none", why], why);
  assert.equal(greenChoice("acme/app", null).why, "closed");
});

test("green: a stacked PR (based on another PR's branch) is left alone: land brings it up to date after its parent", () => {
  assert.deepEqual(choiceOf(readyOf(7, { base: "spec/6-parent", behindBy: 3 }), { defaultBranch: "main" }).why, "stacked");
  assert.equal(choiceOf(readyOf(7, { base: "main", behindBy: 3 }), { defaultBranch: "main" }).action, "merge");
});

test("green: a stop at this head and this default tip isn't tried again; once either moves, it is", () => {
  const stop = shiftNote({ green: "merge", status: "stopped", reason: "contradiction", head: SHA("a"), default: SHA("d") });
  assert.equal(choiceOf(readyOf(7, { behindBy: 2, shift: [stop] })).why, "stopped");
  assert.equal(choiceOf(readyOf(7, { behindBy: 2, sha: SHA("b"), shift: [stop] })).action, "merge");
  assert.equal(choiceOf(readyOf(7, { behindBy: 2, shift: [stop] }), { defaultSha: SHA("e") }).action, "merge");
  // Only the shift's own comments, from someone with write access, count.
  assert.equal(choiceOf(readyOf(7, { behindBy: 2, shift: [{ ...stop, author_association: "NONE" }] })).action, "merge");
});

test("green: the marker is the shift's JSON, its values checked, so a comment can't be forged through it", () => {
  assert.equal(greenMarker({ green: "merge", status: "stopped", reason: "conflict", head: SHA("a"), default: SHA("d") }),
    `<!-- ship:shift {"green":"merge","status":"stopped","reason":"conflict","head":"${SHA("a")}","default":"${SHA("d")}"} -->`);
  assert.throws(() => greenMarker({ green: "merge", status: "done", head: SHA("a") }), /status/);
  assert.throws(() => greenMarker({ green: "merge", status: "stopped", reason: "because", head: SHA("a") }), /reason/);
  assert.throws(() => greenMarker({ green: "merge", status: "pushed", head: "abc --> x" }), /head/);
  assert.throws(() => greenMarker({ green: "rebase", status: "pushed", head: SHA("a"), pushed: SHA("b") }), /green/);
  const review = greenMarker({ green: "merge", status: "pushed", head: SHA("a"), pushed: SHA("b"), default: SHA("d"), review: "Ready --> <b>ok</b>\nnext" });
  assert.equal((review.match(/-->/g) ?? []).length, 1);
  assert.equal(review.includes("\n"), false);
  assert.deepEqual(parseGreen(review).review, "Ready --&gt; &lt;b&gt;ok&lt;/b&gt; next");
});

test("green: the push comment carries the marker and says what was merged, what was pushed and the confirming review", () => {
  const text = greenComment({ green: "merge", status: "pushed", why: "behind", head: SHA("a"), pushed: SHA("b"), default: SHA("d"), defaultBranch: "main", review: "No blockers" });
  const [first, ...rest] = text.split("\n");
  assert.deepEqual(parseGreen(first), { green: "merge", status: "pushed", why: "behind", head: SHA("a"), pushed: SHA("b"), default: SHA("d"), review: "No blockers" });
  assert.match(rest.join("\n"), /shift: merged `main` into this PR, which was behind it, and pushed bbbbbbb\. Confirming review on bbbbbbb: No blockers\./);
  assert.throws(() => greenComment({ green: "merge", status: "pushed", head: SHA("a"), pushed: SHA("b"), defaultBranch: "main; rm" }), /branch/);
  assert.throws(() => greenComment({ green: "merge", status: "stopped", reason: "conflict", head: SHA("a"), defaultBranch: "main" }), /pushed/);
});

test("green: the section below the review lists each shift push, oldest first, from the shift's own comments", () => {
  const push = (c, at, review = "No blockers") => shiftNote({ green: "merge", status: "pushed", why: "behind", head: SHA("a"), pushed: SHA(c), default: SHA("d"), review }, { created_at: at });
  const comments = [
    push("c", "2026-12-08T12:00:00Z"),
    push("b", "2026-12-08T10:00:00Z", "1 major"),
    shiftNote({ green: "merge", status: "stopped", reason: "conflict", head: SHA("a"), default: SHA("d") }),
    { ...push("f", "2026-12-08T13:00:00Z"), author_association: "NONE" },
    { marker: "<!-- ship:shift not json -->", created_at: "2026-12-08T14:00:00Z", author_association: "OWNER" },
  ];
  assert.equal(greenSection(comments), [
    "<!-- ship:shift:start -->",
    "**Kept up to date by the shift.** The review above is the confirming review of its latest push.",
    "- 2026-12-08 10:00 UTC: merged the default branch in (behind), pushed bbbbbbb; confirming review: 1 major.",
    "- 2026-12-08 12:00 UTC: merged the default branch in (behind), pushed ccccccc; confirming review: No blockers.",
    "<!-- ship:shift:end -->",
    "",
  ].join("\n"));
  assert.equal(greenSection([]), null);
});

const jobOf = (pr, extra = {}) => ({ repo: "acme/app", pr, head: SHA("a"), pid: 4242, path: `/h/worktrees/acme-app/green-pr-${pr}`, ...extra });
const greenInput = (prs, extra = {}) => ({ repos: [{ repo: "acme/app", defaultSha: SHA("d"), green: prs, ...extra }] });

test("green plan: one job per repo at a time, lowest PR first; the rest wait for the next pass", () => {
  const plan = greenPlan(greenInput([readyOf(9, { behindBy: 1 }), readyOf(7, { behindBy: 1 }), readyOf(8)]), { jobs: [], alive: () => false, env: { SHIP_HOME: "/h" } });
  assert.deepEqual(plan.start, [{ repo: "acme/app", pr: 7, branch: "spec/7-thing", head: SHA("a"), why: "behind", path: "/h/worktrees/acme-app/green-pr-7" }]);
  assert.deepEqual(plan.waiting.map((w) => [w.pr, w.why]), [[9, "busy"]]);
  assert.deepEqual(plan.none.map((w) => [w.pr, w.why]), [[8, "up-to-date"]]);
});

test("green plan: a live job holds its repo; a dead one's PR is chosen again from what was gathered", () => {
  const input = greenInput([readyOf(7, { behindBy: 1 })]);
  const live = greenPlan(input, { jobs: [jobOf(7)], alive: () => true });
  assert.deepEqual([live.start, live.running.map((j) => j.pr), live.waiting.map((w) => w.pr)], [[], [7], [7]]);
  const dead = greenPlan(input, { jobs: [jobOf(7)], alive: () => false, env: { SHIP_HOME: "/h" } });
  assert.deepEqual(dead.start.map((s) => s.pr), [7]);
});

test("green plan: nothing starts before a usage limit's reset, or in a paused repo", () => {
  const input = greenInput([readyOf(7, { behindBy: 1 })]);
  assert.deepEqual(greenPlan(input, { jobs: [], alive: () => false, limitReset: "2026-12-08T15:00:00Z" }).waiting.map((w) => w.why), ["usage-limit"]);
  const paused = greenPlan(greenInput([readyOf(7, { behindBy: 1 })], { shipping: "## Shift\n\n- **Shift:** paused\n" }), { jobs: [], alive: () => false });
  assert.deepEqual([paused.start, paused.waiting.map((w) => w.why)], [[], ["paused"]]);
});

test("green job: runs /ship:shift green for one PR headless, never --bare, with the tools a merge and a review need and no web", () => {
  const argv = greenArgv("acme/app", 7);
  assert.deepEqual(argv.slice(0, 2), ["-p", "/ship:shift green acme/app#7"]);
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "dontAsk");
  const tools = argv[argv.indexOf("--allowedTools") + 1].split(",");
  assert.deepEqual(tools, GREEN_TOOLS);
  for (const t of ["Bash", "Read", "Write", "Edit", "Agent"]) assert.ok(tools.includes(t), t);
  for (const t of ["WebFetch", "WebSearch", "Skill"]) assert.equal(tools.includes(t), false, t);
  assert.equal(argv.some((a) => /^--bare/.test(a)), false);
  assert.throws(() => greenArgv("acme/app", "7;ls"), /pr/);
});

test("pass: the tools allow the green steps through shift.mjs, and still no git or claude", () => {
  for (const cmd of ["node /p/skills/shift/scripts/shift.mjs green-plan", "node /p/skills/shift/scripts/shift.mjs green-start --repo acme/app --pr 7"]) assert.ok(passAllows(cmd), cmd);
  for (const cmd of ["git push origin HEAD:refs/heads/spec/7-x", "claude -p /ship:shift green acme/app#7"]) assert.equal(passAllows(cmd), false, cmd);
});

test("cli: green-choice prints the choice for one PR read on stdin", () => {
  const input = JSON.stringify({ repo: "acme/app", defaultSha: SHA("d"), pr: readyOf(7, { behindBy: 2, labels: ["ship"] }) });
  const out = spawnSync("node", [script, "green-choice"], { encoding: "utf8", input });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).why, "approved");
});

test("cli: green-start makes the PR's worktree, starts the job there and records it; green-plan then sees it running", () => {
  const env = homeEnv();
  const g = (args, cwd) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const src = mkdtempSync(join(tmpdir(), "shift-green-src-"));
  g(["init", "--quiet", "-b", "main", src]);
  for (const kv of [["user.email", "t@example.com"], ["user.name", "t"]]) g(["config", ...kv], src);
  writeFileSync(join(src, "a.txt"), "a");
  g(["add", "."], src);
  g(["commit", "--quiet", "-m", "main"], src);
  g(["switch", "--quiet", "-c", "spec/7-thing"], src);
  writeFileSync(join(src, "b.txt"), "b");
  g(["add", "."], src);
  g(["commit", "--quiet", "-m", "feature"], src);
  const sha = g(["rev-parse", "HEAD"], src);
  g(["switch", "--quiet", "main"], src);
  const bin = mkdtempSync(join(tmpdir(), "shift-green-bin-"));
  const fake = join(bin, "claude");
  writeFileSync(fake, `#!/bin/sh\npwd > "${bin}/cwd"\nprintf '%s\\n' "$@" > "${bin}/args"\n`, { mode: 0o755 });
  const full = { ...process.env, ...env, SHIP_COPY_REMOTE: src, SHIP_CLAUDE: fake };
  const out = spawnSync("node", [script, "green-start", "--repo", "acme/app", "--pr", "7", "--branch", "spec/7-thing", "--head", sha], { encoding: "utf8", env: full });
  assert.equal(out.status, 0, out.stderr);
  const started = JSON.parse(out.stdout);
  assert.equal(started.started, true);
  assert.equal(started.path, join(env.SHIP_HOME, "worktrees", "acme-app", "green-pr-7"));
  assert.equal(readFileSync(join(started.path, "b.txt"), "utf8"), "b");
  const [job] = readGreenJobs(env);
  assert.deepEqual([job.repo, job.pr, job.head], ["acme/app", 7, sha]);
  assert.equal(statSync(join(env.SHIP_HOME, "shift", "green")).mode & 0o777, 0o700);
  // the detached job ran in the worktree with the job's arguments
  for (let i = 0; i < 50 && !existsSync(join(bin, "args")); i++) spawnSync("sleep", ["0.1"]);
  assert.equal(readFileSync(join(bin, "args"), "utf8").split("\n")[1], "/ship:shift green acme/app#7");
  const moved = spawnSync("node", [script, "green-start", "--repo", "acme/app", "--pr", "7", "--branch", "spec/7-thing", "--head", SHA("e")], { encoding: "utf8", env: full });
  assert.equal(moved.status, 0, moved.stderr);
  assert.deepEqual(JSON.parse(moved.stdout).started, false);
  const bad = spawnSync("node", [script, "green-start", "--repo", "acme/app", "--pr", "7", "--branch", "spec/7-$(x)", "--head", sha], { encoding: "utf8", env: full });
  assert.equal(bad.status, 1);
});

// --- red and flaky checks, and the daily fix-round cap (#336)

const RED_NOW = "2026-12-08T15:00:00Z";
const ckRun = (name, extra = {}) => ({ id: 100 + name.length, name, status: "completed", conclusion: "success", completed_at: "2026-12-08T11:00:00Z", app: "github-actions", run: "555", ...extra });
const redOf = (number, checks, extra = {}) => readyOf(number, { checks, ...extra });
const reran = (checks, at = "2026-12-08T10:00:00Z", head = SHA("a")) => shiftNote({ green: "rerun", status: "requested", head, checks }, { created_at: at });
const fixed = (at, status = "pushed") => shiftNote(status === "pushed"
  ? { green: "fix", status, why: "red", head: SHA("a"), pushed: SHA("b"), checks: ["check"] }
  : { green: "fix", status, reason: "unfixable", head: SHA("9"), checks: ["check"] }, { created_at: at });
const redChoice = (pr, opts = {}) => choiceOf(pr, { now: RED_NOW, ...opts });

test("green red: a failed check the shift hasn't re-run at this head is re-run once, by its workflow run", () => {
  const c = redChoice(redOf(7, [ckRun("check", { conclusion: "failure" }), ckRun("lint"), ckRun("e2e", { conclusion: "timed_out", run: "556" })]));
  assert.equal(c.action, "rerun");
  assert.equal(c.why, "failed");
  assert.deepEqual(c.checks, [{ name: "check", id: 105, run: 555 }, { name: "e2e", id: 103, run: 556 }]);
  assert.deepEqual(c.runs, [555, 556]);
  // A re-run at another head, or of another check, doesn't count.
  assert.equal(redChoice(redOf(7, [ckRun("check", { conclusion: "failure" })], { shift: [reran(["check"], "2026-12-08T10:00:00Z", SHA("9"))] })).action, "rerun");
  assert.equal(redChoice(redOf(7, [ckRun("check", { conclusion: "failure" })], { shift: [reran(["lint"])] })).action, "rerun");
  // Only the shift's own comments count.
  assert.equal(redChoice(redOf(7, [ckRun("check", { conclusion: "failure" })], { shift: [{ ...reran(["check"]), author_association: "NONE" }] })).action, "rerun");
});

test("green red: still red after the shift's re-run at this head gets a fix round", () => {
  const c = redChoice(redOf(7, [ckRun("check", { conclusion: "failure" })], { shift: [reran(["check"])] }));
  assert.equal(c.action, "fix");
  assert.equal(c.why, "red");
  assert.deepEqual(c.checks, [{ name: "check", id: 105, run: 555 }]);
});

test("green red: checks still running, or a re-run that hasn't reported yet, wait for the next pass", () => {
  assert.equal(redChoice(redOf(7, [ckRun("check", { conclusion: "failure" }), ckRun("lint", { status: "in_progress", conclusion: null })])).why, "checks-running");
  const stale = ckRun("check", { conclusion: "failure", completed_at: "2026-12-08T09:00:00Z" });
  assert.equal(redChoice(redOf(7, [stale], { shift: [reran(["check"])] })).why, "rerun-pending");
});

test("green red: the ship status and the Ship workflow's gate and dependabot jobs are never re-run or fixed", () => {
  const c = redChoice(redOf(7, [ckRun("ship", { conclusion: "failure" }), ckRun("gate", { conclusion: "failure" }), ckRun("dependabot", { conclusion: "failure" }), ckRun("check")]));
  assert.deepEqual([c.action, c.why], ["none", "up-to-date"]);
});

test("green red: a red check that isn't a GitHub Actions job, or isn't a plain failure after its re-run, is the owner's", () => {
  assert.equal(redChoice(redOf(7, [ckRun("codecov", { conclusion: "failure", app: "codecov", run: null })])).why, "not-actions");
  assert.equal(redChoice(redOf(7, [ckRun("check", { conclusion: "cancelled" })], { shift: [reran(["check"])] })).why, "not-code");
});

test("green red: at most 2 fix rounds per PR per UTC day, counted from the shift's own comments", () => {
  const red = (shift, now = RED_NOW) => redChoice(redOf(7, [ckRun("check", { conclusion: "failure" })], { shift: [reran(["check"]), ...shift] }), { now });
  assert.equal(red([fixed("2026-12-08T01:00:00Z")]).action, "fix");
  const two = [fixed("2026-12-08T01:00:00Z"), fixed("2026-12-08T09:00:00Z", "stopped")];
  assert.deepEqual([red(two).action, red(two).why], ["none", "fix-cap"]);
  // Across the UTC day boundary: yesterday's rounds don't count today.
  const late = [fixed("2026-12-07T23:10:00Z"), fixed("2026-12-07T23:50:00Z")];
  assert.equal(red(late, "2026-12-07T23:59:00Z").why, "fix-cap");
  assert.equal(red(late, "2026-12-08T00:01:00Z").action, "fix");
  assert.equal(red([fixed("2026-12-07T23:50:00Z"), fixed("2026-12-08T00:10:00Z")], "2026-12-08T00:20:00Z").action, "fix");
  // A comment from someone without write access can't use up the cap.
  assert.equal(red(two.map((n) => ({ ...n, author_association: "CONTRIBUTOR" }))).action, "fix");
});

test("green red: a fix round that stopped at this head isn't tried again until the branch moves", () => {
  const stop = shiftNote({ green: "fix", status: "stopped", reason: "outside-pr", head: SHA("a"), checks: ["check"] }, { created_at: "2026-12-08T12:00:00Z" });
  const pr = (sha) => redOf(7, [ckRun("check", { conclusion: "failure" })], { sha, shift: [reran(["check"], "2026-12-08T10:00:00Z", sha), stop] });
  assert.equal(redChoice(pr(SHA("a"))).why, "fix-stopped");
  assert.equal(redChoice(pr(SHA("c"))).action, "fix");
});

test("green red: merging the default branch in comes before a re-run or a fix; labels, drafts and stops still win", () => {
  const failing = [ckRun("check", { conclusion: "failure" })];
  assert.equal(redChoice(redOf(7, failing, { behindBy: 2 })).action, "merge");
  assert.equal(redChoice(redOf(7, failing, { mergeableState: "dirty", shift: [reran(["check"])] })).action, "merge");
  for (const label of ["ship", "changes-requested"]) assert.equal(redChoice(redOf(7, failing, { labels: [label], shift: [reran(["check"])] })).action, "none", label);
  assert.equal(redChoice(redOf(7, failing, { draft: true })).why, "draft");
  assert.equal(redChoice(redOf(7, failing, { behindBy: null, mergeableState: "unknown" })).why, "unknown");
});

test("green red: the rerun and fix markers carry the checks, checked like every other field", () => {
  const m = greenMarker({ green: "rerun", status: "requested", head: SHA("a"), checks: ["check", "e2e <a> --> x\n"] });
  assert.equal((m.match(/-->/g) ?? []).length, 1);
  assert.deepEqual(parseGreen(m).checks, ["check", "e2e &lt;a&gt; --&gt; x"]);
  assert.throws(() => greenMarker({ green: "rerun", status: "pushed", head: SHA("a"), pushed: SHA("b"), checks: ["c"] }), /status/);
  assert.throws(() => greenMarker({ green: "merge", status: "requested", head: SHA("a") }), /status/);
  assert.throws(() => greenMarker({ green: "rerun", status: "requested", head: SHA("a") }), /checks/);
  assert.throws(() => greenMarker({ green: "fix", status: "stopped", reason: "contradiction", head: SHA("a"), checks: ["c"] }), /reason/);
  assert.throws(() => greenMarker({ green: "merge", status: "stopped", reason: "unfixable", head: SHA("a") }), /reason/);
  assert.throws(() => greenMarker({ green: "fix", status: "pushed", head: SHA("a"), pushed: SHA("b"), checks: "check" }), /checks/);
  for (const reason of ["default-red", "outside-pr", "unfixable", "push-rejected"]) {
    assert.equal(parseGreen(greenMarker({ green: "fix", status: "stopped", reason, head: SHA("a"), checks: ["c"] })).reason, reason);
  }
});

test("green red: fixRoundsToday counts the shift's fix rounds, pushed or stopped, on the UTC day of now", () => {
  const notes = [fixed("2026-12-07T23:59:59Z"), fixed("2026-12-08T00:00:00Z"), fixed("2026-12-08T13:00:00Z", "stopped"), reran(["check"], "2026-12-08T14:00:00Z")];
  assert.equal(fixRoundsToday(notes, "2026-12-08T15:00:00Z"), 2);
  assert.equal(fixRoundsToday(notes, "2026-12-07T23:59:59Z"), 1);
  assert.equal(fixRoundsToday(notes, "2026-12-09T00:00:00Z"), 0);
});

test("green red: the rerun and fix comments say what the shift did, and only a fix push gets a line below the review", () => {
  const rr = greenComment({ green: "rerun", status: "requested", head: SHA("a"), checks: ["check", "e2e"] });
  assert.deepEqual(parseGreen(rr.split("\n")[0]), { green: "rerun", status: "requested", head: SHA("a"), checks: ["check", "e2e"] });
  assert.match(rr, /shift: re-ran the failed checks `check`, `e2e` on aaaaaaa once\. If they fail again, a fix round follows \(at most 2 per PR per day\)\./);
  const fx = greenComment({ green: "fix", status: "pushed", why: "red", head: SHA("a"), pushed: SHA("b"), checks: ["check"], review: "No blockers", summary: "the parser\nkeeps `a` <b>" });
  assert.match(fx, /shift: the check `check` failed on aaaaaaa and again after a re-run\. Fixed in bbbbbbb: the parser keeps 'a' &lt;b&gt;\. Confirming review on bbbbbbb: No blockers\./);
  assert.equal(parseGreen(fx.split("\n")[0]).summary, undefined);
  assert.throws(() => greenComment({ green: "fix", status: "pushed", head: SHA("a"), pushed: SHA("b"), checks: ["check"] }), /summary/);
  const section = greenSection([
    shiftNote({ green: "merge", status: "pushed", why: "behind", head: SHA("a"), pushed: SHA("b"), default: SHA("d"), review: "No blockers" }, { created_at: "2026-12-08T10:00:00Z" }),
    reran(["check"], "2026-12-08T11:00:00Z", SHA("b")),
    shiftNote({ green: "fix", status: "pushed", why: "red", head: SHA("b"), pushed: SHA("c"), checks: ["check"], review: "1 minor" }, { created_at: "2026-12-08T12:00:00Z" }),
  ]);
  assert.deepEqual(section.split("\n").slice(2, 4), [
    "- 2026-12-08 10:00 UTC: merged the default branch in (behind), pushed bbbbbbb; confirming review: No blockers.",
    "- 2026-12-08 12:00 UTC: fixed the failing check `check` (red), pushed ccccccc; confirming review: 1 minor.",
  ]);
});

test("green plan red: a re-run is the pass's own call and holds no job slot; a fix round is a job like a merge", () => {
  const failing = [ckRun("check", { conclusion: "failure" })];
  const input = { now: RED_NOW, repos: [{ repo: "acme/app", defaultSha: SHA("d"), green: [redOf(7, failing), redOf(8, failing, { shift: [reran(["check"])] }), readyOf(9, { behindBy: 1 })] }] };
  const plan = greenPlan(input, { jobs: [], alive: () => false, env: { SHIP_HOME: "/h" } });
  assert.deepEqual(plan.rerun, [{ repo: "acme/app", pr: 7, head: SHA("a"), runs: [555], checks: ["check"] }]);
  assert.deepEqual(plan.start.map((s) => [s.pr, s.why, s.checks]), [[8, "red", ["check"]]]);
  assert.deepEqual(plan.waiting.map((w) => [w.pr, w.why]), [[9, "busy"]]);
  const paused = greenPlan({ ...input, repos: [{ ...input.repos[0], shipping: "- **Shift:** paused\n" }] }, { jobs: [], alive: () => false });
  assert.deepEqual([paused.rerun, paused.waiting.map((w) => w.why)], [[], ["paused", "paused", "paused"]]);
});

test("cli: green-choice reads now from its input for the daily cap", () => {
  const two = [reran(["check"]), fixed("2026-12-08T01:00:00Z"), fixed("2026-12-08T02:00:00Z")];
  const input = (now) => JSON.stringify({ repo: "acme/app", now, pr: redOf(7, [ckRun("check", { conclusion: "failure" })], { shift: two }) });
  const at = (now) => JSON.parse(spawnSync("node", [script, "green-choice"], { encoding: "utf8", input: input(now) }).stdout);
  assert.equal(at("2026-12-08T20:00:00Z").why, "fix-cap");
  assert.equal(at("2026-12-09T00:00:01Z").action, "fix");
});
