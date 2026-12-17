#!/usr/bin/env node
// build-spec's environment check: proves a build has what the project's Build environment section of
// docs/agents/shipping.md says it needs, before anything touches the spec.
//
//   environment-check.mjs run < shipping.md
//       Reads the section with parseBuildEnvironment below, runs each Check command in bash
//       (in the current directory). When one fails, runs every Setup command once, in order, then every
//       Check again. Prints:
//         {"result": "passed"|"failed"|"skipped", "checks": [{command, ok}], "setup": [{command, ok}] | null,
//          "failed": {tool, command, last} | null, "warnings": [...]}
//       "skipped": the file has no Build environment section, and nothing ran. "last" is the failing check's
//       last output line, scrubbed (see scrub). Exit 0 for passed or skipped, 1 for failed.
//   environment-check.mjs environment < shipping.md
//       Prints the Build environment section as parseBuildEnvironment reads it: {declared, image, setup, check, warnings}.
//   environment-check.mjs comment [--mode build|resume|adjust] [--pr <n>] [--adjust <n>] < result.json
//       Prints the spec's `environment` status comment for a failed result (the `run` output):
//         <!-- night-shift {"status":"environment","mode":…,"host":…,"pr":…,"reason":"<tool>: <command> failed","tool":"<tool>","command":"<command>","output":"<last>","decisions":0,"rounds":0[,"adjust":<pr>]} -->
//         night-shift: environment failure: `<command>` failed. Last output: <last>. <what happens next, by mode>
//       The JSON is built by JSON.stringify, with every `--` written `-\u002d`, so nothing in it can close the
//       comment and JSON.parse still reads it back. `tool` and `command` repeat the reason's parts as fields. host is
//       always cloud (builds run only in the cloud); --mode defaults to adjust with --adjust, else build.
//   environment-check.mjs labels <label>...
//       A build's relabel for one spec of the chain after an environment failure, given the spec's labels:
//       {"remove": [spec:ready, spec:building, spec:waiting, as it carries them], "add": ["spec:stuck"] or []}.
//       The check runs before the build relabels the spec spec:building, so it is still spec:ready.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const MAX = 200;

// A `## <heading>` section of a Markdown body, without its heading, or null when there is none.
export function section(body = "", heading) {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

// shipping.md's "## Build environment" section: what a build of the project needs.
//   declared      whether the section is there; without it, no environment is declared.
//   image         the container image Setup pulls, or null.
//   setup, check  the commands that install the toolchains, and those that prove each works.
// Lines are read only inside the section. A missing line, or "none", takes its default; an unreadable
// one too, with a warning. Commands are the non-blank backticked spans of their line; when a line comes
// twice, the last one with commands counts. Lines older templates wrote (Builds, Mac builds at once,
// Mac only) are ignored.
export const ENVIRONMENT_DEFAULTS = Object.freeze({ declared: false, image: null });

// A Build environment line: an optional bullet, the label with optional bold around it or its colon,
// then the value as written (so a "**" inside a command stays). The committed cloud-setup.sh reads
// Image and Setup with the same grammar.
const ENVIRONMENT_LINE = /^\s*(?:[-*]\s*)?(?:\*\*)?(Image|Setup|Check)(?:\*\*)?:(?:\*\*)?\s*(.*?)\s*$/i;
// An Image cloud-setup.sh will pull: a name, never shell (setup-ship's detect.mjs proposes the same).
const IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;

const commands = (value) => [...value.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
const isNone = (value) => /^(none|-)?\.?$/i.test(value.trim());

export function parseBuildEnvironment(shippingMd = "") {
  const out = { ...ENVIRONMENT_DEFAULTS, setup: [], check: [], warnings: [] };
  const body = section(shippingMd, "Build environment");
  if (body === null) return out;
  out.declared = true;
  for (const raw of body.split("\n")) {
    const m = raw.match(ENVIRONMENT_LINE);
    if (!m) continue;
    const [, name, value] = m;
    const key = name.toLowerCase();
    const unreadable = () => out.warnings.push(`unreadable "${name}" line (${raw.trim()}); using none`);
    if (key === "image") {
      const [image] = commands(value);
      if (image && IMAGE_NAME.test(image)) out.image = image;
      else if (image || !isNone(value)) unreadable();
    } else {
      const found = commands(value);
      if (found.length) out[key] = found;
      else if (!isNone(value)) unreadable();
    }
  }
  return out;
}

// The program a command runs: its first word after env assignments, `sudo` and `env`, without its path.
export function toolOf(command = "") {
  const words = String(command).trim().split(/\s+/).filter(Boolean);
  const word = words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && w !== "sudo" && w !== "env");
  return word ? word.split("/").pop() : "unknown";
}

// The last non-empty line of a command's output, trimmed.
export function lastLine(output) {
  const lines = String(output ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.at(-1) ?? "(no output)";
}

// Untrusted output made safe for a status comment: one line of at most about 200 characters, token- and
// credential-shaped text replaced by [redacted], and `--` written `- -`.
export function scrub(text = "") {
  let s = String(text)
    .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bglpat-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bnpm_[A-Za-z0-9]{20,}/g, "[redacted]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(x-access-token):[^@\s]*@/g, "$1:[redacted]@")
    .replace(/(:\/\/)[^\s/@:]+:[^\s/@]+@/g, "$1[redacted]@")
    // KEY=value, key: value and "key": "value", for any key naming a token, key, secret or password.
    .replace(
      /(["']?\b[A-Za-z0-9_-]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(?!\[redacted\])("[^"]*"|'[^']*'|\S+)/gi,
      "$1[redacted]",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > MAX) s = s.slice(0, MAX) + "…";
  while (s.includes("--")) s = s.replace(/--/g, "- -");
  return s;
}

// Runs the checks with run(command) -> {code, output}. env is parseBuildEnvironment's result.
export function checkEnvironment(env, run) {
  const warnings = env?.warnings ?? [];
  if (!env?.declared) return { result: "skipped", checks: [], setup: null, failed: null, warnings };
  const checkAll = () => (env.check ?? []).map((command) => ({ command, ...run(command) }));
  let checks = checkAll();
  let setup = null;
  if (checks.some((c) => c.code !== 0)) {
    setup = (env.setup ?? []).map((command) => ({ command, ok: run(command).code === 0 }));
    checks = checkAll();
  }
  const bad = checks.find((c) => c.code !== 0);
  return {
    result: bad ? "failed" : "passed",
    checks: checks.map(({ command, code }) => ({ command, ok: code === 0 })),
    setup,
    failed: bad ? { tool: toolOf(bad.command), command: bad.command, last: scrub(lastLine(bad.output)) } : null,
    warnings,
  };
}

// What happens next, by mode. A build's spec goes to spec:stuck, not spec:ready: relabelling it spec:ready would
// fire the build routine again into the same failure.
const MODES = {
  build: "Nothing was built; the spec is now `spec:stuck`: fix the cloud environment's setup (or `shipping.md`'s Build environment), then relabel it `spec:ready`.",
  resume: "Nothing was changed; the spec stays `spec:stuck`, and the next resume retries once the environment has the tool.",
  adjust: "Nothing was changed; the PR keeps `changes-requested`, and the next adjust retries once the environment has the tool.",
};

// A build's environment failure moves a spec of the chain to spec:stuck whatever its label: the check runs
// before the spec:ready → spec:building relabel. → {remove, add}.
const PRE_BUILD = ["spec:ready", "spec:building", "spec:waiting"];
export function environmentLabels(labels = []) {
  return { remove: PRE_BUILD.filter((l) => labels.includes(l)), add: labels.includes("spec:stuck") ? [] : ["spec:stuck"] };
}

// The spec's `environment` status comment for a failed check result. mode is the run's: build (the default),
// resume or adjust (the default when adjust, the adjusted PR, is given).
export function environmentComment(result, { pr = null, adjust, mode } = {}) {
  if (result?.result !== "failed" || !result.failed) throw new Error("environmentComment needs a failed result");
  mode ??= adjust != null ? "adjust" : "build";
  if (!Object.hasOwn(MODES, mode)) throw new Error(`mode must be build, resume or adjust, not "${mode}"`);
  if ((mode === "adjust") !== (adjust != null)) throw new Error("--adjust <pr> goes with mode adjust, and only with it");
  const { tool, command, last } = result.failed;
  const output = scrub(last);
  const next = MODES[mode];
  const json = { status: "environment", mode, host: "cloud", pr: pr ?? null, reason: `${tool}: ${command} failed`, tool, command, output, decisions: 0, rounds: 0 };
  if (adjust != null) json.adjust = adjust;
  const marker = JSON.stringify(json).replace(/--/g, "-\\u002d");
  const sentence = `night-shift: environment failure: \`${command.replace(/`/g, "'")}\` failed. Last output: ${output.replace(/`/g, "'")}. ${next}`;
  return `<!-- night-shift ${marker} -->\n${sentence}\n`;
}

function bash(command) {
  const r = spawnSync("bash", ["-c", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`;
  return { code: r.status ?? 1, output };
}

function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function number(value, name) {
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`${name} must be a number`);
  return Number(value);
}

function main([command, ...args]) {
  const stdin = () => readFileSync(0, "utf8");
  if (command === "run") {
    const result = checkEnvironment(parseBuildEnvironment(stdin()), bash);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return result.result === "failed" ? 1 : 0;
  }
  if (command === "environment") {
    process.stdout.write(JSON.stringify(parseBuildEnvironment(stdin()), null, 2) + "\n");
    return 0;
  }
  if (command === "labels") {
    process.stdout.write(JSON.stringify(environmentLabels(args)) + "\n");
    return 0;
  }
  if (command === "comment") {
    const result = JSON.parse(stdin());
    process.stdout.write(
      environmentComment(result, {
        pr: number(flag(args, "--pr"), "--pr"),
        adjust: number(flag(args, "--adjust"), "--adjust"),
        mode: flag(args, "--mode"),
      }),
    );
    return 0;
  }
  process.stderr.write("usage: environment-check.mjs run|environment < shipping.md | comment [--mode build|resume|adjust] [--pr <n>] [--adjust <n>] < result.json | labels <label>...\n");
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`environment-check: ${e.message}\n`);
    process.exitCode = 2;
  }
}
