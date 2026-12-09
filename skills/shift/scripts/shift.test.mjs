// node --test skills/shift/scripts/shift.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, utimesSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { trustedStatuses } from "../../day-shift/scripts/day-shift.mjs";
import { queueBuilds } from "../../day-shift/scripts/mac-runner.mjs";
import { DEFAULT_CONFIG, parseConfig, addRepo, removeRepo, shiftPaused, listLines, passArgv, renderPlist, renderWrapper, shiftDirs, acquireLock, releaseLock, takeOverLock, isManaged, capFor, dispatchedComment, queue, isUsageLimit, resetFrom, limitReset, logEvent, passPlan, lastDispatchedRepo, cloudPrompt, startedSession, passTools, jobFor } from "./shift.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");

// --- config

test("config: a missing or empty file is the defaults: no repos, 1 build 08:00–20:00, 4 otherwise", () => {
  const defaults = { version: 1, repos: [], caps: { day: 1, night: 4 }, hours: { dayStart: "08:00", dayEnd: "20:00" }, home: null };
  assert.deepEqual(DEFAULT_CONFIG, defaults);
  assert.deepEqual(parseConfig(undefined), { ...defaults, warnings: [] });
  assert.deepEqual(parseConfig(""), { ...defaults, warnings: [] });
});

test("config: missing keys take their defaults, set ones are kept", () => {
  assert.deepEqual(parseConfig('{"repos":["acme/app"],"caps":{"night":6}}'), {
    version: 1, repos: ["acme/app"], caps: { day: 1, night: 6 }, hours: { dayStart: "08:00", dayEnd: "20:00" }, home: null, warnings: [],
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

test("config: home is kept when it is a managed repo, else dropped with a warning", () => {
  assert.equal(parseConfig(JSON.stringify({ repos: ["acme/app"], home: "acme/app" })).home, "acme/app");
  for (const home of ["acme/site", "not a repo", 3]) {
    const c = parseConfig(JSON.stringify({ repos: ["acme/app"], home }));
    assert.equal(c.home, null, String(home));
    assert.match(c.warnings.join("\n"), /home/);
  }
});

test("config: an old config holding only dashboard has home null, and drops the dashboard key", () => {
  const c = parseConfig(JSON.stringify({ repos: ["acme/app"], dashboard: "https://claude.ai/artifact/abc-1" }));
  assert.equal(c.home, null);
  assert.equal("dashboard" in c, false);
  assert.deepEqual(c.warnings, []);
});

test("cli: home stores a managed repo, and refuses an unmanaged one or a missing --repo", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  cli(home, "add", "acme/app");
  let out = cli(home, "home", "--repo", "acme/app");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { home: "acme/app" });
  const config = JSON.parse(cli(home, "config").stdout);
  assert.equal(config.home, "acme/app");
  assert.deepEqual(config.repos, ["acme/app"]);
  out = cli(home, "home", "--repo", "acme/site");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /acme\/site is not managed/);
  assert.equal(JSON.parse(cli(home, "config").stdout).home, "acme/app");
  out = cli(home, "home");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /home takes --repo/);
  // The dashboard command is gone.
  assert.equal(cli(home, "dashboard", "--none").status, 1);
});

test("cli: an old config holding only dashboard reads home null, and a write drops dashboard", () => {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  mkdirSync(join(home, "shift"), { recursive: true });
  writeFileSync(join(home, "shift", "config.json"), JSON.stringify({ version: 1, repos: ["acme/app"], dashboard: "https://claude.ai/artifact/abc-1" }));
  assert.equal(JSON.parse(cli(home, "config").stdout).home, null);
  assert.equal(cli(home, "home", "--repo", "acme/app").status, 0);
  const stored = JSON.parse(readFileSync(join(home, "shift", "config.json"), "utf8"));
  assert.equal(stored.home, "acme/app");
  assert.equal("dashboard" in stored, false);
});

// Runs `snapshot` with home acme/app (private) and a gh that answers the PR read (prBody, when given)
// and the first pass's calls on an empty Ship shift issue, keeping the posted comment's body: → {out, doc}.
function snapshotRun(input, prBody = null) {
  const home = join(mkdtempSync(join(tmpdir(), "shift-")), "ship");
  mkdirSync(join(home, "shift"), { recursive: true });
  writeFileSync(join(home, "shift", "config.json"), JSON.stringify({ version: 1, repos: ["acme/app"], home: "acme/app" }));
  const gh = join(home, "fake-gh");
  const posted = join(home, "posted.json");
  writeFileSync(gh, `#!${process.execPath}
const fs = require("fs"); const a = process.argv.slice(2); const say = (x) => process.stdout.write(x + "\\n");
if (a.includes("user")) say("owner");
else if (a.includes("repos/acme/app")) say("true");
else if (a.includes("repos/acme/app/pulls/9") && ${JSON.stringify(prBody)} != null) process.stdout.write(${JSON.stringify(prBody)});
else if (a.some((x) => x.startsWith("repos/acme/app/issues?"))) say("");
else if (a.includes("repos/acme/app/issues")) { fs.readFileSync(0); say("1"); }
else if (a.some((x) => x.startsWith("repos/acme/app/issues/1/comments?"))) say("");
else if (a.includes("repos/acme/app/issues/1/comments")) { fs.writeFileSync(${JSON.stringify(posted)}, fs.readFileSync(0)); say("7"); }
else process.exit(1);
`, { mode: 0o755 });
  const out = spawnSync("node", [script, "snapshot"], { encoding: "utf8", input, env: { ...process.env, SHIP_HOME: home, HOME: home, SHIP_GH: gh } });
  let doc = null;
  try { doc = JSON.parse(JSON.parse(readFileSync(posted, "utf8")).body.match(/^<!-- ship:shift-snapshot (.*?) -->\n/s)[1]); } catch {}
  return { out, doc };
}

test("cli: snapshot writes a document the dashboard reads, from an empty pass, and prints one line", () => {
  const { out, doc } = snapshotRun('{"repos":[]}');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "Snapshot written to acme/app#1 (comment 7, posted).\n");
  assert.deepEqual([doc.builds, doc.decisions, doc.tryCopies, doc.recoveries], [[], [], [], []]);
  assert.equal(doc.cap.night, 4);
});

test("cli: snapshot reads a stuck PR's Stuck section itself (SHIP_GH): the decision has the PR and its parsed options", () => {
  const body = "## Stuck\n**Question:** Drop or migrate?\n**Category:** Irreversible data changes\n**Options:**\n- **A** Migrate (recommended)\n- **B** Drop\n";
  const night = (json, at) => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\nx`, created_at: at, author_association: "OWNER" });
  const input = JSON.stringify({ repos: [{ repo: "acme/app", issues: [], prs: [{ number: 9, draft: false, head: "spec/4-x", sha: "a".repeat(40) }], stuck: [{ number: 4, title: "T", labels: [{ name: "spec:stuck" }], comments: [
    night({ status: "stuck", pr: 9, reason: "crucial (data): drop the column?" }, "2026-12-08T10:00:00Z"),
  ] }] }] });
  const { out, doc } = snapshotRun(input, body);
  assert.equal(out.status, 0, out.stderr);
  const [d] = doc.decisions;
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

test("pass: the tools are exactly the plugin's scripts, gh api, Read and edits in tmp: no MCP, ToolSearch or ArtifactData", () => {
  // Headless claude -p loads no artifact database tools, so the pass names none and adds no
  // MCP tool or ToolSearch in their place.
  assert.deepEqual(TOOLS, [
    "Bash(node /p/skills/shift/scripts/shift.mjs:*)",
    "Bash(node /p/skills/day-shift/scripts/mac-runner.mjs:*)",
    "Bash(node /p/skills/day-shift/scripts/day-shift.mjs:*)",
    "Bash(gh api:*)",
    "Read",
    "Edit(//h/.ship/shift/tmp/**)",
  ]);
  for (const t of TOOLS) assert.doesNotMatch(t, /ArtifactData|ToolSearch|^mcp__/, t);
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

test("job: PATH begins with the real folder of an fnm-style symlinked node, then the installing shell's PATH", () => {
  // fnm puts node in a per-shell folder (fnm_multishells/<pid>_<ms>/bin) that is a symlink into
  // the installed version, and cleans it up later: the job must name the real folder.
  const real = dirname(realpathSync(process.execPath));
  const shell = join(mkdtempSync(join(tmpdir(), "shift-fnm-")), "fnm_multishells", "4242_1700000000000");
  mkdirSync(shell, { recursive: true });
  symlinkSync(real, join(shell, "bin"));
  const node = join(shell, "bin", "node");
  const dirs = shiftDirs({ SHIP_HOME: "/h/.ship", HOME: "/h" });
  const j = jobFor(dirs, { PATH: `${join(shell, "bin")}:/opt/homebrew/bin:/usr/bin:/bin`, HOME: "/h" }, node);
  assert.deepEqual(j.env, { PATH: `${real}:${join(shell, "bin")}:/opt/homebrew/bin:/usr/bin:/bin`, HOME: "/h" });
  // No PATH in the installing shell: node's folder, then the system's.
  assert.equal(jobFor(dirs, { HOME: "/h" }, node).env.PATH, `${real}:/usr/bin:/bin:/usr/sbin:/sbin`);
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
  const out = spawnSync("/bin/sh", [join(dir, "pass.sh")], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", SHIP_HOME: join(dir, "ship"), SHIP_NO_NOTIFY: "1" } });
  if (out.status === 0) return; // a Mac whose Keychain has the item: nothing to check here
  assert.match(out.stderr, /no shift token in the Keychain/);
  assert.throws(() => readFileSync(join(dir, "ran")));
  // It records the missing token, which notifies the owner and holds the next passes' starts.
  assert.equal(JSON.parse(readFileSync(join(dir, "ship", "shift", "notified.json"), "utf8")).token.state, "missing");
});

test("wrapper: records a missing token with node's and shift.mjs's absolute paths, the token never named", () => {
  const sh = renderWrapper({ claude: "/c/claude", dir: "/d", node: "/n/node", script: "/p/shift.mjs" });
  assert.match(sh, /^  '\/n\/node' '\/p\/shift\.mjs' token --missing >\/dev\/null 2>&1$/m);
  assert.throws(() => renderWrapper({ claude: "/c/claude", dir: "/d", node: "node" }), /absolute/);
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
  spawnSync(process.execPath, [script, ...argv], { encoding: "utf8", env: { ...process.env, SHIP_HOME: home, HOME: user } });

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
  // The node that ran install, symlinks resolved, comes first; the shell's PATH follows.
  assert.equal(p.EnvironmentVariables.PATH, `${dirname(realpathSync(process.execPath))}:${process.env.PATH}`);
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

test("pass: the tools allow the green steps through shift.mjs, and still no git or claude", () => {
  for (const cmd of ["node /p/skills/shift/scripts/shift.mjs green-plan", "node /p/skills/shift/scripts/shift.mjs green-start --repo acme/app --pr 7"]) assert.ok(passAllows(cmd), cmd);
  for (const cmd of ["git push origin HEAD:refs/heads/spec/7-x", "claude -p /ship:shift green acme/app#7"]) assert.equal(passAllows(cmd), false, cmd);
});

test("cli: green-plan, dispatched to green.mjs, starts and re-runs nothing while the token fails", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-green-hold-"));
  mkdirSync(join(home, "shift"), { recursive: true });
  writeFileSync(join(home, "shift", "notified.json"), JSON.stringify({ token: { state: "expired", since: "2026-12-08T00:00:00Z", why: "401" } }));
  const out = spawnSync("node", [script, "green-plan"], { encoding: "utf8", env: { ...process.env, SHIP_HOME: home }, input: JSON.stringify({ repos: [] }) });
  assert.equal(out.status, 0, out.stderr);
  const plan = JSON.parse(out.stdout);
  assert.deepEqual([plan.start, plan.rerun, plan.token], [[], [], "expired"]);
});
