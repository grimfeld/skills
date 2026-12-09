// node --test skills/dashboard/scripts/board.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { prFacts, isOpenPr, failingCheck, ago, normaliseRepo, mergeProjects, isMissingFile, needsCheckRead, needsCommentRead, parseReview, safeUrl, openQuestions, designLink, morningPage, morningSpecs, shipYml, actionsEnabled, approveLabels, unapproveLabels, fileText, landFor, LAND, MIN_SHIP_VERSION, prAction, labelWrite, writeError, WRITE_DEFINITE, preselectEnvironment, sessionLink, singleFlight, validSnapshot, shiftState, nextPassMinutes, nextPassText, clearText, capInForce, shiftView, shiftSnapshot, shiftHomes, isShiftHome, readShift, loginOf, SHIFT_HOME_MARK } from "./board.mjs";

const NOW = Date.parse("2026-11-23T12:00:00Z");
const hoursAgo = (h) => new Date(NOW - h * 3600e3).toISOString();
const issue = (number, labels, { state = "OPEN", updated = hoursAgo(2) } = {}) =>
  ({ number, title: `Issue ${number}`, state, labels, created_at: hoursAgo(100), updated_at: updated });

// list_pull_requests' head and base carry the repo; a PR from a fork has the fork as its head repo.
const HEAD_SHA = "4cdf6f5e0123456789abcdef0123456789abcdef";
const ref = (name, repo = "acme/app", sha = HEAD_SHA) => ({ ref: name, sha, repo: { full_name: repo } });
const pr = (number, labels, { draft = false, state = "open", merged = false, updated = hoursAgo(3), merged_at = null } = {}) => ({
  number, title: `PR ${number}`, state, draft, merged, merged_at, labels, html_url: `https://evil.example/acme/app/pull/${number}`,
  created_at: hoursAgo(200), updated_at: updated, head: ref(`branch-${number}`), base: ref("main"),
});

const failing = (checks) => Object.entries(checks).filter(([, c]) => failingCheck(c)).map(([n]) => Number(n));

test("a failing check run or commit status fails; the pending ship status, skipped and running runs don't", () => {
  const checks = {
    30: { check_runs: [{ name: "test", status: "completed", conclusion: "failure" }] },
    31: { check_runs: [{ name: "lint", status: "completed", conclusion: "skipped" }], statuses: [{ context: "ship", state: "pending" }, { context: "ship", state: "failure" }] },
    32: { statuses: [{ context: "ci/build", state: "error" }] },
    33: { check_runs: [{ name: "test", status: "in_progress", conclusion: null }] },
  };
  assert.deepEqual(failing(checks), [30, 32]);
});

test("each check is judged by its latest run: a cancelled duplicate before a pass isn't failing", () => {
  const run = (id, started_at, conclusion, name = "e2e") => ({ id, name, status: "completed", conclusion, started_at });
  const checks = {
    // cancelled, then success: not failing
    34: { check_runs: [run(2, "2026-11-24T10:05:00Z", "success"), run(1, "2026-11-24T10:00:00Z", "cancelled")] },
    // success, then cancelled: failing
    35: { check_runs: [run(1, "2026-11-24T10:00:00Z", "success"), run(2, "2026-11-24T10:05:00Z", "cancelled")] },
    // same start: the higher id wins
    36: { check_runs: [run(9, "2026-11-24T10:00:00Z", "success"), run(8, "2026-11-24T10:00:00Z", "cancelled")] },
    // another check's failure still counts
    37: { check_runs: [run(1, "2026-11-24T10:00:00Z", "cancelled"), run(2, "2026-11-24T10:05:00Z", "success"), run(3, "2026-11-24T10:00:00Z", "failure", "lint")] },
  };
  assert.deepEqual(failing(checks), [35, 37]);
});

test("ago reads in minutes, then hours up to two days, then days", () => {
  assert.deepEqual([ago(20 * 60e3), ago(31 * 3600e3), ago(47.5 * 3600e3), ago(50 * 3600e3), ago(-5)], ["20 min", "31 h", "47 h", "2 d", "1 min"]);
});

test("normaliseRepo turns a pasted repo into owner/name, and rejects anything else", () => {
  assert.deepEqual(
    ["https://github.com/o/r.git/", "  acme/app ", "github.com/acme/app", "acme/my.repo-2", "acme", "a/b/c", "acme/ap p", "", "https://gitlab.com/o/r", null].map(normaliseRepo),
    ["o/r", "acme/app", "acme/app", "acme/my.repo-2", null, null, null, null, null, null],
  );
});

test("mergeProjects keeps each repo once, ignoring case, in first-seen order and spelling", () => {
  assert.deepEqual(mergeProjects(["Acme/App", "acme/api"], ["acme/app", "zed/x", "ACME/API"]), ["Acme/App", "acme/api", "zed/x"]);
  assert.deepEqual(mergeProjects(undefined, ["a/b"]), ["a/b"]);
});

test("Landed holds specs closed within the last 7 days, not older ones", () => {
  const closed = (number, updated) => issue(number, ["spec:building"], { state: "closed", updated });
  const landed = pipeline("acme/app", [closed(1, hoursAgo(7 * 24 - 1)), closed(2, hoursAgo(7 * 24 + 1))], [], {}, NOW).specs.landed;
  assert.deepEqual(landed.map((i) => i.number), [1]);
});

// The GitHub connector's answer for a path that isn't there, as observed.
const MISSING = "Failed to get file contents. The path does not point to a file or directory, or the file does not exist in the repository.";

test("isMissingFile: the GitHub connector's missing-file tool_error means the file isn't there", () => {
  assert.equal(isMissingFile({ code: "tool_error", message: MISSING }), true);
  assert.equal(isMissingFile({ code: "tool_error", message: "GET .../contents/docs/agents/shipping.md: 404 Not Found []" }), true);
});

test("isMissingFile: a GitHub hiccup or another refusal is not a missing file", () => {
  assert.equal(isMissingFile({ code: "tool_error", message: "GET .../contents/docs/agents/shipping.md: 502 Bad Gateway []" }), false);
  assert.equal(isMissingFile({ code: "tool_error", message: "API rate limit exceeded for user." }), false);
  assert.equal(isMissingFile({ code: "rate_limited", message: "not found" }), false);
  assert.equal(isMissingFile({ code: "upstream_error", message: MISSING }), false);
  assert.equal(isMissingFile(undefined), false);
});

// needsCheckRead(prevRead, check, pr, refresh): whether a ready PR's checks are read (again).
const PR = { number: 4, state: "open", updated_at: hoursAgo(3) };
const lastRead = { updatedAt: PR.updated_at, pending: false };
const passed = { check_runs: [{ name: "test", status: "completed", conclusion: "success" }], statuses: [{ context: "ship", state: "pending" }] };

test("needsCheckRead: a PR never read is read", () => {
  assert.equal(needsCheckRead(undefined, undefined, PR, false), true);
});

test("needsCheckRead: an unchanged PR whose checks finished is not read again; Refresh reads it", () => {
  assert.equal(needsCheckRead(lastRead, passed, PR, false), false);
  assert.equal(needsCheckRead(lastRead, passed, PR, true), true);
});

test("needsCheckRead: the pending ship status alone doesn't make a PR re-read", () => {
  const onlyShip = { check_runs: [], statuses: [{ context: "ship", state: "pending" }] };
  assert.equal(needsCheckRead(lastRead, onlyShip, PR, false), false);
});

test("needsCheckRead: an unchanged PR with a run queued or in progress, or another status pending, is re-read", () => {
  for (const status of ["queued", "in_progress"]) {
    assert.equal(needsCheckRead(lastRead, { check_runs: [{ name: "test", status, conclusion: null }], statuses: [] }, PR, false), true, status);
  }
  assert.equal(needsCheckRead(lastRead, { check_runs: [], statuses: [{ context: "ci/build", state: "pending" }] }, PR, false), true);
});

test("needsCheckRead: a run replaced by a newer run of the same check doesn't keep the PR re-read", () => {
  const replaced = { check_runs: [
    { id: 1, name: "e2e", status: "in_progress", conclusion: null, started_at: "2026-11-24T10:00:00Z" },
    { id: 2, name: "e2e", status: "completed", conclusion: "success", started_at: "2026-11-24T10:05:00Z" },
  ], statuses: [] };
  assert.equal(needsCheckRead(lastRead, replaced, PR, false), false);
});

test("each check is judged by name and app: another app's later run of the same name doesn't hide a failure", () => {
  const checks = { 38: { check_runs: [
    { id: 1, name: "e2e", app: { id: 15368 }, status: "completed", conclusion: "failure", started_at: "2026-11-24T10:00:00Z" },
    { id: 2, name: "e2e", app: { id: 999 }, status: "completed", conclusion: "success", started_at: "2026-11-24T10:05:00Z" },
  ] } };
  assert.deepEqual(failing(checks), [38]);
});

test("needsCheckRead: checks that couldn't be read are read again", () => {
  assert.equal(needsCheckRead(lastRead, { unknown: true, code: "upstream_error" }, PR, false), true);
});

test("needsCheckRead: a PR updated since its last read is re-read", () => {
  assert.equal(needsCheckRead(lastRead, passed, { ...PR, updated_at: hoursAgo(1) }, false), true);
});

test("needsCheckRead: a read still in flight is never doubled, even on Refresh", () => {
  const inFlight = { updatedAt: hoursAgo(5), pending: true };
  assert.equal(needsCheckRead(inFlight, undefined, { ...PR, updated_at: hoursAgo(1) }, false), false);
  assert.equal(needsCheckRead(inFlight, undefined, PR, true), false);
});

const SPEC = { number: 7, updated_at: hoursAgo(3) };

test("needsCommentRead: a spec never read is read", () => {
  assert.equal(needsCommentRead(undefined, SPEC), true);
});

test("needsCommentRead: a read in flight is never doubled", () => {
  assert.equal(needsCommentRead({ updatedAt: hoursAgo(9), pending: true, failed: false }, SPEC), false);
});

test("needsCommentRead: an unchanged spec read fine isn't read again; one updated since is", () => {
  assert.equal(needsCommentRead({ updatedAt: SPEC.updated_at, pending: false, failed: false }, SPEC), false);
  assert.equal(needsCommentRead({ updatedAt: hoursAgo(9), pending: false, failed: false }, SPEC), true);
});

test("needsCommentRead: a spec whose last read failed is read again", () => {
  assert.equal(needsCommentRead({ updatedAt: SPEC.updated_at, pending: false, failed: true }, SPEC), true);
});

// ---- PR card details: the pr-review section render-report.py writes into PR descriptions.

// PR #88's section, as pr-review wrote it.
const REVIEW = `Closes #71

<!-- pr-review:start -->
## Review

**Approve with suggestions.** nothing blocking · 4 smaller improvements · no CI checks in this repository

[Full report](https://claude.ai/artifact/49w8qQ97Gh5XNtkCBgHKev)

### What changes

**Dashboard**

- \`/ship:dashboard\` publishes one private claude.ai page, and republishes to the same page later.

### Risks

- **Connector scope:** the page reads GitHub with your own connector credentials. A person should approve this connector scope (\`skills/dashboard/SKILL.md\`).
- **Never opened against real repos:** the connector calls were tested only against a mock.

<details><summary>Worth fixing later (4)</summary>

- **Error handling:** Refresh while file reads are refused serves cached data for up to 4 minutes

</details>

<sub>pr-review · head \`4cdf6f5\` · 2026-11-23 14:40 · reviewers: quality</sub>

<!-- pr-review:end -->

🤖 Generated with [Claude Code](https://claude.com/claude-code)`;

test("parseReview reads the verdict line, the risks and the Full report link from the review section", () => {
  assert.deepEqual(parseReview(REVIEW), {
    verdict: "Approve with suggestions", tone: "warn", head: "4cdf6f5",
    line: "Approve with suggestions. nothing blocking · 4 smaller improvements · no CI checks in this repository",
    risks: 2,
    reportUrl: "https://claude.ai/artifact/49w8qQ97Gh5XNtkCBgHKev",
    previewUrl: null,
  });
});

test("parseReview: a description without the review section has no review", () => {
  assert.equal(parseReview("Closes #71\n\nSome description."), null);
  assert.equal(parseReview(undefined), null);
  assert.equal(parseReview("<!-- pr-review:start -->\n**Approve.** cut off"), null, "no end marker");
});

test("parseReview: the 'None found' bullet means zero risks; Preview and Full report links both read", () => {
  const body = [
    "<!-- pr-review:start -->", "## Review", "",
    "**Approve.** nothing blocking · CI green", "",
    "[Preview](https://app-git-x.vercel.app/) · [Full report](https://claude.ai/artifact/abc)", "",
    "### Risks", "",
    "- None found: no migration, data removal, auth, dependency or deploy change.", "",
    "<sub>pr-review · head `abc1234` · 2026-11-23 · reviewers: quality</sub>", "",
    "<!-- pr-review:end -->",
  ].join("\n");
  assert.deepEqual(parseReview(body), {
    verdict: "Approve", tone: "good", head: "abc1234", line: "Approve. nothing blocking · CI green", risks: 0,
    reportUrl: "https://claude.ai/artifact/abc", previewUrl: "https://app-git-x.vercel.app/",
  });
});

test("parseReview: links that aren't https are dropped", () => {
  const body = "<!-- pr-review:start -->\n**Changes requested.** 1 to fix\n\n[Preview](javascript:alert(1)) · [Full report](http://claude.ai/x)\n<!-- pr-review:end -->";
  const review = parseReview(body);
  assert.equal(review.previewUrl, null);
  assert.equal(review.reportUrl, null);
  assert.equal(review.verdict, "Changes requested");
  assert.equal(review.risks, null, "no Risks heading: the count is unknown, not zero");
});

test("parseReview: each verdict render-report.py writes carries its tone; an unknown one has none", () => {
  const tone = (verdict) => parseReview(`<!-- pr-review:start -->\n**${verdict}.** x\n<!-- pr-review:end -->`).tone;
  assert.equal(tone("Approve"), "good");
  assert.equal(tone("Approve with suggestions"), "warn");
  assert.equal(tone("Changes requested"), "bad");
  assert.equal(tone("Ship it"), null);
});

test("parseReview: no head line, or one that isn't a commit, gives no head", () => {
  assert.equal(parseReview("<!-- pr-review:start -->\n**Approve.** x\n<!-- pr-review:end -->").head, null);
  assert.equal(parseReview("<!-- pr-review:start -->\n**Approve.** x\n<sub>pr-review · head `?` · d</sub>\n<!-- pr-review:end -->").head, null);
});

test("safeUrl keeps https links only", () => {
  assert.equal(safeUrl("https://claude.ai/artifact/x"), "https://claude.ai/artifact/x");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "http://claude.ai", "//claude.ai/x", "", null]) assert.equal(safeUrl(bad), null, bad);
});

test("safeUrl with hosts keeps only links on those hosts", () => {
  assert.equal(safeUrl("https://claude.ai/artifact/x", ["claude.ai"]), "https://claude.ai/artifact/x");
  assert.equal(safeUrl("https://evil.example/artifact/x", ["claude.ai"]), null);
  assert.equal(safeUrl("https://claude.ai.evil.example/x", ["claude.ai"]), null);
  assert.equal(safeUrl("https://user@evil.example/x", ["claude.ai"]), null);
  assert.equal(safeUrl("http://claude.ai/x", ["claude.ai"]), null);
});

test("parseReview: a Full report link off claude.ai is dropped; Preview may be any https host", () => {
  const body = "<!-- pr-review:start -->\n**Approve.** fine\n\n[Preview](https://evil.example/p) · [Full report](https://evil.example/r)\n<!-- pr-review:end -->";
  const review = parseReview(body);
  assert.equal(review.reportUrl, null);
  assert.equal(review.previewUrl, "https://evil.example/p");
});

const branchPr = (number, head, base, extra = {}, headRepo = "acme/app") => ({ ...pr(number, ["pr-reviewed"], extra), head: ref(head, headRepo), base: ref(base) });

// prFacts: a PR's review, label step and stacked base, as Review rows and PR stage items carry them.
const factsOf = (prs, n, project = "acme/app") => prFacts(project, prs.find((p) => p.number === n), prs.filter(isOpenPr));

test("prFacts: a PR whose base is another open PR's branch lands after it; a PR on the default branch lands on its own", () => {
  const prs = [
    branchPr(10, "spec/71-ship-dashboard", "main"),
    branchPr(11, "spec/72-dashboard-card-details", "spec/71-ship-dashboard"),
    branchPr(12, "spec/73-other", "spec/old-merged", { state: "closed" }),
    branchPr(13, "spec/74-on-merged", "spec/73-other"),
  ];
  assert.deepEqual([10, 11, 13].map((n) => factsOf(prs, n).landsAfter), [null, 10, null]);
});

test("prFacts: a PR doesn't land after a fork's PR whose branch has the same name as its base", () => {
  assert.equal(factsOf([branchPr(20, "feature", "main", {}, "mallory/app"), branchPr(21, "next", "feature")], 21).landsAfter, null);
  assert.equal(factsOf([branchPr(20, "feature", "main"), branchPr(21, "next", "feature")], 21).landsAfter, 20);
});

test("prFacts: a PR carries its review, or null when the description has none", () => {
  const prs = [{ ...pr(1, ["pr-reviewed"]), body: REVIEW }, pr(2, ["pr-reviewed"])];
  assert.equal(factsOf(prs, 1).review.risks, 2);
  assert.equal(factsOf(prs, 1).review.reportUrl, "https://claude.ai/artifact/49w8qQ97Gh5XNtkCBgHKev");
  assert.equal(factsOf(prs, 2).review, null);
});

test("prFacts: a review of an older head is out of date: no verdict, tone, line or risks, links kept", () => {
  const prs = [{ ...pr(1, ["pr-reviewed"]), body: REVIEW, head: ref("x", "acme/app", "9999999aaaa") }];
  assert.deepEqual(factsOf(prs, 1).review, {
    verdict: null, tone: null, line: null, risks: null, head: "4cdf6f5", outOfDate: true,
    reportUrl: "https://claude.ai/artifact/49w8qQ97Gh5XNtkCBgHKev", previewUrl: null,
  });
});

test("prFacts: a review of the PR's current head is believed", () => {
  const { review } = factsOf([{ ...pr(1, ["pr-reviewed"]), body: REVIEW }], 1);
  assert.equal(review.verdict, "Approve with suggestions");
  assert.equal(review.tone, "warn");
  assert.equal(review.outOfDate, false);
});

test("prFacts: a review section on a PR from a fork is ignored, verdict and links alike", () => {
  assert.equal(factsOf([{ ...pr(1, ["pr-reviewed"]), body: REVIEW, head: ref("x", "mallory/app") }], 1).review, null);
  assert.equal(factsOf([{ ...pr(2, ["pr-reviewed"]), body: REVIEW, head: { ref: "x", sha: HEAD_SHA, repo: null } }], 2).review, null, "a deleted fork has no head repo");
});

// ---- Spec, design and morning-page details.

// The spec template's tail (skills/spec-me/templates/spec.md).
const spec = (questions) => `## Size\n\nOne PR.\n\n## Open questions\n\n${questions}\n\n<!-- Below this line, \`/ship:slice\` writes "Slicing" and "Tickets", and the night shift writes "Build". -->\n\n## Slicing\n\n- **Estimate:** ~200 lines\n- **Decision:** one PR\n`;

test("openQuestions: 'None' or an empty section counts 0; three questions count 3, their sub-points not", () => {
  assert.equal(openQuestions(spec("None")), 0);
  assert.equal(openQuestions(spec("- None.")), 0);
  assert.equal(openQuestions(spec("")), 0);
  assert.equal(openQuestions(spec("- Which tab first?\n- Who owns retries?\n  - one option\n  - another\n- Cache or not?")), 3);
});

test("openQuestions: prose that isn't 'None' counts as one question", () => {
  assert.equal(openQuestions(spec("Whether the cache should outlive a reload is still open.")), 1);
});

test("openQuestions: a body without the section has no count", () => {
  assert.equal(openQuestions("## Problem\n\nx"), null);
  assert.equal(openQuestions(undefined), null);
});

// A design issue (skills/design-me/templates/design-issue.md).
const design = (artifact) => `## Design\n\n- **Module:** Board\n- **Artifact:** ${artifact}\n\nThe board's first look.\n\n<!-- Below this line, \`/ship:design-me\` writes "Intakes": one entry per run. -->\n\n## Intakes\n\n- [Earlier look](https://claude.ai/artifact/old)\n`;

test("designLink: the Artifact line's link, bare, in angle brackets or as a Markdown link", () => {
  assert.equal(designLink(design("https://claude.ai/artifact/abc123")), "https://claude.ai/artifact/abc123");
  assert.equal(designLink(design("<https://claude.ai/artifact/abc123>")), "https://claude.ai/artifact/abc123");
  assert.equal(designLink(design("[Board design](https://claude.ai/artifact/abc123)")), "https://claude.ai/artifact/abc123");
});

test("designLink: no link, a placeholder or a link that isn't https gives none", () => {
  assert.equal(designLink("## Design\n\n- **Module:** Board\n"), null);
  assert.equal(designLink(design("<claude.ai artifact link>")), null);
  assert.equal(designLink(design("javascript:alert(1)")), null);
  assert.equal(designLink(design("[x](javascript:alert(1)) https://claude.ai/artifact/later")), null, "only the first link on the line counts");
});

// night-shift's morning step 5 comment.
const morning = (url, hours, author_association = "OWNER") => ({ body: `<!-- ship:morning-page -->\nReviewed on this morning's page: ${url}`, created_at: hoursAgo(hours), user: { login: "someone" }, author_association });
const remark = (hours) => ({ body: "night-shift: building tonight in https://claude.ai/code/session_1.", created_at: hoursAgo(hours) });

test("morningPage: no marker comment, no page", () => {
  assert.equal(morningPage([]), null);
  assert.equal(morningPage([remark(3)]), null);
  assert.equal(morningPage(undefined), null);
});

test("morningPage: one marker comment gives its page and when it was posted", () => {
  assert.deepEqual(morningPage([remark(30), morning("https://claude.ai/artifact/m1", 20)]), { url: "https://claude.ai/artifact/m1", at: hoursAgo(20) });
});

test("morningPage: of two markers, the newest wins, in whatever order the comments come", () => {
  const comments = [morning("https://claude.ai/artifact/new", 2), remark(10), morning("https://claude.ai/artifact/old", 26)];
  assert.equal(morningPage(comments).url, "https://claude.ai/artifact/new");
  assert.equal(morningPage([...comments].reverse()).url, "https://claude.ai/artifact/new");
});

test("morningPage: a marker comment whose link isn't https is skipped", () => {
  assert.equal(morningPage([morning("https://claude.ai/artifact/ok", 30), morning("javascript:alert(1)", 2)]).url, "https://claude.ai/artifact/ok");
  assert.equal(morningPage([{ body: "Reviewed on this morning's page: https://claude.ai/artifact/x", created_at: hoursAgo(1) }]), null, "no marker");
});

test("designLink: a link off claude.ai gives none", () => {
  assert.equal(designLink(design("https://evil.example/artifact/abc123")), null);
});

test("morningPage: a marker comment linking off claude.ai is skipped", () => {
  assert.equal(morningPage([morning("https://claude.ai/artifact/ok", 30), morning("https://evil.example/artifact/x", 2)]).url, "https://claude.ai/artifact/ok");
});

test("morningPage: a newer marker from someone without write access is ignored", () => {
  for (const who of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", null]) {
    const comments = [morning("https://claude.ai/artifact/real", 30, "OWNER"), morning("https://claude.ai/artifact/fake", 1, who)];
    assert.equal(morningPage(comments).url, "https://claude.ai/artifact/real", String(who));
  }
  assert.equal(morningPage([morning("https://claude.ai/artifact/m", 1, "MEMBER")]).url, "https://claude.ai/artifact/m");
  assert.equal(morningPage([morning("https://claude.ai/artifact/c", 1, "COLLABORATOR")]).url, "https://claude.ai/artifact/c");
});

test("morningSpecs: specs updated in the last 7 days, newest first, at most 3; other issues and older specs left out", () => {
  const issues = [
    issue(1, ["spec:in-review"], { updated: hoursAgo(20) }),
    issue(2, ["spec:in-review"], { state: "CLOSED", updated: hoursAgo(2) }),
    issue(3, ["bug"], { updated: hoursAgo(1) }),
    issue(4, ["spec:ready"], { updated: hoursAgo(24 * 8) }),
    issue(5, ["design:ready"], { updated: hoursAgo(1) }),
  ];
  assert.deepEqual(morningSpecs(issues, NOW).map((i) => i.number), [2, 1]);
  const many = Array.from({ length: 14 }, (_, n) => issue(n + 1, ["spec:building"], { updated: hoursAgo(n + 1) }));
  assert.deepEqual(morningSpecs(many, NOW).map((i) => i.number), [1, 2, 3]);
});

const linked = (number, body, head, extra = {}, headRepo = "acme/app") => ({ ...pr(number, [], extra), body, head: ref(head, headRepo), base: ref("main") });

// A building spec's PR, as its stage item's "→ PR #n" note names it (specPr).
const specPrOf = (prs) => {
  const notes = pipeline("acme/app", [{ ...issue(7, ["spec:building"]), body: spec("None") }], prs, {}, NOW).specs.building[0].notes;
  return Number(notes.map((n) => n.text.match(/^→ PR #(\d+)$/)?.[1]).find(Boolean)) || null;
};

test("a spec's PR is found by a closing keyword or its spec/<n>- branch", () => {
  assert.equal(specPrOf([linked(20, "Closes #7\n\nMore.", "feature/x")]), 20);
  assert.equal(specPrOf([linked(21, "Refs #87 and #80", "spec/7-thing")]), 21);
  assert.equal(specPrOf([linked(22, "no link", "feature/y")]), null);
});

test("a spec's open PR is linked before a merged one, and a PR closed unmerged never", () => {
  const prs = [
    linked(30, "Fixes #7", "a", { state: "closed", merged: true, merged_at: hoursAgo(50) }),
    linked(31, "Resolves #7", "b", { state: "closed" }),
    linked(32, "closes #7", "c"),
  ];
  assert.equal(specPrOf(prs), 32);
  assert.equal(specPrOf(prs.slice(0, 2)), 30);
});

test("a spec's PR: 'Closes #70' doesn't close spec 7, nor does a spec/70- branch", () => {
  assert.equal(specPrOf([linked(40, "Closes #70", "feature/y"), linked(41, "x", "spec/70-other")]), null);
});

test("a spec's PR: of two merged PRs, the newer one", () => {
  const merged = (n, hours) => linked(n, "Closes #7", `b${n}`, { state: "closed", merged: true, merged_at: hoursAgo(hours) });
  assert.equal(specPrOf([merged(50, 60), merged(51, 10), merged(52, 30)]), 51);
});

test("a spec's PR: a PR from a fork never counts, even one that closes it or uses its branch name", () => {
  assert.equal(specPrOf([linked(60, "Closes #7", "spec/7-thing", {}, "mallory/app")]), null);
});

test("a spec's PR: when several open PRs match, the spec/<n>- branch wins over a closing keyword", () => {
  assert.equal(specPrOf([linked(70, "Closes #7", "feature/z"), linked(71, "x", "spec/7-thing")]), 71);
  assert.equal(specPrOf([linked(71, "x", "spec/7-thing"), linked(70, "Closes #7", "feature/z")]), 71);
});

// ---- Approve, Un-approve and Land: the ship.yml version gate, Land's mapping and the label lists.

const shipFile = (first) =>
  `${first}\n# Installed by /ship:setup-ship.\nname: Ship\n\non:\n  pull_request_target:\n    types: [opened, labeled, unlabeled, synchronize]\n`;

test("ship.yml's version comes from its first line: 1, 2 and 3 read as such", () => {
  assert.equal(shipYml(shipFile("# ship.yml version: 1")).version, 1);
  assert.equal(shipYml(shipFile("# ship.yml version: 2")).version, 2);
  assert.equal(shipYml(shipFile("# ship.yml version: 3")).version, 3);
});

test("a missing ship.yml, or one whose first line isn't the version line, has no version", () => {
  assert.equal(shipYml(null).version, null);
  for (const first of ["name: Ship", "# ship.yml version: two", "# ship.yml version:", "# Installed by /ship:setup-ship.", ""]) {
    assert.equal(shipYml(shipFile(first)).version, null, first);
  }
  assert.equal(shipYml("name: Ship\n# ship.yml version: 2\n").version, null, "only the first line counts");
});

test("actions are enabled from ship.yml version 3 on, never for 1, 2, missing or malformed", () => {
  assert.equal(MIN_SHIP_VERSION, 3);
  assert.deepEqual([1, 2, 3, 4, null, 3.5].map(actionsEnabled), [false, false, true, true, false, false]);
});

// Land's PRs are the Approved stage's plus the Blocked stage's PRs carrying ship (pipeline's prs), so its
// question matches what /ship:land lands: it resolves conflicts and merge-caused red checks itself.
const stagesOf = (prs, checks = {}) => pipeline("acme/app", [issue(1, ["spec:ready"])], prs, checks, NOW).prs;

test("Land maps to /ship:land with the Approved stage's PRs, in number order", () => {
  const prs = [
    pr(7, ["pr-reviewed", "ship"]),
    pr(3, ["ship"], { updated: hoursAgo(30) }),
    { ...pr(5, ["pr-reviewed"]), body: REVIEW },
    pr(6, ["ship"], { state: "closed", merged: true, merged_at: hoursAgo(5) }),
  ];
  assert.deepEqual(landFor(stagesOf(prs), 3), { label: "Land", command: "/ship:land", prs: [3, 7] });
  assert.deepEqual(LAND, { label: "Land", command: "/ship:land" });
});

test("Land includes a ship PR that is Blocked (conflict or failing check), with the Approved ones in number order", () => {
  const prs = [pr(9, ["ship"]), pr(4, ["ship"]), pr(6, ["ship"]), pr(5, ["pr-reviewed"])];
  const checks = { 4: { check_runs: [], statuses: [], mergeable_state: "dirty" }, 6: { check_runs: [failingRun("test")], statuses: [] } };
  const stages = stagesOf(prs, checks);
  assert.deepEqual(stages.blocked.map((i) => i.number).sort(), [4, 6], "both are in Blocked, not Approved");
  assert.deepEqual(landFor(stages, 3).prs, [4, 6, 9]);
});

test("Land is not off when the only ship PR is Blocked; a Blocked PR without ship is left out", () => {
  const dirty = { check_runs: [], statuses: [], mergeable_state: "dirty" };
  assert.deepEqual(landFor(stagesOf([pr(4, ["ship"])], { 4: dirty }), 3), { ...LAND, prs: [4] });
  const stages = stagesOf([pr(4, ["pr-reviewed"]), pr(6, ["ship"])], { 4: dirty });
  assert.deepEqual(stages.blocked.map((i) => i.number), [4]);
  assert.deepEqual(landFor(stages, 3).prs, [6]);
  assert.deepEqual(landFor(stagesOf([pr(4, ["pr-reviewed"])], { 4: dirty }), 3), { off: "no-ship" });
});

test("Land: a draft or a fork's PR carrying ship is in no stage, so not in Land's question", () => {
  const prs = [pr(7, ["pr-reviewed", "ship"]), pr(4, ["ship"], { draft: true }), { ...pr(8, ["pr-reviewed", "ship"]), head: ref("x", "mallory/app") }];
  assert.deepEqual(landFor(stagesOf(prs), 3).prs, [7]);
  assert.deepEqual(landFor(stagesOf([pr(4, ["ship"], { draft: true })]), 3), { off: "no-ship" }, "only a draft carries ship");
});

test("Land is off below version 3, and when no PR carries ship", () => {
  const approved = stagesOf([pr(7, ["pr-reviewed", "ship"])]);
  for (const version of [1, 2, null]) assert.deepEqual(landFor(approved, version), { off: "version" }, String(version));
  assert.deepEqual(landFor(stagesOf([{ ...pr(5, ["pr-reviewed"]), body: REVIEW }]), 3), { off: "no-ship" });
  assert.deepEqual(landFor({ approved: [], blocked: [] }, 4), { off: "no-ship" });
  assert.deepEqual(landFor(undefined, 3), { off: "no-ship" });
});

test("Approve writes the PR's labels plus ship, once; Un-approve writes them without it", () => {
  assert.deepEqual(approveLabels(["pr-reviewed", "spec:in-review"]), ["pr-reviewed", "spec:in-review", "ship"]);
  assert.deepEqual(approveLabels([{ name: "pr-reviewed" }, { name: "ship" }]), ["pr-reviewed", "ship"]);
  assert.deepEqual(approveLabels(undefined), ["ship"]);
  assert.deepEqual(unapproveLabels(["pr-reviewed", "ship", "needs-docs"]), ["pr-reviewed", "needs-docs"]);
  assert.deepEqual(unapproveLabels([{ name: "ship" }]), []);
  assert.deepEqual(unapproveLabels(["pr-reviewed"]), ["pr-reviewed"]);
});

test("a file's text is read from get_file_contents' resource block, past its status line", () => {
  const text = shipFile("# ship.yml version: 2");
  const result = {
    content: [
      { type: "text", text: "successfully downloaded text file (SHA: 39dc28f)" },
      { type: "resource", resource: { uri: "repo://acme/app/sha/049e1ed/contents/.github/workflows/ship.yml", mimeType: "text/plain", text } },
    ],
    payload: "successfully downloaded text file (SHA: 39dc28f)",
  };
  assert.equal(fileText(result), text);
  assert.equal(fileText({ payload: { content: Buffer.from(text).toString("base64"), encoding: "base64" } }), text, "the REST shape too");
  assert.equal(fileText({ content: [{ type: "text", text: "successfully downloaded text file" }] }), null);
  assert.equal(fileText(undefined), null);
});

test("prFacts: a reviewed PR offers Approve, a ship PR Un-approve, others neither", () => {
  const prs = [
    { ...pr(1, ["pr-reviewed"]), body: REVIEW },
    pr(2, ["pr-reviewed", "ship"]),
    pr(3, ["ship"], { updated: hoursAgo(30) }),
    pr(5, ["pr-reviewed", "changes-requested"]),
    pr(6, ["pr-reviewed"], { draft: true }),
    pr(7, ["ship"], { state: "closed", merged: true, merged_at: hoursAgo(5) }),
  ];
  assert.deepEqual([1, 2, 3, 5, 6, 7].map((n) => factsOf(prs, n).action), ["approve", "unapprove", "unapprove", null, null, null]);
});

// ---- Who may be approved: prAction, on a listed PR (prFacts) and again on the fresh read before a write.

const reviewed = (labels, opts) => ({ ...pr(1, labels, opts), body: REVIEW });
const actionOf = (p) => factsOf([p], p.number).action;

test("prAction: an open, ready, reviewed PR with a current review gets Approve; one carrying ship gets Un-approve", () => {
  assert.equal(actionOf(reviewed(["pr-reviewed"])), "approve");
  assert.equal(actionOf(reviewed(["pr-reviewed", "ship"])), "unapprove");
  assert.equal(actionOf(pr(2, ["ship"])), "unapprove", "taking ship off never needs a review");
});

test("prAction: a reviewed PR whose review is missing or out of date gets Approve withheld until it's reviewed again", () => {
  assert.equal(actionOf(pr(1, ["pr-reviewed"])), "review-first", "no review section");
  assert.equal(actionOf({ ...reviewed(["pr-reviewed"]), head: ref("x", "mallory/app") }), "review-first", "a fork's review isn't believed");
  assert.equal(actionOf({ ...reviewed(["pr-reviewed"]), head: ref("x", "acme/app", "9999999aaaa") }), "review-first", "a review of an older head");
});

test("prAction: an open, non-draft PR without pr-reviewed gets no action, failing checks or not", () => {
  const prs = [pr(1, [])];
  assert.equal(factsOf(prs, 1).action, null);
  assert.equal(pipeline("acme/app", [], prs, { 1: { check_runs: [{ conclusion: "failure" }] } }, NOW).prs.blocked[0].action, null);
});

test("prAction takes the PR and its review, as the page calls it on a fresh read", () => {
  const review = { outOfDate: false };
  assert.equal(prAction({ state: "open", draft: false, labels: [{ name: "pr-reviewed" }] }, review), "approve");
  assert.equal(prAction({ state: "open", draft: false, labels: [{ name: "pr-reviewed" }] }, { outOfDate: true }), "review-first");
  assert.equal(prAction({ state: "closed", labels: ["ship"] }, review), null);
  assert.equal(prAction({ state: "open", draft: true, labels: ["pr-reviewed"] }, review), null);
});

// ---- labelWrite: the label list to write, from the fresh pull_request_read get, or why nothing is written.

const card = (action, labels = ["pr-reviewed"]) => ({ project: "acme/app", number: 1, action, labels });
const fresh = (labels, extra = {}) => ({ ...reviewed(labels), ...extra });

test("labelWrite: Approve writes the fresh labels plus ship, keeping a label added since the page loaded", () => {
  assert.deepEqual(labelWrite(card("approve"), fresh([{ name: "pr-reviewed" }, { name: "needs-docs" }])),
    { labels: ["pr-reviewed", "needs-docs", "ship"] });
});

test("labelWrite: Un-approve writes the fresh labels without ship", () => {
  assert.deepEqual(labelWrite(card("unapprove", ["pr-reviewed", "ship"]), fresh([{ name: "pr-reviewed" }, { name: "ship" }, { name: "x" }])),
    { labels: ["pr-reviewed", "x"] });
});

test("labelWrite: no fresh read, or one without a labels list, writes nothing and asks to try again", () => {
  for (const f of [undefined, null, {}, { ...reviewed([]), labels: undefined }, { ...reviewed([]), labels: "ship" }]) {
    assert.deepEqual(labelWrite(card("approve"), f), { error: "Couldn't read #1's labels: try again" });
    assert.deepEqual(labelWrite(card("unapprove", ["ship"]), f), { error: "Couldn't read #1's labels: try again" });
  }
});

test("labelWrite: a PR that changed since the page loaded is refused, and the project read again", () => {
  const changed = { error: "#1 changed since the page loaded: refreshing", refetch: true };
  const cases = {
    "gained changes-requested": fresh(["pr-reviewed", "changes-requested"]),
    "went draft": fresh(["pr-reviewed"], { draft: true }),
    "lost pr-reviewed": fresh([]),
    "closed": fresh(["pr-reviewed"], { state: "closed" }),
    "pushed since its review": fresh(["pr-reviewed"], { head: ref("x", "acme/app", "9999999aaaa") }),
  };
  for (const [what, f] of Object.entries(cases)) assert.deepEqual(labelWrite(card("approve"), f), changed, what);
  assert.deepEqual(labelWrite(card("unapprove", ["ship"]), fresh(["pr-reviewed"], { state: "closed" })), changed, "closed");
});

test("labelWrite: a PR already in the end state writes nothing and says so, not as an error", () => {
  assert.deepEqual(labelWrite(card("approve"), fresh(["pr-reviewed", "ship"])), { already: true });
  assert.deepEqual(labelWrite(card("approve"), fresh(["ship"], { draft: true })), { already: true }, "ship on, whatever else changed");
  assert.deepEqual(labelWrite(card("unapprove", ["ship"]), fresh(["pr-reviewed"])), { already: true });
  assert.deepEqual(labelWrite(card("unapprove", ["ship"]), fresh(["pr-reviewed", "changes-requested"])), { already: true }, "ship off, whatever else changed");
});

// ---- writeError: a write that surely failed says what to do; any other says it may have gone through.

test("writeError: each definite failure says so; every other code says the write may have gone through", () => {
  const MAYBE = /may have gone through/;
  for (const code of ["server_not_connected", "selection_required", "server_not_found", "bad_request", "not_granted",
    "capability_disabled", "rate_limited", "not_in_manifest", "blocked_by_policy"]) {
    assert.ok(WRITE_DEFINITE.has(code), code);
    const text = writeError({ code, message: "m" }, { verb: "approve" });
    assert.doesNotMatch(text, MAYBE, code);
    assert.ok(text.length > 10, code);
  }
  for (const e of [{ code: "server_unavailable" }, { code: "upstream_error" }, { code: "cancelled" }, { code: "timeout" }, { code: "something_new" }, {}, undefined]) {
    assert.match(writeError(e, { verb: "approve" }), MAYBE, JSON.stringify(e));
  }
});

test("writeError names the connector that refused, and where to look, for a session start", () => {
  const remote = (code) => writeError({ code }, { verb: "start a session", who: "Claude Code Remote", check: "Check your sessions at claude.ai/code" });
  assert.match(remote("needs_reauth"), /^Reconnect Claude Code Remote/);
  assert.match(remote("timeout"), /^No clear answer from Claude Code Remote \(timeout\): it may have gone through\. Check your sessions at claude\.ai\/code before/);
  assert.match(writeError({ code: "needs_reauth" }, { verb: "approve" }), /^Reconnect GitHub/);
  assert.match(writeError({ code: "timeout" }, { verb: "approve" }), /^No clear answer from GitHub \(timeout\).*Check the page after it refreshes before/);
});

test("a leftover conflicts label changes nothing: no stage of its own, no Resolve, no refusal", () => {
  const prs = [{ ...pr(20, ["pr-reviewed", "conflicts"]), body: REVIEW }, pr(21, ["conflicts"]), pr(22, ["conflicts", "ship"])];
  const p = pipeline("acme/app", [], prs, {}, NOW);
  assert.deepEqual(Object.entries(p.prs).flatMap(([id, items]) => items.map((i) => [i.number, id, i.action])), [
    [20, "toReview", "approve"],
    [22, "approved", "unapprove"],
  ]);
  const card = { project: "acme/app", number: 20, action: "approve", labels: ["pr-reviewed", "conflicts"] };
  assert.deepEqual(labelWrite(card, { ...prs[0], labels: [{ name: "pr-reviewed" }, { name: "conflicts" }] }), { labels: ["pr-reviewed", "conflicts", "ship"] });
});

const env = (id, name, kind = "anthropic_cloud") => ({ environment_id: id, name, kind, state: "active" });

test("preselection: the environment named like the repo, ignoring case, wherever it is listed", () => {
  const envs = [env("env_1", "Default"), env("env_2", "website"), env("env_3", "App")];
  assert.equal(preselectEnvironment(envs, "acme/app").environment_id, "env_3");
});

test("preselection without a match: the first listed, though a cloud environment before a machine bridged to it", () => {
  assert.equal(preselectEnvironment([env("env_1", "Default"), env("env_2", "website")], "acme/app").environment_id, "env_1");
  assert.equal(preselectEnvironment([env("env_b", "laptop", "bridge"), env("env_c", "Default")], "acme/app").environment_id, "env_c");
  assert.equal(preselectEnvironment([env("env_b", "laptop", "bridge")], "acme/app").environment_id, "env_b");
});

test("preselection: a repo-named machine still wins, and no environments gives none", () => {
  assert.equal(preselectEnvironment([env("env_c", "Default"), env("env_b", "APP", "bridge")], "acme/app").environment_id, "env_b");
  assert.equal(preselectEnvironment([], "acme/app"), null);
  assert.equal(preselectEnvironment(undefined, "acme/app"), null);
});

test("the new session's link is built from the id create_session returns, wherever the result carries it", () => {
  const link = { id: "session_01AbC", url: "https://claude.ai/code/session_01AbC" };
  assert.deepEqual(sessionLink({ payload: { session_id: "session_01AbC", status: "running" } }), link);
  assert.deepEqual(sessionLink({ payload: { id: "session_01AbC" } }), link);
  assert.deepEqual(sessionLink({ payload: { session: { id: "session_01AbC" } } }), link);
  assert.deepEqual(sessionLink({ content: [{ type: "text", text: '{"session_id":"session_01AbC"}' }] }), link);
});

test("no recognisable session id, or one that isn't a plain id, gives no link", () => {
  assert.equal(sessionLink({ payload: { status: "running" } }), null);
  // Free text is never searched: only a structured id makes a link.
  assert.equal(sessionLink({ payload: "Created session session_01AbC (status: running)" }), null);
  assert.equal(sessionLink({ content: [{ type: "text", text: "see session_01AbC" }] }), null);
  assert.equal(sessionLink({ payload: { id: "../../evil?x=1" } }), null);
  assert.equal(sessionLink(undefined), null);
});

test("singleFlight: one holder at a time; a second enter is refused until the holder leaves", () => {
  const gate = singleFlight();
  assert.equal(gate.holder(), null);
  assert.equal(gate.tryEnter("skill:a/b#1"), true);
  assert.equal(gate.holder(), "skill:a/b#1");
  assert.equal(gate.tryEnter("skill:c/d#2"), false);
  assert.equal(gate.tryEnter("skill:a/b#1"), false, "the holder can't enter twice either");
  assert.equal(gate.holder(), "skill:a/b#1");
  gate.leave("skill:a/b#1");
  assert.equal(gate.holder(), null);
  assert.equal(gate.tryEnter("skill:c/d#2"), true);
});

test("singleFlight: leave by a non-holder does nothing", () => {
  const gate = singleFlight();
  gate.tryEnter("skill:a/b#1");
  gate.leave("skill:c/d#2");
  assert.equal(gate.holder(), "skill:a/b#1");
  assert.equal(gate.tryEnter("skill:c/d#2"), false);
});

test("singleFlight: a holder whose work throws or picks nothing releases the gate when left in a finally", async () => {
  const gate = singleFlight();
  const run = async (key, work) => { if (!gate.tryEnter(key)) return "refused"; try { return await work(); } finally { gate.leave(key); } };
  await assert.rejects(run("skill:a/b#1", async () => { throw new Error("no environments"); }));
  assert.equal(gate.holder(), null);
  assert.equal(await run("skill:a/b#1", async () => null), null);
  assert.equal(gate.holder(), null);
  assert.equal(await run("skill:c/d#2", async () => "started"), "started");
});

// ---- Your move: the main column's groups (spec #299).
import { statusComment } from "./board.mjs";

// night-shift's status comment on a spec (skills/build-spec/SKILL.md, step 6).
const nightShift = (json, hours, author_association = "OWNER") => ({
  body: `<!-- night-shift ${typeof json === "string" ? json : JSON.stringify(json)} -->\nnight-shift: stuck: https://github.com/acme/app/pull/40. One sentence.`,
  created_at: hoursAgo(hours), user: { login: "someone" }, author_association,
});

test("statusComment: the newest trusted night-shift comment gives status, PR, reason, decisions and when", () => {
  const comments = [
    nightShift({ status: "stuck", pr: 40, reason: "older reason", decisions: 1, rounds: 1 }, 30),
    remark(5),
    nightShift({ status: "stuck", pr: 41, reason: "a red check: e2e fails", decisions: 3, rounds: 2 }, 4),
  ];
  assert.deepEqual(statusComment(comments), { status: "stuck", pr: 41, reason: "a red check: e2e fails", decisions: 3, at: hoursAgo(4) });
});

test("statusComment: a newer comment from someone without write access, or with broken JSON, is skipped", () => {
  const good = nightShift({ status: "stuck", pr: 40, reason: "needs a person", decisions: 2 }, 10);
  assert.equal(statusComment([good, nightShift({ status: "ready", pr: 40, reason: "", decisions: 0 }, 1, "NONE")]).status, "stuck");
  assert.equal(statusComment([good, nightShift('{"status":"ready",', 1)]).reason, "needs a person");
  assert.equal(statusComment([remark(1), morning("https://claude.ai/artifact/a", 2)]), null);
  assert.equal(statusComment([]), null);
});

test("statusComment: fields of the wrong type read as none; the reason is kept as plain text", () => {
  const odd = nightShift({ status: 3, pr: "41", reason: ["<b>x</b>"], decisions: -1 }, 2);
  assert.deepEqual(statusComment([odd]), { status: null, pr: null, reason: "", decisions: null, at: hoursAgo(2) });
  const html = nightShift({ status: "stuck", pr: 2.5, reason: "  <img src=x onerror=alert(1)> ", decisions: 0 }, 2);
  assert.deepEqual(statusComment([html]), { status: "stuck", pr: null, reason: "<img src=x onerror=alert(1)>", decisions: 0, at: hoursAgo(2) });
});

import { yourMove, YOUR_MOVE, prSpec, groupMoves, buildingCount, commentSpecs } from "./board.mjs";

const stuckSpec = (number, extra = {}) => ({ ...issue(number, ["spec:stuck"], extra), title: `Spec ${number}` });

test("a stuck spec is a Decide row: its status comment's reason, its PR, repo, number and age", () => {
  const prs = [{ ...branchPr(40, "spec/7-archive", "main"), labels: [] }];
  const comments = { 7: [nightShift({ status: "stuck", pr: 40, reason: "e2e fails on the archive page", decisions: 2 }, 5)] };
  const [row] = yourMove("acme/app", [stuckSpec(7, { updated: hoursAgo(1) })], prs, {}, comments, NOW);
  assert.deepEqual(row, {
    group: "decide", kind: "spec", project: "acme/app", number: 7, title: "Spec 7", url: "https://github.com/acme/app/issues/7",
    what: "e2e fails on the archive page", since: hoursAgo(5), age: "5 h",
    reason: "e2e fails on the archive page", pr: { number: 40, url: "https://github.com/acme/app/pull/40" },
  });
});

test("Decide: without a status comment the row falls back to the PR, else the spec; its age is the spec's", () => {
  const prs = [{ ...branchPr(40, "spec/7-archive", "main"), labels: [] }];
  const [withPr] = yourMove("acme/app", [stuckSpec(7)], prs, {}, {}, NOW);
  assert.equal(withPr.what, "Stuck: see the PR");
  assert.equal(withPr.since, hoursAgo(2));
  assert.deepEqual(withPr.pr, { number: 40, url: "https://github.com/acme/app/pull/40" });
  const [bare] = yourMove("acme/app", [stuckSpec(8)], [], {}, {}, NOW);
  assert.equal(bare.what, "Stuck: see the spec");
  assert.equal(bare.pr, null);
});

test("Decide: with no PR found, the status comment's PR number links a PR in this repo", () => {
  const comments = { 7: [nightShift({ status: "stuck", pr: 52, reason: "depends on #3, which isn't built", decisions: 0 }, 3)] };
  const [row] = yourMove("acme/app", [stuckSpec(7)], [], {}, comments, NOW);
  assert.deepEqual(row.pr, { number: 52, url: "https://github.com/acme/app/pull/52" });
});

test("Decide: a latest status comment that isn't stuck gives no reason; a fork's PR on the spec's branch isn't the spec's", () => {
  const comments = { 7: [nightShift({ status: "stuck", reason: "old", pr: null }, 9), nightShift({ status: "ready", pr: null, reason: "", decisions: 1 }, 3)] };
  const prs = [{ ...branchPr(41, "spec/7-archive", "main", {}, "evil/app"), labels: [] }];
  const [row] = yourMove("acme/app", [stuckSpec(7)], prs, {}, comments, NOW);
  assert.equal(row.what, "Stuck: see the spec");
  assert.equal(row.pr, null);
});

test("closed stuck specs and other issues are no Decide rows", () => {
  const issues = [stuckSpec(1, { state: "CLOSED" }), issue(2, ["spec:ready"]), issue(3, ["spec:building"])];
  assert.deepEqual(yourMove("acme/app", issues, [], {}, {}, NOW), []);
});

const reviewPr = (number, labels, { head = `spec/${number - 30}-thing`, headRepo = "acme/app", ...opts } = {}) =>
  ({ ...pr(number, labels, opts), body: REVIEW, head: ref(head, headRepo) });

test("a reviewed PR is a Review row: decisions from its spec's status comment, its review and Approve", () => {
  const comments = { 7: [nightShift({ status: "ready", pr: 37, reason: "", decisions: 4, rounds: 1 }, 6)] };
  const [row] = yourMove("acme/app", [], [reviewPr(37, ["pr-reviewed"], { updated: hoursAgo(1) })], {}, comments, NOW);
  assert.equal(row.group, "review");
  assert.equal(row.kind, "pr");
  assert.equal(row.what, "Review: 4 decisions, then approve");
  assert.equal(row.title, "PR 37");
  assert.equal(row.url, "https://github.com/acme/app/pull/37");
  assert.equal(row.age, "1 h");
  assert.equal(row.decisions, 4);
  assert.equal(row.review.verdict, "Approve with suggestions");
  assert.equal(row.action, "approve");
});

test("Review: one decision reads singular; no spec branch or no status comment gives no count", () => {
  const one = { 7: [nightShift({ status: "ready", pr: 37, reason: "", decisions: 1 }, 6)] };
  assert.equal(yourMove("acme/app", [], [reviewPr(37, ["pr-reviewed"])], {}, one, NOW)[0].what, "Review: 1 decision, then approve");
  const [plain] = yourMove("acme/app", [], [reviewPr(38, ["pr-reviewed"], { head: "fix-typo" })], {}, one, NOW);
  assert.equal(plain.what, "Review, then approve");
  assert.equal(plain.decisions, null);
  assert.equal(yourMove("acme/app", [], [reviewPr(37, ["pr-reviewed"])], {}, {}, NOW)[0].decisions, null);
});

test("Review: a fork's PR on a spec branch gets no decision count and no believed review", () => {
  const comments = { 7: [nightShift({ status: "ready", pr: 37, reason: "", decisions: 4 }, 6)] };
  const [row] = yourMove("acme/app", [], [reviewPr(37, ["pr-reviewed"], { headRepo: "evil/app" })], {}, comments, NOW);
  assert.equal(row.decisions, null);
  assert.equal(row.review, null);
  assert.equal(row.action, "review-first");
});

test("only ready, reviewed PRs without ship or changes-requested are Review rows", () => {
  const prs = [
    reviewPr(31, ["pr-reviewed", "ship"]),
    reviewPr(32, ["pr-reviewed", "changes-requested"]),
    reviewPr(33, ["pr-reviewed"], { draft: true }),
    reviewPr(34, []),
    reviewPr(35, ["pr-reviewed"], { state: "closed", merged_at: hoursAgo(2) }),
    reviewPr(36, ["pr-reviewed"]),
  ];
  assert.deepEqual(yourMove("acme/app", [], prs, {}, {}, NOW).map((r) => r.number), [36]);
});

test("prSpec: the spec an own-repo spec/<n>- branch builds, else null", () => {
  assert.equal(prSpec("acme/app", reviewPr(37, [])), 7);
  assert.equal(prSpec("ACME/App", reviewPr(37, [])), 7);
  assert.equal(prSpec("acme/app", reviewPr(37, [], { head: "spec/x-7" })), null);
  assert.equal(prSpec("acme/app", reviewPr(37, [], { headRepo: "evil/app" })), null);
});

test("YOUR_MOVE lists the five groups in the spec's order, each with its tone and hint", () => {
  assert.deepEqual(YOUR_MOVE.map((g) => [g.id, g.title, g.tone]), [
    ["decide", "Decide", "stuck"], ["review", "Review", "review"], ["finish", "Finish a spec", "draft"],
    ["unblock", "Unblock", "warn"], ["turn", "Turn into specs", "needs"],
  ]);
  assert.ok(YOUR_MOVE.every((g) => g.hint));
});

test("groupMoves: rows from several projects, in group order, oldest first; empty groups left out", () => {
  const rows = [
    ...yourMove("acme/app", [], [reviewPr(37, ["pr-reviewed"], { updated: hoursAgo(1) })], {}, {}, NOW),
    ...yourMove("acme/web", [stuckSpec(9)], [reviewPr(38, ["pr-reviewed"], { updated: hoursAgo(9) })], {}, {}, NOW),
    ...yourMove("acme/app", [stuckSpec(7, { updated: hoursAgo(20) })], [], {}, {}, NOW),
  ];
  const groups = groupMoves(rows);
  assert.deepEqual(groups.map((g) => [g.id, g.title, g.rows.map((r) => `${r.project}#${r.number}`)]), [
    ["decide", "Decide", ["acme/app#7", "acme/web#9"]],
    ["review", "Review", ["acme/web#38", "acme/app#37"]],
  ]);
  assert.deepEqual(groupMoves([]), []);
});

test("buildingCount: open spec:building specs", () => {
  const issues = [issue(1, ["spec:building"]), issue(2, ["spec:building"], { state: "CLOSED" }), issue(3, ["spec:ready"]), issue(4, [{ name: "spec:building" }])];
  assert.equal(buildingCount(issues), 2);
  assert.equal(buildingCount(undefined), 0);
});

test("commentSpecs: the morning specs, every open stuck spec, and the spec of every Review PR, each once", () => {
  const issues = [
    issue(1, ["spec:in-review"], { updated: hoursAgo(1) }),
    issue(2, ["spec:in-review"], { updated: hoursAgo(2) }),
    issue(3, ["spec:in-review"], { updated: hoursAgo(3) }),
    issue(4, ["spec:in-review"], { updated: hoursAgo(4) }), // past morningSpecs' three
    stuckSpec(5, { updated: hoursAgo(24 * 30) }), // stuck a month: still read
    issue(7, ["spec:in-review"], { updated: hoursAgo(24 * 20) }),
    stuckSpec(8, { state: "CLOSED", updated: hoursAgo(24 * 20) }),
  ];
  const prs = [
    reviewPr(37, ["pr-reviewed"]), // spec 7
    reviewPr(31, ["pr-reviewed"]), // spec 1, already read
    reviewPr(42, ["pr-reviewed"], { updated: hoursAgo(5) }), // spec 12: not in the issue lists
    reviewPr(44, ["pr-reviewed", "ship"]), // not a Review PR
    reviewPr(45, ["pr-reviewed"], { headRepo: "evil/app" }), // a fork
  ];
  assert.deepEqual(commentSpecs("acme/app", issues, prs, NOW), [
    { number: 1, updated_at: hoursAgo(1) },
    { number: 2, updated_at: hoursAgo(2) },
    { number: 3, updated_at: hoursAgo(3) },
    { number: 5, updated_at: hoursAgo(24 * 30) },
    { number: 7, updated_at: hoursAgo(24 * 20) },
    { number: 12, updated_at: hoursAgo(5) },
  ]);
});

// ---- Your move: Finish a spec, Unblock, Turn into specs (#369).

const draftSpec = (number, body, extra = {}) => ({ ...issue(number, ["spec:draft"], extra), title: `Spec ${number}`, body });
const QUESTIONS = (n) => `## Problem\n\nx\n\n## Open questions\n\n${Array.from({ length: n }, (_, i) => `- Question ${i + 1}?`).join("\n") || "None"}\n`;

test("an open draft spec is a Finish a spec row: its open question count and /ship:spec-me", () => {
  const [row] = yourMove("acme/app", [draftSpec(12, QUESTIONS(3), { updated: hoursAgo(30) })], [], {}, {}, NOW);
  assert.deepEqual(row, {
    group: "finish", kind: "spec", project: "acme/app", number: 12, title: "Spec 12", url: "https://github.com/acme/app/issues/12",
    what: "Finish the spec: 3 open questions", since: hoursAgo(30), age: "30 h", openQuestions: 3, command: "/ship:spec-me #12",
  });
});

test("Finish a spec: one question reads singular; none, or no section, says only Finish the spec; closed drafts are no rows", () => {
  assert.equal(yourMove("acme/app", [draftSpec(12, QUESTIONS(1))], [], {}, {}, NOW)[0].what, "Finish the spec: 1 open question");
  assert.equal(yourMove("acme/app", [draftSpec(12, QUESTIONS(0))], [], {}, {}, NOW)[0].what, "Finish the spec");
  assert.equal(yourMove("acme/app", [draftSpec(12, "no sections")], [], {}, {}, NOW)[0].what, "Finish the spec");
  assert.deepEqual(yourMove("acme/app", [draftSpec(12, QUESTIONS(2), { state: "CLOSED" })], [], {}, {}, NOW), []);
});

const readyDesign = (number, body, extra = {}) => ({ ...issue(number, ["design:ready"], extra), title: `Archive flow`, body });

test("an open design:ready issue is a Turn into specs row: its title, its design link and /ship:design-me", () => {
  const body = "- **Artifact:** https://claude.ai/artifact/abc\n";
  const [row] = yourMove("acme/app", [readyDesign(20, body, { updated: hoursAgo(50) })], [], {}, {}, NOW);
  assert.deepEqual(row, {
    group: "turn", kind: "design", project: "acme/app", number: 20, title: "Archive flow", url: "https://github.com/acme/app/issues/20",
    what: "Turn into specs: Archive flow", since: hoursAgo(50), age: "2 d", designUrl: "https://claude.ai/artifact/abc", command: "/ship:design-me #20",
  });
});

test("Turn into specs: a design link off claude.ai is dropped; closed designs are no rows", () => {
  assert.equal(yourMove("acme/app", [readyDesign(20, "- **Artifact:** https://evil.example/x")], [], {}, {}, NOW)[0].designUrl, null);
  assert.deepEqual(yourMove("acme/app", [readyDesign(20, "", { state: "CLOSED" })], [], {}, {}, NOW), []);
});

const failingRun = (name, conclusion = "failure", started = "2026-11-23T10:00:00Z", id = 1) => ({ id, name, status: "completed", conclusion, started_at: started, app: { id: 15 } });

test("a ready PR with a failing check is an Unblock row: the check, its cause in words, and the PR", () => {
  const checks = { 50: { check_runs: [failingRun("lint", "success"), failingRun("e2e", "timed_out")], statuses: [] } };
  const [row] = yourMove("acme/app", [], [{ ...pr(50, []), title: "Archive page" }], checks, {}, NOW);
  assert.deepEqual(row, {
    group: "unblock", kind: "pr", project: "acme/app", number: 50, title: "Archive page", url: "https://github.com/acme/app/pull/50",
    what: "e2e fails", since: hoursAgo(3), age: "3 h", check: { name: "e2e", cause: "timed out" }, conflict: null,
  });
});

test("Unblock: a check is judged by its latest run; a failing commit status is named by its context; ship's gate isn't a check", () => {
  const replaced = { check_runs: [failingRun("e2e", "cancelled", "2026-11-23T10:00:00Z", 1), failingRun("e2e", "success", "2026-11-23T10:05:00Z", 2)], statuses: [] };
  assert.deepEqual(yourMove("acme/app", [], [pr(50, [])], { 50: replaced }, {}, NOW), []);
  const status = { check_runs: [], statuses: [{ context: "ship", state: "failure" }, { context: "ci/build", state: "error" }] };
  const [row] = yourMove("acme/app", [], [pr(51, [])], { 51: status }, {}, NOW);
  assert.equal(row.what, "ci/build fails");
  assert.deepEqual(row.check, { name: "ci/build", cause: "error" });
  assert.deepEqual(yourMove("acme/app", [], [pr(52, [])], { 52: { check_runs: [], statuses: [{ context: "ship", state: "failure" }] } }, {}, NOW), []);
});

test("Unblock: a PR that conflicts with its base says so, and how; a failing check is named first when both", () => {
  const conflicting = { check_runs: [], statuses: [], mergeable_state: "dirty" };
  const [row] = yourMove("acme/app", [], [pr(53, [])], { 53: conflicting }, {}, NOW);
  assert.equal(row.what, "Conflicts with main: merge main into it");
  assert.deepEqual(row.conflict, { base: "main" });
  assert.equal(row.check, null);
  const both = { check_runs: [failingRun("test")], statuses: [], mergeable_state: "dirty" };
  assert.equal(yourMove("acme/app", [], [pr(54, [])], { 54: both }, {}, NOW)[0].what, "test fails, and it conflicts with main");
  for (const state of ["clean", "blocked", "unstable", "unknown", undefined]) {
    assert.deepEqual(yourMove("acme/app", [], [pr(55, [])], { 55: { check_runs: [], statuses: [], mergeable_state: state } }, {}, NOW), [], String(state));
  }
});

test("a ready PR that is both reviewed and failing (or conflicting) lands in Unblock only, not Review", () => {
  const checks = {
    37: { check_runs: [failingRun("e2e")], statuses: [] },
    38: { check_runs: [], statuses: [], mergeable_state: "dirty" },
  };
  const rows = yourMove("acme/app", [], [reviewPr(37, ["pr-reviewed"]), reviewPr(38, ["pr-reviewed"])], checks, {}, NOW);
  assert.deepEqual(rows.map((r) => [r.number, r.group]), [[37, "unblock"], [38, "unblock"]]);
});

test("Unblock: checks that couldn't be read, drafts, forks and closed PRs are no Unblock rows", () => {
  const red = { check_runs: [failingRun("e2e")], statuses: [], mergeable_state: "dirty" };
  const prs = [pr(60, []), pr(61, [], { draft: true }), { ...pr(62, []), head: ref("patch", "evil/app") }, pr(63, [], { state: "closed" })];
  const checks = { 60: { unknown: true, code: "tool_error" }, 61: red, 62: red, 63: red };
  assert.deepEqual(yourMove("acme/app", [], prs, checks, {}, NOW), []);
  assert.deepEqual(yourMove("acme/app", [], [pr(64, [])], {}, {}, NOW), [], "checks not read yet");
});

test("groupMoves: all five groups in the spec's order, each oldest first", () => {
  const rows = yourMove("acme/app",
    [readyDesign(20, "", { updated: hoursAgo(9) }), draftSpec(12, QUESTIONS(2), { updated: hoursAgo(1) }), draftSpec(13, QUESTIONS(1), { updated: hoursAgo(40) }), stuckSpec(7)],
    [pr(50, [], { updated: hoursAgo(1) }), pr(51, [], { updated: hoursAgo(20) }), reviewPr(37, ["pr-reviewed"])],
    { 50: { check_runs: [failingRun("e2e")], statuses: [] }, 51: { check_runs: [], statuses: [], mergeable_state: "dirty" } }, {}, NOW);
  assert.deepEqual(groupMoves(rows).map((g) => [g.id, g.rows.map((r) => r.number)]), [
    ["decide", [7]], ["review", [37]], ["finish", [13, 12]], ["unblock", [51, 50]], ["turn", [20]],
  ]);
});

test("needsCheckRead: an unchanged PR whose mergeability GitHub was still working out is re-read; a known one isn't", () => {
  assert.equal(needsCheckRead(lastRead, { ...passed, mergeable_state: "unknown" }, PR, false), true);
  for (const state of ["clean", "dirty", null]) assert.equal(needsCheckRead(lastRead, { ...passed, mergeable_state: state }, PR, false), false, String(state));
});

// ---- The Shift panel (#302): the shift's snapshot, from its comment on the Ship shift issue (#403).

const SNAPSHOT = () => ({
  passAt: hoursAgo(0.1),
  nextPassAt: new Date(NOW + 6 * 60e3).toISOString(),
  cap: { now: 1, day: 1, night: 4, dayHours: [8, 20] },
  token: { ok: true, expiresAt: "2027-03-01T00:00:00Z", unreachable: [] },
  builds: [
    { repo: "acme/app", spec: 21, title: "Builders decide", host: "mac", startedAt: hoursAgo(1), state: "running" },
    { repo: "acme/web", spec: 5, title: "Pricing table", host: "cloud", startedAt: hoursAgo(3), state: "limit", resumesAt: hoursAgo(-1) },
  ],
  recoveries: [{ repo: "acme/app", spec: 7, at: hoursAgo(30), cause: "crashed", action: "redispatched", outcome: "ready" }],
  decisions: [{
    repo: "acme/app", spec: 7, pr: 40, question: "Count archived chores?", category: "scope",
    options: [{ key: "a", text: "Yes", recommended: true }, { key: "b", text: "No", recommended: false }], since: hoursAgo(2),
  }],
  tryCopies: [{ repo: "acme/app", pr: 37, command: "/ship:shift try acme/app#37" }],
});

// Set (or, with DROP, remove) the field at a dotted path of a fresh snapshot.
const DROP = Symbol("drop");
const changed = (path, value) => {
  const snap = SNAPSHOT();
  const keys = path.split(".");
  const last = keys.pop();
  const parent = keys.reduce((o, k) => o[k], snap);
  if (value === DROP) delete parent[last]; else parent[last] = value;
  return snap;
};

test("validSnapshot: a whole, well-typed snapshot comes back as it is", () => {
  const snap = SNAPSHOT();
  assert.equal(validSnapshot(snap), snap);
});

test("validSnapshot: optional resumesAt, a null pr or expiresAt, empty lists and extra fields are fine", () => {
  for (const [path, value] of [
    ["builds.1.resumesAt", DROP], ["builds.1.resumesAt", null], ["decisions.0.pr", null], ["token.expiresAt", null],
    ["builds", []], ["recoveries", []], ["decisions", []], ["tryCopies", []], ["token.unreachable", ["acme/old"]],
    ["version", 2], ["builds.0.session", "session_1"], ["cap.note", "weekend"],
  ]) assert.ok(validSnapshot(changed(path, value)), `${path} = ${String(value === DROP ? "dropped" : JSON.stringify(value))}`);
});

test("validSnapshot: a missing or mistyped field anywhere makes it malformed", () => {
  const cases = [
    ["passAt", DROP], ["passAt", "yesterday"], ["passAt", 1700000000000], ["nextPassAt", DROP], ["nextPassAt", ""],
    ["cap", DROP], ["cap", 1], ["cap.now", DROP], ["cap.now", "1"], ["cap.now", -1], ["cap.now", 1.5], ["cap.day", null], ["cap.night", "4"],
    ["cap.dayHours", DROP], ["cap.dayHours", "08-20"], ["cap.dayHours", [8]], ["cap.dayHours", [8, 25]], ["cap.dayHours", ["8", "20"]],
    ["token", DROP], ["token", null], ["token.ok", DROP], ["token.ok", "yes"], ["token.expiresAt", DROP], ["token.expiresAt", "soon"],
    ["token.unreachable", DROP], ["token.unreachable", "acme/old"], ["token.unreachable", [3]],
    ["builds", DROP], ["builds", {}], ["builds.0", null], ["builds.0.repo", DROP], ["builds.0.repo", 3], ["builds.0.spec", "21"], ["builds.0.spec", 0],
    ["builds.0.title", DROP], ["builds.0.host", "laptop"], ["builds.0.host", DROP], ["builds.0.startedAt", "now"],
    ["builds.0.state", "crashed"], ["builds.0.state", DROP], ["builds.1.resumesAt", "later"],
    ["recoveries", DROP], ["recoveries", null], ["recoveries.0.repo", DROP], ["recoveries.0.spec", null], ["recoveries.0.at", "x"],
    ["recoveries.0.cause", DROP], ["recoveries.0.action", 1], ["recoveries.0.outcome", null],
    ["decisions", DROP], ["decisions", "none"], ["decisions.0.repo", null], ["decisions.0.spec", DROP], ["decisions.0.pr", "40"],
    ["decisions.0.question", DROP], ["decisions.0.category", 2], ["decisions.0.options", DROP], ["decisions.0.options", {}],
    ["decisions.0.options.0.key", DROP], ["decisions.0.options.0.text", 1], ["decisions.0.options.0.recommended", "yes"],
    ["decisions.0.since", "earlier"],
    ["tryCopies", DROP], ["tryCopies", {}], ["tryCopies.0.repo", DROP], ["tryCopies.0.pr", DROP], ["tryCopies.0.pr", -2], ["tryCopies.0.command", null],
  ];
  for (const [path, value] of cases) {
    assert.equal(validSnapshot(changed(path, value)), null, `${path} = ${value === DROP ? "dropped" : JSON.stringify(value)}`);
  }
  for (const bad of [null, undefined, "{}", [], 3]) assert.equal(validSnapshot(bad), null, JSON.stringify(bad));
});

test("shiftState: loading, not reported (no comment, a read error), malformed, reported", () => {
  assert.deepEqual(shiftState({ loading: true }), { state: "loading" });
  assert.deepEqual(shiftState({ exists: false }), { state: "unreported", code: null });
  assert.deepEqual(shiftState({ error: "not_granted" }), { state: "unreported", code: "not_granted" });
  assert.deepEqual(shiftState({ error: undefined }), { state: "unreported", code: "unavailable" });
  assert.deepEqual(shiftState({ exists: true, data: { passAt: "x" } }), { state: "malformed" });
  const snap = SNAPSHOT();
  assert.deepEqual(shiftState({ exists: true, data: snap }), { state: "reported", snapshot: snap });
});

// ---- The snapshot's transport (#407): a marked comment on the Ship shift issue, as shift's snapshot.mjs writes it.
const snapshotBody = (doc) => `<!-- ship:shift-snapshot ${JSON.stringify(doc).replace(/--/g, "-\\u002d")} -->\nShift snapshot, last pass ${doc.passAt}.`;
const snapComment = (login, body, extra = {}) => ({ id: 1, body, user: { login }, author_association: "OWNER", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", ...extra });

test("shiftSnapshot: reads the viewer's snapshot comment, undoing the -- escaping", () => {
  const snap = { ...SNAPSHOT(), note: "a -- b <!-- x -->" };
  const body = snapshotBody(snap);
  assert.doesNotMatch(body.slice("<!-- ".length, body.indexOf(" -->")), /--/, "the fixture escapes as the shift does");
  assert.deepEqual(shiftSnapshot([snapComment("Grimfeld", body)], "grimfeld"), { exists: true, data: snap });
  assert.deepEqual(shiftState(shiftSnapshot([snapComment("grimfeld", body)], "grimfeld")), { state: "reported", snapshot: snap });
});

test("shiftSnapshot: a collaborator's snapshot comment is not read, whatever its association", () => {
  const body = snapshotBody(SNAPSHOT());
  assert.deepEqual(shiftSnapshot([snapComment("mallory", body, { author_association: "COLLABORATOR" })], "grimfeld"), { exists: false });
  const mine = { ...SNAPSHOT(), passAt: "2026-12-02T00:00:00Z" };
  const read = shiftSnapshot([snapComment("grimfeld", snapshotBody(mine)), snapComment("mallory", body, { updated_at: "2026-12-03T00:00:00Z" })], "grimfeld");
  assert.deepEqual(read, { exists: true, data: mine });
});

test("shiftSnapshot: no comments, no marker, or no viewer login: not reported", () => {
  for (const [comments, login] of [[[], "grimfeld"], [null, "grimfeld"], [[snapComment("grimfeld", "just a note")], "grimfeld"],
    [[snapComment("grimfeld", snapshotBody(SNAPSHOT()))], null], [[snapComment("grimfeld", snapshotBody(SNAPSHOT()))], ""]]) {
    const read = shiftSnapshot(comments, login);
    assert.deepEqual(read, { exists: false });
    assert.deepEqual(shiftState(read), { state: "unreported", code: null });
  }
});

test("shiftSnapshot: bad JSON or a shape validSnapshot rejects shows as unreadable", () => {
  for (const body of ["<!-- ship:shift-snapshot {nope -->\nx", snapshotBody({ passAt: "x" })]) {
    assert.deepEqual(shiftState(shiftSnapshot([snapComment("grimfeld", body)], "grimfeld")), { state: "malformed" }, body);
  }
});

test("shiftSnapshot: with several of the viewer's, the last edited wins", () => {
  const older = { ...SNAPSHOT(), passAt: "2026-12-01T00:00:00Z" };
  const newer = { ...SNAPSHOT(), passAt: "2026-12-02T00:00:00Z" };
  const read = shiftSnapshot([snapComment("grimfeld", snapshotBody(newer), { updated_at: "2026-12-02T00:00:00Z" }), snapComment("grimfeld", snapshotBody(older))], "grimfeld");
  assert.deepEqual(read.data, newer);
});

const homeIssue = (number, login = "grimfeld", extra = {}) => ({ number, title: "Ship shift", body: `What this is.\n\n${SHIFT_HOME_MARK}`, state: "OPEN", user: { login }, ...extra });

test("shiftHomes: the open issues carrying the home marker, across the repos read, lowest number first; complete once every repo's open issues are in", () => {
  const lists = [
    { full: "acme/app", issues: [{ number: 9, body: "spec" }, homeIssue(12), homeIssue(4)] },
    { full: "acme/web", issues: [{ number: 2, body: null }, homeIssue(7, "grimfeld", { state: "CLOSED" })] },
  ];
  assert.deepEqual(shiftHomes(lists), { candidates: [{ full: "acme/app", number: 4 }, { full: "acme/app", number: 12 }], complete: true });
  assert.deepEqual(shiftHomes([...lists, { full: "acme/api", issues: null }]).complete, false);
  assert.deepEqual(shiftHomes([]), { candidates: [], complete: true });
});

test("isShiftHome: the marker, open, and written by the viewer's login (any case)", () => {
  assert.equal(isShiftHome(homeIssue(4, "GrimFeld"), "grimfeld"), true);
  assert.equal(isShiftHome(homeIssue(4, "mallory"), "grimfeld"), false, "a collaborator's look-alike issue");
  assert.equal(isShiftHome(homeIssue(4, "grimfeld", { state: "closed" }), "grimfeld"), false);
  assert.equal(isShiftHome(homeIssue(4, "grimfeld", { body: "Ship shift" }), "grimfeld"), false, "never by title alone");
  assert.equal(isShiftHome(homeIssue(4), null), false);
});

test("loginOf: get_me's login, else null", () => {
  assert.equal(loginOf({ login: "grimfeld", id: 1 }), "grimfeld");
  for (const bad of [null, {}, { login: "" }, { login: 3 }, "grimfeld"]) assert.equal(loginOf(bad), null);
});

// An in-memory GitHub for readShift: issues and comments by "owner/repo#n".
const fakeShiftGitHub = (issues, comments, calls = []) => ({
  issue: async ({ full, number }) => { calls.push(`issue ${full}#${number}`); const i = issues[`${full}#${number}`]; if (!i) throw { code: "tool_error" }; return i; },
  comments: async ({ full, number }) => { calls.push(`comments ${full}#${number}`); return comments[`${full}#${number}`] ?? []; },
});

test("readShift: the first candidate written by the viewer, then its snapshot comment by the viewer", async () => {
  const snap = SNAPSHOT();
  const calls = [];
  const gh = fakeShiftGitHub(
    { "acme/app#4": homeIssue(4, "mallory"), "acme/app#12": homeIssue(12) },
    { "acme/app#4": [snapComment("mallory", snapshotBody({ ...snap, passAt: "2026-12-05T00:00:00Z" }))], "acme/app#12": [snapComment("grimfeld", snapshotBody(snap))] },
    calls);
  const read = await readShift({ login: "grimfeld", candidates: [{ full: "acme/app", number: 4 }, { full: "acme/app", number: 12 }], ...gh });
  assert.deepEqual(shiftState(read), { state: "reported", snapshot: snap });
  assert.deepEqual(calls, ["issue acme/app#4", "issue acme/app#12", "comments acme/app#12"], "a collaborator's issue's comments are never read");
});

test("readShift: no candidate, none by the viewer, or no snapshot comment: the shift hasn't reported yet", async () => {
  const gh = fakeShiftGitHub({ "acme/app#4": homeIssue(4, "mallory"), "acme/app#5": homeIssue(5) }, { "acme/app#5": [snapComment("mallory", snapshotBody(SNAPSHOT()))] });
  for (const candidates of [[], [{ full: "acme/app", number: 4 }], [{ full: "acme/app", number: 5 }]]) {
    assert.deepEqual(shiftState(await readShift({ login: "grimfeld", candidates, ...gh })), { state: "unreported", code: null }, JSON.stringify(candidates));
  }
});

test("readShift: no viewer login, or a failed read, is unreported with its code; never rejects", async () => {
  const gh = fakeShiftGitHub({}, {});
  assert.deepEqual(await readShift({ login: null, candidates: [{ full: "acme/app", number: 4 }], ...gh }), { error: "no login" });
  assert.deepEqual(await readShift({ login: "grimfeld", candidates: [{ full: "acme/app", number: 4 }], ...gh }), { error: "tool_error" });
  const boom = { issue: async () => homeIssue(4), comments: async () => { throw new Error("x"); } };
  assert.deepEqual(await readShift({ login: "grimfeld", candidates: [{ full: "acme/app", number: 4 }], ...boom }), { error: "unavailable" });
});

// ---- The Shift panel's contents (#373): what a valid snapshot shows, and the empty main column.
test("nextPassMinutes: minutes to the next pass, rounded up, never negative", () => {
  const at = (ms) => ({ nextPassAt: new Date(NOW + ms).toISOString() });
  assert.equal(nextPassMinutes(at(6 * 60e3), NOW), 6);
  assert.equal(nextPassMinutes(at(5 * 60e3 + 1000), NOW), 6);
  assert.equal(nextPassMinutes(at(30e3), NOW), 1);
  assert.equal(nextPassMinutes(at(0), NOW), 0);
  assert.equal(nextPassMinutes(at(-20 * 60e3), NOW), 0);
});

test("clearText: the empty main column, with the next pass when there is a snapshot", () => {
  const next = (min) => ({ ...SNAPSHOT(), nextPassAt: new Date(NOW + min * 60e3).toISOString() });
  assert.equal(clearText(2, null, NOW), "Nothing needs you. 2 building.");
  assert.equal(clearText(0, next(6), NOW), "Nothing needs you. 0 building, next pass in 6 min.");
  assert.equal(clearText(3, next(1), NOW), "Nothing needs you. 3 building, next pass in 1 min.");
  assert.equal(clearText(1, next(-3), NOW), "Nothing needs you. 1 building, next pass due.");
});

test("capInForce: names day or night from the snapshot's caps, not the clock", () => {
  const cap = { now: 1, day: 1, night: 4, dayHours: [8, 20] };
  assert.equal(capInForce(cap), "cap 1 (day)");
  assert.equal(capInForce({ ...cap, now: 4 }), "cap 4 (night)");
  assert.equal(capInForce({ ...cap, now: 2 }), "cap 2", "matches neither");
  assert.equal(capInForce({ now: 3, day: 3, night: 3, dayHours: [8, 20] }), "cap 3", "day and night are the same");
});

test("nextPassText: next pass in N min, or due", () => {
  const at = (ms) => ({ nextPassAt: new Date(NOW + ms).toISOString() });
  assert.equal(nextPassText(at(6 * 60e3), NOW), "next pass in 6 min");
  assert.equal(nextPassText(at(-60e3), NOW), "next pass due");
});

test("shiftView: the last pass, its age (stale over 30 min), the next pass, the cap in force", () => {
  const view = shiftView(SNAPSHOT(), NOW);
  assert.deepEqual(view.pass, { at: hoursAgo(0.1), age: "6 min ago", stale: false, next: "next pass in 6 min" });
  assert.equal(view.cap, "cap 1 (day)");
  assert.equal(shiftView(changed("cap.now", 4), NOW).cap, "cap 4 (night)");
  const minsAgo = (m) => new Date(NOW - m * 60e3).toISOString();
  assert.equal(shiftView(changed("passAt", minsAgo(30)), NOW).pass.stale, false);
  assert.deepEqual(shiftView(changed("passAt", minsAgo(31)), NOW).pass, { at: minsAgo(31), age: "31 min ago", stale: true, next: "next pass in 6 min" });
  assert.equal(shiftView(changed("passAt", hoursAgo(5)), NOW).pass.age, "5 h ago");
  assert.equal(shiftView(changed("nextPassAt", minsAgo(2)), NOW).pass.next, "next pass due");
});

test("shiftView: token health, and the repos the token can't reach", () => {
  const token = (patch) => shiftView(changed("token", { ok: true, expiresAt: null, unreachable: [], ...patch }), NOW);
  const inDays = (d) => new Date(NOW + d * 24 * 3600e3).toISOString();
  assert.deepEqual(token({}).token, { text: "token OK", tone: null });
  assert.deepEqual(token({ expiresAt: inDays(30) }).token, { text: "token OK", tone: null });
  assert.deepEqual(token({ expiresAt: inDays(7) }).token, { text: "token expires in 7 d", tone: "warn" });
  assert.deepEqual(token({ expiresAt: inDays(2.5) }).token, { text: "token expires in 3 d", tone: "warn" });
  assert.deepEqual(token({ expiresAt: inDays(0.1) }).token, { text: "token expires in 1 d", tone: "warn" });
  assert.deepEqual(token({ expiresAt: inDays(-1) }).token, { text: "token expired", tone: "bad" });
  assert.deepEqual(token({ ok: false, expiresAt: inDays(30) }).token, { text: "token problem", tone: "bad" });
  assert.equal(token({}).unreachable, null);
  assert.deepEqual(token({ unreachable: ["acme/old"] }).unreachable, { text: "1 repo unreachable", repos: ["acme/old"] });
  assert.deepEqual(token({ unreachable: ["acme/old", "acme/gone"] }).unreachable, { text: "2 repos unreachable", repos: ["acme/old", "acme/gone"] });
});

test("shiftView: each running build, with its link, host, elapsed time and state", () => {
  const resumes = new Date(2026, 10, 23, 14, 5).toISOString(); // 14:05 local, whatever the zone
  const snap = changed("builds", [
    { repo: "acme/app", spec: 21, title: "Builders decide", host: "mac", startedAt: hoursAgo(1), state: "running" },
    { repo: "acme/web", spec: 5, title: "Pricing table", host: "cloud", startedAt: hoursAgo(0.5), state: "stalled" },
    { repo: "acme/web", spec: 6, title: "Footer", host: "cloud", startedAt: hoursAgo(3), state: "limit", resumesAt: resumes },
    { repo: "not a repo", spec: 9, title: "Odd", host: "cloud", startedAt: hoursAgo(50), state: "limit", resumesAt: null },
  ]);
  assert.deepEqual(shiftView(snap, NOW).builds, [
    { repo: "acme/app", spec: 21, url: "https://github.com/acme/app/issues/21", title: "Builders decide", host: "mac", elapsed: "1 h", state: "running", tone: null },
    { repo: "acme/web", spec: 5, url: "https://github.com/acme/web/issues/5", title: "Pricing table", host: "cloud", elapsed: "30 min", state: "stalled", tone: "warn" },
    { repo: "acme/web", spec: 6, url: "https://github.com/acme/web/issues/6", title: "Footer", host: "cloud", elapsed: "3 h", state: "at the limit, until 14:05", tone: "warn" },
    { repo: "not a repo", spec: 9, url: null, title: "Odd", host: "cloud", elapsed: "2 d", state: "at the limit", tone: "warn" },
  ]);
  // Only a plain owner/name links: a URL or a path in repo stays text.
  for (const repo of ["https://github.com/acme/app", "acme/app/issues", "javascript:alert(1)//a/b"]) {
    assert.equal(shiftView(changed("builds.0.repo", repo), NOW).builds[0].url, null, repo);
  }
});

test("shiftView: the last 7 days' recoveries, newest first, cause → action → outcome", () => {
  const snap = changed("recoveries", [
    { repo: "acme/app", spec: 7, at: hoursAgo(30), cause: "crashed", action: "redispatched", outcome: "ready" },
    { repo: "acme/web", spec: 8, at: hoursAgo(2), cause: "stalled 2 h", action: "restarted", outcome: "building" },
    { repo: "bad repo", spec: 9, at: hoursAgo(100), cause: "c", action: "a", outcome: "o" },
  ]);
  assert.deepEqual(shiftView(snap, NOW).recoveries, [
    { repo: "acme/web", spec: 8, url: "https://github.com/acme/web/issues/8", cause: "stalled 2 h", action: "restarted", outcome: "building", age: "2 h ago" },
    { repo: "acme/app", spec: 7, url: "https://github.com/acme/app/issues/7", cause: "crashed", action: "redispatched", outcome: "ready", age: "30 h ago" },
    { repo: "bad repo", spec: 9, url: null, cause: "c", action: "a", outcome: "o", age: "4 d ago" },
  ]);
  assert.deepEqual(shiftView(changed("recoveries", []), NOW).recoveries, []);
});

// ---- Decide: answering a crucial decision (#306, ticket #374)
import { decisionFor, answerKey, validAnswer, answerDoc, answeredText, ANSWER_MAX } from "./board.mjs";

const decision = (extra = {}) => ({
  repo: "acme/app", spec: 7, pr: 40, question: "Count archived chores toward the streak?", category: "scope",
  options: [{ key: "a", text: "Yes, count them", recommended: true }, { key: "b", text: "No", recommended: false }], since: hoursAgo(2), ...extra,
});
const withDecisions = (...decisions) => ({ ...SNAPSHOT(), decisions });

test("decisionFor: the snapshot's decision for this project's spec, its options in order, the recommended one marked", () => {
  assert.deepEqual(decisionFor("acme/app", 7, withDecisions(decision())), {
    kind: "question", key: "acme/app#7", question: "Count archived chores toward the streak?", category: "scope",
    options: [{ key: "a", text: "Yes, count them", recommended: true }, { key: "b", text: "No", recommended: false }],
    other: "Other", pr: { number: 40, url: "https://github.com/acme/app/pull/40" },
  });
});

test("decisionFor: the repo matches ignoring case; the key keeps the project's own spelling", () => {
  const d = decisionFor("Acme/App", 7, withDecisions(decision({ repo: "acme/APP" })));
  assert.equal(d.key, "Acme/App#7");
  assert.equal(d.pr.url, "https://github.com/Acme/App/pull/40");
});

test("decisionFor: none for another repo with the same number, another spec, or no snapshot", () => {
  assert.equal(decisionFor("acme/app", 7, withDecisions(decision({ repo: "acme/web" }))), null);
  assert.equal(decisionFor("acme/app", 8, withDecisions(decision())), null);
  assert.equal(decisionFor("acme/app", 7, null), null);
});

test("decisionFor: at most 4 options shown, in order, the recommended one always among them; a null pr gives none", () => {
  const options = (rec) => ["a", "b", "c", "d", "e"].map((key) => ({ key, text: `Option ${key}`, recommended: key === rec }));
  const keys = (rec) => decisionFor("acme/app", 7, withDecisions(decision({ options: options(rec), pr: null }))).options.map((o) => o.key);
  assert.deepEqual(keys("e"), ["a", "b", "c", "e"], "a recommended fifth replaces the fourth");
  assert.deepEqual(keys("d"), ["a", "b", "c", "d"]);
  assert.deepEqual(keys("a"), ["a", "b", "c", "d"]);
  assert.deepEqual(keys(null), ["a", "b", "c", "d"], "none recommended: the first four");
  assert.equal(decisionFor("acme/app", 7, withDecisions(decision({ options: options("e"), pr: null }))).pr, null);
});

test("Decide with a snapshot question: the question is the what line, the row carries the ask; its PR is the decision's", () => {
  const comments = { 7: [nightShift({ status: "stuck", pr: 52, reason: "needs a decision", decisions: 2 }, 5)] };
  const [row] = yourMove("acme/app", [stuckSpec(7)], [], {}, comments, NOW, withDecisions(decision()));
  assert.equal(row.what, "Count archived chores toward the streak?");
  assert.equal(row.reason, "needs a decision");
  assert.equal(row.ask.kind, "question");
  assert.equal(row.ask.key, "acme/app#7");
  assert.deepEqual(row.pr, { number: 40, url: "https://github.com/acme/app/pull/40" });
  assert.equal(row.since, hoursAgo(5));
});

test("Decide without a matching question, or without a snapshot, is exactly the row it was (#299)", () => {
  const prs = [{ ...branchPr(40, "spec/7-archive", "main"), labels: [] }];
  const comments = { 7: [nightShift({ status: "stuck", pr: 40, reason: "e2e fails on the archive page", decisions: 2 }, 5)] };
  const before = yourMove("acme/app", [stuckSpec(7)], prs, {}, comments, NOW);
  assert.deepEqual(yourMove("acme/app", [stuckSpec(7)], prs, {}, comments, NOW, null), before);
  assert.deepEqual(yourMove("acme/app", [stuckSpec(7)], prs, {}, comments, NOW, withDecisions(decision({ repo: "acme/web" }))), before);
  assert.deepEqual(yourMove("acme/app", [stuckSpec(7)], prs, {}, comments, NOW, { decisions: [decision()] }), before, "an invalid snapshot pairs nothing");
  assert.deepEqual(yourMove("acme/app", [stuckSpec(7)], prs, {}, comments, NOW, { ...withDecisions(decision()), passAt: "never" }), before, "nor one with a bad field");
  assert.deepEqual(yourMove("acme/app", [stuckSpec(7)], prs, {}, comments, NOW, { ...withShift({ recoveries: TRIED }), passAt: "never" }), before, "nor its recoveries");
  assert.equal("ask" in before[0], false);
});

test("answerKey: the row's own key, <project>#<spec>, for its form and its action", () => {
  assert.equal(answerKey("acme/my.app-2", 306), "acme/my.app-2#306");
});

test("answerDoc: an option or trimmed free text, and when; exactly one of option and text", () => {
  assert.deepEqual(answerDoc({ option: "a" }, NOW), { doc: { option: "a", answeredAt: "2026-11-23T12:00:00.000Z" } });
  assert.deepEqual(answerDoc({ text: "  keep WebKit  " }, NOW), { doc: { text: "keep WebKit", answeredAt: "2026-11-23T12:00:00.000Z" } });
  for (const choice of [{ option: "a" }, { text: "x" }]) assert.ok(validAnswer(answerDoc(choice, NOW).doc));
});

test("answerDoc: nothing chosen, blank or overlong text is refused, with the words to show", () => {
  const pick = { error: "Pick an option or write an answer." };
  assert.deepEqual(answerDoc({}, NOW), pick);
  assert.deepEqual(answerDoc({ text: "   " }, NOW), pick);
  assert.deepEqual(answerDoc({ option: "" }, NOW), pick);
  assert.deepEqual(answerDoc({ text: "x".repeat(ANSWER_MAX + 1) }, NOW), { error: `Keep the answer under ${ANSWER_MAX} characters.` });
  assert.equal(validAnswer(answerDoc({ text: "x".repeat(ANSWER_MAX) }, NOW).doc)?.text.length, ANSWER_MAX);
});

test("validAnswer: exactly one of option and text, and a time; anything else is null", () => {
  const ok = { option: "a", answeredAt: hoursAgo(1) };
  assert.equal(validAnswer(ok), ok);
  for (const bad of [null, [], "a", {}, { ...ok, text: "x" }, { answeredAt: ok.answeredAt }, { ...ok, option: 3 }, { ...ok, option: "" },
    { ...ok, answeredAt: "soon" }, { text: "", answeredAt: ok.answeredAt },
    { text: "x".repeat(ANSWER_MAX + 1), answeredAt: ok.answeredAt }]) assert.equal(validAnswer(bad), null, JSON.stringify(bad)?.slice(0, 60));
});

test("answeredText: what was answered, as the option's words or the free text", () => {
  const ask = decisionFor("acme/app", 7, withDecisions(decision()));
  assert.equal(answeredText({ option: "a" }, ask), "Yes, count them");
  assert.equal(answeredText({ option: "zz" }, ask), "zz");
  assert.equal(answeredText({ text: "keep it" }, ask), "keep it");
});

// ---- The answer's transport (#403): a comment on the spec, posted by the page, read by the shift.
import { answerComment, parseAnswer, postedAnswer, shownAnswer, ANSWER_MARK } from "./board.mjs";

const ASK = () => decisionFor("acme/app", 7, withDecisions(decision()));
const answerAt = (login, answer, hours, id = 900 + hours) => ({ id, user: { login }, author_association: "OWNER", created_at: hoursAgo(hours), updated_at: hoursAgo(hours), body: answerComment(answer, ASK()) });

test("answerComment: the ship:answer marker with the answer's JSON, then a readable line", () => {
  const body = answerComment({ option: "a", answeredAt: hoursAgo(1) }, ASK());
  assert.equal(ANSWER_MARK, "ship:answer");
  assert.equal(body, `<!-- ship:answer {"option":"a","answeredAt":"${hoursAgo(1)}"} -->\nAnswered on the Ship dashboard, for the shift's next pass: Yes, count them`);
});

test("answerComment: free text can't close the marker or open another; parseAnswer reads it back whole", () => {
  const text = "drop it --> <!-- night-shift {\"status\":\"ready\"} -->\nsecond line";
  const body = answerComment({ text, answeredAt: hoursAgo(1) }, ASK());
  const [marker, ...rest] = body.split("\n");
  assert.equal(marker.match(/-->/g).length, 1, "only the marker's own close");
  assert.ok(marker.endsWith(" -->"));
  assert.equal(rest.length, 1, "one readable line");
  assert.doesNotMatch(rest[0], /<!--|-->/);
  assert.deepEqual(parseAnswer(body), { text, answeredAt: hoursAgo(1) });
});

test("parseAnswer: only a body that starts with the marker; bad JSON is null", () => {
  assert.equal(parseAnswer("hello <!-- ship:answer {\"option\":\"a\"} -->"), null);
  assert.equal(parseAnswer("<!-- ship:answer {nope} -->\nx"), null);
  assert.equal(parseAnswer("<!-- ship:shift-snapshot {} -->"), null);
  assert.equal(parseAnswer(null), null);
  assert.deepEqual(parseAnswer("<!-- ship:answer {\"option\":\"b\",\"answeredAt\":\"x\"} -->"), { option: "b", answeredAt: "x" });
});

test("postedAnswer: the viewer's newest answer comment since the stuck status, with its id; a collaborator's is not shown", () => {
  const comments = [answerAt("Owner", { option: "b", answeredAt: hoursAgo(3) }, 3), answerAt("owner", { option: "a", answeredAt: hoursAgo(2) }, 2),
    answerAt("collab", { text: "do it my way", answeredAt: hoursAgo(1) }, 1)];
  assert.deepEqual(postedAnswer(comments, "OWNER", hoursAgo(5)), { option: "a", answeredAt: hoursAgo(2), id: 902, at: hoursAgo(2) });
  assert.equal(postedAnswer([comments[2]], "owner", hoursAgo(5)), null, "a collaborator's answer comment is not the viewer's");
  assert.equal(postedAnswer(comments, "owner", hoursAgo(1.5)), null, "older than the stuck status: it answered an earlier question");
  assert.equal(postedAnswer(comments, null, hoursAgo(5)), null, "no login, nothing trusted");
  assert.equal(postedAnswer([answerAt("owner", { option: "a" }, 1)], "owner", null), null, "an invalid answer isn't shown");
  assert.deepEqual(postedAnswer([comments[0]], "owner", null)?.option, "b", "no stuck status: any of the viewer's");
});

test("postedAnswer: an edited answer comment isn't shown, even by the viewer's login: someone with write access may have edited it", () => {
  const edited = { ...answerAt("owner", { option: "a", answeredAt: hoursAgo(2) }, 2), updated_at: hoursAgo(1) };
  assert.equal(postedAnswer([edited], "owner", hoursAgo(5)), null);
  const older = answerAt("owner", { option: "b", answeredAt: hoursAgo(3) }, 3);
  assert.equal(postedAnswer([older, edited], "owner", hoursAgo(5)).option, "b", "the newest unedited one");
  assert.equal(postedAnswer([{ ...older, updated_at: undefined }], "owner", hoursAgo(5)), null, "no updated_at: not known unedited");
});

test("shownAnswer: the viewer's comment, else what this tab just posted (until the spec is stuck anew)", () => {
  const comments = [answerAt("owner", { option: "a", answeredAt: hoursAgo(2) }, 2)];
  assert.equal(shownAnswer({ comments, login: "owner", since: hoursAgo(5) }).option, "a");
  const posted = { doc: { text: "mine", answeredAt: hoursAgo(1) }, at: NOW - 3600e3 };
  assert.equal(shownAnswer({ comments: [], login: "owner", since: hoursAgo(5), posted }).text, "mine", "not read back yet");
  assert.equal(shownAnswer({ comments, login: "owner", since: hoursAgo(5), posted }).text, "mine", "the newer of the two");
  assert.equal(shownAnswer({ comments: [], login: "owner", since: hoursAgo(0.5), posted }), null, "stuck again since");
  assert.equal(shownAnswer({ comments: [answerAt("collab", { option: "a", answeredAt: hoursAgo(2) }, 2)], login: "owner", since: hoursAgo(5) }), null);
});

test("Decide: the row's ask carries when the spec got stuck, for postedAnswer", () => {
  const comments = { 7: [nightShift({ status: "stuck", pr: 52, reason: "needs a decision", decisions: 2 }, 5)] };
  const [row] = yourMove("acme/app", [stuckSpec(7)], [], {}, comments, NOW, withDecisions(decision()));
  assert.equal(row.ask.since, hoursAgo(5));
});

// ---- Decide: the shift tried twice (#306, ticket #375). Two or more recoveries for a stuck spec, and
// no structured question for it, ask the owner to retry, give guidance, or close.
const recovery = (extra = {}) => ({ repo: "acme/app", spec: 7, at: hoursAgo(3), cause: "e2e timed out", action: "redispatched", outcome: "stuck", ...extra });
const withShift = ({ decisions = [], recoveries = [] }) => ({ ...SNAPSHOT(), decisions, recoveries });
const TRIED = [recovery({ at: hoursAgo(5), cause: "crashed" }), recovery({ at: hoursAgo(1), cause: "e2e timed out on the archive page" })];

test("decisionFor: two recoveries and no question → tried twice, with the newest recovery's cause and Retry / Give guidance / Close", () => {
  assert.deepEqual(decisionFor("acme/app", 7, withShift({ recoveries: [...TRIED].reverse() })), {
    kind: "tried", key: "acme/app#7",
    question: "The shift tried twice: e2e timed out on the archive page. Decide: retry, give guidance, or close", category: null,
    options: [{ key: "retry", text: "Retry", recommended: false }, { key: "close", text: "Close", recommended: false }],
    other: "Give guidance", otherAt: 1, pr: null,
  });
});

test("decisionFor: the pairing — a question, tried twice, and neither, side by side", () => {
  const snap = withShift({
    decisions: [decision({ spec: 7 })],
    recoveries: [...TRIED, ...TRIED.map((r) => ({ ...r, spec: 8 }))],
  });
  assert.equal(decisionFor("acme/app", 7, snap).kind, "question", "a structured question wins over the recoveries");
  assert.equal(decisionFor("acme/app", 8, snap).kind, "tried");
  assert.equal(decisionFor("acme/app", 9, snap), null);
});

test("decisionFor: one recovery isn't tried twice; another repo's recoveries don't count; the repo matches ignoring case", () => {
  assert.equal(decisionFor("acme/app", 7, withShift({ recoveries: [TRIED[0]] })), null);
  assert.equal(decisionFor("acme/app", 7, withShift({ recoveries: [TRIED[0], { ...TRIED[1], repo: "acme/web" }] })), null);
  assert.equal(decisionFor("acme/app", 7, withShift({ recoveries: TRIED.map((r) => ({ ...r, repo: "acme/web" })) })), null);
  const d = decisionFor("Acme/App", 7, withShift({ recoveries: TRIED.map((r) => ({ ...r, repo: "ACME/app" })) }));
  assert.equal(d.kind, "tried");
  assert.equal(d.key, "Acme/App#7");
  const dotted = decisionFor("acme/app", 7, withShift({ recoveries: [TRIED[0], { ...TRIED[1], cause: " crashed again. " }] }));
  assert.equal(dotted.question, "The shift tried twice: crashed again. Decide: retry, give guidance, or close", "the cause's own full stop isn't doubled");
});

test("Decide tried twice: the cause is the what line, the row keeps its own PR, and an answer reads back as the choice", () => {
  const prs = [{ ...branchPr(40, "spec/7-archive", "main"), labels: [] }];
  const comments = { 7: [nightShift({ status: "stuck", pr: 40, reason: "recoveries ran out", decisions: 0 }, 5)] };
  const [row] = yourMove("acme/app", [stuckSpec(7)], prs, {}, comments, NOW, withShift({ recoveries: TRIED }));
  assert.equal(row.what, "The shift tried twice: e2e timed out on the archive page. Decide: retry, give guidance, or close");
  assert.equal(row.reason, "recoveries ran out");
  assert.equal(row.ask.kind, "tried");
  assert.deepEqual(row.pr, { number: 40, url: "https://github.com/acme/app/pull/40" });
  assert.equal(answeredText({ option: "retry" }, row.ask), "Retry");
  assert.equal(answeredText({ option: "close" }, row.ask), "Close");
  assert.equal(answeredText({ text: "skip the flaky test" }, row.ask), "skip the flaky test");
  assert.ok(validAnswer(answerDoc({ option: "retry" }, NOW).doc));
});

import { choiceOf, OTHER_CHOICE } from "./board.mjs";

test("choiceOf: the form's choice as answerDoc takes it", () => {
  assert.deepEqual(choiceOf({ choice: "a", text: "ignored" }), { option: "a" });
  assert.deepEqual(choiceOf({ choice: OTHER_CHOICE, text: "keep WebKit" }), { text: "keep WebKit" });
  assert.deepEqual(choiceOf({ choice: OTHER_CHOICE }), { text: "" });
  for (const form of [{}, { choice: undefined, text: "x" }, { choice: "" }, null, undefined]) assert.deepEqual(choiceOf(form), {}, JSON.stringify(form));
  assert.deepEqual(answerDoc(choiceOf({ choice: OTHER_CHOICE, text: " x " }), NOW).doc.text, "x");
});

// ---- Pipeline panels (#301, ticket #370): the rail's Specs and PRs stage lists.

import { pipeline, joinPipelines, PIPELINE } from "./board.mjs";

const stageOf = (p, panel) => Object.fromEntries(Object.entries(p[panel]).map(([id, items]) => [id, items.map((i) => i.number)]));
const ownPr = (number, labels, { head = `branch-${number}`, ...opts } = {}) => ({ ...pr(number, labels, opts), head: ref(head) });

test("PIPELINE names each panel's stages in order, with their tones", () => {
  assert.deepEqual(PIPELINE.specs.map((s) => [s.id, s.title, s.tone]), [
    ["draft", "Draft", "draft"], ["stuck", "Stuck", "stuck"], ["ready", "Ready", "ready"],
    ["building", "Building", "flight"], ["inReview", "In review", "review"], ["landed", "Landed 7 d", "landed"],
  ]);
  assert.deepEqual(PIPELINE.prs.map((s) => [s.id, s.title, s.tone]), [
    ["toReview", "To review", "review"], ["approved", "Approved", "landed"], ["adjusting", "Being adjusted", "ready"], ["blocked", "Blocked", "warn"],
  ]);
});

test("pipeline: each spec label is its stage; designs waiting are open design:ready issues; other issues are in none", () => {
  const issues = [
    issue(1, ["spec:draft"]), issue(2, ["spec:stuck"]), issue(3, ["spec:ready"]), issue(4, ["spec:building"]), issue(5, ["spec:in-review"]),
    issue(6, ["design:ready"]), issue(7, ["bug"]), issue(8, ["spec:ready"], { state: "CLOSED", updated: hoursAgo(5) }),
    issue(9, ["design:ready"], { state: "CLOSED" }), issue(10, [{ name: "spec:draft" }]),
  ];
  const p = pipeline("acme/app", issues, [], {}, NOW);
  assert.deepEqual(stageOf(p, "specs"), { draft: [1, 10], stuck: [2], ready: [3], building: [4], inReview: [5], landed: [8] });
  assert.deepEqual(p.designs.map((d) => d.number), [6]);
  assert.deepEqual(p.specs.ready[0], { project: "acme/app", number: 3, title: "Issue 3", url: "https://github.com/acme/app/issues/3", since: hoursAgo(2), notes: [] });
});

test("pipeline: a spec with two stage labels is in one stage, the one needing the owner first", () => {
  const p = pipeline("acme/app", [issue(1, ["spec:ready", "spec:stuck"])], [], {}, NOW);
  assert.deepEqual(stageOf(p, "specs"), { draft: [], stuck: [1], ready: [], building: [], inReview: [], landed: [] });
});

test("pipeline: Landed holds specs closed in the last 7 days (closing updates them), newest first", () => {
  const closed = (n, h) => issue(n, ["spec:in-review"], { state: "CLOSED", updated: hoursAgo(h) });
  const p = pipeline("acme/app", [closed(1, 24 * 7 + 1), closed(2, 24 * 7 - 1), closed(3, 1), issue(4, ["bug"], { state: "CLOSED", updated: hoursAgo(1) })], [], {}, NOW);
  assert.deepEqual(p.specs.landed.map((i) => i.number), [3, 2]);
});

test("pipeline: stages list what has waited longest first", () => {
  const p = pipeline("acme/app", [issue(1, ["spec:ready"], { updated: hoursAgo(1) }), issue(2, ["spec:ready"], { updated: hoursAgo(9) })], [], {}, NOW);
  assert.deepEqual(p.specs.ready.map((i) => i.number), [2, 1]);
});

test("pipeline: a builder's draft PR is no PR stage item, only a count on its spec, linked when it is one", () => {
  const prs = [ownPr(40, [], { draft: true, head: "spec/4-thing" })];
  const p = pipeline("acme/app", [issue(4, ["spec:building"])], prs, {}, NOW);
  assert.deepEqual(stageOf(p, "prs"), { toReview: [], approved: [], adjusting: [], blocked: [] });
  assert.deepEqual(p.specs.building[0].notes, [{ text: "1 draft PR", url: "https://github.com/acme/app/pull/40" }]);
});

test("pipeline: a spec counts its own-repo open draft PRs, by spec/<n>- branch or closing keyword; forks, closed and other specs' drafts don't count", () => {
  const prs = [
    ownPr(40, [], { draft: true, head: "spec/4-thing" }),
    { ...ownPr(41, [], { draft: true, head: "feature/x" }), body: "Closes #4" },
    { ...pr(42, [], { draft: true }), head: ref("spec/4-fork", "mallory/app") },
    ownPr(43, [], { draft: true, head: "spec/4-old", state: "closed" }),
    ownPr(44, [], { draft: true, head: "spec/44-other" }),
    { ...ownPr(45, [], { draft: true, head: "feature/y" }), body: "Closes #44" },
  ];
  const p = pipeline("acme/app", [issue(4, ["spec:ready"]), issue(5, ["spec:draft"])], prs, {}, NOW);
  assert.deepEqual(p.specs.ready[0].notes, [{ text: "2 draft PRs", url: null }]);
  assert.deepEqual(p.specs.draft[0].notes, [], "no draft PR, no note");
});

test("pipeline: Building and In review name their spec's ready PR; other stages don't", () => {
  const prs = [ownPr(40, ["pr-reviewed"], { head: "spec/4-a" }), ownPr(50, [], { head: "spec/5-b" }), ownPr(30, [], { head: "spec/3-c" })];
  const p = pipeline("acme/app", [issue(3, ["spec:ready"]), issue(4, ["spec:in-review"]), issue(5, ["spec:building"])], prs, {}, NOW);
  assert.deepEqual(p.specs.inReview[0].notes, [{ text: "→ PR #40", url: "https://github.com/acme/app/pull/40" }]);
  assert.deepEqual(p.specs.building[0].notes, [{ text: "→ PR #50", url: "https://github.com/acme/app/pull/50" }]);
  assert.deepEqual(p.specs.ready[0].notes, []);
});

test("pipeline: a spec the shift is building notes its host, from a valid snapshot only", () => {
  const snap = SNAPSHOT(); // builds acme/app#21 on the mac
  const p = pipeline("Acme/App", [issue(21, ["spec:building"])], [], {}, NOW, snap);
  assert.deepEqual(p.specs.building[0].notes, [{ text: "mac", url: null }]);
  assert.deepEqual(pipeline("acme/app", [issue(21, ["spec:building"])], [], {}, NOW, { ...snap, passAt: "never" }).specs.building[0].notes, []);
  assert.deepEqual(pipeline("acme/web", [issue(21, ["spec:building"])], [], {}, NOW, snap).specs.building[0].notes, [], "another repo's spec 21");
});

test("pipeline: each own-repo ready PR is in its PR stage; drafts, unreviewed, closed and forks' PRs are in none", () => {
  const prs = [
    ownPr(1, ["pr-reviewed"]), ownPr(2, ["pr-reviewed", "ship"]), ownPr(3, ["pr-reviewed", "changes-requested"]), ownPr(4, ["ship"]),
    ownPr(5, []), ownPr(6, ["pr-reviewed"], { draft: true }), ownPr(7, ["pr-reviewed"], { state: "closed", merged: true, merged_at: hoursAgo(1) }),
    { ...pr(8, ["pr-reviewed", "ship"]), head: ref("x", "mallory/app") },
  ];
  assert.deepEqual(stageOf(pipeline("acme/app", [], prs, {}, NOW), "prs"), { toReview: [1], approved: [2, 4], adjusting: [3], blocked: [] });
});

test("pipeline: Blocked holds ready PRs with a failing check or a conflict, reviewed or not; an unread PR isn't blocked", () => {
  const prs = [ownPr(1, []), ownPr(2, ["pr-reviewed"]), ownPr(3, ["pr-reviewed"]), ownPr(4, ["pr-reviewed"], { draft: true })];
  const checks = {
    1: { check_runs: [failingRun("e2e", "timed_out")], statuses: [] },
    2: { check_runs: [], statuses: [], mergeable_state: "dirty" },
    3: { unknown: true },
    4: { check_runs: [failingRun("e2e")], statuses: [] },
  };
  const p = pipeline("acme/app", [], prs, checks, NOW);
  assert.deepEqual(stageOf(p, "prs"), { toReview: [3], approved: [], adjusting: [], blocked: [1, 2] });
  assert.deepEqual(p.prs.blocked.map((i) => i.notes), [[{ text: "e2e: timed out", url: null }], [{ text: "conflicts with main", url: null }]]);
});

test("pipeline: a PR fitting several stages is in exactly one: Blocked, then Approved, then Being adjusted, then To review", () => {
  const red = { check_runs: [failingRun("e2e")], statuses: [] };
  const prs = [
    ownPr(1, ["pr-reviewed", "ship", "changes-requested"]), ownPr(2, ["pr-reviewed", "ship", "changes-requested"]),
    ownPr(3, ["pr-reviewed", "changes-requested"]), ownPr(4, ["pr-reviewed"]),
  ];
  const p = pipeline("acme/app", [], prs, { 1: red }, NOW);
  assert.deepEqual(stageOf(p, "prs"), { toReview: [4], approved: [2], adjusting: [3], blocked: [1] });
  const all = Object.values(p.prs).flat().map((i) => i.number).sort();
  assert.deepEqual(all, [1, 2, 3, 4], "each once");
});

test("pipeline: PR items carry the label step they offer, so Approved ones can be un-approved", () => {
  const p = pipeline("acme/app", [], [ownPr(2, ["pr-reviewed", "ship"]), { ...ownPr(4, ["pr-reviewed"]), body: REVIEW }], {}, NOW);
  assert.equal(p.prs.approved[0].action, "unapprove");
  assert.equal(p.prs.approved[0].url, "https://github.com/acme/app/pull/2");
  assert.equal(p.prs.toReview[0].action, "approve");
});

test("joinPipelines: every project's items, each stage in waiting order (Landed newest first)", () => {
  const a = pipeline("acme/app", [issue(1, ["spec:ready"], { updated: hoursAgo(1) }), issue(2, ["spec:ready"], { state: "CLOSED", updated: hoursAgo(5) })], [], {}, NOW);
  const b = pipeline("acme/web", [issue(9, ["spec:ready"], { updated: hoursAgo(4) }), issue(8, ["spec:ready"], { state: "CLOSED", updated: hoursAgo(2) })], [ownPr(3, ["ship"])], {}, NOW);
  const j = joinPipelines([a, b]);
  assert.deepEqual(j.specs.ready.map((i) => `${i.project}#${i.number}`), ["acme/web#9", "acme/app#1"]);
  assert.deepEqual(j.specs.landed.map((i) => `${i.project}#${i.number}`), ["acme/web#8", "acme/app#2"]);
  assert.deepEqual(joinPipelines([]), { designs: [], specs: { draft: [], stuck: [], ready: [], building: [], inReview: [], landed: [] }, prs: { toReview: [], approved: [], adjusting: [], blocked: [] } });
});

// ---- Repo filter (#301, ticket #371): the header's pills show one repo, or all.

import { filterRepo, pickedRepo } from "./board.mjs";

const REPOS = ["acme/app", "Acme/Web"];

test("pickedRepo: the listed repo the stored choice names (any case, the list's spelling), else null", () => {
  assert.equal(pickedRepo("acme/web", REPOS), "Acme/Web");
  assert.equal(pickedRepo("acme/app", REPOS), "acme/app");
  for (const stale of [null, undefined, "", "acme/gone", 7, { repo: "acme/app" }, "acme/app/x"]) assert.equal(pickedRepo(stale, REPOS), null, String(stale));
  assert.equal(pickedRepo("acme/app", []), null);
});

test("filterRepo: the picked repo alone; nothing picked, or a repo no longer listed, shows them all", () => {
  assert.deepEqual(filterRepo("ACME/APP", REPOS), ["acme/app"]);
  assert.deepEqual(filterRepo(null, REPOS), REPOS);
  assert.deepEqual(filterRepo("acme/gone", REPOS), REPOS, "stale choice: All repos");
  assert.deepEqual(filterRepo("acme/app", []), []);
});

// Two projects' rows and stages, built from the projects filterRepo keeps, as the page builds them.
const twoRepos = {
  "acme/app": { issues: [issue(1, ["spec:draft"]), issue(2, ["spec:ready"])], prs: [reviewPr(37, ["pr-reviewed"])] },
  "Acme/Web": { issues: [issue(5, ["spec:draft"]), issue(6, ["spec:building"])], prs: [{ ...reviewPr(40, ["pr-reviewed", "ship"]), head: ref("spec/6-x", "Acme/Web") }] },
};
const viewOf = (selected) => {
  const shown = filterRepo(selected, Object.keys(twoRepos));
  const groups = groupMoves(shown.flatMap((p) => yourMove(p, twoRepos[p].issues, twoRepos[p].prs, {}, {}, NOW)));
  const pipe = joinPipelines(shown.map((p) => pipeline(p, twoRepos[p].issues, twoRepos[p].prs, {}, NOW)));
  const projectsIn = new Set([...groups.flatMap((g) => g.rows), ...pipe.designs, ...Object.values(pipe.specs).flat(), ...Object.values(pipe.prs).flat()].map((i) => i.project));
  return { groups: groups.map((g) => [g.id, g.rows.map((r) => r.number)]), specs: stageOf(pipe, "specs"), prs: stageOf(pipe, "prs"),
    building: shown.reduce((n, p) => n + buildingCount(twoRepos[p].issues), 0), projectsIn: [...projectsIn].sort() };
};

test("filterRepo: one repo picked, its groups, stages and building count only", () => {
  assert.deepEqual(viewOf("acme/web"), {
    groups: [["finish", [5]]],
    specs: { draft: [5], stuck: [], ready: [], building: [6], inReview: [], landed: [] },
    prs: { toReview: [], approved: [40], adjusting: [], blocked: [] },
    building: 1, projectsIn: ["Acme/Web"],
  });
});

test("filterRepo: All repos, or a stale choice, shows every repo's groups and stages", () => {
  const all = viewOf(null);
  assert.deepEqual(all.groups, [["review", [37]], ["finish", [1, 5]]]);
  assert.deepEqual(all.specs.draft, [1, 5]);
  assert.deepEqual(all.prs, { toReview: [37], approved: [40], adjusting: [], blocked: [] });
  assert.deepEqual(all.projectsIn, ["Acme/Web", "acme/app"]);
  assert.deepEqual(viewOf("acme/gone"), all);
});

// ---- Review rows and PR stage items (#371): a stacked PR's base.

test("Review rows and PR stage items name the PR a stacked PR lands after", () => {
  const prs = [reviewPr(37, ["pr-reviewed"], { head: "spec/7-a" }), { ...reviewPr(38, ["pr-reviewed"], { head: "spec/8-b" }), base: ref("spec/7-a") },
    { ...reviewPr(39, ["pr-reviewed", "ship"], { head: "spec/9-c" }), base: ref("spec/8-b") }];
  const rows = Object.fromEntries(yourMove("acme/app", [], prs, {}, {}, NOW).map((r) => [r.number, r.landsAfter]));
  assert.deepEqual(rows, { 37: null, 38: 37 });
  const p = pipeline("acme/app", [], prs, {}, NOW);
  assert.deepEqual(p.prs.toReview.map((i) => [i.number, i.landsAfter]), [[37, null], [38, 37]]);
  assert.deepEqual(p.prs.approved.map((i) => [i.number, i.landsAfter]), [[39, 38]]);
  const closedBase = [{ ...prs[0], state: "closed" }, prs[1]];
  assert.equal(yourMove("acme/app", [], closedBase, {}, {}, NOW)[0].landsAfter, null, "its base PR closed: nothing to land after");
});

// ---- Dependency notes (#301 review): a spec's Slicing "Depends on" line, as /ship:slice writes it
// (skills/slice/SKILL.md), and "waits for #n" on its stage item while #n is still open.

import { dependsOn } from "./board.mjs";

const sliced = (depends) => `## Problem\n\nX.\n\n<!-- slice:start -->\n## Slicing\n\n- **Estimate:** ~200 lines\n- **Decision:** one PR\n- **Depends on:** ${depends}\n<!-- slice:end -->\n`;

test("dependsOn: none, one, several", () => {
  assert.deepEqual(dependsOn(sliced("none")), []);
  assert.deepEqual(dependsOn(sliced("None")), []);
  assert.deepEqual(dependsOn(sliced("#12")), [12]);
  assert.deepEqual(dependsOn(sliced("#12, #15")), [12, 15]);
});

test("dependsOn: a malformed line, no line, no Slicing section or no body gives none", () => {
  for (const bad of ["the auth spec", "#12 or so", "12", "#", "#12,, #3", ""]) assert.deepEqual(dependsOn(sliced(bad)), [], bad);
  assert.deepEqual(dependsOn(spec("None")), [], "a Slicing section without the line");
  assert.deepEqual(dependsOn("- **Depends on:** #12"), [], "outside a Slicing section");
  assert.deepEqual(dependsOn(undefined), []);
});

test("pipeline: a spec waiting on open specs notes each, linked in its repo; a closed or unlisted dependency gives no note", () => {
  const issues = [
    { ...issue(20, ["spec:ready"]), body: sliced("#12, #13, #14") },
    issue(12, ["spec:building"]),
    issue(13, ["spec:in-review"], { state: "CLOSED", updated: hoursAgo(3) }),
    { ...issue(21, ["spec:ready"]), body: sliced("none") },
  ];
  const p = pipeline("acme/app", issues, [], {}, NOW);
  assert.deepEqual(p.specs.ready.map((i) => [i.number, i.notes]), [
    [20, [{ text: "waits for #12", url: "https://github.com/acme/app/issues/12" }]],
    [21, []],
  ]);
});

// ---- Review row evidence (#309): what a Review row shows to judge the PR.
import { reviewEvidence } from "./board.mjs";
import { renderDecisions } from "../../build-spec/scripts/select-feedback.mjs";

// A build PR's body as build-spec and pr-review write it: Try it, then Decisions, then the review.
const DECISIONS = `<!-- build:decisions:start -->
## Decisions made during the build

- D1: **Count from the PR body** — the status comment can lag.
  - b: the status comment only — simpler, but stale after an adjust
- D2: **Escape every string** (chosen by the owner, was raw text) — bodies are untrusted.
- Resumed from step 4.
<!-- build:decisions:end -->`;
const TRY_IT = (manual = "needed (a new screen)") => `<!-- build:try-it:start -->
## Try it
- **Run this branch:** \`npm run dev\`
- **Manual testing:** ${manual}

1. Open the page. The Review row shows its evidence.
<!-- build:try-it:end -->`;
const SCREENS = (lines) => REVIEW.replace("### Risks", `### Screens\n\n${lines.join("\n")}\n\n### Risks`);
const buildBody = (...parts) => parts.join("\n\n");
const evidencePr = (body, opts = {}) => ({ ...reviewPr(37, ["pr-reviewed"], opts), body });
const status = (decisions) => statusComment([nightShift({ status: "ready", pr: 37, reason: "", decisions }, 6)]);

test("reviewEvidence: the decision count is the PR body's numbered D<n> lines, not the status comment's", () => {
  const ev = reviewEvidence("acme/app", evidencePr(buildBody(TRY_IT(), DECISIONS, REVIEW)), status(5), null);
  assert.equal(ev.decisions, 2);
});

test("reviewEvidence: without numbered decisions, the status comment's count; without either, none", () => {
  const unnumbered = "<!-- build:decisions:start -->\n## Decisions made during the build\n\n- Chose X over Y.\n<!-- build:decisions:end -->";
  assert.equal(reviewEvidence("acme/app", evidencePr(buildBody(unnumbered, REVIEW)), status(3), null).decisions, 3);
  assert.equal(reviewEvidence("acme/app", evidencePr(REVIEW), status(3), null).decisions, 3);
  assert.equal(reviewEvidence("acme/app", evidencePr(REVIEW), null, null).decisions, null);
});

test("reviewEvidence: media is the review's Screens: a GIF or the MP4 link is a demo, shots alone are screens", () => {
  const shot = "![Open the page](https://github.com/acme/app/raw/ship-media/pr-37/1.png)  \n_Open the page_";
  const gif = "![Try it steps 1–2 in one run](https://github.com/acme/app/raw/ship-media/pr-37/demo.gif)";
  const mp4 = "[Full video (MP4)](https://github.com/acme/app/raw/ship-media/pr-37/demo.mp4)";
  const media = (body) => reviewEvidence("acme/app", evidencePr(body), null, null).media;
  assert.equal(media(SCREENS([shot])), "screens");
  assert.equal(media(SCREENS([shot, gif])), "demo");
  assert.equal(media(SCREENS([shot, mp4])), "demo");
});

test("reviewEvidence: no Screens, or no review at all, is no media; a GIF outside the review doesn't count", () => {
  const media = (body) => reviewEvidence("acme/app", evidencePr(body), null, null).media;
  assert.equal(media(REVIEW), "none");
  assert.equal(media("Closes #7\n\n![x](https://example.com/a.gif)"), "none");
});

test("reviewEvidence: manual testing is the Try it section's 'Manual testing: needed' line", () => {
  const manual = (body) => reviewEvidence("acme/app", evidencePr(body), null, null).manualTesting;
  assert.equal(manual(buildBody(TRY_IT("needed (a new screen)"), REVIEW)), true);
  assert.equal(manual(buildBody(TRY_IT("needed"), REVIEW)), true);
  assert.equal(manual(buildBody(TRY_IT("not needed"), REVIEW)), false);
  assert.equal(manual(buildBody("- **Manual testing:** needed", REVIEW)), false, "outside Try it");
  assert.equal(manual(REVIEW), false);
});

test("reviewEvidence: the try command when the snapshot lists a prepared copy of this PR, else none", () => {
  const snap = validSnapshot(SNAPSHOT());
  const body = buildBody(TRY_IT(), REVIEW);
  assert.equal(reviewEvidence("acme/app", evidencePr(body), null, snap).tryCommand, "/ship:shift try acme/app#37");
  assert.equal(reviewEvidence("Acme/App", evidencePr(body, { headRepo: "Acme/App" }), null, snap).tryCommand, "/ship:shift try Acme/App#37", "repo case ignored");
  assert.equal(reviewEvidence("acme/api", evidencePr(body, { headRepo: "acme/api" }), null, snap).tryCommand, null, "another repo's copy");
  assert.equal(reviewEvidence("acme/app", { ...evidencePr(body), number: 38 }, null, snap).tryCommand, null, "another PR's copy");
  assert.equal(reviewEvidence("acme/app", evidencePr(body), null, null).tryCommand, null, "no snapshot");
});

test("reviewEvidence: a fork's PR shows nothing from its body; the status comment and snapshot still count", () => {
  const body = buildBody(TRY_IT(), DECISIONS, SCREENS(["![d](https://x.example/demo.gif)"]));
  const ev = reviewEvidence("acme/app", evidencePr(body, { headRepo: "evil/app" }), status(4), validSnapshot(SNAPSHOT()));
  assert.deepEqual([ev.decisions, ev.media, ev.manualTesting, ev.tryIt], [4, "none", false, false]);
  assert.deepEqual(ev.links, { decisions: null, tryIt: null, review: null });
});

test("reviewEvidence: counts the decisions build-spec's renderDecisions writes", () => {
  const section = renderDecisions([
    { n: 1, choice: "Count from the PR body", why: "the status comment can lag", alternatives: [{ letter: "b", text: "the status comment only", tradeoff: "stale after an adjust" }] },
    { n: 2, choice: "Escape every string", was: "raw text", alternatives: [] },
    { line: "Resumed from step 4." },
  ]);
  const ev = reviewEvidence("acme/app", evidencePr(buildBody(TRY_IT(), section.trimEnd(), REVIEW)), status(5), null);
  assert.equal(ev.decisions, 2);
});

test("reviewEvidence: links to the PR's Decisions and Try it headings, and to the Full report", () => {
  const ev = reviewEvidence("acme/app", evidencePr(buildBody(TRY_IT(), DECISIONS, REVIEW)), null, null);
  assert.deepEqual(ev.links, {
    decisions: "https://github.com/acme/app/pull/37#decisions-made-during-the-build",
    tryIt: "https://github.com/acme/app/pull/37#try-it",
    review: "https://claude.ai/artifact/49w8qQ97Gh5XNtkCBgHKev",
  });
});

test("reviewEvidence: without a Full report the review link is its heading on the PR; a missing section has no link", () => {
  const noReport = REVIEW.replace(/\[Full report\]\([^)]*\)/, "");
  assert.deepEqual(reviewEvidence("acme/app", evidencePr(noReport), null, null).links,
    { decisions: null, tryIt: null, review: "https://github.com/acme/app/pull/37#review" });
  assert.deepEqual(reviewEvidence("acme/app", evidencePr("Closes #7"), null, null).links, { decisions: null, tryIt: null, review: null });
});

test("a Review row carries its evidence and reads 'Review: N decisions, try it, then approve'", () => {
  const body = buildBody(TRY_IT(), DECISIONS, SCREENS(["![d](https://x.example/demo.gif)"]));
  const comments = { 7: [nightShift({ status: "ready", pr: 37, reason: "", decisions: 9 }, 6)] };
  const [row] = yourMove("acme/app", [], [evidencePr(body)], {}, comments, NOW, SNAPSHOT());
  assert.equal(row.what, "Review: 2 decisions, try it, then approve");
  assert.equal(row.decisions, 2);
  assert.deepEqual([row.evidence.media, row.evidence.manualTesting, row.evidence.tryCommand], ["demo", true, "/ship:shift try acme/app#37"]);
  assert.equal(row.action, "approve");
});

test("a Review row without a Try it section or a count says what it can", () => {
  const [plain] = yourMove("acme/app", [], [evidencePr(buildBody(TRY_IT(), REVIEW))], {}, {}, NOW);
  assert.equal(plain.what, "Review: try it, then approve");
  assert.deepEqual([plain.evidence.media, plain.evidence.tryCommand], ["none", null]);
  const [bare] = yourMove("acme/app", [], [evidencePr(REVIEW)], {}, {}, NOW);
  assert.equal(bare.what, "Review, then approve");
});

test("parseReview: the 'N decisions made' line render_pr writes above the verdict isn't the verdict", () => {
  const body = "<!-- pr-review:start -->\n## Review\n\n**3 decisions made**, see Decisions\n\n**Approve.** nothing blocking\n<!-- pr-review:end -->";
  assert.deepEqual([parseReview(body).verdict, parseReview(body).tone, parseReview(body).line], ["Approve", "good", "Approve. nothing blocking"]);
});

// ---- Approve selected (#309): checkboxes on Review rows, approved one at a time.
import { selectableReviews, approveQueue, approveSummary, settleApprove, prKey } from "./board.mjs";

const move = (number, action, { group = "review", project = "acme/app" } = {}) => ({ group, project, number, action });

test("selectableReviews: two or more Review rows Approve can run on each get a checkbox, keyed like the PR's action", () => {
  const rows = [move(1, "approve"), move(2, "review-first"), move(3, "approve", { project: "acme/api" }), move(4, "approve", { group: "decide" })];
  assert.deepEqual(selectableReviews(rows), ["pr:acme/app#1", "pr:acme/api#3"]);
});

test("selectableReviews: one approvable Review row, or none, gets no checkbox", () => {
  assert.deepEqual(selectableReviews([move(1, "approve"), move(2, "review-first"), move(3, "unapprove")]), []);
  assert.deepEqual(selectableReviews([]), []);
  assert.deepEqual(selectableReviews(undefined), []);
});

test("approveQueue: the selected rows still selectable, in the order shown; one gone or no longer approvable is left out", () => {
  const rows = [move(5, "approve"), move(6, "approve"), move(7, "review-first"), move(8, "approve")];
  const selected = new Set(["pr:acme/app#8", "pr:acme/app#5", "pr:acme/app#7", "pr:acme/app#9"]);
  assert.deepEqual(approveQueue(selected, rows).map((r) => r.number), [5, 8]);
  assert.deepEqual(approveQueue(new Set(), rows), []);
  // One approvable row left: nothing is selectable, so nothing runs.
  assert.deepEqual(approveQueue(new Set(["pr:acme/app#5"]), [move(5, "approve"), move(7, "review-first")]), []);
});

test("approveSummary: every PR approved (or already) says how many; the selection empties", () => {
  const s = approveSummary([
    { key: "pr:acme/app#5", number: 5, status: "done", text: "Approved" },
    { key: "pr:acme/app#8", number: 8, status: "done", text: "Already approved" },
  ]);
  assert.deepEqual(s, { ok: true, text: "Approved 2 of 2", errors: [], keep: [] });
});

test("approveSummary: a failed or refused Approve is listed with its error, and only those stay selected", () => {
  const s = approveSummary([
    { key: "pr:acme/app#5", number: 5, status: "done", text: "Approved" },
    { key: "pr:acme/app#6", number: 6, status: "error", text: "#6 changed since the page loaded: refreshing" },
    { key: "pr:acme/api#8", number: 8, status: "error", text: "GitHub refused: no" },
  ]);
  assert.deepEqual(s, { ok: false, text: "Approved 1 of 3", errors: ["#6: #6 changed since the page loaded: refreshing", "#8: GitHub refused: no"],
    keep: ["pr:acme/app#6", "pr:acme/api#8"] });
});

test("approveSummary: a PR with no outcome (its Approve was already running) counts as not approved and stays selected", () => {
  const s = approveSummary([{ key: "pr:acme/app#5", number: 5, status: "running", text: undefined }]);
  assert.deepEqual(s, { ok: false, text: "Approved 0 of 1", errors: ["#5: still approving: try again once it's done"], keep: ["pr:acme/app#5"] });
});

test("approveSummary: a PR with no action state at all counts as not approved, with no outcome, and stays selected", () => {
  const s = approveSummary([{ key: "pr:acme/app#5", number: 5, status: undefined, text: undefined }]);
  assert.deepEqual(s, { ok: false, text: "Approved 0 of 1", errors: ["#5: no outcome: try again"], keep: ["pr:acme/app#5"] });
});

test("prKey: a PR's action key, shared by its Approve, its checkbox and Approve selected", () => {
  assert.equal(prKey({ project: "acme/app", number: 5 }), "pr:acme/app#5");
  assert.deepEqual(selectableReviews([move(5, "approve"), move(6, "approve")]), [prKey(move(5)), prKey(move(6))]);
});

test("settleApprove: with checkboxes still offered, the selection and the last outcome stay", () => {
  const selected = new Set(["pr:acme/app#5"]);
  const outcome = { status: "error", text: "Approved 0 of 1", errors: ["#5: no"] };
  assert.deepEqual(settleApprove(selected, new Set(["pr:acme/app#5", "pr:acme/app#6"]), outcome), { selected, outcome });
});

test("settleApprove: with no checkbox offered, the selection empties and a failed run's outcome goes", () => {
  const selected = new Set(["pr:acme/app#5"]);
  const error = { status: "error", text: "Approved 0 of 1", errors: ["#5: no"] };
  assert.deepEqual(settleApprove(selected, new Set(), error), { selected: new Set(), outcome: null });
  // A success stays for its minute (renderMoves expires it); a run in progress is left alone.
  const done = { status: "done", text: "Approved 2 of 2", errors: [], at: 1 };
  assert.deepEqual(settleApprove(selected, new Set(), done), { selected: new Set(), outcome: done });
  const running = { status: "running", text: "Approving 1 of 2…", errors: [] };
  assert.deepEqual(settleApprove(selected, new Set(), running), { selected, outcome: running });
  assert.deepEqual(settleApprove(selected, new Set(), null), { selected: new Set(), outcome: null });
});
