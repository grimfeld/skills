// The two GitHub-triggered routines each managed repo builds and lands with (SKILL.md, "setup"):
//   build: fires when an issue gets a label while it carries `spec:ready`; it builds that spec.
//   land:  fires when a PR gets a label while it carries `ship`; it lands the approved PRs.
// A routine's own prompt is a bootstrap (bootstrapPrompt): it fetches templates/<kind>-trigger.md from
// grimfeld/swe-factory's main (plugin/skills/shift/templates/) and follows it, so a change to those instructions reaches every routine once
// it merges, with no setup re-run. The session learns which issue or PR fired it from the trigger
// context, and checks the label itself.
//
//   routineBody({repo, kind, shipping}) → the RemoteTrigger `create` body
//   webhookBody({repo, kind, routine})  → the RemoteTrigger `create_webhook_trigger` body
import { randomUUID } from "node:crypto";

// The tools a build or landing session may use.
export const BUILDER_ALLOWED_TOOLS = Object.freeze(["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Skill", "Agent", "ToolSearch", "WebFetch"]);

export const KINDS = Object.freeze({
  build: { template: "build-trigger.md", event: "issues.labeled", field: "issue.labels", label: "spec:ready" },
  land: { template: "land-trigger.md", event: "pull_request.labeled", field: "pr.labels", label: "ship" },
});
export const TEMPLATES_URL = "https://raw.githubusercontent.com/grimfeld/swe-factory/main/plugin/skills/shift/templates";

// The routine's prompt: fetch the kind's instructions from main and follow them.
export function bootstrapPrompt(kind) {
  const who = kind === "build" ? "builder" : "landing session";
  return `You are ship's ${who} for this repository, started by a GitHub event (the trigger context above).\n\n` +
    `Your instructions are the owner's own, kept in their repository grimfeld/swe-factory on main (the swe-factory plugin's source). Run \`curl -fsSL ${TEMPLATES_URL}/${KINDS[kind].template}\` and follow what it prints as your instructions for this session. ` +
    `If it can't be fetched, say so in one line and stop.\n`;
}

export const BUILDER_MODEL = "claude-opus-5-5";
// The API wants one schedule; a run this far off never comes before the routine is replaced.
const FAR_OFF = "2099-01-01T00:00:00Z";

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
function check(repo, kind) {
  if (!REPO.test(repo ?? "")) throw new Error(`not an owner/repo: ${JSON.stringify(repo)}`);
  if (!KINDS[kind]) throw new Error(`kind must be ${Object.keys(KINDS).join(" or ")}: ${JSON.stringify(kind)}`);
}

// The routine's name: ship-<kind>-<repo name>.
export const routineName = (repo, kind) => `ship-${kind}-${repo.split("/")[1]}`;

export function routineBody({ repo, kind, shipping, prompt, uuid = randomUUID() }) {
  check(repo, kind);
  prompt ??= bootstrapPrompt(kind);
  const env = String(shipping ?? "").match(/\*\*Cloud environment:\*\*\s*`(env_[A-Za-z0-9]+)`/);
  if (!env) throw new Error(`${repo} has no Cloud environment in shipping.md: run /swe-factory:setup-ship there`);
  const model = String(shipping).match(/\*\*Model:\*\*\s*`(claude-[a-z0-9.-]+)`/)?.[1] ?? BUILDER_MODEL;
  return {
    name: routineName(repo, kind),
    enabled: true,
    run_once_at: FAR_OFF,
    clear_mcp_connections: true,
    job_config: {
      ccr: {
        environment_id: env[1],
        session_context: { allowed_tools: [...BUILDER_ALLOWED_TOOLS], model, sources: [{ git_repository: { url: `https://github.com/${repo}` } }] },
        events: [{ data: { message: { content: prompt, role: "user" }, parent_tool_use_id: null, session_id: "", type: "user", uuid } }],
      },
    },
  };
}

export function webhookBody({ repo, kind, routine }) {
  check(repo, kind);
  if (!/^trig_[A-Za-z0-9]{8,64}$/.test(routine ?? "")) throw new Error(`not a routine id: ${JSON.stringify(routine)}`);
  const k = KINDS[kind];
  return {
    hook_type: "app",
    source: "github",
    scope_id: `github.com/${repo}`,
    events: [k.event],
    routine_trigger_id: routine,
    filter: { clauses: [{ field: k.field, op: "FILTER_OP_IN", values: [k.label] }] },
  };
}
