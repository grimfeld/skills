// node --test skills/shift/scripts/answers.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAnswerKey, decisionEntry, withDecision, answerPlan } from "./answers.mjs";
import { answerKey } from "../../dashboard/scripts/board.mjs";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const shiftScript = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");

const Q = {
  question: "Should old rows be dropped or migrated?", category: "Irreversible data changes",
  options: [{ key: "a", text: "Migrate them: keeps every row", recommended: true }, { key: "b", text: "Drop them: faster", recommended: false }],
};
const AT = "2026-12-08T11:00:00Z";

// --- the answer key

test("parseAnswerKey: the dashboard's key, with or without the collection, → repo and spec", () => {
  assert.deepEqual(parseAnswerKey(answerKey("acme/app", 12)), { repo: "acme/app", spec: 12 });
  assert.deepEqual(parseAnswerKey("acme~my.repo-2~7"), { repo: "acme/my.repo-2", spec: 7 });
});

test("parseAnswerKey: anything else is null", () => {
  for (const id of ["acme~app", "acme~app~x", "acme~app~0", "a/b~c~1", "acme~app~1~2", "answers/acme~app~", "", null, 12, "..~app~1"]) {
    assert.equal(parseAnswerKey(id), null, String(id));
  }
});

// --- an answer → an Owner decisions line

test("decisionEntry: an option is the question and the option's text, from the shift's own parse", () => {
  assert.deepEqual(decisionEntry({ option: "B", answeredAt: AT, by: "u_1" }, Q), { line: "- Should old rows be dropped or migrated?: Drop them: faster" });
});

test("decisionEntry: free text is the owner's guidance, on one line, with no markdown, comment marker or token", () => {
  const text = "Keep **both**\n\n## Heading <!-- x --> `code` [link](https://e.x) ghp_abcdefghijklmnop123";
  assert.deepEqual(decisionEntry({ text, answeredAt: AT, by: "u_1" }, Q), { line: "- Guidance: Keep both Heading x code link(https://e.x) [redacted]" });
});

test("decisionEntry: an unknown option, both or neither of option and text, blank or over-long text, or no question → not applied, with why", () => {
  for (const [doc, q] of [
    [{ option: "c", answeredAt: AT }, Q],
    [{ option: "a", text: "x", answeredAt: AT }, Q],
    [{ answeredAt: AT }, Q],
    [{ option: "a" }, Q],
    [{ text: "  <!-- -->  ", answeredAt: AT }, Q],
    [{ text: "x".repeat(2001), answeredAt: AT }, Q],
    [{ option: "a", answeredAt: AT }, null],
    [{ option: "a", answeredAt: AT }, { question: "Q?", options: [] }],
    ["nope", Q],
  ]) {
    const e = decisionEntry(doc, q);
    assert.equal(e.line, undefined, JSON.stringify(doc));
    assert.ok(e.why);
  }
});

// --- splicing it into the spec body

test("withDecision: appended at the end of an existing section, the rest of the body byte for byte", () => {
  const body = "## Problem\nx\n\n## Owner decisions\n\n- Old: yes\n\n## Size\n~10\n";
  assert.deepEqual(withDecision(body, "- Q: A"), { body: "## Problem\nx\n\n## Owner decisions\n\n- Old: yes\n- Q: A\n\n## Size\n~10\n", added: true });
});

test("withDecision: no section → one just above slice's `Below this line` comment, else at the end", () => {
  const sliced = "## Open questions\nNone\n\n<!-- Below this line, `/ship:slice` writes -->\n## Slicing\n";
  assert.equal(withDecision(sliced, "- Q: A").body, "## Open questions\nNone\n\n## Owner decisions\n\n- Q: A\n\n<!-- Below this line, `/ship:slice` writes -->\n## Slicing\n");
  assert.equal(withDecision("## Problem\nx\n\n", "- Q: A").body, "## Problem\nx\n\n## Owner decisions\n\n- Q: A\n");
});

test("withDecision: a line already there (an earlier pass applied it) isn't added twice", () => {
  const body = "## Owner decisions\n\n- Q: A\n";
  assert.deepEqual(withDecision(body, "- Q: A"), { body, added: false });
});

// --- the pass's plan

const marked = (reason) => ({ body: `<!-- night-shift ${JSON.stringify({ status: "stuck", reason })} -->\nx`, created_at: AT, author_association: "OWNER" });
const repos = [{ repo: "acme/app", stuck: [
  { number: 4, labels: [{ name: "spec:stuck" }], comments: [marked("crucial (data): drop the column?")] },
  { number: 5, labels: [{ name: "spec:stuck" }], comments: [marked("red check after 2 fix rounds")] },
] }];
const builds = [
  { repo: "acme/app", number: 4, host: "cloud", session: "s1", pr: 9, state: "stuck" },
  { repo: "acme/app", number: 5, host: "mac", record: { id: "r", log: "l" }, pr: 10, state: "stuck" },
];
const doc = { option: "a", answeredAt: AT, by: "u_1" };
const plan = (answers, over = {}) => answerPlan(answers, { repos, builds, questionOf: () => Q, free: 1, ...over });

test("answerPlan: an answer to a spec stuck on a decision is applied, with its resume's host and PR", () => {
  assert.deepEqual(plan([{ id: "acme~APP~4", doc }]), {
    apply: [{ id: "acme~APP~4", repo: "acme/app", number: 4, host: "cloud", session: "s1", pr: 9, line: "- Should old rows be dropped or migrated?: Migrate them: keeps every row", by: "u_1", answeredAt: AT }],
    left: [],
  });
});

test("answerPlan: a bad key, an unknown repo, a spec not stuck on a decision, a bad answer or no free slot → left in place, with why", () => {
  const out = plan([
    { id: "junk", doc }, { id: "other~app~4", doc }, { id: "acme~app~5", doc }, { id: "acme~app~6", doc },
    { id: "acme~app~4", doc: { option: "z", answeredAt: AT } },
  ]);
  assert.deepEqual(out.apply, []);
  assert.deepEqual(out.left.map((l) => l.id), ["junk", "other~app~4", "acme~app~5", "acme~app~6", "acme~app~4"]);
  assert.ok(out.left.every((l) => l.why));
  assert.match(plan([{ id: "acme~app~4", doc }], { free: 0 }).left[0].why, /slot/);
  assert.match(plan([{ id: "acme~app~4", doc }], { limitReset: AT }).left[0].why, /usage limit/);
});

// --- the command: reads the answers the pass saved, edits the spec and comments with gh itself

function fakeGh(home, routes) {
  const calls = join(home, "calls.jsonl");
  const gh = join(home, "fake-gh");
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
const path = a.find((x) => x.startsWith("repos/"));
const input = a.includes("--input") ? fs.readFileSync(0, "utf8") : null;
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ method: a.includes("PATCH") ? "PATCH" : input ? "POST" : "GET", path, input }) + "\\n");
const routes = ${JSON.stringify(routes)};
process.stdout.write(input ? "1\\n" : routes[path] ?? "");
`);
  chmodSync(gh, 0o755);
  return { gh, writes: () => readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.input) };
}

test("cli: answers applies a saved answer through gh, and leaves one it can't use in place", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  mkdirSync(join(home, "db", "answers"), { recursive: true });
  writeFileSync(join(home, "db", "answers", "acme~app~4.json"), JSON.stringify(doc));
  writeFileSync(join(home, "db", "answers", "junk.json"), JSON.stringify(doc));
  const { gh, writes } = fakeGh(home, {
    "repos/acme/app/pulls/9": "## Stuck\n**Question:** Should old rows be dropped or migrated?\n**Options:**\n- **A** Migrate them: keeps every row\n- **B** Drop them: faster\n",
    "repos/acme/app/issues/4": "## Problem\nx\n\n<!-- Below this line -->\n",
  });
  const night = (json, at) => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\nx`, created_at: at, author_association: "OWNER" });
  const stuck = [{ number: 4, labels: [{ name: "spec:stuck" }], comments: [
    night({ status: "dispatched", shift: "shift", host: "cloud", session: "s1" }, "2026-12-08T09:00:00Z"),
    night({ status: "stuck", pr: 9, reason: "crucial (data): drop the column?" }, AT),
  ] }];
  const input = JSON.stringify({ repos: [{ repo: "acme/app", issues: [], stuck, prs: [{ number: 9, draft: false, head: "spec/4-x", sha: "a".repeat(40) }] }] });
  const r = spawnSync("node", [shiftScript, "answers", "--dir", join(home, "db")], { input, encoding: "utf8", env: { ...process.env, SHIP_HOME: home, SHIP_GH: gh } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.apply.map((a) => [a.id, a.number, a.host, a.session, a.pr]), [["acme~app~4", 4, "cloud", "s1", 9]]);
  assert.deepEqual(out.left.map((l) => l.id), ["junk"]);
  assert.deepEqual(readdirSync(join(home, "db", "answers")), [], "read files are removed, so a later pass never takes a stale one");
  const w = writes();
  assert.deepEqual(w.map((c) => [c.method, c.path]), [["PATCH", "repos/acme/app/issues/4"], ["POST", "repos/acme/app/issues/4/comments"]]);
  assert.equal(JSON.parse(w[0].input).body, "## Problem\nx\n\n## Owner decisions\n\n- Should old rows be dropped or migrated?: Migrate them: keeps every row\n\n<!-- Below this line -->");
  assert.match(JSON.parse(w[1].input).body, /answered on the Ship dashboard.*by `u_1`/);
});
