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
import { editRoutines, isRoutineId, readShipping, routinesFor, shippingArgs } from "./config.mjs";
import { DEFAULT_CONFIG, parseConfig, addRepo, removeRepo, shiftPaused, listLines, shiftDirs, acquireLock, releaseLock, takeOverLock, isManaged, capFor, dispatchedComment, queue, isUsageLimit, resetFrom, limitReset, logEvent, passPlan, lastDispatchedRepo, cloudPrompt, cloudUpdate, BUILDER_MODEL } from "./shift.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");

// --- config

test("config: a missing or empty file is the defaults: no repos, 1 build 08:00–20:00, 4 otherwise", () => {
  const defaults = { version: 1, repos: [], caps: { day: 1, night: 4 }, hours: { dayStart: "08:00", dayEnd: "20:00" }, dashboard: null };
  assert.deepEqual(DEFAULT_CONFIG, defaults);
  assert.deepEqual(parseConfig(undefined), { ...defaults, routines: {}, warnings: [] });
  assert.deepEqual(parseConfig(""), { ...defaults, routines: {}, warnings: [] });
});

test("config: missing keys take their defaults, set ones are kept", () => {
  assert.deepEqual(parseConfig('{"repos":["acme/app"],"caps":{"night":6}}'), {
    version: 1, repos: ["acme/app"], caps: { day: 1, night: 6 }, hours: { dayStart: "08:00", dayEnd: "20:00" }, dashboard: null, routines: {}, warnings: [],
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

// --- builder routines

const T1 = "trig_01AbCdEfGh";
const T2 = "trig_02ZyXwVuTs";

test("routines: a routine id is trig_ and 8 to 64 letters or digits", () => {
  for (const id of [T1, "trig_" + "a".repeat(64)]) assert.equal(isRoutineId(id), true, id);
  for (const id of ["trig_short", "trig_" + "a".repeat(65), "trig_01AbCdEf-h", "TRIG_01AbCdEfGh", "01AbCdEfGh", "", null, 5]) assert.equal(isRoutineId(id), false, String(id));
});

test("routines: parsed per repo, duplicates dropped; a bad repo, a non-array or a bad id is dropped with a warning", () => {
  const c = parseConfig(JSON.stringify({ routines: { "acme/app": [T1, T1, "nope"], "not a repo": [T1], "acme/site": T2, "acme/web": [T2] } }));
  assert.deepEqual(c.routines, { "acme/app": [T1], "acme/web": [T2] });
  assert.equal(c.warnings.length, 3);
  assert.match(c.warnings.join("\n"), /routines\.acme\/app: ignoring ids/);
  assert.match(c.warnings.join("\n"), /routines: ignoring "not a repo"/);
  assert.match(c.warnings.join("\n"), /routines: ignoring "acme\/site"/);
  // A repo left with no good id isn't kept.
  assert.deepEqual(parseConfig(JSON.stringify({ routines: { "acme/app": ["nope"] } })).routines, {});
});

test("routines: a value that isn't an object is no routines, with a warning", () => {
  for (const routines of [[T1], "trig", 3, null]) {
    const c = parseConfig(JSON.stringify({ routines }));
    assert.deepEqual(c.routines, {}, JSON.stringify(routines));
    assert.deepEqual(c.warnings, ["routines is not an object: no builder routines"], JSON.stringify(routines));
  }
});

test("routines: routinesFor reads a repo's in any letter case, [] when none, and a copy", () => {
  const c = { ...parseConfig(""), routines: { "Acme/App": [T1, T2] } };
  assert.deepEqual(routinesFor(c, "acme/app"), [T1, T2]);
  assert.deepEqual(routinesFor(c, "acme/site"), []);
  assert.deepEqual(routinesFor(parseConfig(""), "acme/app"), []);
  routinesFor(c, "acme/app").push("x");
  assert.deepEqual(c.routines["Acme/App"], [T1, T2]);
});

test("routines: editRoutines adds once and removes, dropping the repo when empty; a bad id throws", () => {
  const base = { ...parseConfig(""), repos: ["acme/app"], routines: { "acme/web": [T2] } };
  const one = editRoutines(base, "acme/app", { add: T1 });
  assert.deepEqual(one.routines, { "acme/web": [T2], "acme/app": [T1] });
  assert.deepEqual(one.repos, ["acme/app"]);
  assert.deepEqual(base.routines, { "acme/web": [T2] }, "the config given is left as it was");
  const again = editRoutines(one, "ACME/APP", { add: T1 });
  assert.deepEqual(routinesFor(again, "acme/app"), [T1]);
  assert.equal(Object.keys(again.routines).length, 2, "the same repo in another case is one key");
  assert.deepEqual(editRoutines(one, "acme/app", { remove: T1 }).routines, { "acme/web": [T2] });
  assert.deepEqual(editRoutines(one, "acme/app", { remove: T2 }).routines, one.routines);
  for (const bad of [{ add: "trig_x" }, { remove: "nope" }, { add: "" }]) assert.throws(() => editRoutines(one, "acme/app", bad), /not a routine id/, JSON.stringify(bad));
  assert.throws(() => editRoutines(one, "not a repo", { add: T1 }), /repo/);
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

test("list: one line per repo, flagging the ones your gh login can't reach and the paused ones", () => {
  const status = {
    "acme/app": { reachable: true, shipping: "- **Shift:** running\n" },
    "acme/site": { reachable: true, shipping: "- **Shift:** paused\n" },
    "acme/gone": { reachable: false, shipping: null },
  };
  assert.equal(listLines(config(["acme/app", "acme/site", "acme/gone"]), status), [
    "acme/app",
    "acme/site: paused (its shipping.md says `Shift: paused`)",
    "acme/gone: your gh login can't reach it",
    "",
  ].join("\n"));
});

test("list: status is matched in any letter case; a repo with no status gets no flag", () => {
  assert.equal(listLines(config(["Acme/App", "acme/new"]), { "acme/app": { reachable: false } }),
    "Acme/App: your gh login can't reach it\nacme/new\n");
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

test("cli: routines records a repo's builder routines in the config, private, and prints them", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  const file = join(home, "shift", "config.json");
  let out = cli(home, "routines", "acme/app");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { repo: "acme/app", routines: [] });
  out = cli(home, "routines", "acme/app", "--add", T1);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { repo: "acme/app", routines: [T1] });
  cli(home, "routines", "acme/app", "--add", T2);
  assert.deepEqual(JSON.parse(cli(home, "routines", "ACME/APP").stdout).routines, [T1, T2]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).routines, { "acme/app": [T1, T2] });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  out = cli(home, "routines", "acme/app", "--remove", T1);
  assert.deepEqual(JSON.parse(out.stdout).routines, [T2]);
  cli(home, "routines", "acme/app", "--remove", T2);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).routines ?? {}, {});
  const before = readFileSync(file, "utf8");
  for (const argv of [["acme/app", "--add", "not-an-id"], ["not a repo"], []]) {
    out = cli(home, "routines", ...argv);
    assert.equal(out.status, 1, argv.join(" "));
    assert.match(out.stderr, /^shift: /, argv.join(" "));
  }
  assert.equal(readFileSync(file, "utf8"), before, "a refused edit leaves the file as it was");
});

test("cli: dashboard stores the Ship dashboard's link, --none clears it, and anything else is refused", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  cli(home, "add", "acme/app");
  let out = cli(home, "dashboard", "--url", "https://claude.ai/artifact/abc-1");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { dashboard: "https://claude.ai/artifact/abc-1" });
  assert.equal(JSON.parse(cli(home, "config").stdout).dashboard, "https://claude.ai/artifact/abc-1");
  assert.deepEqual(JSON.parse(cli(home, "config").stdout).repos, ["acme/app"]);
  out = cli(home, "dashboard", "--url", "https://example.com/x");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /claude\.ai artifact/);
  assert.deepEqual(JSON.parse(cli(home, "dashboard", "--none").stdout), { dashboard: null });
});

test("cli: snapshot prints a document the dashboard reads, from an empty pass", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  const out = spawnSync("node", [script, "snapshot"], { encoding: "utf8", input: '{"repos":[]}', env: { ...process.env, SHIP_HOME: home, HOME: home } });
  assert.equal(out.status, 0, out.stderr);
  const doc = JSON.parse(out.stdout);
  assert.deepEqual([doc.builds, doc.decisions, doc.tryCopies, doc.recoveries], [[], [], [], []]);
  assert.equal(doc.cap.night, 4);
});

test("cli: snapshot reads a stuck PR's Stuck section itself (SHIP_GH): the decision has the PR and its parsed options", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  mkdirSync(home, { recursive: true });
  const gh = join(home, "fake-gh");
  const body = "## Stuck\n**Question:** Drop or migrate?\n**Category:** Irreversible data changes\n**Options:**\n- **A** Migrate (recommended)\n- **B** Drop\n";
  writeFileSync(gh, `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a.includes("repos/acme/app/pulls/9")) process.stdout.write(${JSON.stringify(body)});\nelse process.exit(1);\n`, { mode: 0o755 });
  const night = (json, at) => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\nx`, created_at: at, author_association: "OWNER" });
  const input = JSON.stringify({ repos: [{ repo: "acme/app", issues: [], prs: [{ number: 9, draft: false, head: "spec/4-x", sha: "a".repeat(40) }], stuck: [{ number: 4, title: "T", labels: [{ name: "spec:stuck" }], comments: [
    night({ status: "stuck", pr: 9, reason: "crucial (data): drop the column?" }, "2026-12-08T10:00:00Z"),
  ] }] }] });
  const out = spawnSync("node", [script, "snapshot"], { encoding: "utf8", input, env: { ...process.env, SHIP_HOME: home, HOME: home, SHIP_GH: gh } });
  assert.equal(out.status, 0, out.stderr);
  const [d] = JSON.parse(out.stdout).decisions;
  assert.deepEqual({ ...d, since: undefined }, {
    repo: "acme/app", spec: 4, pr: 9, question: "Drop or migrate?", category: "Irreversible data changes", since: undefined,
    options: [{ key: "a", text: "Migrate", recommended: true }, { key: "b", text: "Drop", recommended: false }],
  });
});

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

// --- cli: lock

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

test("cli: cloud-prompt prints the prompt a cloud build starts with, as text: the session check, then the issue", () => {
  const spec = spawnSync("node", [script, "cloud-prompt", "--repo", "acme/app", "--spec", "12"], { encoding: "utf8" });
  assert.equal(spec.status, 0, spec.stderr);
  assert.equal(spec.stdout, cloudPrompt({ repo: "acme/app", kind: "spec", number: 12 }));
  assert.ok(spec.stdout.startsWith("## Session check (first)"));
  assert.match(spec.stdout, /On each issue of this session \(#12\)/);
  const resume = spawnSync("node", [script, "cloud-prompt", "--repo", "acme/app", "--spec", "12", "--resume"], { encoding: "utf8" });
  assert.equal(resume.status, 0, resume.stderr);
  assert.match(resume.stdout, /`#12 unattended resume`/);
  const bug = spawnSync("node", [script, "cloud-prompt", "--repo", "acme/app", "--bug", "20"], { encoding: "utf8" });
  assert.equal(bug.status, 0, bug.stderr);
  assert.match(bug.stdout, /#20: \/ship:fix-me #20 unattended/);
});

test("cli: cloud-prompt refuses a bug's resume, a missing or doubled issue, and a bad repo", () => {
  const run = (...argv) => spawnSync("node", [script, "cloud-prompt", ...argv], { encoding: "utf8" });
  const resumedBug = run("--repo", "acme/app", "--bug", "20", "--resume");
  assert.equal(resumedBug.status, 1);
  assert.match(resumedBug.stderr, /^shift: .*only a spec/);
  for (const argv of [["--repo", "acme/app"], ["--repo", "acme/app", "--spec", "1", "--bug", "2"], ["--repo", "acme/app", "--spec", "x"]]) {
    const out = run(...argv);
    assert.equal(out.status, 1, argv.join(" "));
    assert.match(out.stderr, /^shift: cloud-prompt takes .*--spec <n> or --bug <n>/, argv.join(" "));
    assert.equal(out.stdout, "");
  }
  for (const argv of [["--spec", "12"], ["--repo", "acme/app; rm", "--spec", "12"]]) {
    const out = run(...argv);
    assert.equal(out.status, 1, argv.join(" "));
    assert.match(out.stderr, /^shift: /);
    assert.equal(out.stdout, "");
  }
});

test("cli: the launchd job's commands are gone: install-files, paths, start-cloud, follow-up and green-* are usage errors", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  for (const cmd of ["install-files", "paths", "plist", "start-cloud", "follow-up", "green-choice", "green-plan", "green-start", "green-marker", "green-comment", "green-section"]) {
    const out = cli(home, cmd);
    assert.equal(out.status, 1, cmd);
    assert.match(out.stderr, /^shift: usage:/, cmd);
  }
});

// A gh stand-in for `shift.mjs shipping`: records its arguments, then runs `body`.
function fakeGh(body) {
  const dir = mkdtempSync(join(tmpdir(), "shift-gh-"));
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\n${body}\n`, { mode: 0o755 });
  return { bin, args: () => readFileSync(join(dir, "args"), "utf8") };
}

test("shipping: shippingArgs reads HEAD:docs/agents/shipping.md with gh api graphql, printing nothing when it isn't there", () => {
  const args = shippingArgs("acme/app");
  assert.deepEqual(args.slice(0, 2), ["api", "graphql"]);
  assert.match(args.find((a) => a.startsWith("query=")), /expression:"HEAD:docs\/agents\/shipping\.md"/);
  assert.ok(args.includes("owner=acme") && args.includes("name=app"), args.join(" "));
  assert.deepEqual(args.slice(-2), ["--jq", ".data.repository.object.text // empty"]);
  assert.ok(!args.some((a) => a.includes("contents")));
  assert.throws(() => shippingArgs("acme/app; rm"), /repo/);
});

test("shipping: readShipping gives the text with one trailing newline, null when gh prints nothing, and throws on a failure", () => {
  const ok = fakeGh(`printf '# Shipping\\n\\n- **Shift:** running'`);
  assert.equal(readShipping("acme/app", { ...process.env, SHIP_GH: ok.bin }), "# Shipping\n\n- **Shift:** running\n");
  assert.equal(ok.args(), shippingArgs("acme/app").join("\n") + "\n");
  assert.equal(readShipping("acme/app", { ...process.env, SHIP_GH: fakeGh(`printf '# Shipping\\n'`).bin }), "# Shipping\n");
  assert.equal(readShipping("acme/app", { ...process.env, SHIP_GH: fakeGh("echo").bin }), null);
  assert.equal(readShipping("acme/app", { ...process.env, SHIP_GH: fakeGh("exit 0").bin }), null);
  assert.throws(() => readShipping("acme/app", { ...process.env, SHIP_GH: fakeGh(`echo "HTTP 502: Bad Gateway" >&2; exit 1`).bin }), /^Error: couldn't read acme\/app's shipping\.md: HTTP 502: Bad Gateway$/);
  assert.throws(() => readShipping("not a repo", { ...process.env, SHIP_GH: ok.bin }), /repo/);
});

test("cli: shipping prints the repo's shipping.md read with GraphQL; none, or a failure, exits 1", () => {
  const run = (gh, ...argv) => spawnSync("node", [script, "shipping", ...argv], { encoding: "utf8", env: { ...process.env, SHIP_GH: gh } });
  const ok = fakeGh(`printf '## Build environment\\n\\n- **Shift:** running\\n'`);
  const out = run(ok.bin, "acme/app");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "## Build environment\n\n- **Shift:** running\n");
  assert.match(ok.args(), /^api\ngraphql\n/);
  assert.match(ok.args(), /HEAD:docs\/agents\/shipping\.md/);
  const none = run(fakeGh("exit 0").bin, "acme/app");
  assert.equal(none.status, 1);
  assert.match(none.stderr, /^shift: acme\/app has no docs\/agents\/shipping\.md/);
  const failing = run(fakeGh(`echo "HTTP 403: Forbidden" >&2; exit 1`).bin, "acme/app");
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /^shift: couldn't read acme\/app's shipping\.md: HTTP 403/);
  assert.match(run(ok.bin, "not a repo").stderr, /^shift: /);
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

test("cli: taking the lock empties the pass's tmp folder, so no earlier pass's script is run again", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  let out = cli(home, "lock", "--pid", String(process.pid));
  assert.equal(out.status, 0, out.stderr);
  const tmp = JSON.parse(out.stdout).tmp;
  writeFileSync(join(tmp, "gather.sh"), "echo old plugin path\n");
  mkdirSync(join(tmp, "g"));
  writeFileSync(join(tmp, "g", "c1.jsonl"), "{}\n");
  assert.equal(cli(home, "unlock", "--pid", String(process.pid)).status, 0);
  out = cli(home, "lock", "--pid", String(process.pid));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).tmp, tmp);
  assert.deepEqual(readdirSync(tmp), []);
  assert.equal(statSync(tmp).mode & 0o777, 0o700);
  cli(home, "unlock", "--pid", String(process.pid));
});

test("cloud-update: the whole update body comes from the repo and its shipping.md, never from the routine", () => {
  const shipping = "## Night builds\n\n- **Cloud environment:** `env_01Abc` (Default)\n";
  const b = cloudUpdate({ repo: "acme/app", prompt: "build #12\n", shipping, uuid: "u-1" });
  assert.equal(b.clear_mcp_connections, true);
  assert.equal(b.job_config.ccr.environment_id, "env_01Abc");
  assert.deepEqual(b.job_config.ccr.session_context, {
    allowed_tools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Skill", "Agent", "ToolSearch", "WebFetch"],
    model: BUILDER_MODEL,
    sources: [{ git_repository: { url: "https://github.com/acme/app" } }],
  });
  assert.deepEqual(b.job_config.ccr.events, [{ data: { message: { content: "build #12\n", role: "user" }, parent_tool_use_id: null, session_id: "", type: "user", uuid: "u-1" } }]);
  // A Model line overrides the default; each body gets a fresh uuid.
  assert.equal(cloudUpdate({ repo: "acme/app", prompt: "p", shipping: shipping + "- **Model:** `claude-sonnet-5-5`\n" }).job_config.ccr.session_context.model, "claude-sonnet-5-5");
  const u1 = cloudUpdate({ repo: "acme/app", prompt: "p", shipping }).job_config.ccr.events[0].data.uuid;
  const u2 = cloudUpdate({ repo: "acme/app", prompt: "p", shipping }).job_config.ccr.events[0].data.uuid;
  assert.notEqual(u1, u2);
  assert.throws(() => cloudUpdate({ repo: "acme/app", prompt: "p", shipping: "no env here" }), /no Cloud environment in shipping\.md/);
  assert.throws(() => cloudUpdate({ repo: "acme/app", prompt: " ", shipping }), /needs a prompt/);
  assert.throws(() => cloudUpdate({ repo: "not a repo", prompt: "p", shipping }));
});

test("cli: cloud-update prints the body from a prompt file and a shipping file", () => {
  const dir = mkdtempSync(join(tmpdir(), "shift-cu-"));
  writeFileSync(join(dir, "p.md"), "build #7\n");
  writeFileSync(join(dir, "s.md"), "- **Cloud environment:** `env_01Xyz`\n");
  const out = spawnSync("node", [script, "cloud-update", "--repo", "acme/app", "--prompt", join(dir, "p.md"), "--shipping", join(dir, "s.md")], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const b = JSON.parse(out.stdout);
  assert.equal(b.job_config.ccr.environment_id, "env_01Xyz");
  assert.equal(b.job_config.ccr.events[0].data.message.content, "build #7\n");
  const bad = spawnSync("node", [script, "cloud-update", "--repo", "acme/app", "--prompt", join(dir, "p.md")], { encoding: "utf8" });
  assert.notEqual(bad.status, 0);
});
