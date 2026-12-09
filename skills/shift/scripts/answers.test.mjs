// node --test skills/shift/scripts/answers.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { decisionEntry, withDecision, ownerDecisionLines, pendingAnswer, answerPlan, applyToSpec, copiedComment, copiedOf, COPIED_MARK, PENDING_FILE, readPending as readPendingIn } from "./answers.mjs";
import { answerComment } from "../../dashboard/scripts/board.mjs";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const shiftScript = join(dirname(fileURLToPath(import.meta.url)), "shift.mjs");
// The copied replies answer-copied recorded under a test's SHIP_HOME.
const readPending = (home) => readPendingIn({ SHIP_HOME: home });

const Q = {
  question: "Should old rows be dropped or migrated?", category: "Irreversible data changes",
  options: [{ key: "a", text: "Migrate them: keeps every row", recommended: true }, { key: "b", text: "Drop them: faster", recommended: false }],
};
const AT = "2026-12-08T11:00:00Z";
const STUCK_AT = "2026-12-08T10:00:00Z";

// An answer comment as the dashboard posts it (board.mjs's answerComment), as main reads it from gh.
const answer = (id, login, doc, created_at = AT) => ({ id, login, created_at, updated_at: created_at, body: answerComment(doc, null) });
const copied = (id, login, answerId, line = "- Q?: A") => ({ id, login, created_at: AT, updated_at: AT, body: copiedComment(answerId, line, 9) });
const edited = (c) => ({ ...c, updated_at: "2026-12-08T12:30:00Z" });

// --- the shift's "copied" reply

test("copiedComment: the ship:answer-copied marker naming the answer comment, then what the shift did, with the line", () => {
  const body = copiedComment(901, "- Q?: A", 9);
  assert.equal(COPIED_MARK, "ship:answer-copied");
  assert.equal(body, '<!-- ship:answer-copied {"answer":901} -->\nThe shift copied the owner\'s answer (comment 901) into this spec\'s Owner decisions and resumed the build on #9:\n\n- Q?: A\n');
  assert.equal(copiedOf(body), 901);
  for (const b of ["x", '<!-- ship:answer-copied {"answer":"901"} -->', 'hi <!-- ship:answer-copied {"answer":901} -->', null]) assert.equal(copiedOf(b), null, String(b));
});

// --- which answer comment is waiting

test("pendingAnswer: the token's login's newest answer comment (ignoring case), with its id, time and answer", () => {
  const comments = [answer(1, "Owner", { option: "b", answeredAt: AT }, "2026-12-08T10:30:00Z"), answer(2, "owner", { option: "a", answeredAt: AT })];
  assert.deepEqual(pendingAnswer(comments, "OWNER"), { id: 2, at: AT, doc: { option: "a", answeredAt: AT } });
});

test("pendingAnswer: a collaborator's answer comment is ignored, newest or not", () => {
  assert.equal(pendingAnswer([answer(3, "collab", { option: "a", answeredAt: AT })], "owner"), null);
  const mixed = [answer(1, "owner", { option: "b", answeredAt: AT }, "2026-12-08T10:30:00Z"), answer(3, "collab", { option: "a", answeredAt: AT })];
  assert.equal(pendingAnswer(mixed, "owner").id, 1);
});

test("pendingAnswer: an answer with the login's copied reply is done; someone else's look-alike reply copies nothing", () => {
  assert.equal(pendingAnswer([answer(2, "owner", { option: "a", answeredAt: AT }), copied(5, "owner", 2)], "owner"), null);
  assert.equal(pendingAnswer([answer(2, "owner", { option: "a", answeredAt: AT }), copied(5, "collab", 2)], "owner").id, 2);
  assert.equal(pendingAnswer([], "owner"), null);
  assert.equal(pendingAnswer([answer(2, "owner", { option: "a", answeredAt: AT })], null), null, "no login, nothing trusted");
});

test("pendingAnswer: the login's newest answer comment edited → {id, at, edited}, never used, nor an older one in its place: someone with write access may have edited it", () => {
  assert.deepEqual(pendingAnswer([edited(answer(2, "owner", { option: "a", answeredAt: AT }))], "owner"), { id: 2, at: AT, edited: true });
  const older = answer(1, "owner", { option: "b", answeredAt: AT }, "2026-12-08T10:30:00Z");
  assert.deepEqual(pendingAnswer([older, edited(answer(2, "owner", { option: "a", answeredAt: AT }))], "owner"), { id: 2, at: AT, edited: true }, "the owner answered again");
  assert.equal(pendingAnswer([edited(older), answer(2, "owner", { option: "a", answeredAt: AT })], "owner").id, 2, "an older edited one doesn't matter");
  assert.equal(pendingAnswer([{ ...answer(2, "owner", { option: "a", answeredAt: AT }), updated_at: undefined }], "owner").edited, true, "no updated_at: not known unedited");
  assert.equal(pendingAnswer([edited(answer(2, "collab", { option: "a", answeredAt: AT }))], "owner"), null, "someone else's, edited or not, is ignored");
  assert.equal(pendingAnswer([edited(answer(2, "owner", { option: "a", answeredAt: AT })), copied(5, "owner", 2)], "owner"), null, "edited after its copied reply: done");
});

test("pendingAnswer: an edited copied reply by the login copies nothing", () => {
  assert.equal(pendingAnswer([answer(2, "owner", { option: "a", answeredAt: AT }), edited(copied(5, "owner", 2))], "owner").id, 2);
});

// --- an answer → an Owner decisions line

test("decisionEntry: an option is the question and the option's text, from the shift's own parse", () => {
  assert.deepEqual(decisionEntry({ option: "B", answeredAt: AT }, Q), { line: "- Should old rows be dropped or migrated?: Drop them: faster" });
});

test("decisionEntry: free text is the owner's guidance, on one line, with no markdown, comment marker or token", () => {
  const text = "Keep **both**\n\n## Heading <!-- x --> `code` [link](https://e.x) ghp_abcdefghijklmnop123";
  assert.deepEqual(decisionEntry({ text, answeredAt: AT }, Q), { line: "- Guidance: Keep both Heading x code link(https://e.x) [redacted]" });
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
    const e = decisionEntry({ option: "a", answeredAt }, Q);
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
const doc = { option: "a", answeredAt: AT };
const found = (number, d = doc, at = AT) => ({ repo: "acme/app", number, id: 900 + number, at, doc: d });
const plan = (answers, over = {}) => answerPlan(answers, { repos, builds, questionOf: () => Q, free: 1, ...over });

test("answerPlan: an answer to a spec stuck on a decision is applied, with its resume's host and PR and the answer comment's id", () => {
  assert.deepEqual(plan([found(4)]), {
    apply: [{ repo: "acme/app", number: 4, host: "cloud", session: "s1", pr: 9, comment: 904, line: "- Should old rows be dropped or migrated?: Migrate them: keeps every row" }],
    left: [],
  });
});

test("answerPlan: a spec not stuck on a decision, a bad answer or no free slot → left, with why", () => {
  const out = plan([found(5), found(9), found(4, { option: "z", answeredAt: AT })]);
  assert.deepEqual(out.apply, []);
  assert.deepEqual(out.left.map((l) => l.number), [5, 9, 4]);
  assert.ok(out.left.every((l) => l.why && l.repo === "acme/app"));
  assert.match(plan([found(4)], { free: 0 }).left[0].why, /slot/);
  assert.match(plan([found(4)], { limitReset: AT }).left[0].why, /usage limit/);
});

test("answerPlan: a decision-stuck spec whose build is running, or whose stuck build has no PR → left", () => {
  const out = plan([found(6), found(7)], { free: 2 });
  assert.deepEqual(out.apply, []);
  assert.deepEqual(out.left.map((l) => l.number), [6, 7]);
  assert.ok(out.left.every((l) => /no stuck build with a PR/.test(l.why)));
});

test("answerPlan: a Mac build is applied with its record, not a session", () => {
  const [a] = plan([found(8)]).apply;
  assert.deepEqual([a.host, a.record, a.session, a.pr], ["mac", { id: "r8", log: "l8" }, undefined, 12]);
});

test("answerPlan: an answer comment posted before the current stuck status answered an earlier question → left", () => {
  const out = plan([found(4, doc, "2026-12-08T09:59:59Z")]);
  assert.deepEqual(out, { apply: [], left: [{ repo: "acme/app", number: 4, why: "answered before the current question" }] });
});

test("answerPlan: Retry and Close answers (the tried-twice row) aren't applied yet", () => {
  for (const option of ["retry", "Close"]) {
    assert.deepEqual(plan([found(4, { ...doc, option })]).left, [{ repo: "acme/app", number: 4, why: "retry and close answers aren't applied yet" }]);
  }
});

// --- writing one answer into its spec (gh injected)

const ans = { repo: "acme/app", number: 4, pr: 9, comment: 904, line: "- Q?: A" };
function stubGh({ body = "## Problem\nx\n", fail = [] } = {}) {
  const calls = [];
  const gh = (args, input) => {
    const path = args.find((x) => x.startsWith("repos/"));
    const method = args.includes("PATCH") ? "PATCH" : input != null ? "POST" : "GET";
    calls.push({ method, path, input });
    if (fail.includes(`${method} ${path}`)) return { status: 1, stdout: "" };
    if (method !== "GET") return { status: 0, stdout: "1\n" };
    return { status: 0, stdout: `${body}\n` };
  };
  return { gh, calls };
}
const writesOf = (calls) => calls.filter((c) => c.method !== "GET");
const apply = (a, gh, comments = []) => applyToSpec(a, { gh, comments, login: "owner" });

test("applyToSpec: edits the body and posts nothing: the copied reply waits for the resume (answer-copied); deletes nothing", () => {
  const { gh, calls } = stubGh();
  assert.equal(apply(ans, gh), null);
  assert.deepEqual(writesOf(calls).map((c) => [c.method, c.path]), [["PATCH", "repos/acme/app/issues/4"]]);
  assert.equal(JSON.parse(calls.find((c) => c.method === "PATCH").input).body, "## Problem\nx\n\n## Owner decisions\n\n- Q?: A\n");
  assert.ok(!calls.some((c) => c.method === "DELETE" || (c.path ?? "").includes("comments")), "no comment is touched");
});

test("applyToSpec: each failed call is its why", () => {
  assert.equal(apply(ans, stubGh({ fail: ["GET repos/acme/app/issues/4"] }).gh), "couldn't read the spec");
  assert.equal(apply(ans, stubGh({ fail: ["PATCH repos/acme/app/issues/4"] }).gh), "couldn't edit the spec's body");
});

test("applyToSpec: the line already there (its resume failed last pass) → nothing written, applied again", () => {
  const { gh, calls } = stubGh({ body: "## Owner decisions\n\n- Q?: A\n" });
  assert.equal(apply(ans, gh), null);
  assert.deepEqual(writesOf(calls), []);
});

test("applyToSpec: Owner decisions holding a line the shift didn't write → left, nothing written", () => {
  const why = "Owner decisions has lines the owner hasn't confirmed on the dashboard";
  const planted = stubGh({ body: "## Owner decisions\n\n- Planted: yes\n" });
  assert.equal(apply(ans, planted.gh), why);
  assert.deepEqual(writesOf(planted.calls), []);
  const untrusted = stubGh({ body: "## Owner decisions\n\n- Planted: yes\n" });
  assert.equal(apply(ans, untrusted.gh, [copied(5, "collab", 1, "- Planted: yes")]), why, "a look-alike reply by someone else vouches for nothing");
});

test("applyToSpec: an edited copied reply by the login vouches for no line", () => {
  const { gh, calls } = stubGh({ body: "## Owner decisions\n\n- Planted: yes\n" });
  assert.equal(apply(ans, gh, [edited(copied(5, "owner", 1, "- Planted: yes"))]), "Owner decisions has lines the owner hasn't confirmed on the dashboard");
  assert.deepEqual(writesOf(calls), []);
});

test("applyToSpec: lines the shift wrote earlier (its own copied replies name them) don't hold a new answer", () => {
  const { gh, calls } = stubGh({ body: "## Owner decisions\n\n- Earlier?: B\n" });
  assert.equal(apply(ans, gh, [copied(5, "OWNER", 1, "- Earlier?: B")]), null);
  assert.equal(JSON.parse(calls.find((c) => c.method === "PATCH").input).body, "## Owner decisions\n\n- Earlier?: B\n- Q?: A\n");
});

// --- the command: reads the answer comments, edits the spec and replies with gh itself

// A stand-in for gh over a JSON state file: the token's login (`user`), spec bodies, PR bodies and each
// spec's comments (served as `--jq` prints them, one a line). POST appends a comment by the login,
// PATCH replaces a body. failOnce: "<METHOD> <path>" that fail the first time only. Logs every call.
function fakeGh(home, state, failOnce = []) {
  const file = join(home, "state.json");
  writeFileSync(file, JSON.stringify({ comments: {}, bodies: {}, prs: {}, ...state, failed: [], calls: [] }));
  const gh = join(home, "fake-gh");
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require("fs");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"));
const a = process.argv.slice(2);
const path = a.find((x) => x.startsWith("repos/") || x === "user");
const input = a.includes("--input") ? fs.readFileSync(0, "utf8") : null;
const method = a.includes("PATCH") ? "PATCH" : input ? "POST" : "GET";
s.calls.push({ method, path, input });
const save = () => fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(s));
const key = method + " " + path;
if (${JSON.stringify(failOnce)}.includes(key) && !s.failed.includes(key)) { s.failed.push(key); save(); process.exit(1); }
let out = "";
if (path === "user") out = s.login + "\\n";
else if (path.endsWith("/comments") && method === "POST") { const id = 7000 + s.calls.length; (s.comments[path] ??= []).push({ id, login: s.login, created_at: "2026-12-08T12:00:00Z", updated_at: "2026-12-08T12:00:00Z", body: JSON.parse(input).body }); out = id + "\\n"; }
else if (path.endsWith("/comments")) out = (s.comments[path] ?? []).map((c) => JSON.stringify(c) + "\\n").join("");
else if (method === "PATCH") { s.bodies[path] = JSON.parse(input).body; out = "1\\n"; }
else if (path.includes("/pulls/")) { if (!(path in s.prs)) process.exit(1); out = s.prs[path]; }
else if (path in s.bodies) out = s.bodies[path] + "\\n";
else process.exit(1);
save();
process.stdout.write(out);
`);
  chmodSync(gh, 0o755);
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  return { gh, read, writes: () => read().calls.filter((c) => c.input) };
}

const PR_BODY = "## Stuck\n**Question:** Should old rows be dropped or migrated?\n**Options:**\n- **A** Migrate them: keeps every row\n- **B** Drop them: faster\n";
const night = (json, at) => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\nx`, created_at: at, author_association: "OWNER" });
const passInput = JSON.stringify({ repos: [{ repo: "acme/app", issues: [], prs: [{ number: 9, draft: false, head: "spec/4-x", sha: "a".repeat(40) }], stuck: [{ number: 4, labels: [{ name: "spec:stuck" }], comments: [
  night({ status: "dispatched", shift: "shift", host: "cloud", session: "s1" }, "2026-12-08T09:00:00Z"),
  night({ status: "stuck", pr: 9, reason: "crucial (data): drop the column?" }, STUCK_AT),
] }] }] });
const runAnswers = (home, gh, ...extra) => runAnswersOn(passInput, home, gh, ...extra);
const runAnswersOn = (input, home, gh, ...extra) => spawnSync("node", [shiftScript, "answers", ...extra], { input, encoding: "utf8", env: { ...process.env, SHIP_HOME: home, SHIP_GH: gh } });
const COMMENTS = "repos/acme/app/issues/4/comments";
const state = (comments) => ({ login: "owner", comments: { [COMMENTS]: comments }, bodies: { "repos/acme/app/issues/4": "## Problem\nx\n\n<!-- Below this line -->" }, prs: { "repos/acme/app/pulls/9": PR_BODY } });

const runCopied = (home, gh, ...args) => spawnSync("node", [shiftScript, "answer-copied", "--repo", "acme/app", "--spec", "4", ...args], { encoding: "utf8", env: { ...process.env, SHIP_HOME: home, SHIP_GH: gh } });
const LINE = "- Should old rows be dropped or migrated?: Migrate them: keeps every row";

test("cli: an owner's answer comment is copied into the spec, with no reply until answer-copied; then a second pass skips it", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(801, "Owner", doc)]));
  const r = runAnswers(home, gh);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { apply: [{ repo: "acme/app", number: 4, host: "cloud", session: "s1", pr: 9, comment: 801 }], left: [] }, "no line or answer text reaches the pass");
  assert.deepEqual(writes().map((c) => [c.method, c.path]), [["PATCH", "repos/acme/app/issues/4"]], "no reply before the resume");
  assert.equal(JSON.parse(writes()[0].input).body, `## Problem\nx\n\n## Owner decisions\n\n${LINE}\n\n<!-- Below this line -->`);
  assert.ok(read().calls.some((c) => c.path === "user"), "the login is the token's, from gh api user");
  const c = runCopied(home, gh, "--comment", "801", "--pr", "9");
  assert.equal(c.status, 0, c.stderr);
  assert.deepEqual(JSON.parse(c.stdout), { copied: true, repo: "acme/app", number: 4, comment: 801 });
  const reply = writes()[1];
  assert.deepEqual([reply.method, reply.path], ["POST", COMMENTS]);
  assert.equal(JSON.parse(reply.input).body, copiedComment(801, LINE, 9), "the script builds the reply, with the line it wrote");
  const again = runAnswers(home, gh);
  assert.deepEqual(JSON.parse(again.stdout), { apply: [], left: [] });
  assert.equal(writes().length, 2, "nothing written on the second pass");
  assert.equal(read().comments[COMMENTS][0].id, 801, "the owner's comment is kept");
});

test("cli: a failed resume (no answer-copied) → the next pass offers the same answer again, without a second line", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(808, "owner", doc)]));
  const first = JSON.parse(runAnswers(home, gh).stdout);
  assert.deepEqual(first.apply.map((a) => a.comment), [808]);
  const again = JSON.parse(runAnswers(home, gh).stdout);
  assert.deepEqual(again, first, "offered again, not held as an unconfirmed line");
  assert.deepEqual(writes().map((c) => c.method), ["PATCH"], "the line is written once");
  assert.equal(read().bodies["repos/acme/app/issues/4"].split(LINE).length, 2, "one line in the body");
});

test("cli: answer-copied twice posts one reply", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes } = fakeGh(home, state([answer(809, "owner", doc)]));
  runAnswers(home, gh);
  runCopied(home, gh, "--comment", "809", "--pr", "9");
  assert.deepEqual(JSON.parse(runCopied(home, gh, "--comment", "809", "--pr", "9").stdout), { copied: true, repo: "acme/app", number: 4, comment: 809 });
  assert.deepEqual(writes().map((c) => c.method), ["PATCH", "POST"]);
});

test("cli: answer-copied refuses, posting nothing: a comment not the login's unedited answer, a line not in Owner decisions, a failed post", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes } = fakeGh(home, state([answer(810, "collab", doc), edited(answer(811, "owner", doc)), answer(812, "owner", doc)]));
  for (const [id, why] of [
    ["810", "the comment isn't an unedited answer by the token's login"],
    ["811", "the comment isn't an unedited answer by the token's login"],
    ["999", "the comment isn't an unedited answer by the token's login"],
    ["812", "the answer's line isn't in the spec's Owner decisions"],
  ]) {
    const r = runCopied(home, gh, "--comment", id, "--pr", "9");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { copied: false, repo: "acme/app", number: 4, comment: Number(id), why }, id);
  }
  assert.deepEqual(writes(), []);
  const failing = fakeGh(mkdtempSync(join(tmpdir(), "shift-answers-")), state([answer(813, "owner", doc)]), [`POST ${COMMENTS}`]);
  runAnswers(home, failing.gh);
  assert.equal(JSON.parse(runCopied(home, failing.gh, "--comment", "813", "--pr", "9").stdout).why, "couldn't post the copied reply on the spec");
  assert.throws(() => { const r = runCopied(home, gh, "--comment", "812"); if (r.status !== 0) throw new Error(r.stderr); }, /--pr/, "the PR is required");
});

test("cli: a collaborator's answer comment is ignored: nothing applied, left or written", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes } = fakeGh(home, state([answer(802, "collab", doc)]));
  const r = runAnswers(home, gh);
  assert.deepEqual(JSON.parse(r.stdout), { apply: [], left: [] });
  assert.deepEqual(writes(), []);
});

test("cli: an answer comment by the login that someone edited isn't applied: left, saying so, nothing written", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([edited(answer(807, "owner", doc))]));
  assert.deepEqual(JSON.parse(runAnswers(home, gh).stdout), { apply: [], left: [{ repo: "acme/app", number: 4, why: "the answer comment was edited: answer again on the dashboard" }] });
  assert.deepEqual(writes(), []);
  assert.ok(read().calls.some((c) => c.path === COMMENTS), "the comments were read");
});

test("cli: a left answer's why carries no comment text", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh } = fakeGh(home, state([answer(803, "owner", { option: "zz <!-- x -->", answeredAt: AT })]));
  const out = JSON.parse(runAnswers(home, gh).stdout);
  assert.equal(out.left.length, 1);
  assert.doesNotMatch(JSON.stringify(out), /zz|<!--/);
});

test("cli: --taken exhausting the build slots leaves the answer", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh } = fakeGh(home, state([answer(804, "owner", doc)]));
  assert.deepEqual(JSON.parse(runAnswers(home, gh, "--taken", "99").stdout), { apply: [], left: [{ repo: "acme/app", number: 4, why: "no free build slot" }] });
});

test("cli: a body edit that fails is left, and the next pass edits it", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes } = fakeGh(home, state([answer(805, "owner", doc)]), ["PATCH repos/acme/app/issues/4"]);
  let out = JSON.parse(runAnswers(home, gh).stdout);
  assert.deepEqual(out, { apply: [], left: [{ repo: "acme/app", number: 4, why: "couldn't edit the spec's body" }] });
  out = JSON.parse(runAnswers(home, gh).stdout);
  assert.deepEqual(out.apply.map((a) => a.number), [4]);
  assert.deepEqual(writes().map((c) => c.method), ["PATCH", "PATCH"]);
});

test("cli: the token's login unreadable → nothing applied, and says so", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes } = fakeGh(home, state([answer(806, "owner", doc)]), ["GET user"]);
  assert.deepEqual(JSON.parse(runAnswers(home, gh).stdout), { apply: [], left: [{ why: "couldn't read the token's login" }] });
  assert.deepEqual(writes(), []);
});

// The pass after a resume answers started: the builder relabelled the spec spec:building, and the
// dispatched comment the pass posted after the resume is newer than the answer.
const resumed = (extra = []) => [
  night({ status: "dispatched", shift: "shift", host: "cloud", session: "s1" }, "2026-12-08T09:00:00Z"),
  night({ status: "stuck", pr: 9, reason: "crucial (data): drop the column?" }, STUCK_AT),
  night({ status: "dispatched", shift: "shift", host: "cloud", session: "s2", reason: "the owner answered on the Ship dashboard" }, "2026-12-08T11:30:00Z"),
  ...extra,
];
const repoInput = (spec) => JSON.stringify({ repos: [{ repo: "acme/app", prs: [{ number: 9, draft: true, head: "spec/4-x", sha: "a".repeat(40) }], issues: [], stuck: [], ...spec }] });
const building = (comments) => repoInput({ issues: [{ number: 4, labels: [{ name: "spec:building" }], comments }] });
const stuckAgain = (comments) => repoInput({ stuck: [{ number: 4, labels: [{ name: "spec:stuck" }], comments }] });
const PR_BODY_2 = "## Stuck\n**Question:** Which index should the table keep?\n**Options:**\n- **A** The old one\n- **B** The new one: faster\n";
const LINE_2 = "- Which index should the table keep?: The new one: faster";

test("cli: a copied reply that failed after the resume started is posted on the next pass, so the owner's next answer isn't held as unconfirmed", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(820, "owner", doc)]), [`POST ${COMMENTS}`]);
  assert.deepEqual(JSON.parse(runAnswers(home, gh).stdout).apply.map((a) => a.comment), [820]);
  assert.equal(JSON.parse(runCopied(home, gh, "--comment", "820", "--pr", "9").stdout).why, "couldn't post the copied reply on the spec");
  // Next pass: the build is running.
  const healed = runAnswersOn(building(resumed()), home, gh);
  assert.equal(healed.status, 0, healed.stderr);
  assert.deepEqual(JSON.parse(healed.stdout), { apply: [], left: [] });
  const posts = writes().filter((c) => c.method === "POST");
  assert.equal(posts.length, 2, "the failed post, then the reply");
  assert.equal(posts[1].path, COMMENTS);
  assert.equal(JSON.parse(posts[1].input).body, copiedComment(820, LINE, 9), "the line answers wrote, rebuilt as answer-copied does");
  assert.ok(read().comments[COMMENTS].some((c) => copiedOf(c.body) === 820), "the reply is on the spec");
  // A pass after that posts nothing more.
  runAnswersOn(building(resumed()), home, gh);
  assert.equal(writes().filter((c) => c.method === "POST").length, 2, "one failed post, one reply");
  // The build stops on a new question and the owner answers it on the dashboard.
  const s = read();
  s.prs["repos/acme/app/pulls/9"] = PR_BODY_2;
  s.comments[COMMENTS].push(answer(830, "owner", { option: "b", answeredAt: "2026-12-08T13:30:00Z" }, "2026-12-08T13:30:00Z"));
  writeFileSync(join(home, "state.json"), JSON.stringify(s));
  const next = JSON.parse(runAnswersOn(stuckAgain(resumed([night({ status: "stuck", pr: 9, reason: "crucial (data): which index?" }, "2026-12-08T13:00:00Z")])), home, gh).stdout);
  assert.deepEqual(next, { apply: [{ repo: "acme/app", number: 4, host: "cloud", session: "s2", pr: 9, comment: 830 }], left: [] }, "applied, not left as unconfirmed");
  assert.equal(read().bodies["repos/acme/app/issues/4"], `## Problem\nx\n\n## Owner decisions\n\n${LINE}\n${LINE_2}\n\n<!-- Below this line -->`);
});

test("cli: a recorded reply is posted with the line answer-copied built, even once the PR's Stuck section has moved on", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(821, "owner", doc)]), [`POST ${COMMENTS}`]);
  runAnswers(home, gh);
  runCopied(home, gh, "--comment", "821", "--pr", "9");
  assert.deepEqual(readPending(home), [{ repo: "acme/app", number: 4, comment: 821, pr: 9, line: LINE, started: true }], "recorded, and started by answer-copied");
  assert.equal(statSync(join(home, "shift", PENDING_FILE)).mode & 0o777, 0o600, "readable by the owner alone");
  const s = read();
  s.prs["repos/acme/app/pulls/9"] = PR_BODY_2;
  writeFileSync(join(home, "state.json"), JSON.stringify(s));
  const out = JSON.parse(runAnswersOn(building(resumed()), home, gh).stdout);
  assert.deepEqual(out, { apply: [], left: [] });
  const posts = writes().filter((c) => c.method === "POST");
  assert.equal(posts.length, 2, "the failed post, then the reply");
  assert.equal(JSON.parse(posts[1].input).body, copiedComment(821, LINE, 9), "the recorded line, not one rebuilt from the new question");
  assert.deepEqual(readPending(home), [], "dropped once posted");
  assert.equal(existsSync(join(home, "shift", PENDING_FILE)), false);
});

test("cli: without a record (answer-copied never ran), a resumed build's answer whose line can't be rebuilt gets no reply: left, saying why", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(823, "owner", doc)]));
  runAnswers(home, gh);
  assert.deepEqual(readPending(home), [{ repo: "acme/app", number: 4, comment: 823, pr: 9, line: LINE, started: false }], "answers records the reply it owes, not started");
  const s = read();
  s.prs["repos/acme/app/pulls/9"] = PR_BODY_2;
  writeFileSync(join(home, "state.json"), JSON.stringify(s));
  const out = JSON.parse(runAnswersOn(building(resumed()), home, gh).stdout);
  assert.deepEqual(out, { apply: [], left: [{ repo: "acme/app", number: 4, why: "its build resumed, but its copied reply can't be posted: the answer's line isn't in the spec's Owner decisions" }] });
  assert.equal(writes().filter((c) => c.method === "POST").length, 0, "a record answer-copied never started isn't retried");
  assert.equal(readPending(home)[0].started, false);
});

test("cli: a failed copied reply, then the resumed build stuck on a new question before any pass: the next pass posts the reply, then applies the owner's new answer", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(824, "owner", doc)]), [`POST ${COMMENTS}`]);
  runAnswers(home, gh);
  assert.equal(JSON.parse(runCopied(home, gh, "--comment", "824", "--pr", "9").stdout).why, "couldn't post the copied reply on the spec");
  // No pass runs (the Mac sleeps) while the build stops on a new question, and the owner answers it.
  const s = read();
  s.prs["repos/acme/app/pulls/9"] = PR_BODY_2;
  s.comments[COMMENTS].push(answer(831, "owner", { option: "b", answeredAt: "2026-12-08T13:30:00Z" }, "2026-12-08T13:30:00Z"));
  writeFileSync(join(home, "state.json"), JSON.stringify(s));
  const next = JSON.parse(runAnswersOn(stuckAgain(resumed([night({ status: "stuck", pr: 9, reason: "crucial (data): which index?" }, "2026-12-08T13:00:00Z")])), home, gh).stdout);
  assert.deepEqual(next, { apply: [{ repo: "acme/app", number: 4, host: "cloud", session: "s2", pr: 9, comment: 831 }], left: [] }, "applied, not held as unconfirmed");
  const posts = writes().filter((c) => c.method === "POST");
  assert.equal(JSON.parse(posts.at(-1).input).body, copiedComment(824, LINE, 9), "the first answer's reply, with its own line");
  assert.equal(read().bodies["repos/acme/app/issues/4"], `## Problem\nx\n\n## Owner decisions\n\n${LINE}\n${LINE_2}\n\n<!-- Below this line -->`);
  assert.deepEqual(readPending(home), [{ repo: "acme/app", number: 4, comment: 831, pr: 9, line: LINE_2, started: false }], "the first reply posted and dropped; the new answer's reply owed once its resume starts");
});

test("cli: a recorded reply that still can't post stays recorded and is left; one whose line or answer is gone is dropped, posting nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(825, "owner", doc)]), [`POST ${COMMENTS}`]);
  runAnswers(home, gh);
  runCopied(home, gh, "--comment", "825", "--pr", "9");
  // Another failure on the next pass: kept, and said once.
  const failing = fakeGh(mkdtempSync(join(tmpdir(), "shift-answers-")), read(), [`POST ${COMMENTS}`]);
  const kept = JSON.parse(runAnswersOn(building(resumed()), home, failing.gh).stdout);
  assert.deepEqual(kept.left, [{ repo: "acme/app", number: 4, why: "its build resumed, but its copied reply can't be posted: couldn't post the copied reply on the spec" }]);
  assert.equal(readPending(home).length, 1);
  // A repo left out of this pass keeps its record and isn't read.
  assert.deepEqual(JSON.parse(runAnswersOn(JSON.stringify({ repos: [] }), home, gh).stdout), { apply: [], left: [] });
  assert.equal(readPending(home).length, 1);
  // The owner removed the line: dropped, said, nothing posted.
  const s = read();
  s.bodies["repos/acme/app/issues/4"] = "## Problem\nx\n";
  writeFileSync(join(home, "state.json"), JSON.stringify(s));
  const gone = JSON.parse(runAnswersOn(building(resumed()), home, gh).stdout);
  assert.deepEqual(gone.left, [{ repo: "acme/app", number: 4, why: "its build resumed, but its copied reply can't be posted: the answer's line isn't in the spec's Owner decisions" }]);
  assert.deepEqual(readPending(home), []);
  assert.equal(writes().filter((c) => c.method === "POST").length, 1, "only the first failed post");
});

test("cli: a recorded reply whose answer comment was edited is dropped unposted; a malformed record is ignored", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(826, "owner", doc)]), [`POST ${COMMENTS}`]);
  runAnswers(home, gh);
  runCopied(home, gh, "--comment", "826", "--pr", "9");
  const s = read();
  s.comments[COMMENTS][0] = edited(s.comments[COMMENTS][0]);
  writeFileSync(join(home, "state.json"), JSON.stringify(s));
  const out = JSON.parse(runAnswersOn(building(resumed()), home, gh).stdout);
  assert.ok(out.left.some((l) => l.why === "its build resumed, but its copied reply can't be posted: the comment isn't an unedited answer by the token's login"));
  assert.deepEqual(readPending(home), []);
  assert.equal(writes().filter((c) => c.method === "POST").length, 1);
  writeFileSync(join(home, "shift", PENDING_FILE), JSON.stringify([{ repo: "acme/app", number: 4, comment: 826, pr: 9, line: "- x\n<!-- y -->" }, "junk"]));
  assert.deepEqual(readPending(home), []);
});

test("cli: a building spec never resumed from a decision isn't read; a resume that didn't start posts no reply", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, writes, read } = fakeGh(home, state([answer(822, "owner", doc)]));
  runAnswers(home, gh);
  // No dispatch after the answer: still stuck, offered again, no reply.
  const again = JSON.parse(runAnswers(home, gh).stdout);
  assert.deepEqual(again.apply.map((a) => a.comment), [822]);
  const fresh = building([night({ status: "dispatched", shift: "shift", host: "cloud", session: "s1" }, "2026-12-08T09:00:00Z")]);
  const before = read().calls.length;
  assert.deepEqual(JSON.parse(runAnswersOn(fresh, home, gh).stdout), { apply: [], left: [] });
  assert.ok(!read().calls.slice(before).some((c) => c.path === COMMENTS), "its comments aren't read");
  assert.ok(!writes().some((c) => c.method === "POST"));
});

test("cli: answers records each applied answer's reply, not started; answering again replaces it; a failed body edit records nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  const { gh, read } = fakeGh(home, state([answer(840, "owner", doc)]), ["PATCH repos/acme/app/issues/4"]);
  runAnswers(home, gh);
  assert.deepEqual(readPending(home), [], "nothing recorded for an answer not applied");
  runAnswers(home, gh);
  assert.deepEqual(readPending(home), [{ repo: "acme/app", number: 4, comment: 840, pr: 9, line: LINE, started: false }]);
  const s = read();
  // The owner answers the same again before any resume started: its line is already there.
  s.comments[COMMENTS].push(answer(841, "owner", { option: "a", answeredAt: "2026-12-08T12:30:00Z" }, "2026-12-08T12:30:00Z"));
  writeFileSync(join(home, "state.json"), JSON.stringify(s));
  assert.deepEqual(JSON.parse(runAnswers(home, gh).stdout).apply.map((x) => x.comment), [841]);
  assert.deepEqual(readPending(home).map((p) => [p.comment, p.started]), [[841, false]], "the replaced answer's unstarted record goes");
});

// F17: answer-copied marks the record started before any GitHub call, so a failure at any of its reads
// still leaves a reply the next pass posts, even with the build stuck again on a new question.
for (const [read, key] of [
  ["the token's login", "GET user"],
  ["the spec's comments", `GET ${COMMENTS}`],
  ["the PR", "GET repos/acme/app/pulls/9"],
  ["the spec", "GET repos/acme/app/issues/4"],
]) {
  test(`cli: answer-copied failing at reading ${read} still owes the reply: the next pass posts it, then applies the owner's new answer`, () => {
    const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
    const { gh, writes, read: state1 } = fakeGh(home, state([answer(850, "owner", doc)]));
    assert.deepEqual(JSON.parse(runAnswers(home, gh).stdout).apply.map((a) => a.comment), [850]);
    const failing = fakeGh(mkdtempSync(join(tmpdir(), "shift-answers-")), state1(), [key]);
    const c = runCopied(home, failing.gh, "--comment", "850", "--pr", "9");
    assert.equal(c.status, 0, c.stderr);
    assert.equal(JSON.parse(c.stdout).copied, false);
    assert.deepEqual(failing.writes(), [], "nothing posted");
    assert.ok(failing.read().failed.includes(key), `the ${read} read failed`);
    assert.deepEqual(readPending(home), [{ repo: "acme/app", number: 4, comment: 850, pr: 9, line: LINE, started: true }], "started before the failing read");
    // No pass runs while the build stops on a new question, and the owner answers it.
    const s = state1();
    s.prs["repos/acme/app/pulls/9"] = PR_BODY_2;
    s.comments[COMMENTS].push(answer(851, "owner", { option: "b", answeredAt: "2026-12-08T13:30:00Z" }, "2026-12-08T13:30:00Z"));
    writeFileSync(join(home, "state.json"), JSON.stringify(s));
    const next = JSON.parse(runAnswersOn(stuckAgain(resumed([night({ status: "stuck", pr: 9, reason: "crucial (data): which index?" }, "2026-12-08T13:00:00Z")])), home, gh).stdout);
    assert.deepEqual(next, { apply: [{ repo: "acme/app", number: 4, host: "cloud", session: "s2", pr: 9, comment: 851 }], left: [] }, "applied, not held as unconfirmed");
    const posts = writes().filter((x) => x.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(JSON.parse(posts[0].input).body, copiedComment(850, LINE, 9), "the first answer's reply, with its recorded line");
    assert.equal(state1().bodies["repos/acme/app/issues/4"], `## Problem\nx\n\n## Owner decisions\n\n${LINE}\n${LINE_2}\n\n<!-- Below this line -->`);
  });
}
