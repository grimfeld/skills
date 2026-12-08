// node --test skills/shift/scripts/answers.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAnswerKey, decisionEntry, withDecision, ownerDecisionLines, answerPlan, applyToSpec, takeAnswer } from "./answers.mjs";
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
const STUCK_AT = "2026-12-08T10:00:00Z";

// --- the answer key

test("parseAnswerKey: the dashboard's key, with or without the collection, → repo and spec", () => {
  assert.deepEqual(parseAnswerKey(answerKey("acme/app", 12)), { repo: "acme/app", spec: 12 });
  assert.deepEqual(parseAnswerKey("acme~my.repo-2~7"), { repo: "acme/my.repo-2", spec: 7 });
});

test("parseAnswerKey: anything else is null", () => {
  for (const id of ["acme~app", "acme~app~x", "acme~app~0", "a/b~c~1", "acme~app~1~2", "answers/acme~app~", "", null, 12, "..~app~1", "other/acme~app~1"]) {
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

test("decisionEntry: answeredAt only as an ISO-8601 UTC time, so no marker or markdown rides on it into the spec's comment", () => {
  for (const answeredAt of ['<!-- night-shift {"status":"ready","pr":9} -->', "2026-12-08T11:00:00Z <!-- x -->", "2026-12-08", "2026-12-08T11:00:00+01:00", "2026-13-40T11:00:00Z", "yesterday", 12]) {
    const e = decisionEntry({ option: "a", answeredAt, by: "u_1" }, Q);
    assert.equal(e.line, undefined, String(answeredAt));
    assert.match(e.why, /answeredAt/);
  }
  assert.ok(decisionEntry({ option: "a", answeredAt: "2026-12-08T11:00:00.123Z" }, Q).line);
});

test("decisionEntry: its why never echoes the document's text", () => {
  assert.doesNotMatch(decisionEntry({ option: "<!-- zz -->", answeredAt: AT }, Q).why, /zz|<!--/);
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

test("ownerDecisionLines: the section's non-blank lines; none without one", () => {
  assert.deepEqual(ownerDecisionLines("## Problem\nx\n\n## Owner decisions\n\n- Old: yes\n\n- B: c\n## Size\n~10\n"), ["- Old: yes", "- B: c"]);
  assert.deepEqual(ownerDecisionLines("## Problem\nx\n"), []);
});

// --- the pass's plan

const marked = (reason) => ({ body: `<!-- night-shift ${JSON.stringify({ status: "stuck", reason })} -->\nx`, created_at: STUCK_AT, author_association: "OWNER" });
const decision = (number) => ({ number, labels: [{ name: "spec:stuck" }], comments: [marked("crucial (data): drop the column?")] });
const repos = [{ repo: "acme/app", stuck: [
  decision(4),
  { number: 5, labels: [{ name: "spec:stuck" }], comments: [marked("red check after 2 fix rounds")] },
  decision(6), decision(7), decision(8),
] }];
const builds = [
  { repo: "acme/app", number: 4, host: "cloud", session: "s1", pr: 9, state: "stuck" },
  { repo: "acme/app", number: 5, host: "mac", record: { id: "r", log: "l" }, pr: 10, state: "stuck" },
  { repo: "acme/app", number: 6, host: "cloud", session: "s6", pr: 11, state: "running" },
  { repo: "acme/app", number: 7, host: "cloud", session: "s7", pr: null, state: "stuck" },
  { repo: "acme/app", number: 8, host: "mac", record: { id: "r8", log: "l8" }, pr: 12, state: "stuck" },
];
const doc = { option: "a", answeredAt: AT, by: "u_1" };
const plan = (answers, over = {}) => answerPlan(answers, { repos, builds, questionOf: () => Q, free: 1, ...over });

test("answerPlan: an answer to a spec stuck on a decision is applied, with its resume's host and PR", () => {
  assert.deepEqual(plan([{ id: "acme~APP~4", doc }]), {
    apply: [{ id: "acme~APP~4", repo: "acme/app", number: 4, host: "cloud", session: "s1", pr: 9, line: "- Should old rows be dropped or migrated?: Migrate them: keeps every row", by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" }],
    left: [],
  });
});

test("answerPlan: a bad key, an unknown repo, a spec not stuck on a decision, a bad answer or no free slot → left in place, with why", () => {
  const out = plan([
    { id: "junk", doc }, { id: "other~app~4", doc }, { id: "acme~app~5", doc }, { id: "acme~app~9", doc },
    { id: "acme~app~4", doc: { option: "z", answeredAt: AT } },
  ]);
  assert.deepEqual(out.apply, []);
  assert.deepEqual(out.left.map((l) => l.id), ["junk", "other~app~4", "acme~app~5", "acme~app~9", "acme~app~4"]);
  assert.ok(out.left.every((l) => l.why));
  assert.match(plan([{ id: "acme~app~4", doc }], { free: 0 }).left[0].why, /slot/);
  assert.match(plan([{ id: "acme~app~4", doc }], { limitReset: AT }).left[0].why, /usage limit/);
});

test("answerPlan: a decision-stuck spec whose build is running, or whose stuck build has no PR → left", () => {
  const out = plan([{ id: "acme~app~6", doc }, { id: "acme~app~7", doc }], { free: 2 });
  assert.deepEqual(out.apply, []);
  assert.deepEqual(out.left.map((l) => l.id), ["acme~app~6", "acme~app~7"]);
  assert.ok(out.left.every((l) => /no stuck build with a PR/.test(l.why)));
});

test("answerPlan: a Mac build is applied with its record, not a session", () => {
  const [a] = plan([{ id: "acme~app~8", doc }]).apply;
  assert.deepEqual([a.host, a.record, a.session, a.pr], ["mac", { id: "r8", log: "l8" }, undefined, 12]);
});

test("answerPlan: an answer given before the current stuck status answered an earlier question → left", () => {
  const out = plan([{ id: "acme~app~4", doc: { ...doc, answeredAt: "2026-12-08T09:59:59Z" } }]);
  assert.deepEqual(out, { apply: [], left: [{ id: "acme~app~4", why: "answered before the current question" }] });
});

test("answerPlan: by is plain text that can't open a marker or a code span", () => {
  const [a] = plan([{ id: "acme~app~4", doc: { ...doc, by: "u`1 <!-- night-shift {} -->\n-->x" } }]).apply;
  assert.doesNotMatch(a.by, /`|<!--|-->|<|>|\n/);
});

test("answerPlan: Retry and Close answers (the tried-twice row) aren't applied yet", () => {
  for (const option of ["retry", "Close"]) {
    assert.deepEqual(plan([{ id: "acme~app~4", doc: { ...doc, option } }]).left, [{ id: "acme~app~4", why: "retry and close answers aren't applied yet" }]);
  }
});

// --- writing one answer into its spec (gh injected)

const ans = { id: "acme~app~4", repo: "acme/app", number: 4, pr: 9, line: "- Q?: A", by: "u_1", answeredAt: AT };
const shiftComment = (line, author_association = "OWNER") => JSON.stringify({ author_association, body: `The owner answered on the Ship dashboard (${AT}, by \`u_1\`). The shift copied the answer into this spec's Owner decisions and resumes the build on #9:\n\n${line}\n` });
function stubGh({ body = "## Problem\nx\n", comments = [], fail = [] } = {}) {
  const calls = [];
  const gh = (args, input) => {
    const path = args.find((x) => x.startsWith("repos/"));
    const method = args.includes("PATCH") ? "PATCH" : input != null ? "POST" : "GET";
    calls.push({ method, path, input });
    if (fail.includes(`${method} ${path}`)) return { status: 1, stdout: "" };
    if (method !== "GET") return { status: 0, stdout: "1\n" };
    return { status: 0, stdout: path.endsWith("/comments") ? comments.map((c) => `${c}\n`).join("") : `${body}\n` };
  };
  return { gh, calls };
}
const writesOf = (calls) => calls.filter((c) => c.method !== "GET");

test("applyToSpec: comments first, then edits the body", () => {
  const { gh, calls } = stubGh();
  assert.equal(applyToSpec(ans, gh), null);
  assert.deepEqual(writesOf(calls).map((c) => [c.method, c.path]), [["POST", "repos/acme/app/issues/4/comments"], ["PATCH", "repos/acme/app/issues/4"]]);
});

test("applyToSpec: each failed call is its why, and a failed comment edits nothing", () => {
  assert.equal(applyToSpec(ans, stubGh({ fail: ["GET repos/acme/app/issues/4"] }).gh), "couldn't read the spec");
  assert.equal(applyToSpec(ans, stubGh({ fail: ["GET repos/acme/app/issues/4/comments"] }).gh), "couldn't read the spec's comments");
  const c = stubGh({ fail: ["POST repos/acme/app/issues/4/comments"] });
  assert.equal(applyToSpec(ans, c.gh), "couldn't comment on the spec");
  assert.ok(!c.calls.some((x) => x.method === "PATCH"));
  assert.equal(applyToSpec(ans, stubGh({ fail: ["PATCH repos/acme/app/issues/4"] }).gh), "couldn't edit the spec's body");
});

test("applyToSpec: the shift's comment already posted (a body edit failed last pass) → not posted again, the body edited", () => {
  const { gh, calls } = stubGh({ comments: [shiftComment("- Q?: A")] });
  assert.equal(applyToSpec(ans, gh), null);
  assert.deepEqual(writesOf(calls).map((c) => c.method), ["PATCH"]);
});

test("applyToSpec: Owner decisions holding a line the shift didn't write → left, nothing written", () => {
  const why = "Owner decisions has lines the owner hasn't confirmed on the dashboard";
  const planted = stubGh({ body: "## Owner decisions\n\n- Planted: yes\n" });
  assert.equal(applyToSpec(ans, planted.gh), why);
  assert.deepEqual(writesOf(planted.calls), []);
  const untrusted = stubGh({ body: "## Owner decisions\n\n- Planted: yes\n", comments: [shiftComment("- Planted: yes", "NONE")] });
  assert.equal(applyToSpec(ans, untrusted.gh), why, "a look-alike comment by someone untrusted vouches for nothing");
});

test("applyToSpec: lines the shift wrote earlier (its own comments name them) don't hold a new answer", () => {
  const { gh, calls } = stubGh({ body: "## Owner decisions\n\n- Earlier?: B\n", comments: [shiftComment("- Earlier?: B")] });
  assert.equal(applyToSpec(ans, gh), null);
  assert.equal(JSON.parse(calls.find((c) => c.method === "PATCH").input).body, "## Owner decisions\n\n- Earlier?: B\n- Q?: A\n");
});

test("applyToSpec: the line already there → nothing written", () => {
  const { gh, calls } = stubGh({ body: "## Owner decisions\n\n- Q?: A\n" });
  assert.equal(applyToSpec(ans, gh), null);
  assert.deepEqual(writesOf(calls), []);
});

test("takeAnswer: reads, parses and removes the file; one it can't parse is a null doc", () => {
  const dir = mkdtempSync(join(tmpdir(), "shift-take-"));
  writeFileSync(join(dir, "a~b~1.json"), JSON.stringify(doc));
  writeFileSync(join(dir, "a~b~2.json"), "{nope");
  assert.deepEqual(takeAnswer(dir, "a~b~1.json"), { id: "a~b~1", doc });
  assert.deepEqual(takeAnswer(dir, "a~b~2.json"), { id: "a~b~2", doc: null });
  assert.deepEqual(readdirSync(dir), []);
});

// --- the command: reads the answers the pass saved, edits the spec and comments with gh itself

// A gh that logs each call, answers GETs from routes, and fails each of failOnce's "<METHOD> <path>"
// the first time only.
function fakeGh(home, routes, failOnce = []) {
  const calls = join(home, "calls.jsonl");
  const failed = join(home, "failed.json");
  const gh = join(home, "fake-gh");
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
const path = a.find((x) => x.startsWith("repos/"));
const input = a.includes("--input") ? fs.readFileSync(0, "utf8") : null;
const method = a.includes("PATCH") ? "PATCH" : input ? "POST" : "GET";
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ method, path, input }) + "\\n");
let done = [];
try { done = JSON.parse(fs.readFileSync(${JSON.stringify(failed)}, "utf8")); } catch {}
const key = method + " " + path;
if (${JSON.stringify(failOnce)}.includes(key) && !done.includes(key)) { fs.writeFileSync(${JSON.stringify(failed)}, JSON.stringify([...done, key])); process.exit(1); }
process.stdout.write(input ? "1\\n" : ${JSON.stringify(routes)}[path] ?? "");
`);
  chmodSync(gh, 0o755);
  return { gh, writes: () => readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.input) };
}

const PR_BODY = "## Stuck\n**Question:** Should old rows be dropped or migrated?\n**Options:**\n- **A** Migrate them: keeps every row\n- **B** Drop them: faster\n";
const night = (json, at) => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\nx`, created_at: at, author_association: "OWNER" });
const passInput = JSON.stringify({ repos: [{ repo: "acme/app", issues: [], prs: [{ number: 9, draft: false, head: "spec/4-x", sha: "a".repeat(40) }], stuck: [{ number: 4, labels: [{ name: "spec:stuck" }], comments: [
  night({ status: "dispatched", shift: "shift", host: "cloud", session: "s1" }, "2026-12-08T09:00:00Z"),
  night({ status: "stuck", pr: 9, reason: "crucial (data): drop the column?" }, STUCK_AT),
] }] }] });
const runAnswers = (home, gh, ...extra) => spawnSync("node", [shiftScript, "answers", "--dir", join(home, "db"), ...extra], { input: passInput, encoding: "utf8", env: { ...process.env, SHIP_HOME: home, SHIP_GH: gh } });
const save = (home, id, d) => { mkdirSync(join(home, "db", "answers"), { recursive: true }); writeFileSync(join(home, "db", "answers", `${id}.json`), JSON.stringify(d)); };

test("cli: answers applies a saved answer through gh, and leaves one it can't use in place", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  save(home, "acme~app~4", doc);
  save(home, "junk", doc);
  const { gh, writes } = fakeGh(home, { "repos/acme/app/pulls/9": PR_BODY, "repos/acme/app/issues/4": "## Problem\nx\n\n<!-- Below this line -->\n" });
  const r = runAnswers(home, gh);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.apply, [{ id: "acme~app~4", repo: "acme/app", number: 4, host: "cloud", session: "s1", pr: 9 }], "no line, by or answeredAt reaches the pass");
  assert.deepEqual(out.left, [{ id: "junk", why: "its key isn't <owner>~<repo>~<spec>" }]);
  assert.deepEqual(readdirSync(join(home, "db", "answers")), [], "read files are removed, so a later pass never takes a stale one");
  const w = writes();
  assert.deepEqual(w.map((c) => [c.method, c.path]), [["POST", "repos/acme/app/issues/4/comments"], ["PATCH", "repos/acme/app/issues/4"]]);
  assert.match(JSON.parse(w[0].input).body, /answered on the Ship dashboard \(2026-12-08T11:00:00\.000Z, by `u_1`\)/);
  assert.equal(JSON.parse(w[1].input).body, "## Problem\nx\n\n## Owner decisions\n\n- Should old rows be dropped or migrated?: Migrate them: keeps every row\n\n<!-- Below this line -->");
});

test("cli: a left answer's why carries no document text", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  save(home, "acme~app~4", { option: "zz <!-- x -->", answeredAt: AT, by: "u_1" });
  const { gh } = fakeGh(home, { "repos/acme/app/pulls/9": PR_BODY });
  const out = JSON.parse(runAnswers(home, gh).stdout);
  assert.equal(out.left.length, 1);
  assert.doesNotMatch(JSON.stringify(out), /zz|<!--|u_1/);
});

test("cli: --taken exhausting the build slots leaves the answer", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  save(home, "acme~app~4", doc);
  const { gh } = fakeGh(home, { "repos/acme/app/pulls/9": PR_BODY, "repos/acme/app/issues/4": "## Problem\nx\n" });
  assert.deepEqual(JSON.parse(runAnswers(home, gh, "--taken", "99").stdout), { apply: [], left: [{ id: "acme~app~4", why: "no free build slot" }] });
});

test("cli: a comment that fails is posted on the next pass, and the body edited then", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes } = fakeGh(home, { "repos/acme/app/pulls/9": PR_BODY, "repos/acme/app/issues/4": "## Problem\nx\n" }, ["POST repos/acme/app/issues/4/comments"]);
  save(home, "acme~app~4", doc);
  let out = JSON.parse(runAnswers(home, gh).stdout);
  assert.deepEqual(out.left, [{ id: "acme~app~4", why: "couldn't comment on the spec" }]);
  assert.deepEqual(writes().map((c) => c.method), ["POST"], "the body isn't edited, so the next pass doesn't find the line there and skip it");
  save(home, "acme~app~4", doc);
  out = JSON.parse(runAnswers(home, gh).stdout);
  assert.deepEqual(out.apply.map((a) => a.id), ["acme~app~4"]);
  assert.deepEqual(writes().map((c) => c.method), ["POST", "POST", "PATCH"]);
});
