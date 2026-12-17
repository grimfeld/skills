// node --test skills/shift/scripts/routines.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BUILDER_MODEL, bootstrapPrompt, routineBody, routineName, webhookBody } from "./routines.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIFT = join(HERE, "shift.mjs");
const SHIPPING = "## Shift\n\n- **Cloud environment:** `env_01Abc` (Default)\n";

test("routines: a build routine runs the build prompt in the repo's cloud environment, with no connectors", () => {
  const b = routineBody({ repo: "acme/app", kind: "build", shipping: SHIPPING, uuid: "u-1" });
  assert.equal(b.name, "ship-build-app");
  assert.equal(b.enabled, true);
  assert.equal(b.clear_mcp_connections, true);
  assert.equal(b.job_config.ccr.environment_id, "env_01Abc");
  assert.deepEqual(b.job_config.ccr.session_context, {
    allowed_tools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Skill", "Agent", "ToolSearch", "WebFetch"],
    model: BUILDER_MODEL,
    sources: [{ git_repository: { url: "https://github.com/acme/app" } }],
  });
  const [event] = b.job_config.ccr.events;
  assert.equal(event.data.uuid, "u-1");
  assert.equal(event.data.message.role, "user");
  assert.equal(event.data.message.content, bootstrapPrompt("build"));
  assert.match(event.data.message.content, /curl -fsSL https:\/\/raw\.githubusercontent\.com\/grimfeld\/swe-factory\/main\/plugin\/skills\/shift\/templates\/build-trigger\.md/);
  // The template it fetches holds the guard.
  const template = readFileSync(join(HERE, "..", "templates", "build-trigger.md"), "utf8");
  assert.match(template, /\$CCR_TRIGGER_ISSUE_NUMBER/);
  assert.match(template, /the last label added was `spec:ready`/);
});

test("routines: a land routine runs the land prompt; a Model line overrides the model", () => {
  const b = routineBody({ repo: "acme/app", kind: "land", shipping: SHIPPING + "- **Model:** `claude-sonnet-5-5`\n" });
  assert.equal(b.name, "ship-land-app");
  assert.equal(b.job_config.ccr.session_context.model, "claude-sonnet-5-5");
  assert.match(b.job_config.ccr.events[0].data.message.content, /templates\/land-trigger\.md/);
  const template = readFileSync(join(HERE, "..", "templates", "land-trigger.md"), "utf8");
  assert.match(template, /skills\/land\/SKILL\.md/);
  assert.match(template, /the last label added was `ship`/);
});

test("routines: refusals: no Cloud environment, a bad repo, a bad kind", () => {
  assert.throws(() => routineBody({ repo: "acme/app", kind: "build", shipping: "nothing" }), /no Cloud environment in shipping\.md/);
  assert.throws(() => routineBody({ repo: "acme app", kind: "build", shipping: SHIPPING }), /owner\/repo/);
  assert.throws(() => routineBody({ repo: "acme/app", kind: "deploy", shipping: SHIPPING }), /kind must be/);
  assert.equal(routineName("acme/app", "land"), "ship-land-app");
});

test("routines: the webhooks fire on a labelled issue carrying spec:ready, and a labelled PR carrying ship", () => {
  assert.deepEqual(webhookBody({ repo: "acme/app", kind: "build", routine: "trig_01Abcdefgh" }), {
    hook_type: "app", source: "github", scope_id: "github.com/acme/app", events: ["issues.labeled"], routine_trigger_id: "trig_01Abcdefgh",
    filter: { clauses: [{ field: "issue.labels", op: "FILTER_OP_IN", values: ["spec:ready"] }] },
  });
  const land = webhookBody({ repo: "acme/app", kind: "land", routine: "trig_01Abcdefgh" });
  assert.deepEqual(land.events, ["pull_request.labeled"]);
  assert.deepEqual(land.filter.clauses, [{ field: "pr.labels", op: "FILTER_OP_IN", values: ["ship"] }]);
  assert.throws(() => webhookBody({ repo: "acme/app", kind: "build", routine: "nope" }), /routine id/);
});

test("cli: routine-body and webhook-body print the bodies", () => {
  const dir = mkdtempSync(join(tmpdir(), "routines-"));
  writeFileSync(join(dir, "s.md"), SHIPPING);
  const r = spawnSync("node", [SHIFT, "routine-body", "--repo", "acme/app", "--kind", "build", "--shipping", join(dir, "s.md")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).name, "ship-build-app");
  const w = spawnSync("node", [SHIFT, "webhook-body", "--repo", "acme/app", "--kind", "land", "--routine", "trig_01Abcdefgh"], { encoding: "utf8" });
  assert.equal(w.status, 0, w.stderr);
  assert.equal(JSON.parse(w.stdout).routine_trigger_id, "trig_01Abcdefgh");
  assert.notEqual(spawnSync("node", [SHIFT, "routine-body", "--repo", "acme/app", "--kind", "build"], { encoding: "utf8" }).status, 0);
});
