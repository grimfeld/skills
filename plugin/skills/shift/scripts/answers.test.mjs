// node --test skills/shift/scripts/answers.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAnswerKey, decisionEntry, withDecision, ownerDecisionLines, answerPlan, applyToSpec, applyRetry, applyClose, takeAnswer, triedTwiceOf } from "./answers.mjs";
import { countsToward, parseRecovery, recoveryState, stuckCause } from "./recover.mjs";
import { statusComment } from "../../build-spec/scripts/build-spec.mjs";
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
  const sliced = "## Open questions\nNone\n\n<!-- Below this line, `/swe-factory:slice` writes -->\n## Slicing\n";
  assert.equal(withDecision(sliced, "- Q: A").body, "## Open questions\nNone\n\n## Owner decisions\n\n- Q: A\n\n<!-- Below this line, `/swe-factory:slice` writes -->\n## Slicing\n");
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
  { repo: "acme/app", number: 5, host: "cloud", session: "s5", pr: 10, state: "stuck" },
  { repo: "acme/app", number: 6, host: "cloud", session: "s6", pr: 11, state: "running" },
  { repo: "acme/app", number: 7, host: "cloud", session: "s7", pr: null, state: "stuck" },
  { repo: "acme/app", number: 8, host: "cloud", session: "s8", pr: 12, state: "stuck" },
];
const doc = { option: "a", answeredAt: AT, by: "u_1" };
const plan = (answers, over = {}) => answerPlan(answers, { repos, builds, questionOf: () => Q, free: 1, ...over });

test("answerPlan: an answer to a spec stuck on a decision is applied, with its resume's host and PR", () => {
  assert.deepEqual(plan([{ id: "acme~APP~4", doc }]), {
    apply: [{ id: "acme~APP~4", repo: "acme/app", number: 4, host: "cloud", session: "s1", pr: 9, line: "- Should old rows be dropped or migrated?: Migrate them: keeps every row", by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" }],
    retry: [], close: [], left: [],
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

test("answerPlan: an answer given before the current stuck status answered an earlier question → left", () => {
  const out = plan([{ id: "acme~app~4", doc: { ...doc, answeredAt: "2026-12-08T09:59:59Z" } }]);
  assert.deepEqual(out, { apply: [], retry: [], close: [], left: [{ id: "acme~app~4", why: "answered before the current question" }] });
});

test("answerPlan: by is plain text that can't open a marker or a code span", () => {
  const [a] = plan([{ id: "acme~app~4", doc: { ...doc, by: "u`1 <!-- night-shift {} -->\n-->x" } }]).apply;
  assert.doesNotMatch(a.by, /`|<!--|-->|<|>|\n/);
});

// --- the tried-twice row: Retry, Close and guidance on a spec the shift gave up on

const GAVE_UP_AT = "2026-12-08T10:30:00Z";
const shiftMarker = (fields, at, author_association = "OWNER") => ({ marker: `<!-- ship:shift ${JSON.stringify(fields)} -->`, created_at: at, author_association });
const gaveUp = (at = GAVE_UP_AT, author = "OWNER") => shiftMarker({ recovery: "gave-up", cause: "red-check", attempt: 0, pr: 20 }, at, author);
const givenUp = (number, extra = [], labels = [{ name: "spec:stuck" }]) => ({ number, labels, comments: [marked("red check after 2 fix rounds"), gaveUp(), ...extra] });
const triedRepos = [{ repo: "acme/app", stuck: [givenUp(20), givenUp(21), givenUp(22, [], [{ name: "spec:stuck" }, { name: "bug" }]), decision(4), { number: 5, labels: [{ name: "spec:stuck" }], comments: [marked("red check after 2 fix rounds")] }],
  prs: [{ number: 30, head: "spec/20-x", draft: true }, { number: 31, head: "spec/21-y", draft: false }, { number: 32, head: "fix/22-z", draft: true }] }];
const triedBuilds = [...builds, { repo: "acme/app", number: 20, host: "cloud", session: "s20", pr: 30, state: "stuck" }];
const triedPlan = (answers, over = {}) => answerPlan(answers, { repos: triedRepos, builds: triedBuilds, questionOf: () => Q, free: 1, ...over });
const retry = { option: "retry", answeredAt: AT, by: "u_1" };
const close = { option: "Close", answeredAt: AT, by: "u_1" };

test("triedTwiceOf: the shift's gave-up marker, newer than every trusted status, is the tried-twice state", () => {
  assert.deepEqual(triedTwiceOf(givenUp(20)), { at: GAVE_UP_AT, cause: "red-check", retried: false });
  assert.equal(triedTwiceOf({ comments: [marked("red check")] }), null, "never given up");
  assert.equal(triedTwiceOf(givenUp(20, [{ ...marked("crucial: which?"), created_at: "2026-12-08T10:31:00Z" }])), null, "a status since: a later build ended it");
  assert.equal(triedTwiceOf({ comments: [marked("red check"), gaveUp(GAVE_UP_AT, "NONE")] }), null, "an untrusted look-alike marker");
  const later = shiftMarker({ recovery: "resume", cause: "red-check", attempt: 1 }, "2026-12-08T10:40:00Z");
  assert.equal(triedTwiceOf(givenUp(20, [later])), null, "a recovery since it gave up");
  const owner = shiftMarker({ recovery: "resume", cause: "red-check", attempt: 0, by: "owner" }, "2026-12-08T10:40:00Z");
  assert.deepEqual(triedTwiceOf(givenUp(20, [owner])), { at: GAVE_UP_AT, cause: "red-check", retried: true }, "the owner's Retry, relabel still to do");
});

test("answerPlan: Retry on a spec the shift gave up on resumes its PR, or rebuilds without one, taking a build slot", () => {
  const out = triedPlan([{ id: "acme~app~20", doc: retry }, { id: "acme~app~21", doc: retry }], { free: 2 });
  assert.deepEqual(out.retry, [
    { id: "acme~app~20", repo: "acme/app", number: 20, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z", cause: "red-check", pr: 30, retried: false },
    { id: "acme~app~21", repo: "acme/app", number: 21, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z", cause: "red-check", pr: 31, retried: false },
  ]);
  assert.deepEqual(out.left, []);
  assert.match(triedPlan([{ id: "acme~app~20", doc: retry }], { free: 0 }).left[0].why, /slot/);
  assert.match(triedPlan([{ id: "acme~app~20", doc: retry }], { limitReset: AT }).left[0].why, /usage limit/);
  assert.deepEqual(triedPlan([{ id: "acme~app~22", doc: retry }]).left, [{ id: "acme~app~22", why: "a bug with a PR can't be resumed" }]);
});

test("answerPlan: Close closes the spec and its draft PR (a ready one stays), with no build slot needed", () => {
  const out = triedPlan([{ id: "acme~app~20", doc: close }, { id: "acme~app~21", doc: close }], { free: 0, limitReset: AT });
  assert.deepEqual(out.close.map((c) => [c.id, c.number, c.pr]), [["acme~app~20", 20, 30], ["acme~app~21", 21, null]]);
  assert.deepEqual(out.left, []);
});

test("answerPlan: Retry or Close on a spec the shift hasn't given up on, or given before it gave up → left in place, with why", () => {
  const out = triedPlan([
    { id: "acme~app~5", doc: retry },
    { id: "acme~app~4", doc: close },
    { id: "acme~app~20", doc: { ...retry, answeredAt: "2026-12-08T10:29:59Z" } },
    { id: "acme~app~21", doc: { option: "maybe", answeredAt: AT } },
    { id: "acme~app~20", doc: { option: "retry", text: "x", answeredAt: AT } },
  ], { free: 5 });
  assert.deepEqual(out.retry, []);
  assert.deepEqual(out.close, []);
  assert.deepEqual(out.left, [
    { id: "acme~app~5", why: "#5 isn't spec:stuck with the shift given up on it" },
    { id: "acme~app~4", why: "its option isn't one of the question's in its PR's Stuck section" },
    { id: "acme~app~20", why: "answered before the shift gave up on it" },
    { id: "acme~app~21", why: "its option isn't Retry or Close" },
    { id: "acme~app~20", why: "not an answer: exactly one of option and text, with answeredAt" },
  ]);
  const unlabelled = answerPlan([{ id: "acme~app~20", doc: close }], { repos: [{ ...triedRepos[0], stuck: [givenUp(20, [], [])] }], builds: triedBuilds, questionOf: () => Q });
  assert.match(unlabelled.left[0].why, /isn't spec:stuck/);
});

test("answerPlan: Give guidance on a spec the shift gave up on is written into Owner decisions, as a decision's answer", () => {
  const out = triedPlan([{ id: "acme~app~20", doc: { text: "Mock the clock in that test", answeredAt: AT, by: "u_1" } }]);
  assert.deepEqual(out.apply.map((a) => [a.number, a.pr, a.line]), [[20, 30, "- Guidance: Mock the clock in that test"]]);
});

test("applyRetry: posts the owner's resume marker, which never counts toward the automatic recoveries", () => {
  const { gh, calls } = stubGh();
  const a = { repo: "acme/app", number: 20, cause: "red-check", pr: 30, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z", retried: false };
  assert.deepEqual(applyRetry(a, gh), { did: "resume", posted: true });
  const [w] = writesOf(calls);
  assert.equal(w.path, "repos/acme/app/issues/20/comments");
  const body = JSON.parse(w.input).body;
  const fields = parseRecovery(body.split("\n")[0]);
  assert.deepEqual(fields, { recovery: "resume", cause: "red-check", attempt: 0, pr: 30, by: "owner" });
  assert.equal(countsToward(fields), false);
  assert.match(body, /owner chose Retry on the Ship dashboard \(2026-12-08T11:00:00\.000Z, by `u_1`\)/);
  assert.deepEqual(applyRetry({ ...a, pr: null }, stubGh().gh), { did: "rebuild", posted: true });
});

test("applyRetry: a Retry already posted since the shift gave up isn't posted again; a failed comment is its why", () => {
  const { gh, calls } = stubGh();
  assert.deepEqual(applyRetry({ repo: "acme/app", number: 20, cause: "red-check", pr: 30, retried: true, answeredAt: AT, by: "u_1" }, gh), { did: "resume", posted: false });
  assert.deepEqual(writesOf(calls), []);
  assert.deepEqual(applyRetry({ repo: "acme/app", number: 20, cause: "red-check", pr: 30, answeredAt: AT, by: "u_1" }, stubGh({ fail: ["POST repos/acme/app/issues/20/comments"] }).gh), { why: "couldn't comment on the spec" });
});

test("the owner's Retry doesn't use up the build's recoveries: after it, the shift still has its two", () => {
  const issue = { comments: [
    { body: `<!-- night-shift ${JSON.stringify({ status: "stuck", reason: "red check" })} -->`, created_at: "2026-12-08T10:00:00Z", author_association: "OWNER" },
    gaveUp("2026-12-08T10:30:00Z"),
    shiftMarker({ recovery: "resume", cause: "red-check", attempt: 0, pr: 30, by: "owner" }, "2026-12-08T11:00:00Z"),
  ] };
  const state = recoveryState(issue);
  assert.equal(state.attempts.length, 1);
  assert.equal(state.count, 0);
});

test("applyClose: comments, closes the draft PR, closes the spec as not planned, then removes spec:stuck", () => {
  const { gh, calls } = stubGh();
  const a = { repo: "acme/app", number: 20, pr: 30, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  assert.deepEqual(applyClose(a, gh), { marked: [], noted: [], left: [], notes: [] });
  const w = writesOf(calls);
  assert.deepEqual(w.map((c) => [c.method, c.path]), [
    ["POST", "repos/acme/app/issues/20/comments"], ["PATCH", "repos/acme/app/pulls/30"], ["PATCH", "repos/acme/app/issues/20"], ["DELETE", "repos/acme/app/issues/20/labels/spec%3Astuck"],
  ]);
  assert.match(JSON.parse(w[0].input).body, /^The owner closed this spec from the Ship dashboard \(2026-12-08T11:00:00\.000Z, by `u_1`\)\. The shift closed it as not planned and closed its draft PR #30/);
  assert.deepEqual(JSON.parse(w[1].input), { state: "closed" });
  assert.deepEqual(JSON.parse(w[2].input), { state: "closed", state_reason: "not_planned" });
  const bare = stubGh();
  assert.deepEqual(applyClose({ ...a, pr: null }, bare.gh), { marked: [], noted: [], left: [], notes: [] });
  assert.ok(!writesOf(bare.calls).some((c) => c.path.includes("/pulls/")), "no draft PR, none closed");
});

test("applyClose: a failed call stops there; the comment an earlier pass posted for this answer isn't posted again", () => {
  const a = { repo: "acme/app", number: 20, pr: 30, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  const prFails = stubGh({ fail: ["PATCH repos/acme/app/pulls/30"] });
  assert.deepEqual(applyClose(a, prFails.gh), { why: "couldn't close the spec's draft PR" });
  assert.ok(!writesOf(prFails.calls).some((c) => c.path === "repos/acme/app/issues/20" ), "the spec stays open, so the next pass finds it again");
  assert.deepEqual(applyClose(a, stubGh({ fail: ["POST repos/acme/app/issues/20/comments"] }).gh), { why: "couldn't comment on the spec" });
  assert.deepEqual(applyClose(a, stubGh({ fail: ["PATCH repos/acme/app/issues/20"] }).gh), { why: "couldn't close the spec" });
  const earlier = JSON.stringify({ author_association: "OWNER", body: "The owner closed this spec from the Ship dashboard (2026-12-08T11:00:00.000Z, by `u_1`). The shift closed it" });
  const again = stubGh({ comments: [earlier] });
  assert.deepEqual(applyClose(a, again.gh), { marked: [], noted: [], left: [], notes: [] });
  assert.ok(!writesOf(again.calls).some((c) => c.method === "POST"));
  const lookalike = stubGh({ comments: [JSON.stringify({ author_association: "NONE", body: JSON.parse(earlier).body })] });
  applyClose(a, lookalike.gh);
  assert.ok(writesOf(lookalike.calls).some((c) => c.method === "POST"), "an untrusted look-alike vouches for nothing");
});

test("applyClose: a spec:stuck label it can't remove is a note, not a failure: the answer is done once the spec is closed", () => {
  const a = { repo: "acme/app", number: 20, pr: null, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  const { gh, calls } = stubGh({ fail: ["DELETE repos/acme/app/issues/20/labels/spec%3Astuck"] });
  assert.deepEqual(applyClose(a, gh), { marked: [], noted: [], left: [], notes: ["couldn't remove spec:stuck from the closed #20: remove it by hand"] });
  assert.ok(writesOf(calls).some((c) => c.method === "PATCH" && c.path === "repos/acme/app/issues/20"), "the spec was closed");
});

const slicing = (deps) => `## Slicing\n\n- **Depends on:** ${deps}\n`;
test("applyClose: once the spec is closed, the specs waiting on it are marked stuck naming it; a stuck one keeps its reason; building ones are reported", () => {
  const a = { repo: "acme/app", number: 20, pr: null, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  const open = [
    { number: 21, labels: ["spec:waiting"], body: "- **Depends on:** #20" },
    { number: 22, labels: ["spec:stuck"], body: slicing("#20, #3") },
    { number: 23, labels: ["spec:building"], body: slicing("#20") },
    { number: 24, labels: ["spec:ready"], body: slicing("#19") },
    { number: 25, labels: ["spec:ready"], body: slicing("#20") },
  ];
  const { gh, calls } = stubGh({ open });
  assert.deepEqual(applyClose(a, gh), { marked: [21, 25], noted: [22], left: [23], notes: ["#23 depends on it but is building or in review: left as it is"] });
  const writes = writesOf(calls);
  const w = writes.map((c) => [c.method, c.path]);
  assert.deepEqual(w, [
    ["POST", "repos/acme/app/issues/20/comments"], ["PATCH", "repos/acme/app/issues/20"],
    ["POST", "repos/acme/app/issues/21/comments"], ["POST", "repos/acme/app/issues/21/labels"], ["DELETE", "repos/acme/app/issues/21/labels/spec%3Awaiting"],
    ["POST", "repos/acme/app/issues/22/comments"],
    ["POST", "repos/acme/app/issues/25/comments"], ["POST", "repos/acme/app/issues/25/labels"], ["DELETE", "repos/acme/app/issues/25/labels/spec%3Aready"],
    ["DELETE", "repos/acme/app/issues/20/labels/spec%3Astuck"],
  ], "the spec closes first, its dependents are told after, its label goes last");
  assert.match(JSON.parse(writes[2].input).body, /^<!-- night-shift \{"status":"stuck","shift":"shift","host":"cloud","pr":null,"reason":"its dependency #20 was closed by the owner"\} -->/);
  assert.equal(stuckCause("its dependency #20 was closed by the owner").cause, "owner", "the dependent's stuck reason is the owner's, never recovered");
  const kept = JSON.parse(writes[5].input).body;
  assert.match(kept, /^shift: #20, which this spec depends on, was closed by the owner from the Ship dashboard\./);
  assert.doesNotMatch(kept, /night-shift/, "an already stuck dependent keeps its own stuck reason");
});

test("applyClose: a queued dependent is marked stuck like a ready one, so it's never promoted; a draft gets its own note", () => {
  const a = { repo: "acme/app", number: 20, pr: null, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  const open = [
    { number: 26, labels: ["spec:queued"], body: slicing("#20") },
    { number: 27, labels: ["spec:draft"], body: slicing("#20") },
    { number: 28, labels: ["spec:in-review"], body: slicing("#20") },
  ];
  const { gh, calls } = stubGh({ open });
  assert.deepEqual(applyClose(a, gh), { marked: [26], noted: [], left: [27, 28], notes: [
    "#27 depends on it but is a draft: left as is",
    "#28 depends on it but is building or in review: left as it is",
  ] });
  const w = writesOf(calls);
  assert.deepEqual(w.filter((c) => c.path.includes("/26/")).map((c) => [c.method, c.path]), [
    ["POST", "repos/acme/app/issues/26/comments"], ["POST", "repos/acme/app/issues/26/labels"], ["DELETE", "repos/acme/app/issues/26/labels/spec%3Aqueued"],
  ]);
  assert.match(JSON.parse(w.find((c) => c.path === "repos/acme/app/issues/26/comments").input).body, /"reason":"its dependency #20 was closed by the owner"/);
  assert.ok(!w.some((c) => /\/(27|28)\//.test(c.path)), "a draft and a PR in review are left as they are");
});

test("applyClose: a dependent's Depends on line counts wherever it is, as the build reads it: under ## Design too", () => {
  const a = { repo: "acme/app", number: 20, pr: null, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  const open = [
    { number: 29, labels: ["spec:queued"], body: "## Design\n\n- **Depends on:** #20\n\n## Problem\nx\n" },
    { number: 30, labels: ["spec:ready"], body: "## Design\n\n- **Depends on:** #200\n" },
    { number: 31, labels: ["design:ready"], body: "- **Depends on:** #20\n" },
  ];
  const { gh, calls } = stubGh({ open });
  assert.deepEqual(applyClose(a, gh), { marked: [29], noted: [], left: [], notes: [] });
  assert.deepEqual(writesOf(calls).filter((c) => c.path.includes("/29/")).map((c) => c.method), ["POST", "POST", "DELETE"]);
  assert.ok(!writesOf(calls).some((c) => /\/(30|31)\//.test(c.path)), "#200 isn't #20, and a design isn't a spec");
});

test("applyClose: the dependent's stuck status is written by build-spec's statusComment, so its marker can't be closed early", () => {
  const a = { repo: "acme/app", number: 20, pr: null, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  const { gh, calls } = stubGh({ open: [{ number: 21, labels: ["spec:waiting"], body: "- **Depends on:** #20" }] });
  applyClose(a, gh);
  const body = JSON.parse(writesOf(calls).find((c) => c.path === "repos/acme/app/issues/21/comments").input).body;
  assert.equal(body, statusComment({ status: "stuck", shift: "shift", host: "cloud", pr: null, reason: "its dependency #20 was closed by the owner" },
    "shift: #20, which this spec depends on, was closed by the owner from the Ship dashboard, so this spec can't be built as it is. Change its Depends on, or close it too."));
  assert.equal(statusComment({ reason: "a -- b" }, "x"), '<!-- night-shift {"reason":"a -\\u002d b"} -->\nx\n', "the shared writer escapes --");
});

test("applyClose: a failed close tells no dependent; a dependent it can't tell is a note, the spec stays closed and the answer done", () => {
  const a = { repo: "acme/app", number: 20, pr: null, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  const open = [{ number: 21, labels: ["spec:waiting"], body: "- **Depends on:** #20" }];
  const closeFails = stubGh({ open, fail: ["PATCH repos/acme/app/issues/20"] });
  assert.deepEqual(applyClose(a, closeFails.gh), { why: "couldn't close the spec" });
  assert.ok(!writesOf(closeFails.calls).some((c) => c.path.includes("/issues/21")), "no dependent is told the spec closed when it didn't");
  const markFails = stubGh({ open, fail: ["POST repos/acme/app/issues/21/labels"] });
  assert.deepEqual(applyClose(a, markFails.gh), { marked: [], noted: [], left: [], notes: ["couldn't label #21 spec:stuck: tell it by hand that #20 is closed"] });
  const readFails = stubGh({ open, fail: ["GET repos/acme/app/issues?state=open&per_page=100"] });
  assert.deepEqual(applyClose(a, readFails.gh).notes, ["couldn't read the repo's open specs: the specs waiting on #20 weren't told"]);
});

test("applyClose: a dependent an earlier pass already told isn't commented on again", () => {
  const a = { repo: "acme/app", number: 20, pr: null, by: "u_1", answeredAt: "2026-12-08T11:00:00.000Z" };
  const status = JSON.stringify({ author_association: "OWNER", body: '<!-- night-shift {"status":"stuck","reason":"its dependency #20 was closed by the owner"} -->' });
  const waiting = stubGh({ open: [{ number: 21, labels: ["spec:waiting"], body: "- **Depends on:** #20" }], commentsOf: { 21: [status] } });
  assert.deepEqual(applyClose(a, waiting.gh).marked, [21]);
  assert.deepEqual(writesOf(waiting.calls).filter((c) => c.path.includes("/21/")).map((c) => c.method), ["POST", "DELETE"], "only its labels");
  assert.match(writesOf(waiting.calls).find((c) => c.path.includes("/21/")).path, /labels$/);
  const note = JSON.stringify({ author_association: "OWNER", body: "shift: #20, which this spec depends on, was closed by the owner from the Ship dashboard. Its own" });
  const stuck = stubGh({ open: [{ number: 22, labels: ["spec:stuck"], body: slicing("#20") }], commentsOf: { 22: [note] } });
  assert.deepEqual(applyClose(a, stuck.gh).noted, [22]);
  assert.ok(!writesOf(stuck.calls).some((c) => c.path.includes("/22/")));
});

// --- writing one answer into its spec (gh injected)

const ans = { id: "acme~app~4", repo: "acme/app", number: 4, pr: 9, line: "- Q?: A", by: "u_1", answeredAt: AT };
const shiftComment = (line, author_association = "OWNER") => JSON.stringify({ author_association, body: `The owner answered on the Ship dashboard (${AT}, by \`u_1\`). The shift copied the answer into this spec's Owner decisions and resumes the build on #9:\n\n${line}\n` });
function stubGh({ body = "## Problem\nx\n", comments = [], fail = [], open = [], commentsOf = {} } = {}) {
  const calls = [];
  const gh = (args, input) => {
    const path = args.find((x) => x.startsWith("repos/"));
    const method = args.includes("PATCH") ? "PATCH" : args.includes("DELETE") ? "DELETE" : input != null ? "POST" : "GET";
    calls.push({ method, path, input });
    if (fail.includes(`${method} ${path}`)) return { status: 1, stdout: "" };
    if (method !== "GET") return { status: 0, stdout: "1\n" };
    if (path.includes("/issues?state=open")) return { status: 0, stdout: open.map((i) => `${JSON.stringify(i)}\n`).join("") };
    const n = path.match(/issues\/(\d+)\/comments$/)?.[1];
    if (n) return { status: 0, stdout: (commentsOf[n] ?? comments).map((c) => `${c}\n`).join("") };
    return { status: 0, stdout: `${body}\n` };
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
const method = a.includes("PATCH") ? "PATCH" : a.includes("DELETE") ? "DELETE" : input ? "POST" : "GET";
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ method, path, input }) + "\\n");
let done = [];
try { done = JSON.parse(fs.readFileSync(${JSON.stringify(failed)}, "utf8")); } catch {}
const key = method + " " + path;
if (${JSON.stringify(failOnce)}.includes(key) && !done.includes(key)) { fs.writeFileSync(${JSON.stringify(failed)}, JSON.stringify([...done, key])); process.exit(1); }
process.stdout.write(method !== "GET" ? "1\\n" : ${JSON.stringify(routes)}[path] ?? "");
`);
  chmodSync(gh, 0o755);
  return { gh, writes: () => readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.method !== "GET") };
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
  assert.deepEqual(JSON.parse(runAnswers(home, gh, "--taken", "99").stdout), { apply: [], closed: [], left: [{ id: "acme~app~4", why: "no free build slot" }] });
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

const triedInput = JSON.stringify({ repos: [{ repo: "acme/app", issues: [], prs: [{ number: 30, draft: true, head: "spec/20-x", sha: "b".repeat(40) }], stuck: [
  { number: 20, labels: [{ name: "spec:stuck" }], comments: [
    night({ status: "dispatched", shift: "shift", host: "cloud", session: "s20" }, "2026-12-08T09:00:00Z"),
    night({ status: "stuck", pr: 30, reason: "red check after 2 fix rounds" }, STUCK_AT),
    { marker: '<!-- ship:shift {"recovery":"gave-up","cause":"red-check","attempt":0,"pr":30} -->', created_at: "2026-12-08T10:30:00Z", author_association: "OWNER" },
  ] },
] }] });
const runTried = (home, gh) => spawnSync("node", [shiftScript, "answers", "--dir", join(home, "db")], { input: triedInput, encoding: "utf8", env: { ...process.env, SHIP_HOME: home, SHIP_GH: gh } });

test("cli: Retry posts the owner's resume marker, logs it and hands the spec back to resume; nothing of the answer printed", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  save(home, "acme~app~20", { option: "retry", answeredAt: AT, by: "u_1" });
  const { gh, writes } = fakeGh(home, {});
  const r = runTried(home, gh);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out, { apply: [{ id: "acme~app~20", repo: "acme/app", number: 20, host: "cloud", session: "s20", pr: 30, retry: "resume" }], closed: [], left: [] });
  const w = writes();
  assert.deepEqual(w.map((c) => [c.method, c.path]), [["POST", "repos/acme/app/issues/20/comments"]]);
  assert.match(JSON.parse(w[0].input).body, /^<!-- ship:shift \{"recovery":"resume","cause":"red-check","attempt":0,"pr":30,"by":"owner"\} -->/);
  const log = readFileSync(join(home, "shift", "shift.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(log.map((e) => [e.event, e.number, e.did, e.attempt]), [["recovery", 20, "resume", 0]]);
});

test("cli: Close closes the spec and its draft PR, and prints it under closed", () => {
  const home = mkdtempSync(join(tmpdir(), "shift-answers-"));
  save(home, "acme~app~20", { option: "close", answeredAt: AT, by: "u_1" });
  const { gh, writes } = fakeGh(home, {});
  const out = JSON.parse(runTried(home, gh).stdout);
  assert.deepEqual(out, { apply: [], closed: [{ id: "acme~app~20", repo: "acme/app", number: 20, pr: 30, marked: [], noted: [], notes: [] }], left: [] });
  assert.deepEqual(writes().map((c) => [c.method, c.path]), [
    ["POST", "repos/acme/app/issues/20/comments"], ["PATCH", "repos/acme/app/pulls/30"], ["PATCH", "repos/acme/app/issues/20"], ["DELETE", "repos/acme/app/issues/20/labels/spec%3Astuck"],
  ]);
});
