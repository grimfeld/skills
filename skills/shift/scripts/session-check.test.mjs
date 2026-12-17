// node --test skills/shift/scripts/session-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { triggerOf, installedShip, pluginLine, report } from "./session-check.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "session-check.mjs");

test("triggerOf: only a safe repository, and a numeric issue or PR", () => {
  assert.deepEqual(triggerOf({ CCR_TRIGGER_REPO: "acme/app", CCR_TRIGGER_ISSUE_NUMBER: "12" }), { repo: "acme/app", number: 12 });
  assert.deepEqual(triggerOf({ CCR_TRIGGER_REPO: "acme/app", CCR_TRIGGER_PR_NUMBER: "x" }), { repo: "acme/app", number: null });
  assert.equal(triggerOf({ CCR_TRIGGER_REPO: "acme/app;ls" }), null);
  assert.equal(triggerOf({}), null);
});

test("installedShip and pluginLine: the installed copy when it is main, else a clone", () => {
  const text = JSON.stringify({ plugins: { "other@x": [{ installPath: "/o" }], "ship@grimfeld": [{ installPath: "/p/ship", gitCommitSha: "abc" }] } });
  const ship = installedShip(text);
  assert.deepEqual(ship, { path: "/p/ship", commit: "abc" });
  assert.equal(installedShip("not json"), null);
  assert.match(pluginLine(ship, "abc"), /: use \/p\/ship$/);
  assert.match(pluginLine(ship, ""), /main is unknown: use \/p\/ship$/);
  assert.match(pluginLine(ship, "def"), /clone main into \/tmp\/ship/);
  assert.match(pluginLine(null, "def"), /^installed: none; .*use \/tmp\/ship$/);
});

test("report: the issue's state, labels and last label, projected; a failed read says unavailable", () => {
  const env = { CCR_TRIGGER_REPO: "acme/app", CCR_TRIGGER_ISSUE_NUMBER: "12" };
  const calls = [];
  const gh = (a) => {
    calls.push(a);
    if (a[1] === "repos/acme/app/issues/12") return JSON.stringify({ state: "open", pr: false, labels: ["spec:ready"] });
    return "bug\nspec:ready";
  };
  const out = report(env, { gh, lsRemote: () => "abc", readInstalled: () => JSON.stringify({ plugins: { "ship@g": [{ installPath: "/p", gitCommitSha: "abc" }] } }) });
  assert.match(out, /- issue: \{"state":"open","pr":false,"labels":\["spec:ready"\],"last_label":"spec:ready"\}/);
  assert.match(out, /- plugin: installed \/p at abc; main is abc: use \/p/);
  assert.ok(calls.every((a) => a.includes("--jq")));
  const failed = report(env, { gh: () => { throw new Error("HTTP 401"); }, lsRemote: () => { throw new Error("offline"); }, readInstalled: () => "{}" });
  assert.match(failed, /- issue: unavailable \(HTTP 401\)/);
  assert.match(failed, /installed: none; main is unknown/);
});

test("cli: prints nothing outside a trigger session", () => {
  const env = { ...process.env };
  delete env.CCR_TRIGGER_REPO;
  const r = spawnSync("node", [script], { encoding: "utf8", env });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});
