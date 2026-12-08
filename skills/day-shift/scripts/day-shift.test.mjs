// node --test skills/day-shift/scripts/day-shift.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseThresholds, parseBuildEnvironment, ENVIRONMENT_DEFAULTS, classify, exclusion, dayBuilds, readDeclined, addDeclined, localDate, localMorning, DEFAULTS, macBuildStates, logTail, chooseHost, stuckComment, trustedStatuses, inFlightDispatch, shiftInFlight, SHIFT_ENDING_STATUSES } from "./day-shift.mjs";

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

test("dayBuilds: a new session adopts specs whose in-flight dispatch is a day one made today", () => {
  const environment = (created_at, author_association = "OWNER") => ({
    body: '<!-- night-shift {"status":"environment","mode":"build","host":"cloud","pr":null,"reason":"node: node --version failed","output":"x","decisions":0,"rounds":0} -->\nnight-shift: environment failure',
    created_at, author_association,
  });
  const today = localDate(new Date("2026-11-24T12:00:00Z"));
  const specs = [
    spec(40, ["spec:building"], "", [dispatch("day", "2026-11-24T12:00:00Z")]),
    spec(41, ["spec:ready"], "", [dispatch("day", "2026-11-24T12:00:00Z"), environment("2026-11-24T12:04:00Z")]),
    spec(42, ["spec:building"], "", [dispatch("night", "2026-11-24T12:00:00Z")]),
    spec(43, ["spec:building"], "", [dispatch("day", "2026-11-20T12:00:00Z")]),
    spec(44, ["spec:stuck"], "", [dispatch("day", "2026-11-24T12:00:00Z"), environment("2026-11-24T12:04:00Z", "NONE")]),
  ];
  assert.deepEqual(dayBuilds(specs, today).map((s) => s.number), [40, 44]);
  assert.deepEqual(run(["builds", "--today", today], JSON.stringify(specs)).map((s) => s.number), [40, 44]);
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
  assert.deepEqual(exclusion(specs, "night"), { blocked: true, reason: "day shift is building", specs: [40], mac: [], records: [] });
  assert.equal(exclusion(specs, "day", { since }).blocked, false);
});

test("exclusion: a night build blocks the day", () => {
  const specs = [spec(41, ["spec:building"], "", [dispatch("night", "2026-11-23T22:00:00Z")])];
  assert.deepEqual(exclusion(specs, "day", { since }), { blocked: true, reason: "night shift is building", specs: [41], mac: [], records: [] });
  assert.equal(exclusion(specs, "night").blocked, false);
});

test("exclusion: a dispatch comment without a shift counts as night", () => {
  const specs = [spec(42, ["spec:building"], "", [dispatch(null, "2026-11-23T22:00:00Z")])];
  assert.equal(exclusion(specs, "day", { since }).blocked, true);
  assert.equal(exclusion(specs, "night").blocked, false);
});

test("exclusion: a build the always-on shift dispatched (\"shift\":\"shift\") blocks both shifts", () => {
  const building = [spec(44, ["spec:building"], "", [dispatch("shift", "2026-11-23T22:00:00Z")])];
  assert.deepEqual(exclusion(building, "night"), { blocked: true, reason: "the shift is building", specs: [44], mac: [], records: [] });
  assert.equal(exclusion(building, "day", { since }).blocked, true);
  const queued = [spec(45, ["spec:ready"], "", [macDispatch("shift", "2026-11-23T22:00:00Z", "r45")])];
  assert.deepEqual(exclusion(queued, "night"), { blocked: true, reason: "the shift is building", specs: [45], mac: [45], records: ["r45"] });
  assert.deepEqual(dayBuilds(building, "2026-11-23"), []);
});

test("exclusion: with the shift's and the other shift's builds, the reason names the other shift, in either order", () => {
  const shift = spec(46, ["spec:building"], "", [dispatch("shift", "2026-11-23T22:00:00Z")]);
  const day = spec(47, ["spec:building"], "", [dispatch("day", "2026-11-23T12:00:00Z")]);
  for (const specs of [[shift, day], [day, shift]]) {
    assert.deepEqual(exclusion(specs, "night"), { blocked: true, reason: "day shift is building", specs: specs.map((x) => x.number), mac: [], records: [] });
  }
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
  assert.deepEqual(exclusion(specs, "day", { since }), { blocked: true, reason: "tonight's evening run has dispatched", specs: [46], mac: [], records: [] });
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

test("dayBuilds: a new session adopts a Mac day build, still queued and spec:ready, by its host", () => {
  const today = localDate(new Date("2026-12-09T12:00:00Z"));
  const specs = [
    spec(57, ["spec:ready"], "", [macDispatch("day", "2026-12-09T12:00:00Z")]),
    spec(58, ["spec:building"], "", [dispatch("day", "2026-12-09T12:00:00Z")]),
    spec(59, ["spec:ready"], "", [macDispatch("night", "2026-12-09T12:00:00Z")]),
  ];
  assert.deepEqual(dayBuilds(specs, today).map(({ number, host }) => ({ number, host })), [
    { number: 57, host: "mac" },
    { number: 58, host: "cloud" },
  ]);
});

test("classify: a cloud dispatch over an hour old still stops counting", () => {
  const now = "2026-12-09T12:00:00Z";
  const old = spec(52, ["spec:ready"], sliced("~100 lines, 1 behaviour"), [dispatch("day", "2026-12-09T08:00:00Z")]);
  assert.deepEqual(classify([old], DEFAULTS, { now }).small.map((r) => r.number), [52]);
});

test("exclusion: a night build still queued on the Mac blocks the day, and a day one the night", () => {
  const since = "2026-12-09T06:00:00Z";
  const night = [spec(53, ["spec:ready"], "", [macDispatch("night", "2026-12-08T22:00:00Z")])];
  assert.deepEqual(exclusion(night, "day", { since }), { blocked: true, reason: "night shift is building", specs: [53], mac: [53], records: ["20261208T230102Z-0-50"] });
  assert.equal(exclusion(night, "night").blocked, false);
  const day = [spec(54, ["spec:ready"], "", [macDispatch("day", "2026-12-09T10:00:00Z")])];
  assert.deepEqual(exclusion(day, "night"), { blocked: true, reason: "day shift is building", specs: [54], mac: [54], records: ["20261208T230102Z-0-50"] });
});

test("exclusion: a Mac build that reported, or a stuck one, blocks nothing", () => {
  const since = "2026-12-09T06:00:00Z";
  const reported = [spec(55, ["spec:in-review"], "", [macDispatch("night", "2026-12-08T22:00:00Z"), status("2026-12-09T02:00:00Z")])];
  assert.equal(exclusion(reported, "day", { since }).blocked, false);
  const stuck = [spec(56, ["spec:stuck"], "", [macDispatch("night", "2026-12-08T22:00:00Z")])];
  assert.equal(exclusion(stuck, "day", { since }).blocked, false);
});

test("exclusion: mac names the specs that block only as queued on the Mac, so a pass on the Mac can read their records", () => {
  const since = "2026-12-09T06:00:00Z";
  const queued = spec(60, ["spec:ready"], "", [macDispatch("night", "2026-12-08T22:00:00Z")]);
  const building = spec(61, ["spec:building"], "", [macDispatch("night", "2026-12-08T22:00:00Z")]);
  assert.deepEqual(exclusion([queued], "day", { since }).mac, [60]);
  assert.deepEqual(exclusion([queued, building], "day", { since }), { blocked: true, reason: "night shift is building", specs: [60, 61], mac: [60], records: ["20261208T230102Z-0-50"] });
  // Once its crash is labelled spec:stuck with a stuck comment, it blocks no more.
  const stuck = spec(60, ["spec:stuck"], "", [...queued.comments, status("2026-12-09T08:00:00Z")]);
  assert.deepEqual(exclusion([stuck], "day", { since }), { blocked: false, reason: "", specs: [], mac: [], records: [] });
});

// --- Mac build records

const record = (over = {}) => ({
  version: 1, id: "20261208T230102Z-0-303", repo: "o/r", shift: "night", host: "mac", mode: "build",
  specs: [303], bugs: [], pr: null, seq: 0, state: "running",
  queued_at: "2026-12-08T23:01:02Z", started_at: "2026-12-08T23:01:05Z", ended_at: null,
  pid: 4242, runner_pid: 4200, session: "u", log: "/ship/builds/o-r/20261208T230102Z-0-303.log",
  worktree: "/ship/worktrees/o-r/x", exit_code: null, signal: null, error: null, ...over,
});
const report = (st, created_at, author_association = "OWNER") => ({
  body: `<!-- night-shift {"status":"${st}","host":"mac","pr":9} -->\nnight-shift: ${st}`, created_at, author_association,
});
const issue = (number, comments = []) => ({ number, comments });
const only = (out) => { assert.equal(out.length, 1); return out[0]; };

test("mac builds: a live pid with no report is running", () => {
  const b = only(macBuildStates([record()], [issue(303)], [4242]));
  assert.equal(b.state, "running");
  assert.deepEqual(b.targets, [{ number: 303, state: "running", status: null }]);
});

test("mac builds: a ready, stuck or environment comment after the start is reported, live pid or not", () => {
  for (const st of ["ready", "stuck", "environment"]) {
    for (const live of [[], [4242]]) {
      const b = only(macBuildStates([record()], [issue(303, [report(st, "2026-12-09T01:00:00Z")])], live));
      assert.equal(b.state, "reported", `${st} ${live}`);
      assert.deepEqual(b.targets, [{ number: 303, state: "reported", status: st }]);
    }
  }
});

test("mac builds: pid gone with no report is crashed, with its log", () => {
  const b = only(macBuildStates([record()], [issue(303)], []));
  assert.equal(b.state, "crashed");
  assert.equal(b.log, "/ship/builds/o-r/20261208T230102Z-0-303.log");
  assert.deepEqual(b.targets, [{ number: 303, state: "crashed", status: null }]);
});

test("mac builds: a report from before the build started doesn't count", () => {
  const b = only(macBuildStates([record()], [issue(303, [report("ready", "2026-12-07T12:00:00Z")])], []));
  assert.equal(b.state, "crashed");
});

test("mac builds: comments by people without write access are ignored", () => {
  for (const who of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", null]) {
    const b = only(macBuildStates([record()], [issue(303, [report("ready", "2026-12-09T01:00:00Z", who)])], []));
    assert.equal(b.state, "crashed", String(who));
  }
});

test("mac builds: dispatched and not-started comments are not reports", () => {
  const comments = [report("dispatched", "2026-12-09T01:00:00Z"), report("not-started", "2026-12-09T01:01:00Z")];
  assert.equal(only(macBuildStates([record()], [issue(303, comments)], [])).state, "crashed");
});

test("mac builds: an ended record is gone even if its pid was reused", () => {
  const b = only(macBuildStates([record({ state: "ended", exit_code: 1, ended_at: "2026-12-09T02:00:00Z" })], [issue(303)], [4242]));
  assert.equal(b.state, "crashed");
  assert.equal(b.exit_code, 1);
});

test("mac builds: a chain is reported only once every spec has reported", () => {
  const r = record({ specs: [303, 305] });
  const issues = [issue(303, [report("ready", "2026-12-09T01:00:00Z")]), issue(305)];
  const crashed = only(macBuildStates([r], issues, []));
  assert.equal(crashed.state, "crashed");
  assert.deepEqual(crashed.targets.map((t) => t.state), ["reported", "crashed"]);
  assert.equal(only(macBuildStates([r], issues, [4242])).state, "running");
  issues[1].comments.push(report("stuck", "2026-12-09T03:00:00Z"));
  assert.equal(only(macBuildStates([r], issues, [])).state, "reported");
});

test("mac builds: bugs and an adjust's spec are reported on their own issues; no-feedback reports an adjust", () => {
  const bugs = record({ specs: [], bugs: [{ number: 20, base: null }] });
  assert.equal(only(macBuildStates([bugs], [issue(20, [report("ready", "2026-12-09T01:00:00Z")])], [])).state, "reported");
  const adjust = record({ mode: "adjust", specs: [307], pr: 412 });
  const b = only(macBuildStates([adjust], [issue(307, [report("no-feedback", "2026-12-09T01:00:00Z")])], []));
  assert.equal(b.state, "reported");
  assert.equal(b.pr, 412);
});

test("mac builds: a queued record waits while the runner lives, and is crashed (never started) without one", () => {
  const q = record({ state: "queued", started_at: null, pid: null, runner_pid: null });
  assert.equal(only(macBuildStates([q], [issue(303)], [4200], { runner: 4200 })).state, "queued");
  const gone = only(macBuildStates([q], [issue(303)], [], { runner: 4200 }));
  assert.equal(gone.state, "crashed");
  assert.equal(gone.started, false);
});

test("mac builds: a record marked running before its claude started runs while its runner does", () => {
  const r = record({ pid: null });
  assert.equal(only(macBuildStates([r], [issue(303)], [4200])).state, "running");
  assert.equal(only(macBuildStates([r], [issue(303)], [])).state, "crashed");
});

test("mac builds: a queued record a later runner ended unbuilt is crashed, never started", () => {
  const r = record({ state: "ended", started_at: null, pid: null, runner_pid: null, ended_at: "2026-12-10T20:00:00Z", error: "runner gone before start" });
  const b = only(macBuildStates([r], [issue(303)], [4242, 4200], { runner: 4200 }));
  assert.equal(b.state, "crashed");
  assert.equal(b.started, false);
  assert.equal(b.error, "runner gone before start");
});

test("mac builds: a held record (queued, never launched) is crashed, never started, once the launch grace is over", () => {
  const held = record({ state: "held", started_at: null, pid: null, runner_pid: null });
  const b = only(macBuildStates([held], [issue(303)], [4200], { runner: 4200, now: "2026-12-08T23:11:03Z" }));
  assert.equal(b.state, "crashed");
  assert.equal(b.started, false);
  assert.deepEqual(b.targets, [{ number: 303, state: "crashed", status: null }]);
});

test("mac builds: a held record reads as queued for 10 minutes after queued_at, between start --no-run and launch (F23)", () => {
  const held = record({ state: "held", started_at: null, pid: null, runner_pid: null });
  for (const now of ["2026-12-08T23:01:02Z", "2026-12-08T23:05:00Z", "2026-12-08T23:11:01Z"]) {
    const b = only(macBuildStates([held], [issue(303)], [], { now }));
    assert.equal(b.state, "queued", now);
    assert.deepEqual(b.targets, [{ number: 303, state: "queued", status: null }]);
  }
  assert.equal(only(macBuildStates([held], [issue(303)], [], { now: "2026-12-08T23:11:03Z" })).state, "crashed");
});

test("mac builds: comments as the morning reads them (body, created_at, author_association) keep their reports", () => {
  const morning = (c) => ({ body: c.body, created_at: c.created_at, author_association: c.author_association });
  const b = only(macBuildStates([record()], [issue(303, [morning(report("ready", "2026-12-09T01:00:00Z"))])], []));
  assert.equal(b.state, "reported");
  // The morning's projected read keeps author_association: without it, every report would be dropped.
  const skill = readFileSync(join(dirname(script), "../../night-shift/SKILL.md"), "utf8");
  const read = skill.match(/issues\/<n>\/comments --jq '[^']*'/g) ?? [];
  assert.ok(read.length > 0, "the morning's comment read");
  for (const jq of read) assert.match(jq, /\{body, created_at, author_association\}/);
});

test("mac builds: --since drops older records; a missing issue reads as no report", () => {
  const old = record({ id: "old", queued_at: "2026-12-01T23:00:00Z" });
  const out = macBuildStates([old, record()], [], [], { since: "2026-12-08T12:00:00Z" });
  assert.deepEqual(out.map((b) => [b.id, b.state]), [["20261208T230102Z-0-303", "crashed"]]);
});

test("log tail: the last lines, scrubbed, each one line", () => {
  const text = ["one", "", "token ghp_abcdefABCDEF0123456789", "x".repeat(300), "end --> here"].join("\n") + "\n";
  assert.deepEqual(logTail(text, 3), ["token [redacted]", "x".repeat(200) + "…", "end - -> here"]);
  assert.deepEqual(logTail("", 5), []);
});

test("mac-builds CLI: reads the repo's records from SHIP_HOME, adds a crashed build's log tail", () => {
  const home = mkdtempSync(join(tmpdir(), "day-shift-mac-"));
  const dir = join(home, "builds", "o-r");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "a.log");
  writeFileSync(log, "building\nError: out of disk Bearer abc123\n");
  writeFileSync(join(dir, "a.json"), JSON.stringify(record({ id: "a", log, pid: 999999999, runner_pid: null, state: "ended", exit_code: 1 })));
  const issues = JSON.stringify([issue(303)]);
  const out = JSON.parse(execFileSync("node", [script, "mac-builds", "--repo", "o/r", "--lines", "5"], {
    input: issues, encoding: "utf8", env: { ...process.env, SHIP_HOME: home },
  }));
  assert.equal(out.length, 1);
  assert.equal(out[0].state, "crashed");
  assert.deepEqual(out[0].tail, ["building", "Error: out of disk Bearer [redacted]"]);
});

// --- Host choice (#308): where each spec builds

const envFailure = (host, created_at, author_association = "OWNER") => ({
  body: `<!-- night-shift ${JSON.stringify({ status: "environment", ...(host ? { host } : {}), pr: null, reason: "cargo: cargo --version failed", output: "not found", decisions: 0, rounds: 0 })} -->\nnight-shift: environment failure`,
  created_at,
  author_association,
});
const builds = (where) => parseBuildEnvironment(environment(`**Builds:** \`${where}\``));

test("host: Builds mac sends the spec to the Mac", () => {
  assert.deepEqual(chooseHost(spec(60, ["spec:ready"]), builds("mac")), { host: "mac", rule: "builds", reason: "Builds is `mac`" });
});

test("host: Builds cloud with nothing else is the cloud", () => {
  assert.deepEqual(chooseHost(spec(61, ["spec:ready"]), builds("cloud")), { host: "cloud", rule: "default", reason: "Builds is `cloud`" });
});

test("host: no Build environment section is the cloud", () => {
  const env = parseBuildEnvironment(checks("npm test"));
  assert.deepEqual(chooseHost(spec(62, ["spec:ready"]), env), { host: "cloud", rule: "default", reason: "no Build environment section" });
  assert.equal(chooseHost(spec(62, ["spec:ready"])).host, "cloud");
});

test("host: a last status `environment` from the cloud sends it to the Mac", () => {
  const s = spec(63, ["spec:ready"], "", [dispatch("night", "2026-12-08T22:00:00Z"), envFailure("cloud", "2026-12-08T22:05:00Z")]);
  assert.deepEqual(chooseHost(s, builds("cloud")), { host: "mac", rule: "environment", reason: "its last cloud build stopped on an environment failure" });
});

test("host: a status without host reads as the cloud", () => {
  const s = spec(64, ["spec:ready"], "", [envFailure(null, "2026-12-08T22:05:00Z")]);
  assert.equal(chooseHost(s, builds("cloud")).rule, "environment");
});

test("host: an environment failure on the Mac doesn't count as a cloud one", () => {
  const s = spec(65, ["spec:ready"], "", [envFailure("mac", "2026-12-08T22:05:00Z")]);
  assert.notEqual(chooseHost(s, builds("cloud")).rule, "environment");
});

test("host: only the last status counts; a later dispatch isn't a status", () => {
  const fixed = spec(66, ["spec:ready"], "", [envFailure("cloud", "2026-12-07T22:05:00Z"), status("2026-12-08T03:00:00Z")]);
  assert.equal(chooseHost(fixed, builds("cloud")).host, "cloud");
  const redispatched = spec(67, ["spec:ready"], "", [envFailure("cloud", "2026-12-07T22:05:00Z"), dispatch("night", "2026-12-08T22:00:00Z")]);
  assert.equal(chooseHost(redispatched, builds("cloud")).rule, "environment");
});

test("host: an environment comment by someone without write access is ignored", () => {
  const s = spec(68, ["spec:ready"], "", [envFailure("cloud", "2026-12-08T22:05:00Z", "NONE")]);
  assert.equal(chooseHost(s, builds("cloud")).host, "cloud");
});

test("host: a Mac only check in scope sends it to the Mac", () => {
  assert.deepEqual(chooseHost(spec(69, ["spec:ready"]), builds("cloud"), { macOnlyInScope: true }),
    { host: "mac", rule: "mac-only", reason: "a Mac only check is in scope" });
});

test("host: the rules apply in order: Builds, then environment failure, then Mac only", () => {
  const failed = spec(70, ["spec:ready"], "", [envFailure("cloud", "2026-12-08T22:05:00Z")]);
  assert.equal(chooseHost(failed, builds("mac"), { macOnlyInScope: true }).rule, "builds");
  assert.equal(chooseHost(failed, builds("cloud"), { macOnlyInScope: true }).rule, "environment");
});

test("host CLI: one row per spec, Mac only specs named by --mac-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-"));
  const shipping = join(dir, "shipping.md");
  writeFileSync(shipping, environment("**Builds:** `cloud`", "**Mac builds at once:** 1"));
  const specs = [
    spec(71, ["spec:ready"]),
    spec(72, ["spec:ready"], "", [envFailure("cloud", "2026-12-08T22:05:00Z")]),
    spec(73, ["spec:ready"]),
  ];
  const out = run(["host", "--shipping", shipping, "--mac-only", "#73"], JSON.stringify(specs));
  assert.deepEqual(out, {
    builds: "cloud",
    declared: true,
    warnings: [],
    specs: [
      { number: 71, host: "cloud", rule: "default", reason: "Builds is `cloud`" },
      { number: 72, host: "mac", rule: "environment", reason: "its last cloud build stopped on an environment failure" },
      { number: 73, host: "mac", rule: "mac-only", reason: "a Mac only check is in scope" },
    ],
  });
  assert.deepEqual(run(["host"], JSON.stringify([spec(74, ["spec:ready"])])).specs,
    [{ number: 74, host: "cloud", rule: "default", reason: "no Build environment section" }]);
});

// --- Stuck on the environment (#343)

const envFailed = (host, created_at, command, output = "not found", author_association = "OWNER") => ({
  body: `<!-- night-shift ${JSON.stringify({ status: "environment", host, pr: null, reason: `${command.split(" ")[0]}: ${command} failed`, output, decisions: 0, rounds: 0 }).replace(/--/g, "-\\u002d")} -->\nnight-shift: environment failure`,
  created_at,
  author_association,
});
const cloudThenMac = (n) => spec(n, ["spec:ready"], "", [
  dispatch("night", "2026-12-07T22:00:00Z"),
  envFailed("cloud", "2026-12-07T22:05:00Z", "cargo --version"),
  dispatch("night", "2026-12-08T22:00:00Z"),
  envFailed("mac", "2026-12-08T22:05:00Z", "cargo tauri --version"),
]);

test("stuck: cloud then Mac environment failures are stuck, whatever else applies", () => {
  const out = chooseHost(cloudThenMac(80), builds("cloud"), { macOnlyInScope: true });
  assert.deepEqual(out, { host: null, rule: "stuck", reason: "its build stopped on an environment failure in the cloud, then on the Mac" });
  assert.equal(chooseHost(cloudThenMac(80), builds("mac")).rule, "stuck");
});

test("stuck: one Mac environment failure is stuck when Builds is mac", () => {
  const s = spec(81, ["spec:ready"], "", [envFailed("mac", "2026-12-08T22:05:00Z", "xcodebuild -version")]);
  assert.deepEqual(chooseHost(s, builds("mac")), { host: null, rule: "stuck", reason: "its build stopped on an environment failure on the Mac" });
});

test("stuck: one Mac environment failure is stuck in a cloud project too: the Mac would fail again", () => {
  const s = spec(82, ["spec:ready"], "", [envFailed("mac", "2026-12-08T22:05:00Z", "xcodebuild -version")]);
  assert.equal(chooseHost(s, builds("cloud"), { macOnlyInScope: true }).rule, "stuck");
});

test("stuck: a cloud environment failure alone isn't stuck: it rebuilds on the Mac", () => {
  const s = spec(83, ["spec:ready"], "", [envFailed("cloud", "2026-12-08T22:05:00Z", "cargo --version")]);
  assert.equal(chooseHost(s, builds("cloud")).rule, "environment");
});

test("stuck: comments by people without write access are ignored", () => {
  const forgedMac = spec(84, ["spec:ready"], "", [
    envFailed("cloud", "2026-12-07T22:05:00Z", "cargo --version"),
    envFailed("mac", "2026-12-08T22:05:00Z", "cargo --version", "x", "NONE"),
  ]);
  assert.equal(chooseHost(forgedMac, builds("cloud")).rule, "environment");
  const forgedCloud = spec(85, ["spec:ready"], "", [
    envFailed("cloud", "2026-12-07T22:05:00Z", "cargo --version", "x", "CONTRIBUTOR"),
    envFailed("mac", "2026-12-08T22:05:00Z", "cargo --version"),
  ]);
  assert.equal(chooseHost(forgedCloud, builds("cloud")).reason, "its build stopped on an environment failure on the Mac");
});

const relabelled = (s) => {
  s.comments.push({ body: stuckComment(s), created_at: "2026-12-09T18:00:00Z", author_association: "OWNER" });
  return s;
};
const stuckOnMac = { host: "mac", rule: "environment", reason: "stuck on the environment; relabelled after installing on the Mac" };

test("stuck: the stuck comment ends the run; relabelled after installing on the Mac, it rebuilds on the Mac (F2)", () => {
  const s = relabelled(cloudThenMac(86));
  assert.deepEqual(chooseHost(s, builds("cloud")), stuckOnMac);
  assert.deepEqual(chooseHost(s, builds("cloud"), { macOnlyInScope: true }), stuckOnMac);
  assert.throws(() => stuckComment(s), /not stuck/, "not stuck again");
  // A Mac failure after the relabel is stuck again, alone.
  s.comments.push(dispatch("night", "2026-12-09T22:00:00Z"), envFailed("mac", "2026-12-09T22:05:00Z", "cargo --version"));
  assert.equal(chooseHost(s, builds("cloud")).reason, "its build stopped on an environment failure on the Mac");
});

test("stuck: an environment stuck comment is known by its reason or its install list; other stuck statuses aren't (F2)", () => {
  const stuckBy = (n, json) => spec(n, ["spec:ready"], "", [{ body: `<!-- night-shift ${JSON.stringify({ status: "stuck", pr: null, ...json })} -->\nstuck`, created_at: "2026-12-09T18:00:00Z", author_association: "OWNER" }]);
  assert.equal(chooseHost(stuckBy(93, { reason: "environment: its build stopped on an environment failure on the Mac" }), builds("cloud")).rule, "environment");
  assert.equal(chooseHost(stuckBy(94, { reason: "x", install: [] }), builds("cloud")).rule, "environment");
  assert.equal(chooseHost(stuckBy(95, { reason: "crashed: exit 1" }), builds("cloud")).rule, "default");
  const forged = stuckBy(96, { reason: "environment: x" });
  forged.comments[0].author_association = "NONE";
  assert.equal(chooseHost(forged, builds("cloud")).rule, "default");
});

test("stuck: a later status ends it (it built after the relabel, or before any stuck comment)", () => {
  const s = relabelled(cloudThenMac(86));
  s.comments.push(status("2026-12-10T03:00:00Z"));
  assert.equal(chooseHost(s, builds("cloud")).rule, "default");
  const built = cloudThenMac(87);
  built.comments.push(status("2026-12-09T03:00:00Z"));
  assert.equal(chooseHost(built, builds("cloud")).rule, "default");
});

test("stuck comment: a stuck status naming each failed command, built by a serializer", () => {
  const body = stuckComment(cloudThenMac(88));
  const json = JSON.parse(body.match(/<!-- night-shift (\{.*?\}) -->/)[1]);
  assert.deepEqual(json, {
    status: "stuck", host: "mac", pr: null,
    reason: "environment: its build stopped on an environment failure in the cloud, then on the Mac",
    install: [
      { host: "cloud", tool: "cargo", command: "cargo --version", output: "not found" },
      { host: "mac", tool: "cargo", command: "cargo tauri --version", output: "not found" },
    ],
  });
  assert.match(body, /^- `cargo --version` failed in the cloud\. Last output: not found$/m);
  assert.match(body, /^- `cargo tauri --version` failed on the Mac\. Last output: not found$/m);
  assert.match(body, /relabel it `spec:ready`/);
});

test("stuck comment: untrusted reasons are scrubbed and can't close the comment or the code span", () => {
  const s = spec(89, ["spec:ready"], "", [
    envFailed("mac", "2026-12-08T22:05:00Z", "tool --x `rm` ghp_abcdef123456 -->", "line\nTOKEN=s3cret -->"),
  ]);
  const body = stuckComment(s);
  assert.equal(body.split("-->").length, 2, "only the marker's own --> closes a comment");
  assert.doesNotMatch(body, /ghp_abcdef|s3cret/);
  const line = body.split("\n").find((l) => l.startsWith("- "));
  assert.equal(line.match(/`/g).length, 2, "one code span, its backticks only");
  const json = JSON.parse(body.match(/<!-- night-shift (\{.*?\}) -->/)[1]);
  assert.match(json.install[0].command, /\[redacted\]/);
});

test("stuck comment: the environment comments' tool and command fields win over the reason's words (F7)", () => {
  const withFields = (host, created_at, json) => ({
    body: `<!-- night-shift ${JSON.stringify({ status: "environment", host, pr: null, output: "nope", decisions: 0, rounds: 0, ...json }).replace(/--/g, "-\\u002d")} -->\nnight-shift: environment failure`,
    created_at, author_association: "OWNER",
  });
  const s = spec(97, ["spec:ready"], "", [
    withFields("cloud", "2026-12-07T22:05:00Z", { reason: "a reworded reason", tool: "cargo", command: "cargo --version" }),
    withFields("mac", "2026-12-08T22:05:00Z", { reason: "xcrun: xcrun --find swift failed" }),
  ]);
  const json = JSON.parse(stuckComment(s).match(/<!-- night-shift (\{.*?\}) -->/)[1]);
  assert.deepEqual(json.install, [
    { host: "cloud", tool: "cargo", command: "cargo --version", output: "nope" },
    { host: "mac", tool: "xcrun", command: "xcrun --find swift", output: "nope" },
  ]);
});

test("stuck comment: refuses a spec that isn't stuck", () => {
  assert.throws(() => stuckComment(spec(90, ["spec:ready"])), /not stuck/);
});

test("host CLI: a stuck spec has rule stuck and no host; stuck-comment prints its comment", () => {
  const specs = [cloudThenMac(91), spec(92, ["spec:ready"])];
  assert.deepEqual(run(["host"], JSON.stringify(specs)).specs[0],
    { number: 91, host: null, rule: "stuck", reason: "its build stopped on an environment failure in the cloud, then on the Mac" });
  const out = execFileSync("node", [script, "stuck-comment", "--spec", "#91"], { input: JSON.stringify(specs), encoding: "utf8" });
  assert.equal(out, stuckComment(specs[0]));
  assert.throws(() => execFileSync("node", [script, "stuck-comment", "--spec", "92"], { input: JSON.stringify(specs), stdio: "pipe" }));
});

test("day-shift step 1: a night Mac record queued seconds before its dispatch comment, never started, reads as crashed with the skill's arguments (F5)", () => {
  const home = mkdtempSync(join(tmpdir(), "day-shift-unblock-"));
  const dir = join(home, "builds", "o-r");
  mkdirSync(dir, { recursive: true });
  // start --no-run stamps the record, then the dispatch comment is posted; launch never ran.
  const id = "20261130T230102Z-0-62";
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(record({
    id, specs: [62], state: "held", queued_at: "2026-11-30T23:01:02.400Z", started_at: null, pid: null, runner_pid: null, log: join(dir, `${id}.log`),
  })));
  const queued = spec(62, ["spec:ready"], "", [macDispatch("night", "2026-11-30T23:01:07Z", id)]);
  const blocked = run(["exclusion", "--side", "day", "--since", "2026-12-09T06:00:00Z"], JSON.stringify([queued]));
  assert.deepEqual(blocked, { blocked: true, reason: "night shift is building", specs: [62], mac: [62], records: [id] });
  // The arguments day-shift's SKILL.md gives step 1's mac-builds.
  const skill = readFileSync(join(dirname(script), "../SKILL.md"), "utf8");
  assert.match(skill, /run `mac-builds --repo <owner\/name> --records <its `records`, comma-separated>`/);
  const out = JSON.parse(execFileSync("node", [script, "mac-builds", "--repo", "o/r", "--records", blocked.records.join(",")], {
    input: JSON.stringify([issue(62, queued.comments)]), encoding: "utf8", env: { ...process.env, SHIP_HOME: home },
  }));
  assert.deepEqual(out.map((b) => [b.id, b.state]), [[id, "crashed"]]);
});

test("mac builds: --records keeps only the named records, however old", () => {
  const old = record({ id: "old", queued_at: "2026-12-01T23:00:00Z" });
  const out = macBuildStates([old, record()], [], [], { ids: ["old"], since: "2026-12-08T12:00:00Z" });
  assert.deepEqual(out.map((b) => b.id), ["old"]);
});

test("exclusion: records lists the blocking Mac dispatches' record ids", () => {
  const since = "2026-12-09T06:00:00Z";
  const a = spec(63, ["spec:ready"], "", [macDispatch("night", "2026-12-08T22:00:00Z", "rec-a")]);
  const b = spec(64, ["spec:ready"], "", [macDispatch("night", "2026-12-08T22:00:00Z", "rec-a")]);
  const c = spec(65, ["spec:ready"], "", [macDispatch("night", "2026-12-08T22:30:00Z", "rec-c")]);
  assert.deepEqual(exclusion([a, b, c], "day", { since }).records, ["rec-a", "rec-c"]);
});

// --- the status reader the shift shares, and its in-flight rule

const marked = (json, created_at, author_association = "OWNER") => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\ntext`, created_at, author_association });

test("trusted statuses: write-access night-shift comments, oldest first, with a dispatch's session and record", () => {
  const all = trustedStatuses({ comments: [
    marked({ status: "ready", pr: 4 }, "2026-12-08T12:00:00Z"),
    marked({ status: "dispatched", shift: "shift", host: "mac", record: { id: "r1", log: "~/l" } }, "2026-12-08T10:00:00Z"),
    marked({ status: "dispatched", shift: "shift", session: "s9" }, "2026-12-08T13:00:00Z", "NONE"),
    { body: "<!-- night-shift {oops} -->", created_at: "2026-12-08T14:00:00Z", author_association: "OWNER" },
  ] });
  assert.deepEqual(all.map((s) => [s.status, s.shift, s.host, s.record, s.session]), [
    ["dispatched", "shift", "mac", "r1", null],
    ["ready", "night", "cloud", null, null],
  ]);
});

test("shift in flight: a dispatch is in flight until any later status ends it; inFlightDispatch ends it only on environment", () => {
  const d = marked({ status: "dispatched", shift: "shift", session: "s1" }, "2026-12-08T10:00:00Z");
  const after = (status) => ({ comments: [d, marked({ status }, "2026-12-08T11:00:00Z")] });
  assert.deepEqual(SHIFT_ENDING_STATUSES, ["ready", "stuck", "environment", "no-feedback", "not-started"]);
  assert.equal(shiftInFlight({ comments: [d] }).session, "s1");
  assert.equal(inFlightDispatch({ comments: [d] }).shift, "shift");
  for (const status of ["ready", "stuck", "no-feedback", "not-started"]) {
    // The shift frees the slot as soon as the build reports; day-shift still reads the dispatch.
    assert.equal(shiftInFlight(after(status)), null, status);
    assert.notEqual(inFlightDispatch(after(status)), null, status);
  }
  assert.equal(shiftInFlight(after("environment")), null);
  assert.equal(inFlightDispatch(after("environment")), null);
  // A status the shift doesn't know (a later night-shift one) doesn't end the build.
  assert.notEqual(shiftInFlight(after("building")), null);
});
