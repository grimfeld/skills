// node --test skills/dashboard/scripts/build.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "build.mjs");
const board = readFileSync(join(here, "board.mjs"), "utf8");

test("build inlines the bucketing module into the page, with no placeholder left", () => {
  const out = join(mkdtempSync(join(tmpdir(), "dashboard-")), "nested", "dashboard.html");
  const printed = execFileSync("node", [script, out], { encoding: "utf8" });
  const page = readFileSync(out, "utf8");
  assert.equal(printed.trim(), out);
  assert.match(page, /<title>Ship dashboard<\/title>/);
  assert.ok(page.includes("function pipeline(project, issues, prs, checks, now, snapshot = null)"));
  assert.ok(page.includes(board.match(/const PR_STAGE = \[[^]*?\n\];/)[0]), "the rules arrive verbatim");
  assert.doesNotMatch(page, /@@BOARD@@/);
  assert.doesNotMatch(page, /^export /m);
});

test("build fails when the page has no placeholder", () => {
  const dir = mkdtempSync(join(tmpdir(), "dashboard-"));
  writeFileSync(join(dir, "page.html"), "<title>Ship dashboard</title><script></script>");
  assert.throws(
    () => execFileSync("node", [script, join(dir, "out.html"), "--page", join(dir, "page.html")], { stdio: "pipe" }),
    /no \/\*@@BOARD@@\*\/ placeholder/,
  );
});

test("SKILL.md's capabilities name exactly the connector tools the page calls, and declare the database and the viewer", () => {
  const skill = readFileSync(join(here, "..", "SKILL.md"), "utf8");
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const capabilities = JSON.parse(skill.match(/```json\n([^]*?)\n```/)[1]);
  assert.deepEqual(Object.keys(capabilities).sort(), ["db", "mcp", "user"]);
  // Only the owner and editors (admin) write the database, and only they read it.
  assert.deepEqual(capabilities.db, { rules: [{ path: "", read: "admin", write: "admin" }] });
  assert.deepEqual(capabilities.user, {});
  const declared = capabilities.mcp.servers;
  const literal = page.match(/const CONNECTORS = (\{[^]*?\n\s*\});/)[1];
  const called = Object.values(new Function(`return ${literal}`)());
  const shape = (servers) => Object.fromEntries(servers.map((s) => [s.server, [...s.tools].sort()]));
  assert.deepEqual(shape(declared), shape(called));
  assert.equal(declared.length, called.length, "each server once");
});

test("references/connectors.md has an entry for every connector tool the page calls", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const reference = readFileSync(join(here, "..", "references", "connectors.md"), "utf8");
  const literal = page.match(/const CONNECTORS = (\{[^]*?\n\s*\});/)[1];
  const called = Object.values(new Function(`return ${literal}`)()).flatMap((s) => s.tools).sort();
  const documented = [...reference.matchAll(/^### `([a-z_]+)`$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(documented, called);
});

test("the page writes only through callWrite (issue_write's update with labels) and its one create_session, which Land starts too", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  // Every connector call: reads go through readOnce, discovery through list_repos, GitHub writes
  // through callWrite, and a session start through its one create_session.
  const callTools = [...page.matchAll(/callTool\(([^,]+), ([^,]+),/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(callTools.sort(), ["REMOTE \"list_repos\"", "REMOTE \"create_session\"", "server tool", "GH tool"].sort(),
    "callTool only in readOnce, callWrite, discovery and startSession");
  const reads = [...page.matchAll(/readOnce\("(\w+)"/g)].map((m) => m[1]);
  assert.ok(!reads.some((t) => ["issue_write", "create_session"].includes(t)), "no write through readOnce");
  // create_session, explicitly: one call site, its inputs fixed to the row's command, title, repo and the chosen environment.
  const sessions = [...page.matchAll(/callTool\(REMOTE, "create_session", \{([^]*?)\n\s*\}, /g)].map((m) => m[1]);
  assert.equal(sessions.length, 1, "one create_session call site");
  const input = Object.fromEntries(sessions[0].split(/,\n/).map((kv) => kv.trim()).filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf(":")), kv.slice(kv.indexOf(":") + 1).trim().replace(/,$/, "")]));
  assert.deepEqual(Object.keys(input), ["prompt", "title", "source_url", "environment_id"]);
  assert.equal(input.prompt, "skill.command");
  // The title is built from trusted parts only: the row's title is anyone's text on GitHub.
  assert.equal(input.title, "`${skill.command} · ${target.project}`");
  assert.equal(input.source_url, "`https://github.com/${target.project}`");
  assert.equal(input.environment_id, "env.environment_id");
  const writes = [...page.matchAll(/callWrite\(([^)]*?)\{ method: "(\w+)"([^}]*)\}/g)].map((m) => [m[1].trim(), m[2], m[3]]);
  assert.equal(writes.length, [...page.matchAll(/await callWrite\(/g)].length, "every callWrite call names its method inline");
  assert.deepEqual(writes.map(([tool, method]) => `${tool} ${method}`), ['"issue_write", update']);
  const issue = writes[0][2];
  assert.deepEqual(issue.split(",").map((k) => k.split(":")[0].trim()).filter(Boolean), ["owner", "repo", "issue_number", "labels"]);
  // No workflow runs: Land is a session start, through skillAction's one startSession, like a row's Continue or Start.
  assert.doesNotMatch(page, /actions_run_trigger|actions_list|run_workflow/);
  const starts = [...page.matchAll(/(?<!function )startSession\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(starts, ["target, skill, env"], "one startSession call, from skillAction");
  const land = page.match(/function renderLand\([^]*?\n  \}\n/)?.[0];
  assert.ok(land, "renderLand is found");
  assert.match(land, /skillAction\(target, land\)/, "Confirm starts the session landFor maps");
  assert.match(land, /landFor\(pipe\?\.prs,/, "Land's PRs come from the pipeline's PR stages (Approved, and Blocked carrying ship)");
  assert.match(land, /if \(!sessionsOn\(\)\) return \[\];/, "hidden without Claude Code Remote's session tools");
  assert.doesNotMatch(land, /callTool|callWrite/);
  assert.match(page, /const landTarget = \(full\) => \(\{ project: full,/, "Land's session is on the project's own repo");
});

test("skillAction enters the single-flight picker gate and leaves it in a finally", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const body = page.match(/function skillAction\([^]*?\n  \}\n/)?.[0];
  assert.ok(body, "skillAction is found");
  assert.match(body, /choosing\.tryEnter\(key\)/);
  assert.match(body, /finally \{[^}]*choosing\.leave\(key\)[^}]*\}/);
  assert.doesNotMatch(page, /choosingFor/);
});

test("the built page's scripts parse", () => {
  const out = join(mkdtempSync(join(tmpdir(), "dashboard-")), "dashboard.html");
  execFileSync("node", [script, out]);
  const scripts = [...readFileSync(out, "utf8").matchAll(/<script>([^]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2);
  // Both run in one global scope, as the page runs them: a name declared twice fails here.
  assert.doesNotThrow(() => new Function(scripts.join("\n;\n")));
});

test("Your move rows make no connector call of their own: Approve is the PR's renderLabelAction, under a move- data-key", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const section = page.match(/\/\/ ---- Your move: the main column\.[^]*?\/\/ ---- Pipeline panels:/)?.[0];
  assert.ok(section, "the Your move section is found");
  assert.doesNotMatch(section, /callTool|callWrite|startSession|readOnce/);
  assert.match(section, /review: \(row\) => renderLabelAction\(row, "move-act"\)/);
  assert.match(page, /function renderLabelAction\(card, prefix\)/);
  assert.match(page, /runAction\(prKey\(card\), /, "one action state per PR, shared by its row and its stage item");
  assert.doesNotMatch(page, /`pr:\$\{/, "every PR action key is board.mjs's prKey");
});

test("Approve selected writes nothing of its own: it runs each selected PR's labelAction in turn, Approve's one callWrite", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const bulk = page.match(/async function approveSelected\([^]*?\n  \}\n/)?.[0];
  assert.ok(bulk, "approveSelected is found");
  assert.doesNotMatch(bulk, /callTool|callWrite|startSession|readOnce|use\(|issue_write/);
  assert.match(bulk, /for \(const row of queue\) \{[^]*?await labelAction\(row\);/, "one PR at a time, awaiting each");
  assert.match(bulk, /approveQueue\(approveSelection, rows\)/, "only the selected rows board.mjs still lets it run");
  // labelAction: two callers, a PR's Approve or Un-approve button and Approve selected; it still
  // writes through its one callWrite, after labelWrite's check of the PR's current head.
  assert.deepEqual([...page.matchAll(/(?<!function )labelAction\((\w+)\)/g)].map((m) => m[1]), ["card", "row"],
    "labelAction is called from renderLabelAction and approveSelected only");
  const label = page.match(/function labelAction\(card\) \{[^]*?\n  \}\n/)?.[0];
  assert.match(label, /return runAction\(prKey\(card\), /, "its run can be awaited");
  assert.match(label, /const write = labelWrite\(card, fresh\);/);
  assert.equal([...page.matchAll(/await callWrite\(/g)].length, 1, "still one GitHub write call site");
  // The rows it may run: only those whose Approve is on (its gate), never a row it would refuse.
  assert.match(page, /selectableReviews\(rows\.filter\(\(r\) => gateOf\(r\.project, "issue_write"\)\.ok\)\)/);
  // On the run path too: Approve selected is handed the group's rows, so labelAction checks the gate
  // for every caller before its read and write, and refuses a project whose Approve is off.
  assert.match(label, /runAction\([^]*?if \(!gateOf\(card\.project, "issue_write"\)\.ok\) throw \{ shown: [^]*?readOnce\("pull_request_read"/,
    "the gate is checked inside the run, before the read");
});

test("Approve selected's bar shows only on the Review group, and its outcome settles when nothing is offered", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const moves = page.match(/function renderMoves\([^]*?\n  \}\n/)?.[0];
  assert.ok(moves, "renderMoves is found");
  const bars = [...page.matchAll(/(?<!function )bulkBar\(/g)];
  assert.equal(bars.length, 1, "one bulkBar call");
  assert.match(moves, /g\.id === "review" && \(picks\.size \|\| bulkApprove\) \? bulkBar\(g\.rows, picks\) : null/, "guarded by the Review group");
  assert.match(moves, /settleApprove\(approveSelection, reviewPicks, bulkApprove\)/, "a stale failure and selection go when no checkbox is offered");
});

test("Continue and Start are the row's renderSkill under move- data-keys; Unblock links the PR; the conflict read is the checks' own get", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const section = page.match(/\/\/ ---- Your move: the main column\.[^]*?\/\/ ---- Pipeline panels:/)?.[0];
  assert.match(section, /finish: \(row\) => runSkill\(row, "Continue", "Open spec"\)/);
  assert.match(section, /turn: \(row\) => runSkill\(row, "Start", "Open design issue"\)/);
  assert.match(section, /unblock: \(row\) => \[moveLink\(`move-open:/);
  assert.match(section, /renderSkill\(row, "move-", label\)/);
  assert.match(page, /function renderSkill\(row, prefix, label\) \{\n\s*const skill = row\.command \? \{ label, command: row\.command \} : null;\n\s*if \(!skill \|\| !sessionsOn\(\)\) return \[\];/,
    "the command is the row's own, and the button hides without the session tools");
  assert.match(page, /const skillTarget = \(row, prefix\) => \(\{ project: row\.project, label: `#\$\{row\.number\}`, key: `skill:\$\{row\.project\}#\$\{row\.number\}`,/, "one action key per item");
  const checks = page.match(/function readChecks\([^]*?\n  \}\n/)?.[0];
  assert.ok(checks, "readChecks is found");
  assert.deepEqual([...checks.matchAll(/one\("(\w+)"\)/g)].map((m) => m[1]), ["get_check_runs", "get_status", "get"]);
  assert.match(checks, /readOnce\("pull_request_read", \{ method, owner, repo, pullNumber: p\.number \}/);
});

test("the database: read in readAnswers, one write in writeAnswer (answers/ documents only); its GitHub writes are the ones above", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const fn = (name) => page.match(new RegExp(`async function ${name}\\([^)]*\\) \\{[^]*?\\n  \\}\\n`))?.[0];
  const answers = fn("readAnswers");
  const write = fn("writeAnswer");
  assert.ok(answers && write, "readAnswers and writeAnswer are found");
  // The database is reached in two places only, each its own use("db"), which never leaves the function.
  assert.equal([...page.matchAll(/use\("db"\)/g)].length, 2, "two use(\"db\")");
  for (const body of [answers, write]) {
    assert.match(body, /const db = await use\("db"\);/);
    assert.doesNotMatch(body, /return db\b|= db\b|\(db\)|, db\b/, "db is never handed on");
  }
  assert.doesNotMatch(page, /use\(["'](?!db")\w*["']\)[^;]*\.(doc|collection)\(/);
  assert.doesNotMatch(page, /claude\.use\("db"\)/);
  // Every database call on the page: the answers' list, the answer's set.
  const calls = [...page.matchAll(/\bdb\.(\w+)\(([^)]*)\)\.(\w+)\(([^)]*)\)/g)].map((m) => m.slice(1).join(" "));
  assert.deepEqual(calls.sort(), ["collection ANSWERS get ", "doc key set doc"]);
  assert.equal([...page.matchAll(/\.doc\(/g)].length, 1, "one .doc( on the page");
  assert.equal([...page.matchAll(/\.collection\(/g)].length, 1, "one .collection( on the page");
  assert.match(answers, /db\.collection\(ANSWERS\)\.get\(\)/);
  assert.doesNotMatch(answers, /\.(set|update|delete|add|acquire|onSnapshot)\(/, "the reads write nothing");
  assert.doesNotMatch(page, /onSnapshot|\.acquire\(|\bdb\.\w+\([^)]*\)\.(update|delete)\(/, "no subscription, update or delete anywhere");
  // The one write: refused unless the path is an answers/<owner>~<repo>~<spec> document and the body a valid answer.
  assert.match(board, /const ANSWER_KEY = new RegExp\(`\^\$\{ANSWERS\}\/\[\^\/~\]\+~\[\^\/~\]\+~\\\\d\+\$`\);\nexport const isAnswerKey = \(key\) => typeof key === "string" && ANSWER_KEY\.test\(key\);/);
  assert.doesNotMatch(page, /\b(const|let|function) (isAnswerKey|ANSWER_KEY)\b/, "the page doesn't define its own");
  assert.match(write, /^async function writeAnswer\(key, doc\) \{\n\s*if \(!isAnswerKey\(key\) \|\| !validAnswer\(doc\)\) throw [^\n]*\n\s*const db = await use\("db"\);/,
    "the path and the shape are checked before the database is reached");
  assert.equal([...page.matchAll(/(?<!function )writeAnswer\(/g)].length, 1, "one writeAnswer call");
  const answer = page.match(/function answerAction\(row\) \{[^]*?\n  \}\n/)?.[0];
  assert.ok(answer, "answerAction is found");
  assert.match(answer, /await writeAnswer\(key, made\.doc\);/, "from answerAction, with answerDoc's document");
  assert.match(answer, /answerDoc\(choice, Date\.now\(\), user \? await user\.id\(\) : null\)/, "by is the viewer's user id");
  assert.match(answer, /\{ refetch: false \}/, "an answer reads nothing again from GitHub");
  assert.doesNotMatch(answer, /callTool|callWrite|readOnce|startSession/, "an answer never reaches GitHub");
  // Who calls what: readAnswers from loadAnswers, which loadShift and a failed write call.
  assert.equal([...page.matchAll(/(?<!function )readAnswers\(\)/g)].length, 1);
  assert.equal([...page.matchAll(/(?<!function )loadAnswers\(\)/g)].length, 2, "loadShift, and a write that may have saved");
  assert.equal([...page.matchAll(/(?<!function )loadShift\(\)/g)].length, 4, "boot, refresh, the REFETCH timer, a change in the Ship shift issues");
  assert.equal(board.match(/export const ANSWERS = "([^"]+)";/)?.[1], "answers");
  assert.match(board, /export const answerKey = \(project, spec\) => `\$\{ANSWERS\}\/\$\{project\.split\("\/"\)\.join\("~"\)\}~\$\{spec\}`;/);
});

test("the snapshot is read from GitHub in readSnapshot: get_me, then issue_read's get and get_comments through board.mjs's readShift, never the database", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const read = page.match(/async function readSnapshot\([^)]*\) \{[^]*?\n  \}\n/)?.[0];
  assert.ok(read, "readSnapshot is found");
  assert.doesNotMatch(read, /use\(|\bdb\b/, "no database");
  assert.match(read, /return readShift\(\{/);
  assert.deepEqual([...read.matchAll(/readOnce\("(\w+)", \{ method: "(\w+)"/g)].map((m) => m.slice(1).join(" ")), ["issue_read get", "issue_read get_comments"]);
  const login = page.match(/async function viewerLogin\(\) \{[^]*?\n  \}\n/)?.[0];
  assert.ok(login, "viewerLogin is found");
  assert.match(login, /loginOf\(\(await readOnce\("get_me", \{\}\)\)\.payload\)/);
  assert.equal([...page.matchAll(/(?<!function )readSnapshot\(/g)].length, 1, "from loadShift only");
  assert.doesNotMatch(page + board, /SHIFT_DOC|shift\/snapshot/);
});

test("the pipeline panels make no connector call of their own: Un-approve is the PR's renderLabelAction, under a stage- data-key", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const section = page.match(/\/\/ ---- Pipeline panels:[^]*?\/\/ Renders are coalesced/)?.[0];
  assert.ok(section, "the pipeline section is found");
  assert.doesNotMatch(section, /callTool|callWrite|startSession|readOnce|skillAction|labelAction\(/);
  assert.match(section, /item\.action === "unapprove" \? renderLabelAction\(item, "stage-act"\)/);
  // Its stage lists are board.mjs's, read from what the projects already loaded.
  assert.match(page, /return pipeline\(full, \[\.\.\.issuesOpen, \.\.\.issuesClosed\], \[\.\.\.prsOpen, \.\.\.prsClosed\], load\.checks, Date\.now\(\), snapshot\);/);
  assert.match(page, /const pipe = joinPipelines\(/);
  // The bucket list is gone.
  assert.doesNotMatch(page, /\b(BUCKETS|sortBucket|renderBoard|renderTabs|renderChips|countPills)\b|id="board"|id="tabs"|id="chips"/);
});

test("the repo filter makes no connector call: the pills only store the choice, and paint builds everything shown from filterRepo's projects", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const section = page.match(/\/\/ ---- Repo filter:[^]*?\/\/ Renders are coalesced/)?.[0];
  assert.ok(section, "the repo filter section is found");
  assert.doesNotMatch(section, /callTool|callWrite|startSession|readOnce|skillAction|labelAction\(|use\(/);
  assert.match(section, /store\.set\(REPO_CHOICE, full\)/);
  const paint = page.match(/function paint\(\) \{[^]*?\n  \}\n/)?.[0];
  assert.ok(paint, "paint is found");
  assert.match(paint, /const inView = filterRepo\(stored, list\);/);
  for (const use of ["inView.map((full) => projectRow(full, pipes.get(full)))", "inView.flatMap((full) => movesOf(", "inView.reduce(", "joinPipelines(inView.map("]) assert.ok(paint.includes(use), use);
  // Each project's pipeline is built once per paint.
  assert.equal([...paint.matchAll(/pipelineOf\(/g)].length, 1, "one pipelineOf per project per paint");
  // Review links stay trusted: board.mjs's parsing, through outLink (Full report on claude.ai only).
  const facts = page.match(/function reviewFacts\(item, prefix, \{ links = true \} = \{\}\) \{[^]*?\n  \}\n/)?.[0];
  assert.match(facts, /factLink\(item, prefix, r\?\.reportUrl, "Full report", "report", CLAUDE_ONLY\)/);
  assert.match(page, /const factLink = \(item, prefix, url, text, kind, hosts\) => \{\n\s*const a = outLink\(url, text,/);
});

test("a Review row's evidence line links only through factLink, to GitHub or the claude.ai report, and sets the try command as text", () => {
  const page = readFileSync(join(here, "..", "page", "dashboard.html"), "utf8");
  const details = page.match(/const MOVE_DETAILS = \{[^]*?\n  \};\n/)?.[0];
  assert.ok(details, "MOVE_DETAILS is found");
  assert.doesNotMatch(details, /innerHTML|href:/);
  const links = [...details.matchAll(/factLink\(row, "move", ([^,]+), "([^"]+)", "\w+"(?:, (\[[^\]]*\]))?\)/g)].map((m) => [m[1], m[2], m[3] ?? null]);
  assert.deepEqual(links, [
    ["ev?.links.decisions", "Read decisions", '["github.com"]'],
    ["ev?.links.tryIt", "Try it", '["github.com"]'],
    ["ev?.links.review", "Full review", '["claude.ai", "github.com"]'],
    ["row.review?.previewUrl", "Preview", null],
  ]);
  assert.match(details, /el\("code", \{ [^\n]*text: ev\.tryCommand \}\)/);
});
