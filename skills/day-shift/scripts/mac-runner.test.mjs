// node --test skills/day-shift/scripts/mac-runner.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  BUILDER_ALLOWED_TOOLS, RECORD_VERSION, normalizeBuilds, fillBuilderPrompt, shipDirs, queueBuilds,
  readRecords, claudeArgs, runQueue, pidAlive, builderEnv, buildTimeLimitMs, launch, SAFE_BRANCH, makeGit, cloneOrFetch,
} from "./mac-runner.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const runner = join(here, "mac-runner.mjs");
const template = readFileSync(join(here, "../../night-shift/templates/builder-prompt.md"), "utf8");
const tmp = () => mkdtempSync(join(tmpdir(), "mac-runner-"));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// A bare "GitHub" remote with a shipping.md that says how many Mac builds run at once.
function remote(atOnce) {
  const root = tmp();
  const work = join(root, "work");
  mkdirSync(join(work, "docs/agents"), { recursive: true });
  writeFileSync(join(work, "docs/agents/shipping.md"),
    `# Shipping\n\n## Build environment\n\n- **Builds:** \`mac\`\n- **Mac builds at once:** ${atOnce}\n`);
  git(root, "init", "-q", "-b", "main", work);
  git(work, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
  git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  git(root, "clone", "-q", "--bare", work, join(root, "remote.git"));
  return join(root, "remote.git");
}

// Stand-ins for claude and caffeinate: scripts that log what they were run with.
function standIns(dir) {
  const events = join(dir, "events.log");
  const claude = join(dir, "fake-claude");
  writeFileSync(claude, `#!/usr/bin/env node
const fs = require("fs");
const prompt = process.argv[3];
const id = (prompt.match(/Build these specs[^:]*: ([^.]*)\\./) || prompt.match(/Fix these bugs[^:]*: ([^.]*)\\./) || [, "?"])[1];
fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({ e: "start", id, argv: process.argv.slice(2), cwd: process.cwd(), env: process.env.CLAUDE_CODE_SESSION_ID || null, keys: Object.keys(process.env) }) + "\\n");
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({ e: "end", id }) + "\\n");
  console.log("built " + id);
  process.exit(/#99\\b/.test(id) ? 3 : 0);
}, /#98\\b/.test(id) ? 60000 : /#97\\b/.test(id) ? 800 : 150);
`);
  const caffeinate = join(dir, "fake-caffeinate");
  writeFileSync(caffeinate, `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({ e: "caffeinate", argv: process.argv.slice(2) }) + "\\n");
process.on("SIGTERM", () => { fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({ e: "awake-released" }) + "\\n"); process.exit(0); });
setInterval(() => {}, 1000);
`);
  chmodSync(claude, 0o755);
  chmodSync(caffeinate, 0o755);
  const read = () => existsSync(events) ? readFileSync(events, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { claude, caffeinate, read };
}

const idsOf = (env) => readRecords("acme/app", env).map((r) => r.id);

const maxConcurrent = (events) => {
  let now = 0, max = 0;
  for (const e of events) {
    if (e.e === "start") max = Math.max(max, ++now);
    if (e.e === "end") now--;
  }
  return max;
};

// --- queue input

test("builds: specs, chains, resume, adjust and bugs are read; anything else is refused", () => {
  assert.deepEqual(normalizeBuilds([{ specs: ["#303", 305] }, { specs: [310], resume: true }, { adjust: 412, spec: "#307" },
    { bugs: [{ number: 20, base: "spec/303-runner" }, 21] }]), [
    { mode: "build", specs: [303, 305], bugs: [], pr: null },
    { mode: "resume", specs: [310], bugs: [], pr: null },
    { mode: "adjust", specs: [307], bugs: [], pr: 412 },
    { mode: "build", specs: [], bugs: [{ number: 20, base: "spec/303-runner" }, { number: 21, base: null }], pr: null },
  ]);
  assert.throws(() => normalizeBuilds([{ specs: ["1; rm -rf ~"] }]), /not a spec number/);
  assert.throws(() => normalizeBuilds([{ bugs: [{ number: 2, base: "-x" }] }]), /branch/);
  assert.throws(() => normalizeBuilds([{ bugs: [{ number: 2, base: "a b$(x)" }] }]), /branch/);
  assert.throws(() => normalizeBuilds([{}]), /no specs or bugs/);
  assert.throws(() => normalizeBuilds([{ adjust: 4 }]), /adjust/);
  assert.throws(() => normalizeBuilds({}), /array/);
});

// --- prompt

test("prompt: the builder template with host mac, the chain in order, no placeholder left", () => {
  const p = fillBuilderPrompt(template, { repo: "acme/app", build: { mode: "build", specs: [303, 305], bugs: [], pr: null } });
  assert.match(p, /This session runs on: mac\./);
  assert.match(p, /Build these specs, in this order, each on top of the one before: #303 #305\./);
  assert.match(p, /`#303 #305 unattended` and follow/);
  assert.match(p, /builder for acme\/app/);
  assert.doesNotMatch(p, /\{\{/);
  assert.doesNotMatch(p, /Fix these bugs/);
});

test("prompt: resume, adjust and a bugs-only session", () => {
  const resume = fillBuilderPrompt(template, { repo: "a/b", build: { mode: "resume", specs: [9], bugs: [], pr: null } });
  assert.match(resume, /`#9 unattended resume`/);
  const adjust = fillBuilderPrompt(template, { repo: "a/b", build: { mode: "adjust", specs: [307], bugs: [], pr: 412 } });
  assert.match(adjust, /`#412 adjust unattended`/);
  assert.match(adjust, /Its spec is #307\./);
  const bugs = fillBuilderPrompt(template, { repo: "a/b", build: { mode: "build", specs: [], bugs: [{ number: 20, base: "spec/3-x" }], pr: null } });
  assert.doesNotMatch(bugs, /Build these specs/);
  assert.match(bugs, /Fix these bugs[^:]*: #20: \/ship:fix-me #20 unattended base=spec\/3-x\./);
  assert.match(bugs, /--specs " ?#20"/);
});

test("claude arguments: print mode, the routines' allowed tools, dontAsk, a known session id", () => {
  assert.deepEqual(BUILDER_ALLOWED_TOOLS, ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Skill", "Agent", "ToolSearch", "WebFetch"]);
  assert.deepEqual(claudeArgs("hi", "1234"), ["-p", "hi", "--allowedTools", BUILDER_ALLOWED_TOOLS.join(","), "--permission-mode", "dontAsk", "--session-id", "1234"]);
});

test("builder environment: only what a build needs, never the owner's other secrets or the parent session's", () => {
  const env = builderEnv({
    PATH: "/bin", HOME: "/Users/o", USER: "o", LOGNAME: "o", SHELL: "/bin/zsh", TERM: "xterm", TMPDIR: "/tmp/x", LANG: "en_US.UTF-8",
    LC_ALL: "C", LC_CTYPE: "UTF-8", ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "u", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CONFIG_DIR: "/c",
    GH_TOKEN: "g", GITHUB_TOKEN: "g2", SSH_AUTH_SOCK: "/s", HTTPS_PROXY: "p", SHIP_BUILDER_MARKERS: "/m",
    AWS_SECRET_ACCESS_KEY: "no", NPM_TOKEN: "no", OPENAI_API_KEY: "no", DATABASE_URL: "no", SHIP_HOME: "no", SHIP_CLAUDE: "no",
    CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ID: "parent", CLAUDE_CODE_SSE_PORT: "1",
  });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
    "GH_TOKEN", "GITHUB_TOKEN", "HOME", "HTTPS_PROXY", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "PATH", "SHELL", "SHIP_BUILDER_MARKERS",
    "SSH_AUTH_SOCK", "TERM", "TMPDIR", "USER"].sort());
  assert.equal(env.GH_TOKEN, "g");
});

// --- records

test("records: one per build, queued before anything starts, in a ship-owned dir per repo", () => {
  const home = tmp();
  const dirs = shipDirs("acme/app", { SHIP_HOME: home });
  assert.equal(dirs.clone, join(home, "clones", "acme-app"));
  assert.equal(dirs.builds, join(home, "builds", "acme-app"));
  assert.throws(() => shipDirs("acme/../../etc", { SHIP_HOME: home }), /repo/);
  const now = new Date("2026-12-08T23:01:02.345Z");
  const written = queueBuilds("acme/app", "night", [{ specs: [303, 305] }, { specs: [310] }], { env: { SHIP_HOME: home }, now });
  assert.equal(written.length, 2);
  const [first] = readRecords("acme/app", { SHIP_HOME: home });
  assert.deepEqual(Object.keys(first).sort(), ["bugs", "ended_at", "error", "exit_code", "host", "id", "log", "mode", "pid", "pr", "queued_at",
    "repo", "runner_pid", "seq", "session", "shift", "signal", "specs", "started_at", "state", "version", "worktree"].sort());
  assert.equal(first.version, RECORD_VERSION);
  assert.equal(first.id, "20261208T230102Z-0-303-305");
  assert.equal(first.state, "queued");
  assert.equal(first.host, "mac");
  assert.equal(first.shift, "night");
  assert.deepEqual(first.specs, [303, 305]);
  assert.equal(first.pid, null);
  assert.equal(first.log, join(dirs.builds, `${first.id}.log`));
  assert.equal(readFileSync(join(dirs.builds, `${first.id}.json`), "utf8").endsWith("\n"), true);
  assert.throws(() => queueBuilds("acme/app", "evening", [{ specs: [1] }], { env: { SHIP_HOME: home } }), /shift/);
  // The always-on shift (/ship:shift) queues its Mac builds as "shift".
  assert.equal(JSON.parse(readFileSync(queueBuilds("acme/app", "shift", [{ specs: [9] }], { env: { SHIP_HOME: home }, now })[0], "utf8")).shift, "shift");
});

const mode = (p) => statSync(p).mode & 0o777;

test("records: only the owner can read them; a second start in the same second never overwrites one", () => {
  const home = join(tmp(), "ship");
  const env = { SHIP_HOME: home };
  const dirs = shipDirs("acme/app", env);
  const now = new Date("2026-12-08T23:01:02Z");
  const [a] = queueBuilds("acme/app", "night", [{ specs: [303] }], { env, now });
  const [b] = queueBuilds("acme/app", "night", [{ specs: [303] }], { env, now });
  assert.notEqual(a, b);
  assert.deepEqual(readRecords("acme/app", env).map((r) => r.id), ["20261208T230102Z-0-303", "20261208T230102Z-0-303-1"]);
  assert.equal(mode(home), 0o700);
  assert.equal(mode(dirs.builds), 0o700);
  assert.equal(mode(a), 0o600);
  assert.equal(mode(b), 0o600);
});

test("pidAlive: this process is, a finished one isn't", () => {
  assert.equal(pidAlive(process.pid), true);
  const child = spawnSync(process.execPath, ["-e", "0"]);
  assert.equal(pidAlive(child.pid), false);
  assert.equal(pidAlive(null), false);
});

// --- the runner, with stand-ins for claude and caffeinate

test("runner: queue order, chains in one worktree, at most Mac builds at once, awake while building", async () => {
  const home = tmp();
  const env = { SHIP_HOME: home };
  const fake = standIns(home);
  queueBuilds("acme/app", "night", [{ specs: [303, 305] }, { specs: [310] }, { specs: [311] }, { specs: [99] }], { env });
  const result = await runQueue("acme/app", {
    env, for: idsOf(env), remote: remote(2), claude: fake.claude, caffeinate: fake.caffeinate, template,
    childEnv: { ...process.env, CLAUDE_CODE_SESSION_ID: "parent", CLAUDECODE: "1", AWS_SECRET_ACCESS_KEY: "secret" },
  });
  assert.equal(result.ran, 4);
  // The stand-in caffeinate logs its release when the SIGTERM reaches it, which under load can be
  // after the runner returns: wait for that line (up to 10 s) before reading the events.
  for (const until = Date.now() + 10_000; !fake.read().some((e) => e.e === "awake-released") && Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const events = fake.read();
  const starts = events.filter((e) => e.e === "start");
  assert.deepEqual(starts.map((e) => e.id), ["#303 #305", "#310", "#311", "#99"], "queue order");
  assert.equal(maxConcurrent(events), 2, "Mac builds at once from shipping.md");
  const dirs = shipDirs("acme/app", env);
  for (const s of starts) {
    assert.ok(s.cwd.startsWith(join(home, "worktrees", "acme-app")), "a ship-owned worktree, never the user's checkout");
    assert.equal(s.argv.includes("dontAsk"), true);
    assert.match(s.argv[1], /This session runs on: mac\./);
    assert.equal(s.env, null, "the parent session's id is not passed down");
    assert.equal(s.keys.includes("AWS_SECRET_ACCESS_KEY"), false, "the owner's other secrets are not passed down");
    assert.equal(s.keys.includes("CLAUDECODE"), false);
  }
  assert.equal(new Set(starts.map((e) => e.cwd)).size, 4, "one worktree per build");
  // caffeinate: held once, from the first build to the last, then released.
  // (Its own start is logged whenever node gets to it, so only its arguments and count are checked.)
  const awake = events.filter((e) => e.e === "caffeinate");
  assert.equal(awake.length, 1);
  assert.deepEqual(awake[0].argv, ["-is", "-w", String(process.pid)]);
  // Released exactly once, after every build started: an `end` line may still land after it under load.
  const released = events.flatMap((e, i) => (e.e === "awake-released" ? [i] : []));
  assert.equal(released.length, 1);
  assert.ok(events.findLastIndex((e) => e.e === "start") < released[0]);
  // records: ended, with pid, log and start time; a failed build keeps its worktree.
  const records = readRecords("acme/app", env);
  assert.deepEqual(records.map((r) => r.state), ["ended", "ended", "ended", "ended"]);
  for (const r of records) {
    assert.equal(typeof r.pid, "number");
    assert.ok(Date.parse(r.started_at) <= Date.parse(r.ended_at));
    assert.match(readFileSync(r.log, "utf8"), /built/);
    assert.equal(r.runner_pid, process.pid);
    assert.match(r.session, /^[0-9a-f-]{36}$/);
  }
  assert.deepEqual(records.map((r) => r.exit_code), [0, 0, 0, 3]);
  assert.equal(existsSync(records[0].worktree), false, "a finished build's worktree is removed");
  assert.equal(existsSync(records[3].worktree), true, "a failed build's worktree stays for a look");
  assert.equal(existsSync(join(dirs.clone, ".git")), true);
  assert.equal(existsSync(join(dirs.builds, "runner.lock")), false);
  for (const d of [home, dirs.builds, dirs.worktrees, dirs.clone]) assert.equal(mode(d), 0o700, d);
  for (const r of records) assert.equal(mode(r.log), 0o600);
});

test("runner: a second runner for the same repo leaves the queue to the first", async () => {
  const home = tmp();
  const env = { SHIP_HOME: home };
  const dirs = shipDirs("acme/app", env);
  mkdirSync(dirs.builds, { recursive: true });
  writeFileSync(join(dirs.builds, "runner.lock"), JSON.stringify({ pid: process.pid }));
  queueBuilds("acme/app", "day", [{ specs: [1] }], { env });
  const result = await runQueue("acme/app", { env, remote: remote(1), claude: "/nonexistent", caffeinate: "/nonexistent", template });
  assert.equal(result.skipped, "another runner is building this repo");
  assert.equal(readRecords("acme/app", env)[0].state, "queued");
});

test("runner: a missing claude ends its build with an error; a missing caffeinate is only logged", async () => {
  const home = tmp();
  const env = { SHIP_HOME: home };
  queueBuilds("acme/app", "day", [{ specs: [5] }], { env });
  await runQueue("acme/app", { env, for: idsOf(env), remote: remote(1), claude: join(home, "no-claude"), caffeinate: join(home, "no-caffeinate"), template, log: () => {} });
  const [r] = readRecords("acme/app", env);
  assert.equal(r.state, "ended");
  assert.match(r.error, /ENOENT/);
});

test("runner: a build past its time limit is stopped and its record says so", async () => {
  const home = tmp();
  const env = { SHIP_HOME: home };
  const fake = standIns(home);
  queueBuilds("acme/app", "night", [{ specs: [98] }, { specs: [310] }], { env });
  const t0 = Date.now();
  const result = await runQueue("acme/app", { env, for: idsOf(env), remote: remote(1), claude: fake.claude, caffeinate: fake.caffeinate, template, timeLimitMs: 400, log: () => {} });
  assert.ok(Date.now() - t0 < 20000, "the stuck build doesn't hold the queue");
  assert.equal(result.ran, 2);
  const [stuck, next] = readRecords("acme/app", env);
  assert.equal(stuck.state, "ended");
  assert.equal(stuck.signal, "SIGTERM");
  assert.match(stuck.error, /time limit/);
  assert.equal(next.exit_code, 0);
  assert.equal(next.error, null);
  assert.equal(fake.read().filter((e) => e.e === "end").map((e) => e.id).includes("#98"), false);
});

test("runner: the time limit comes from SHIP_MAC_BUILD_HOURS, 5 hours by default", () => {
  assert.equal(buildTimeLimitMs({}), 5 * 3600_000);
  assert.equal(buildTimeLimitMs({ SHIP_MAC_BUILD_HOURS: "8" }), 8 * 3600_000);
  assert.equal(buildTimeLimitMs({ SHIP_MAC_BUILD_HOURS: "0.5" }), 1800_000);
  assert.throws(() => buildTimeLimitMs({ SHIP_MAC_BUILD_HOURS: "soon" }), /SHIP_MAC_BUILD_HOURS/);
  assert.throws(() => buildTimeLimitMs({ SHIP_MAC_BUILD_HOURS: "0" }), /SHIP_MAC_BUILD_HOURS/);
});

test("start: returns at once with the runner detached; the runner builds the queue", async () => {
  const home = tmp();
  const fake = standIns(home);
  const t0 = Date.now();
  const out = JSON.parse(execFileSync(process.execPath, [runner, "start", "--repo", "acme/app", "--shift", "night", "--remote", remote(1)], {
    input: JSON.stringify([{ specs: [97] }]),
    encoding: "utf8",
    env: { ...process.env, SHIP_HOME: home, SHIP_CLAUDE: fake.claude, SHIP_CAFFEINATE: fake.caffeinate },
  }));
  assert.ok(Date.now() - t0 < 700, "start doesn't wait for the build");
  assert.equal(out.runner.started, true);
  assert.equal(typeof out.runner.pid, "number");
  assert.equal(out.records.length, 1);
  for (let i = 0; i < 100 && readRecords("acme/app", { SHIP_HOME: home })[0].state !== "ended"; i++) await new Promise((r) => setTimeout(r, 100));
  const [r] = readRecords("acme/app", { SHIP_HOME: home });
  assert.equal(r.state, "ended");
  assert.equal(r.exit_code, 0);
  assert.equal(r.runner_pid, out.runner.pid);
  assert.equal(mode(out.runner.log), 0o600);
  for (let i = 0; i < 50 && pidAlive(out.runner.pid); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(pidAlive(out.runner.pid), false, "the runner ends with its queue");
});

test("runner: a queued record older than the runner's start, and not one it was started for, ends unbuilt", async () => {
  const home = tmp();
  const env = { SHIP_HOME: home };
  const fake = standIns(home);
  // A dead runner's leftover: queued two days ago, never started.
  queueBuilds("acme/app", "night", [{ specs: [301] }], { env, now: new Date(Date.now() - 2 * 86400_000) });
  const [old] = idsOf(env);
  queueBuilds("acme/app", "day", [{ specs: [302] }], { env });
  const mine = idsOf(env).filter((id) => id !== old);
  const result = await runQueue("acme/app", { env, for: mine, remote: remote(1), claude: fake.claude, caffeinate: fake.caffeinate, template, log: () => {} });
  assert.equal(result.ran, 1);
  const [stale, built] = readRecords("acme/app", env);
  assert.equal(stale.id, old);
  assert.equal(stale.state, "ended");
  assert.equal(stale.started_at, null);
  assert.equal(stale.error, "runner gone before start");
  assert.ok(stale.ended_at);
  assert.equal(built.exit_code, 0);
  assert.deepEqual(fake.read().filter((e) => e.e === "start").map((e) => e.id), ["#302"]);
});

test("runner: a build queued while it runs is its own, and is built", async () => {
  const home = tmp();
  const env = { SHIP_HOME: home };
  const fake = standIns(home);
  queueBuilds("acme/app", "night", [{ specs: [97] }], { env });
  const running = runQueue("acme/app", { env, for: idsOf(env), remote: remote(1), claude: fake.claude, caffeinate: fake.caffeinate, template, log: () => {} });
  for (let i = 0; i < 100 && readRecords("acme/app", env)[0].state !== "running"; i++) await new Promise((r) => setTimeout(r, 20));
  queueBuilds("acme/app", "night", [{ specs: [310] }], { env });
  assert.equal((await running).ran, 2);
  assert.deepEqual(readRecords("acme/app", env).map((r) => [r.specs[0], r.exit_code]), [[97, 0], [310, 0]]);
});

test("start --no-run holds the records; launch releases them and starts the runner", async () => {
  const home = tmp();
  const fake = standIns(home);
  const env = { ...process.env, SHIP_HOME: home, SHIP_CLAUDE: fake.claude, SHIP_CAFFEINATE: fake.caffeinate };
  const origin = remote(1);
  const queued = JSON.parse(execFileSync(process.execPath, [runner, "start", "--repo", "acme/app", "--shift", "night", "--no-run", "--remote", origin], {
    input: JSON.stringify([{ specs: [303] }, { bugs: [20] }]), encoding: "utf8", env,
  }));
  assert.equal(queued.runner, null);
  assert.equal(queued.ids.length, 2);
  assert.deepEqual(readRecords("acme/app", { SHIP_HOME: home }).map((r) => r.state), ["held", "held"]);
  // A runner that starts meanwhile (another shift's) leaves held records alone.
  await runQueue("acme/app", { env: { SHIP_HOME: home }, remote: origin, claude: fake.claude, caffeinate: fake.caffeinate, template, log: () => {} });
  assert.deepEqual(readRecords("acme/app", { SHIP_HOME: home }).map((r) => r.state), ["held", "held"]);
  assert.equal(fake.read().length, 0);
  const out = JSON.parse(execFileSync(process.execPath, [runner, "launch", "--repo", "acme/app", "--records", queued.ids.join(","), "--remote", origin], { encoding: "utf8", env }));
  assert.equal(out.runner.started, true);
  for (let i = 0; i < 100 && readRecords("acme/app", { SHIP_HOME: home }).some((r) => r.state !== "ended"); i++) await new Promise((r) => setTimeout(r, 100));
  const records = readRecords("acme/app", { SHIP_HOME: home });
  assert.deepEqual(records.map((r) => [r.state, r.exit_code]), [["ended", 0], ["ended", 0]]);
  for (const r of records) assert.ok(Date.parse(r.released_at) >= Date.parse(r.queued_at));
  // Only held records of this repo are released, and only once.
  assert.throws(() => launch("acme/app", queued.ids, { env: { SHIP_HOME: home } }), /not held/);
  assert.throws(() => launch("acme/app", ["20990101T000000Z-0-1"], { env: { SHIP_HOME: home } }), /no record/);
  assert.throws(() => launch("acme/app", ["../x"], { env: { SHIP_HOME: home } }), /record id/);
});

test("branch rule: untrusted-input.md rule 4, exported for the shift's prepared copies", () => {
  for (const ok of ["spec/318-manual-testing", "main", "a.b_c/d-e"]) assert.ok(SAFE_BRANCH.test(ok), ok);
  for (const bad of ["-x", "a b", "x;rm", "$(x)", "a'b", ""]) assert.ok(!SAFE_BRANCH.test(bad), bad);
});

test("makeGit: runs git with the given leading options and environment, from the given folder or its default", () => {
  const dir = tmp();
  git(dir, "init", "--quiet");
  const run = makeGit({ env: { PATH: process.env.PATH, HOME: dir }, pre: ["-c", "core.ship=yes"], cwd: dir });
  assert.equal(run(["config", "core.ship"]).trim(), "yes");
  assert.throws(() => run(["no-such-command"]), /git no-such-command failed/);
  assert.throws(() => makeGit({ env: process.env, clean: () => "[clean]" })(["no-such-command"], dir), /\[clean\]/);
});

test("cloneOrFetch: clones from the remote when missing, then fetches all of origin, or one ref alone", () => {
  const home = tmp();
  const origin = remote(2);
  const clone = join(home, "clones", "acme-app");
  const run = makeGit({ env: process.env });
  assert.equal(cloneOrFetch(clone, { git: run, remote: origin }), "cloned");
  assert.equal(statSync(clone).mode & 0o777, 0o700);
  assert.equal(cloneOrFetch(clone, { git: run, remote: origin }), "fetched");
  const seen = [];
  const spy = (args, cwd) => { seen.push([args, cwd]); return run(args, cwd); };
  cloneOrFetch(clone, { git: spy, remote: origin, refspecs: ["+HEAD:refs/ship/x"] });
  assert.deepEqual(seen, [[["fetch", "--quiet", "--no-write-fetch-head", "origin", "+HEAD:refs/ship/x"], clone]]);
  assert.ok(git(clone, "rev-parse", "refs/ship/x").trim());
});
