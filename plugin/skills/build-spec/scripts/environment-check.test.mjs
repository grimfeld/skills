// node --test skills/build-spec/scripts/environment-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { toolOf, scrub, lastLine, checkEnvironment, environmentComment, environmentLabels, parseBuildEnvironment, ENVIRONMENT_DEFAULTS } from "./environment-check.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "environment-check.mjs");
const MARKER = /<!--\s*night-shift\s+(\{[\s\S]*?\})\s*-->/;

const env = (over = {}) => ({ declared: true, setup: [], check: [], warnings: [], ...over });
// A fake runner: `results` maps a command to a list of outcomes, used in turn (the last one repeats).
const runner = (results) => {
  const calls = [];
  const seen = {};
  const run = (command) => {
    calls.push(command);
    const list = results[command] ?? [{ code: 0, output: "" }];
    const i = Math.min(seen[command] ?? 0, list.length - 1);
    seen[command] = (seen[command] ?? 0) + 1;
    return list[i];
  };
  return { run, calls };
};

test("toolOf names the program a command runs", () => {
  assert.equal(toolOf("node --version"), "node");
  assert.equal(toolOf("/usr/local/bin/actionlint --version"), "actionlint");
  assert.equal(toolOf("FOO=1 BAR=2 python3 --version"), "python3");
  assert.equal(toolOf("sudo docker run --rm img true"), "docker");
  assert.equal(toolOf("env LANG=C cargo --version"), "cargo");
  assert.equal(toolOf(""), "unknown");
});

test("lastLine takes the last non-empty line, trimmed", () => {
  assert.equal(lastLine("a\n  b  \n\n  \n"), "b");
  assert.equal(lastLine(""), "(no output)");
  assert.equal(lastLine(undefined), "(no output)");
  assert.equal(lastLine("x\r\ny\r\n"), "y");
});

test("scrub redacts token-shaped text", () => {
  const out = scrub(
    "push https://x-access-token:abc123@github.com/o/r failed with ghp_ABCdef123456 and github_pat_11AB_cd " +
      "sk-ant-api03-xyz GH_TOKEN=secretvalue API_KEY=k1 AWS_SECRET_ACCESS_KEY=s3 https://user:pass@host/x Bearer eyJhbGciOi",
  );
  for (const leaked of ["abc123", "ghp_ABC", "github_pat_11", "sk-ant", "secretvalue", "k1", "s3", "user:pass", "eyJhbG"]) {
    assert.ok(!out.includes(leaked), `${leaked} leaked in: ${out}`);
  }
  assert.match(out, /\[redacted\]/);
  assert.match(out, /GH_TOKEN=\[redacted\]/);
});

test("scrub redacts JSON and key: value secrets, AWS key ids, GitLab and npm tokens", () => {
  const out = scrub(
    '{"token": "tok val 1", "api_key":"k2"} password: hunter2 client_secret = s4 ' +
      "AKIAIOSFODNN7EXAMPLE glpat-xxxxxxxxxxxxxxxxxxxx npm_abcdefghijklmnopqrstuvwxyz0123456789",
  );
  for (const leaked of ["tok val 1", "k2", "hunter2", "s4", "AKIAIOSFODNN7EXAMPLE", "glpat-xxxx", "npm_abcdef"]) {
    assert.ok(!out.includes(leaked), `${leaked} leaked in: ${out}`);
  }
  assert.match(out, /password: \[redacted\]/);
  assert.equal(scrub("npm_config_cache is set"), "npm_config_cache is set");
});

test("scrub writes -- as - - so the text can't close an HTML comment, even in runs of dashes", () => {
  assert.equal(scrub("a --> b"), "a - -> b");
  assert.ok(!scrub("----->").includes("--"));
  assert.ok(!scrub("x --- y").includes("--"));
});

test("scrub keeps one line of about 200 characters", () => {
  const out = scrub("a\nb\tc " + "x".repeat(500));
  assert.ok(!/[\n\t]/.test(out));
  assert.ok(out.length <= 201, `length ${out.length}`);
  assert.ok(out.endsWith("…"));
  assert.equal(scrub("short"), "short");
});

test("no Build environment section: skipped, nothing runs", () => {
  const { run, calls } = runner({});
  const r = checkEnvironment(env({ declared: false }), run);
  assert.equal(r.result, "skipped");
  assert.deepEqual(calls, []);
  assert.equal(r.failed, null);
});

test("every check passes: passed, Setup not run", () => {
  const { run, calls } = runner({});
  const r = checkEnvironment(env({ setup: ["install node"], check: ["node --version", "python3 --version"] }), run);
  assert.equal(r.result, "passed");
  assert.deepEqual(calls, ["node --version", "python3 --version"]);
  assert.deepEqual(r.checks, [{ command: "node --version", ok: true }, { command: "python3 --version", ok: true }]);
  assert.equal(r.setup, null);
});

test("a declared section with no Check commands passes with no checks", () => {
  const { run, calls } = runner({});
  const r = checkEnvironment(env({ setup: ["install"] }), run);
  assert.equal(r.result, "passed");
  assert.deepEqual(r.checks, []);
  assert.deepEqual(calls, []);
});

test("a failing check runs every Setup command once, then every check again: passing after setup", () => {
  const { run, calls } = runner({ "node --version": [{ code: 127, output: "node: not found" }, { code: 0, output: "v22" }] });
  const r = checkEnvironment(env({ setup: ["install node", "install py"], check: ["node --version", "python3 --version"] }), run);
  assert.equal(r.result, "passed");
  assert.deepEqual(calls, ["node --version", "python3 --version", "install node", "install py", "node --version", "python3 --version"]);
  assert.deepEqual(r.setup, [{ command: "install node", ok: true }, { command: "install py", ok: true }]);
  assert.deepEqual(r.checks, [{ command: "node --version", ok: true }, { command: "python3 --version", ok: true }]);
});

test("a check still failing after setup: failed, naming the tool, the command and its last output line", () => {
  const { run, calls } = runner({
    "install node": [{ code: 1, output: "E: Unable to locate package nodejs" }],
    "node --version": [{ code: 127, output: "bash: line 1: node: command not found\n" }],
  });
  const r = checkEnvironment(env({ setup: ["install node"], check: ["python3 --version", "node --version"] }), run);
  assert.equal(r.result, "failed");
  assert.deepEqual(r.failed, { tool: "node", command: "node --version", last: "bash: line 1: node: command not found" });
  assert.deepEqual(r.setup, [{ command: "install node", ok: false }]);
  assert.equal(calls.filter((c) => c === "install node").length, 1, "Setup runs once");
});

test("the failure's last line is scrubbed", () => {
  const { run } = runner({ "gh --version": [{ code: 1, output: "auth ghp_SECRETSECRET --> nope" }] });
  const r = checkEnvironment(env({ check: ["gh --version"] }), run);
  assert.ok(!r.failed.last.includes("ghp_SECRET"));
  assert.ok(!r.failed.last.includes("--"));
});

const failed = { result: "failed", failed: { tool: "node", command: "node --version", last: "node: command not found" } };

test("environmentComment: the status marker, built by a serializer, then one sentence", () => {
  const text = environmentComment(failed, {});
  const json = JSON.parse(MARKER.exec(text)[1]);
  assert.deepEqual(json, { status: "environment", mode: "build", host: "cloud", pr: null, reason: "node: node --version failed", tool: "node", command: "node --version", output: "node: command not found", decisions: 0, rounds: 0 });
  const sentence = text.split("\n")[1];
  assert.match(sentence, /^night-shift: environment failure: /);
  assert.ok(sentence.includes("`node --version`"));
  assert.ok(sentence.includes("node: command not found"));
});

test("environmentComment: no `--` anywhere inside the marker, and the JSON still reads back the command", () => {
  const text = environmentComment({ result: "failed", failed: { tool: "x", command: "x --check --> y", last: "a - -> b" } }, {});
  const inner = text.slice(0, text.indexOf("-->", 4) + 3);
  assert.ok(!inner.slice(4, -3).includes("--"), inner);
  const json = JSON.parse(MARKER.exec(text)[1]);
  assert.equal(json.reason, "x: x --check --> y failed");
  assert.equal(json.command, "x --check --> y");
  assert.equal(json.host, "cloud");
});

test("environmentComment: pr and adjust when given", () => {
  const json = JSON.parse(MARKER.exec(environmentComment(failed, { pr: 41, adjust: 41 }))[1]);
  assert.equal(json.pr, 41);
  assert.equal(json.adjust, 41);
});

test("environmentComment: the mode, build by default, adjust with --adjust; the sentence follows it", () => {
  const read = (opts) => {
    const text = environmentComment(failed, opts);
    return { json: JSON.parse(MARKER.exec(text)[1]), sentence: text.split("\n")[1] };
  };
  const build = read({});
  assert.equal(build.json.mode, "build");
  assert.match(build.sentence, /now `spec:stuck`: fix the cloud environment's setup .*then relabel it `spec:ready`\.$/);
  const resume = read({ mode: "resume", pr: 9 });
  assert.equal(resume.json.mode, "resume");
  assert.match(resume.sentence, /stays `spec:stuck`/);
  const adjust = read({ pr: 41, adjust: 41 });
  assert.equal(adjust.json.mode, "adjust");
  assert.match(adjust.sentence, /keeps `changes-requested`/);
  assert.throws(() => environmentComment(failed, { mode: "rebuild" }), /mode/);
  assert.throws(() => environmentComment(failed, { mode: "adjust" }), /adjust/);
  assert.throws(() => environmentComment(failed, { mode: "resume", adjust: 41 }), /adjust/);
});

test("environmentComment refuses a result that didn't fail", () => {
  assert.throws(() => environmentComment({ result: "passed", failed: null }, {}), /failed/);
});

test("environmentLabels: a failed check moves a spec:ready spec to spec:stuck (the check runs before the relabel to spec:building)", () => {
  assert.deepEqual(environmentLabels(["spec:ready", "bug"]), { remove: ["spec:ready"], add: ["spec:stuck"] });
  assert.deepEqual(environmentLabels(["spec:building"]), { remove: ["spec:building"], add: ["spec:stuck"] });
  assert.deepEqual(environmentLabels(["spec:waiting"]), { remove: ["spec:waiting"], add: ["spec:stuck"] });
  assert.deepEqual(environmentLabels(["spec:stuck"]), { remove: [], add: [] });
});

const cli = (args, input, cwd) => spawnSync(process.execPath, [script, ...args], { input, encoding: "utf8", cwd });

test("CLI run: reads shipping.md on stdin, runs the checks in bash, prints the result; exit 1 when it fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "envcheck-"));
  const md = (check, setup = "none") =>
    `# Shipping\n\n## Build environment\n\n- **Setup:** ${setup}\n- **Check:** ${check}\n\n## Spec labels\n`;
  const ok = cli(["run"], md("`true`, `echo hi && test -d .`"), dir);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).result, "passed");

  const healed = cli(["run"], md("`test -f made`", "`touch made`"), dir);
  assert.equal(healed.status, 0, healed.stderr);
  assert.equal(JSON.parse(healed.stdout).result, "passed");

  const bad = cli(["run"], md("`missing-tool-xyz --version`"), dir);
  assert.equal(bad.status, 1, bad.stderr);
  const r = JSON.parse(bad.stdout);
  assert.equal(r.result, "failed");
  assert.equal(r.failed.tool, "missing-tool-xyz");
  assert.match(r.failed.last, /not found/);

  const none = cli(["run"], "# Shipping\n", dir);
  assert.equal(none.status, 0);
  assert.equal(JSON.parse(none.stdout).result, "skipped");
});

test("CLI comment: reads the run result on stdin and prints the comment", () => {
  const out = cli(["comment", "--pr", "7"], JSON.stringify(failed));
  assert.equal(out.status, 0, out.stderr);
  const json = JSON.parse(MARKER.exec(out.stdout)[1]);
  assert.equal(json.host, "cloud");
  assert.equal(json.pr, 7);
  assert.equal(json.mode, "build");
  const resumed = cli(["comment", "--mode", "resume", "--pr", "7"], JSON.stringify(failed));
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(MARKER.exec(resumed.stdout)[1]).mode, "resume");
  assert.equal(JSON.parse(MARKER.exec(cli(["comment", "--adjust", "7", "--pr", "7"], JSON.stringify(failed)).stdout)[1]).mode, "adjust");
  const badMode = cli(["comment", "--mode", "rebuild"], JSON.stringify(failed));
  assert.notEqual(badMode.status, 0);
});

// --- the Build environment section

const environment = (...lines) => `## Build environment\n\nWhat a build needs.\n\n${lines.map((l) => `- ${l}`).join("\n")}\n\n## Spec labels\n\n- **Setup:** \`not this one\`\n`;

test("environment: a full section, as the template writes it; older Mac lines are ignored", () => {
  const md = environment(
    "**Builds:** `mac`",
    "**Image:** `ghcr.io/acme/build:1`",
    "**Setup:** `rustup toolchain install stable`, `npm ci`",
    "**Check:** `cargo --version`, `npx cypress verify`",
    "**Mac only:** `cargo tauri build`",
  );
  assert.deepEqual(parseBuildEnvironment(md), {
    declared: true,
    image: "ghcr.io/acme/build:1",
    setup: ["rustup toolchain install stable", "npm ci"],
    check: ["cargo --version", "npx cypress verify"],
    warnings: [],
  });
});

test("environment: none values and missing lines take the defaults, without a warning", () => {
  const out = parseBuildEnvironment(environment("**Image:** none", "**Setup:** none"));
  assert.deepEqual(out, { ...ENVIRONMENT_DEFAULTS, declared: true, setup: [], check: [], warnings: [] });
});

test("environment: no section means no environment declared", () => {
  const out = parseBuildEnvironment("## Checks\n\n- **Setup:** `elsewhere`\n");
  assert.equal(out.declared, false);
  assert.deepEqual(out.setup, []);
  assert.deepEqual(out.warnings, []);
});

test("environment: a ** glob inside a command is kept whole", () => {
  const out = parseBuildEnvironment(environment("**Setup:** `ls **/*.rs`"));
  assert.deepEqual(out.setup, ["ls **/*.rs"]);
  assert.deepEqual(out.warnings, []);
});

test("environment: unreadable lines take the defaults, with a warning each", () => {
  const out = parseBuildEnvironment(environment("**Image:** whatever we have", "**Setup:** install everything"));
  assert.equal(out.image, null);
  assert.deepEqual(out.setup, []);
  assert.equal(out.warnings.length, 2);
  assert.match(out.warnings[0], /Image/);
});

test("environment: an Image that isn't an image name is unreadable", () => {
  for (const image of ["alpine;id", "a b", "-flag", "$(id)"]) {
    const out = parseBuildEnvironment(environment(`**Image:** \`${image}\``));
    assert.equal(out.image, null, image);
    assert.match(out.warnings.join("\n"), /unreadable "Image"/, image);
  }
  assert.equal(parseBuildEnvironment(environment("**Image:** `ghcr.io/acme/build@sha256:ab12`")).image, "ghcr.io/acme/build@sha256:ab12");
});

test("CLI environment: reads shipping.md on stdin", () => {
  const out = cli(["environment"], environment("**Check:** `node --version`"));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout).check, ["node --version"]);
});

test("environment: this repo's shipping.md declares an environment for every tool its checks use", () => {
  const md = readFileSync(join(dirname(script), "..", "..", "..", "..", "docs", "agents", "shipping.md"), "utf8");
  const out = parseBuildEnvironment(md);
  assert.equal(out.declared, true);
  assert.deepEqual(out.warnings, []);
  for (const tool of ["node", "python3", "actionlint", "claude"]) {
    assert.ok(out.check.some((c) => c.startsWith(`${tool} `)), `a Check command for ${tool}`);
    assert.ok(out.setup.some((c) => c.includes(tool)), `a Setup command for ${tool}`);
  }
});

test("CLI labels: prints the relabel for a spec:ready spec", () => {
  const r = cli(["labels", "spec:ready"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { remove: ["spec:ready"], add: ["spec:stuck"] });
});
