// node --test skills/day-shift/scripts/day-shift.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseThresholds, parseBuildEnvironment, ENVIRONMENT_DEFAULTS, classify, exclusion, readDeclined, addDeclined, localMorning, DEFAULTS } from "./day-shift.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "day-shift.mjs");
const run = (argv, input = "") => JSON.parse(execFileSync("node", [script, ...argv], { input, encoding: "utf8" }));

const dispatch = (shift, created_at) => ({
  body: `<!-- night-shift {"status":"dispatched",${shift ? `"shift":"${shift}",` : ""}"routine":"r","session":"s"} -->\nnight-shift: building.`,
  created_at,
  author_association: "OWNER",
});
const status = (created_at) => ({ body: '<!-- night-shift {"status":"ready","pr":9} -->\nnight-shift: ready', created_at, author_association: "OWNER" });
const sliced = (estimate) => `## Problem\n\nx\n\n## Slicing\n\n- **Estimate:** ${estimate} (basis: #40)\n- **Decision:** one PR\n`;
const spec = (number, labels, body = "", comments = []) => ({ number, title: `Spec ${number}`, labels, body, comments });

// --- thresholds

test("thresholds: both lines present, as the template writes them", () => {
  const md = "## Day builds\n\n- **Day shift:** ≤300 lines, 2 behaviours\n- **Day shift builders:** 3\n";
  assert.deepEqual(parseThresholds(md), { lines: 300, behaviours: 2, builders: 3, warnings: [] });
});

test("thresholds: plain lines, singular behaviour and <= are read too", () => {
  assert.deepEqual(parseThresholds("Day shift: <=120 lines, 1 behaviour\nDay shift builders: 1"),
    { lines: 120, behaviours: 1, builders: 1, warnings: [] });
});

test("thresholds: absent lines take the defaults, without a warning", () => {
  assert.deepEqual(parseThresholds("# Shipping\n\nNothing about days.\n"), { ...DEFAULTS, warnings: [] });
  assert.deepEqual(run(["thresholds"], ""), { ...DEFAULTS, warnings: [] });
});

test("thresholds: malformed lines take the defaults, with a warning each", () => {
  const out = parseThresholds("- **Day shift:** small ones only\n- **Day shift builders:** lots\n");
  assert.equal(out.lines, 200);
  assert.equal(out.behaviours, 1);
  assert.equal(out.builders, 2);
  assert.equal(out.warnings.length, 2);
  assert.match(out.warnings[0], /Day shift/);
  assert.equal(parseThresholds("Day shift builders: 0").builders, 2);
});

// --- build environment

const checks = (...cmds) => `## Checks\n\nRequired on \`main\`: \`check\`, and \`ship\`.\n\nRun locally before marking a PR ready: ${cmds.map((c) => `\`${c}\``).join(", ")}\n`;
const environment = (...lines) => `## Build environment\n\nWhat a build needs.\n\n${lines.map((l) => `- ${l}`).join("\n")}\n\n## Spec labels\n\n- **Setup:** \`not this one\`\n`;

test("environment: a full section, as the template writes it", () => {
  const md = checks("npm test", "cargo tauri build") + "\n" + environment(
    "**Builds:** `mac`",
    "**Mac builds at once:** 2",
    "**Image:** `ghcr.io/acme/build:1`",
    "**Setup:** `rustup toolchain install stable`, `npm ci`",
    "**Check:** `cargo --version`, `npx cypress verify`",
    "**Mac only:** `cargo tauri build`",
  );
  assert.deepEqual(parseBuildEnvironment(md), {
    declared: true,
    builds: "mac",
    macBuildsAtOnce: 2,
    image: "ghcr.io/acme/build:1",
    setup: ["rustup toolchain install stable", "npm ci"],
    check: ["cargo --version", "npx cypress verify"],
    macOnly: ["cargo tauri build"],
    localChecks: ["npm test", "cargo tauri build"],
    macOnlyNotLocal: [],
    warnings: [],
  });
});

test("environment: none values and missing lines take the defaults, without a warning", () => {
  const out = parseBuildEnvironment(checks("npm test") + environment("**Image:** none", "**Setup:** none", "**Mac only:** none"));
  assert.deepEqual(out, { ...ENVIRONMENT_DEFAULTS, declared: true, setup: [], check: [], macOnly: [], localChecks: ["npm test"], macOnlyNotLocal: [], warnings: [] });
  assert.equal(out.builds, "cloud");
  assert.equal(out.macBuildsAtOnce, 1);
  assert.equal(out.image, null);
  assert.deepEqual(out.setup, []);
});

test("environment: no section means no environment declared", () => {
  const out = parseBuildEnvironment(checks("npm test") + "\n- **Setup:** `elsewhere`\n");
  assert.equal(out.declared, false);
  assert.deepEqual(out.setup, []);
  assert.equal(out.builds, "cloud");
  assert.deepEqual(out.warnings, []);
  assert.deepEqual(parseBuildEnvironment().localChecks, []);
});

test("environment: a Mac only command not among the local checks is reported", () => {
  const out = parseBuildEnvironment(checks("npm test") + environment("**Mac only:** `npm test`, `cargo tauri build`"));
  assert.deepEqual(out.macOnly, ["npm test", "cargo tauri build"]);
  assert.deepEqual(out.macOnlyNotLocal, ["cargo tauri build"]);
  assert.match(out.warnings.join("\n"), /cargo tauri build/);
});

test("environment: a ** glob inside a command is kept whole", () => {
  const glob = 'npx prettier --check "**/*.md"';
  const out = parseBuildEnvironment(checks(glob) + environment(`**Mac only:** \`${glob}\``, `**Setup:** \`ls **/*.rs\``));
  assert.deepEqual(out.macOnly, [glob]);
  assert.deepEqual(out.macOnlyNotLocal, []);
  assert.deepEqual(out.setup, ["ls **/*.rs"]);
  assert.deepEqual(out.warnings, []);
});

test("environment: unreadable lines take the defaults, with a warning each", () => {
  const out = parseBuildEnvironment(environment(
    "**Builds:** sometimes",
    "**Mac builds at once:** 0",
    "**Image:** whatever we have",
    "**Setup:** install everything",
  ));
  assert.equal(out.builds, "cloud");
  assert.equal(out.macBuildsAtOnce, 1);
  assert.equal(out.image, null);
  assert.deepEqual(out.setup, []);
  assert.equal(out.warnings.length, 4);
  assert.match(out.warnings[0], /Builds/);
});

test("environment: an Image that isn't an image name is unreadable", () => {
  for (const image of ["alpine;id", "a b", "-flag", "$(id)"]) {
    const out = parseBuildEnvironment(environment(`**Image:** \`${image}\``));
    assert.equal(out.image, null, image);
    assert.match(out.warnings.join("\n"), /unreadable "Image"/, image);
  }
  assert.equal(parseBuildEnvironment(environment("**Image:** `ghcr.io/acme/build@sha256:ab12`")).image, "ghcr.io/acme/build@sha256:ab12");
});

test("environment: the script reads shipping.md on stdin", () => {
  const out = run(["environment"], checks("npm test") + environment("**Check:** `node --version`"));
  assert.equal(out.declared, true);
  assert.deepEqual(out.check, ["node --version"]);
});

test("environment: this repo's shipping.md declares an environment its local checks agree with", () => {
  const md = readFileSync(join(dirname(script), "..", "..", "..", "docs", "agents", "shipping.md"), "utf8");
  const out = parseBuildEnvironment(md);
  assert.equal(out.declared, true);
  assert.deepEqual(out.warnings, []);
  for (const tool of ["node", "python3", "actionlint", "claude"]) {
    assert.ok(out.check.some((c) => c.startsWith(`${tool} `)), `a Check command for ${tool}`);
    assert.ok(out.setup.some((c) => c.includes(tool)), `a Setup command for ${tool}`);
  }
});

// --- classification

const now = "2026-11-24T12:00:00Z";

test("classify: a sliced estimate within the budget is small, over it is left for tonight", () => {
  const out = classify([
    spec(1, ["spec:ready"], sliced("~90–140 reviewable lines, 1 behaviour")),
    spec(2, ["spec:ready"], sliced("~150–230 reviewable lines, 1 behaviour")), // high end over 200
    spec(3, ["spec:ready"], sliced("~60–100 reviewable lines, 2 behaviours")), // too many behaviours
    spec(4, ["spec:ready"], sliced("~200 reviewable lines, 1 behaviour")), // exactly on the line
  ], DEFAULTS, { now });
  assert.deepEqual(out.small.map((s) => s.number), [1, 4]);
  assert.deepEqual(out.tonight.map((s) => s.number), [2, 3]);
  assert.equal(out.small[0].estimate, "~90–140 lines, 1 behaviour");
});

test("classify: the thresholds from shipping.md move the line", () => {
  const out = classify([spec(3, ["spec:ready"], sliced("~60–100 reviewable lines, 2 behaviours"))],
    parseThresholds("Day shift: ≤150 lines, 2 behaviours"), { now });
  assert.deepEqual(out.small.map((s) => s.number), [3]);
});

test("classify: an unsliced spec is judged from its Size section", () => {
  const out = classify([
    spec(5, ["spec:ready"], "## Size\n\nSmall: one PR.\n\n## Open questions\n\nNone"),
    spec(6, ["spec:ready"], "## Size\n\nA new skill with a script and tests. One PR.\n"),
    spec(7, ["spec:ready"], "## Size\n\nSmall, but two PRs.\n"),
    spec(8, ["spec:ready"], "## Problem\n\nNo size at all.\n"),
  ], DEFAULTS, { now });
  assert.deepEqual(out.small.map((s) => [s.number, s.sliced, s.estimate]), [[5, false, "not sliced yet"]]);
  assert.deepEqual(out.tonight.map((s) => s.number), [6, 7, 8]);
});

test("classify: only spec:ready specs; a fresh dispatch counts as dispatched, an old one doesn't", () => {
  const body = sliced("~50–80 reviewable lines, 1 behaviour");
  const out = classify([
    spec(10, ["spec:building"], body),
    spec(11, ["spec:ready"], body, [dispatch("day", "2026-11-24T11:30:00Z")]),
    spec(12, ["spec:ready"], body, [dispatch("night", "2026-11-20T22:00:00Z"), status("2026-11-21T03:00:00Z")]),
  ], DEFAULTS, { now });
  assert.deepEqual(out.dispatched.map((s) => s.number), [11]);
  assert.deepEqual(out.small.map((s) => s.number), [12]);
});

test("classify: a dispatch that ended in an environment failure isn't in flight", () => {
  const body = sliced("~50–80 reviewable lines, 1 behaviour");
  const environment = (created_at, author_association = "OWNER") => ({
    body: '<!-- night-shift {"status":"environment","host":"cloud","pr":null,"reason":"node: node --version failed","output":"x","decisions":0,"rounds":0} -->\nnight-shift: environment failure',
    created_at, author_association,
  });
  const out = classify([
    spec(13, ["spec:ready"], body, [dispatch("day", "2026-11-24T11:30:00Z"), environment("2026-11-24T11:34:00Z")]),
    spec(14, ["spec:ready"], body, [environment("2026-11-24T09:00:00Z"), dispatch("day", "2026-11-24T11:30:00Z")]),
    spec(15, ["spec:ready"], body, [dispatch("day", "2026-11-24T11:30:00Z"), environment("2026-11-24T11:34:00Z", "NONE")]),
  ], DEFAULTS, { now });
  assert.deepEqual(out.small.map((s) => s.number), [13]); // ended: proposed again
  assert.deepEqual(out.dispatched.map((s) => s.number), [14, 15]); // a newer dispatch, or a forged status, keeps it in flight
});

test("classify: a declined spec is set aside, not proposed", () => {
  const body = sliced("~50–80 reviewable lines, 1 behaviour");
  const out = classify([spec(20, ["spec:ready"], body), spec(21, ["spec:ready"], body)], DEFAULTS, { now, declined: [21] });
  assert.deepEqual(out.small.map((s) => s.number), [20]);
  assert.deepEqual(out.declined.map((s) => s.number), [21]);
});

test("classify CLI reads shipping.md and the declined file", () => {
  const dir = mkdtempSync(join(tmpdir(), "day-shift-"));
  writeFileSync(join(dir, "shipping.md"), "- **Day shift:** ≤100 lines, 1 behaviour\n");
  writeFileSync(join(dir, "declined.json"), JSON.stringify({ date: "2026-11-24", specs: [31] }));
  const specs = [
    spec(30, ["spec:ready"], sliced("~50–80 reviewable lines, 1 behaviour")),
    spec(31, ["spec:ready"], sliced("~50–80 reviewable lines, 1 behaviour")),
    spec(32, ["spec:ready"], sliced("~90–140 reviewable lines, 1 behaviour")),
  ];
  const out = run(["classify", "--shipping", join(dir, "shipping.md"), "--declined", join(dir, "declined.json"),
    "--today", "2026-11-24", "--now", now], JSON.stringify(specs));
  assert.equal(out.thresholds.lines, 100);
  assert.deepEqual(out.small.map((s) => s.number), [30]);
  assert.deepEqual(out.declined.map((s) => s.number), [31]);
  assert.deepEqual(out.tonight.map((s) => s.number), [32]);
});

// --- exclusion

const since = "2026-11-24T06:00:00Z";

test("exclusion: a day build blocks the night", () => {
  const specs = [spec(40, ["spec:building"], "", [dispatch("day", "2026-11-24T10:00:00Z")])];
  assert.deepEqual(exclusion(specs, "night"), { blocked: true, reason: "day shift is building", specs: [40] });
  assert.equal(exclusion(specs, "day", { since }).blocked, false);
});

test("exclusion: a night build blocks the day", () => {
  const specs = [spec(41, ["spec:building"], "", [dispatch("night", "2026-11-23T22:00:00Z")])];
  assert.deepEqual(exclusion(specs, "day", { since }), { blocked: true, reason: "night shift is building", specs: [41] });
  assert.equal(exclusion(specs, "night").blocked, false);
});

test("exclusion: a dispatch comment without a shift counts as night", () => {
  const specs = [spec(42, ["spec:building"], "", [dispatch(null, "2026-11-23T22:00:00Z")])];
  assert.equal(exclusion(specs, "day", { since }).blocked, true);
  assert.equal(exclusion(specs, "night").blocked, false);
});

test("exclusion: the latest dispatch decides", () => {
  const specs = [spec(43, ["spec:building"], "", [dispatch("night", "2026-11-22T22:00:00Z"), dispatch("day", "2026-11-23T09:00:00Z")])];
  assert.equal(exclusion(specs, "night").blocked, true);
  assert.equal(exclusion(specs, "day", { since }).blocked, false);
});

test("exclusion: a stale spec:stuck spec blocks neither shift", () => {
  const specs = [
    spec(44, ["spec:stuck"], "", [dispatch("night", "2026-11-20T22:00:00Z")]),
    spec(45, ["spec:stuck"], "", [dispatch("day", "2026-11-21T10:00:00Z")]),
  ];
  assert.equal(exclusion(specs, "day", { since }).blocked, false);
  assert.equal(exclusion(specs, "night").blocked, false);
});

test("exclusion: tonight's evening run having dispatched blocks the day, even once its builds are done", () => {
  const specs = [spec(46, ["spec:in-review"], "", [dispatch("night", "2026-11-24T19:30:00Z")])];
  assert.deepEqual(exclusion(specs, "day", { since }), { blocked: true, reason: "tonight's evening run has dispatched", specs: [46] });
  const yesterday = [spec(47, ["spec:in-review"], "", [dispatch("night", "2026-11-23T22:00:00Z")])];
  assert.equal(exclusion(yesterday, "day", { since }).blocked, false);
});

test("exclusion: last night's run that slipped past midnight doesn't block the day once its builds are done", () => {
  const specs = [spec(49, ["spec:in-review"], "", [dispatch("night", "2026-11-24T00:30:00Z")])];
  assert.equal(exclusion(specs, "day", { since }).blocked, false);
});

test("exclusion and classify ignore dispatch comments from people without write access", () => {
  const forged = (shift, at) => ({ ...dispatch(shift, at), author_association: "NONE" });
  const night = [spec(50, ["spec:building"], "", [dispatch("night", "2026-11-23T22:00:00Z"), forged("day", "2026-11-24T10:00:00Z")])];
  assert.equal(exclusion(night, "day", { since }).blocked, true); // the forged day comment doesn't hide the night build
  assert.equal(exclusion(night, "night").blocked, false);
  const today = [spec(51, ["spec:in-review"], "", [forged("night", "2026-11-24T19:00:00Z")])];
  assert.equal(exclusion(today, "day", { since }).blocked, false);
  const ready = [spec(52, ["spec:ready"], sliced("~50–80 reviewable lines, 1 behaviour"), [forged("day", "2026-11-24T11:50:00Z")])];
  assert.deepEqual(classify(ready, DEFAULTS, { now }).small.map((s) => s.number), [52]);
});

test("exclusion: the default cutoff is 06:00 local time today, at any hour", () => {
  const six = new Date(2026, 10, 24, 6).toISOString();
  assert.equal(localMorning(new Date(2026, 10, 24, 0, 30)), six);
  assert.equal(localMorning(new Date(2026, 10, 24, 14)), six);
});

test("exclusion CLI", () => {
  const specs = [spec(48, ["spec:building"], "", [dispatch("day", "2026-11-24T10:00:00Z")])];
  assert.deepEqual(run(["exclusion", "--side", "night"], JSON.stringify(specs)).specs, [48]);
  assert.equal(run(["exclusion", "--side", "day", "--since", since], JSON.stringify(specs)).blocked, false);
});

// --- declined file

test("declined: kept for the same day, reset the next", () => {
  const file = join(mkdtempSync(join(tmpdir(), "day-shift-")), "nested", "declined.json");
  assert.deepEqual(readDeclined(file, "2026-11-24"), []);
  assert.deepEqual(addDeclined(file, "2026-11-24", [12]), [12]);
  assert.deepEqual(addDeclined(file, "2026-11-24", ["9", 12]), [9, 12]);
  assert.deepEqual(readDeclined(file, "2026-11-24"), [9, 12]);
  assert.deepEqual(readDeclined(file, "2026-11-25"), []);
  assert.deepEqual(addDeclined(file, "2026-11-25", [14]), [14]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { date: "2026-11-25", specs: [14] });
});

test("classify: an unreadable Slicing estimate is left for tonight", () => {
  const out = classify([spec(60, ["spec:ready"], "## Slicing\n\n- **Estimate:** a few hundred lines\n")], DEFAULTS, { now });
  assert.deepEqual(out.tonight.map((s) => [s.number, s.estimate]), [[60, "estimate unreadable"]]);
});

test("declined: '#12' is read as spec 12, and anything else is refused", () => {
  const file = join(mkdtempSync(join(tmpdir(), "day-shift-")), "declined.json");
  assert.deepEqual(addDeclined(file, "2026-11-24", ["#12"]), [12]);
  assert.throws(() => addDeclined(file, "2026-11-24", ["twelve"]), /not a spec number/);
});

test("declined CLI: list and add", () => {
  const file = join(mkdtempSync(join(tmpdir(), "day-shift-")), "declined.json");
  assert.deepEqual(run(["declined", "add", "5", "--file", file, "--today", "2026-11-24"]), { date: "2026-11-24", specs: [5] });
  assert.deepEqual(run(["declined", "list", "--file", file, "--today", "2026-11-24"]), { date: "2026-11-24", specs: [5] });
  assert.deepEqual(run(["declined", "list", "--file", file, "--today", "2026-11-25"]), { date: "2026-11-25", specs: [] });
});

test("declined: an unreadable file reads as empty", () => {
  const file = join(mkdtempSync(join(tmpdir(), "day-shift-")), "declined.json");
  writeFileSync(file, "not json");
  assert.deepEqual(readDeclined(file, "2026-11-24"), []);
});

// --- Mac dispatches (#337): queued on the owner's Mac until the runner starts them

const macDispatch = (shift, created_at, id = "20261208T230102Z-0-50") => ({
  body: `<!-- night-shift ${JSON.stringify({ status: "dispatched", shift, host: "mac", record: { id, log: `~/.ship/builds/o-r/${id}.log` } })} -->\nnight-shift: queued on the Mac.`,
  created_at,
  author_association: "OWNER",
});

test("classify: a Mac dispatch stays dispatched, whatever its age, until a status follows it", () => {
  const now = "2026-12-09T12:00:00Z";
  const queued = spec(50, ["spec:ready"], sliced("~100 lines, 1 behaviour"), [macDispatch("day", "2026-12-09T08:00:00Z")]);
  assert.deepEqual(classify([queued], DEFAULTS, { now }).dispatched.map((r) => r.number), [50]);
  const reported = spec(51, ["spec:ready"], sliced("~100 lines, 1 behaviour"), [
    macDispatch("day", "2026-12-09T08:00:00Z"),
    { body: '<!-- night-shift {"status":"environment","host":"mac","pr":null,"reason":"x","output":"y","decisions":0,"rounds":0} -->\nx', created_at: "2026-12-09T08:05:00Z", author_association: "OWNER" },
  ]);
  assert.deepEqual(classify([reported], DEFAULTS, { now }).small.map((r) => r.number), [51]);
});

test("classify: a cloud dispatch over an hour old still stops counting", () => {
  const now = "2026-12-09T12:00:00Z";
  const old = spec(52, ["spec:ready"], sliced("~100 lines, 1 behaviour"), [dispatch("day", "2026-12-09T08:00:00Z")]);
  assert.deepEqual(classify([old], DEFAULTS, { now }).small.map((r) => r.number), [52]);
});

test("exclusion: a night build still queued on the Mac blocks the day, and a day one the night", () => {
  const since = "2026-12-09T06:00:00Z";
  const night = [spec(53, ["spec:ready"], "", [macDispatch("night", "2026-12-08T22:00:00Z")])];
  assert.deepEqual(exclusion(night, "day", { since }), { blocked: true, reason: "night shift is building", specs: [53] });
  assert.equal(exclusion(night, "night").blocked, false);
  const day = [spec(54, ["spec:ready"], "", [macDispatch("day", "2026-12-09T10:00:00Z")])];
  assert.deepEqual(exclusion(day, "night"), { blocked: true, reason: "day shift is building", specs: [54] });
});

test("exclusion: a Mac build that reported, or a stuck one, blocks nothing", () => {
  const since = "2026-12-09T06:00:00Z";
  const reported = [spec(55, ["spec:in-review"], "", [macDispatch("night", "2026-12-08T22:00:00Z"), status("2026-12-09T02:00:00Z")])];
  assert.equal(exclusion(reported, "day", { since }).blocked, false);
  const stuck = [spec(56, ["spec:stuck"], "", [macDispatch("night", "2026-12-08T22:00:00Z")])];
  assert.equal(exclusion(stuck, "day", { since }).blocked, false);
});
