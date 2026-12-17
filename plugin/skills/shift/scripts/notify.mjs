#!/usr/bin/env node
// Telling the owner (spec #316, ticket #330): a desktop notification on the Mac when a crucial
// decision waits for them or the shift's GitHub login fails, each once; a failing login also holds
// every start of a pass (dispatch, copies, recoveries) until it works again. The shift
// runs in the owner's own `/loop /swe-factory:shift` session, so its GitHub access is the owner's `gh` login.
// Each notification also comes with a phone message in `push`, which the pass sends with Claude
// Code's PushNotification tool (it reaches the phone when the session has Remote Control): one
// line under 200 characters, leading with what to do, built from the repo, the number and the
// kind of wait and its parsed category only, never from issue or PR text (pushMessage).
// shift.mjs hands these command lines here.
//
//   token
//     Checks the owner's `gh` login with `gh api user`, records the result in notified.json and notifies
//     on the first failure of an episode. Prints {ok, state: ok|missing|expired|unknown, why,
//     since?, notified, push: [message]}. `unknown` (the network, GitHub down) isn't a token failure: it keeps
//     the last state. Never prints the token.
//
//   notify < pass.json
//     Notifies each crucial decision a spec:stuck spec waits on (each repo's `stuck`, as Supervise
//     gathers it) that it hasn't notified yet. Prints {sent: [{title, message}], waiting, push: [message]}.
//
// notified.json, in the shift's directory: {token: {state, since, why}, decisions: {"<owner/repo>#<n>":
// "<the stuck comment's time>"}}. A notification is raised with osascript, its text passed as
// arguments (never inside the AppleScript), and only on a Mac; SHIP_NO_NOTIFY=1 raises none.
//
// Errors print `shift: <message>` on stderr and exit 1.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { latestStuck } from "./statuses.mjs";
import { scrub } from "../../build-spec/scripts/environment-check.mjs";
import { PRIVATE_FILE, isObject, isRepo, privateDirs, shiftDirs } from "./config.mjs";
import { join } from "node:path";

export const FAILING = Object.freeze(["missing", "expired"]);
const MISSING_WHY = "gh isn't logged in";
// Text for a notification: one line, tokens redacted, no markup.
const plain = (text, max) => scrub(String(text ?? "")).replace(/[<>]/g, "").slice(0, max);

// --- the token's health

// The check's outcome → {state, why}. hasToken: false when gh has no login at all; status and
// stderr: `gh api user`'s. A 401 is a token GitHub refuses (expired or revoked); any other failure
// (no network, GitHub down) says nothing about the token: `unknown`.
export function tokenState({ hasToken, status, stderr = "" }) {
  if (!hasToken) return { state: "missing", why: MISSING_WHY };
  if (status === 0) return { state: "ok", why: "" };
  const why = plain(String(stderr).trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "", 160);
  if (/HTTP 401|Bad credentials|401 Unauthorized/i.test(stderr)) return { state: "expired", why };
  return { state: "unknown", why };
}

export const tokenFailing = (notified) => FAILING.includes(notified?.token?.state);

const TOKEN_TITLE = "Ship: the shift's GitHub login failed";
const tokenMessage = ({ state, why }) => plain(state === "missing" ? "gh isn't logged in: nothing is dispatched. Run gh auth login." : `Your gh login is ${state}${why ? ` (${why})` : ""}: nothing is dispatched until you run gh auth login.`, 200);

// What to record and raise after a check. One notification per failure episode: from the first
// failing check until one succeeds. `unknown` changes nothing. → {send, next}.
export function tokenPlan(notified, check, now = new Date()) {
  const prev = isObject(notified) ? notified : {};
  if (check.state === "unknown") return { send: [], next: prev };
  const was = prev.token;
  if (check.state === "ok") return { send: [], next: { ...prev, token: { state: "ok", since: was?.state === "ok" ? was.since : now.toISOString(), why: "" } } };
  if (FAILING.includes(was?.state)) return { send: [], next: { ...prev, token: { state: check.state, since: was.since, why: check.why } } };
  return { send: [{ title: TOKEN_TITLE, message: tokenMessage(check), push: pushMessage({ kind: "token", state: check.state }) }], next: { ...prev, token: { state: check.state, since: now.toISOString(), why: check.why } } };
}

// A plan with nothing started while the owner's gh login fails: queue's dispatch,
// copies' prepare and refresh, recover's recoveries emptied, and `token` naming
// the failure.
export function holdForToken(plan, notified) {
  if (!tokenFailing(notified)) return plan;
  const held = { ...plan };
  for (const k of ["dispatch", "prepare", "refresh", "recover"]) if (Array.isArray(held[k])) held[k] = [];
  return { ...held, token: notified.token.state };
}

// The commands that start something on their own (a copy's preparer): shift.mjs refuses them while
// the login fails, whatever the plan said.
export const STARTS = Object.freeze(["prepare-copy"]);
export function refuseWhileFailing(cmd, notified) {
  if (STARTS.includes(cmd) && tokenFailing(notified)) throw new Error(`your gh login is ${notified.token.state}: ${cmd} starts nothing until it works`);
}

// --- crucial decisions waiting

// A stuck status's reason (build-spec's text) → {cause: decision} | {cause: dependency, on} |
// {cause: red-check | head-mismatch | ticket} | {cause: owner}. The one classifier: notify tells
// the owner about each `decision`, and recover.mjs recovers only a dependency and the three
// mechanical causes, never a decision or anything `owner`. A decision wins over every mechanical
// pattern: build-spec names a crucial question by its category ("crucial (<category>)"), and
// pr-review's needs-person findings say "crucial", the spec line they contradict, or a sign-off.
// Then a dependency, the owner's own (empty, the environment, which #308 routes, a session check,
// a refused resume), the mechanical causes, and anything else is the owner's. The reason only
// selects a cause: its text is never passed on as guidance.
const DECISION = /\bcrucial\b|\bdecisions?\b|\bdecide\b|needs-person|needs a person|contradicts the spec|sign-off|\bquestion\b|\bchoose\b/i;
export function stuckCause(reason) {
  const r = String(reason ?? "");
  if (DECISION.test(r)) return { cause: "decision" };
  const dep = r.match(/^depends on #(\d+), which (?:isn't built|is stuck)/);
  if (dep) return { cause: "dependency", on: Number(dep[1]) };
  // A build from before builders sliced unattended stopped here: a builder now slices it itself.
  if (/\bno "?Slicing"? section\b|\bnot sliced\b/i.test(r)) return { cause: "unsliced" };
  if (!r.trim() || /^(?:environment|session check|resume refused)\b/i.test(r) || /\bowner\b/i.test(r)) return { cause: "owner" };
  if (/head (?:mismatch|check)|unreviewed commit|review(?:ed)? head/i.test(r)) return { cause: "head-mismatch" };
  if (/red check|checks? (?:still )?(?:red|fail)|CI (?:is |still )?(?:red|fail)/i.test(r)) return { cause: "red-check" };
  if (/ticket.*(?:couldn't|could not|can't|cannot) be built|couldn't build (?:the )?ticket/i.test(r)) return { cause: "ticket" };
  return { cause: "owner" };
}

// Whether a stuck status's reason is a decision a person makes (stuckCause's `decision`).
export const isDecision = (reason) => typeof reason === "string" && stuckCause(reason).cause === "decision";

// The decisions waiting, from each repo's spec:stuck issues: the latest trusted stuck status of
// each, when its reason is a decision. A later environment status replaces it: that spec waits on
// its environment, which /swe-factory:shift status names, not on the decision. → [{key, repo, number, at, why}].
export function decisionWaits(repos) {
  const out = [];
  for (const r of repos ?? []) {
    if (!isRepo(r?.repo)) continue;
    for (const issue of r.stuck ?? []) {
      if (!Number.isInteger(issue?.number)) continue;
      const last = latestStuck(issue);
      if (last?.status !== "stuck" || !isDecision(last.reason)) continue;
      out.push({ key: `${r.repo.toLowerCase()}#${issue.number}`, repo: r.repo, number: issue.number, at: last.created_at, why: last.reason });
    }
  }
  return out;
}

const DECISION_TITLE = "Ship: a decision waits for you";

// --- the phone message

// The category build-spec or pr-review names a decision by ("crucial (<category>)"), when it is a
// few plain words; else none. With the wait's kind, it is the only part of a stuck reason a phone
// message carries.
export function decisionCategory(reason) {
  const c = String(reason ?? "").match(/\bcrucial \(([^)]{1,40})\)/i)?.[1]?.trim() ?? "";
  return /^[A-Za-z][A-Za-z0-9 -]*$/.test(c) ? c.toLowerCase() : null;
}

// What kind of decision a stuck reason (isDecision's) waits on, in a few fixed words: a sign-off
// (pr-review's "needs sign-off"), a review finding that needs a person (pr-review's needs-person),
// a crucial question (build-spec's "crucial (<category>)"), else a decision. → {kind, category}.
export function decisionKind(reason) {
  const r = String(reason ?? "");
  const category = decisionCategory(r);
  if (/sign-off/i.test(r)) return { kind: "sign-off", category };
  if (/needs-person|needs a person/i.test(r)) return { kind: "finding", category };
  if (/\bcrucial\b/i.test(r)) return { kind: "question", category };
  return { kind: "decision", category: null };
}
const WAIT_WORDS = { "sign-off": "a sign-off", finding: "a review finding that needs a person", question: "a crucial question", decision: "a decision" };

// One phone message, for PushNotification: one line under 200 characters, what to do first, from
// fixed words, the repo, the number, the token state and the wait's kind and category alone.
// n: {kind: decision, repo, number, wait: decisionKind's} or {kind: token, state}. → the message,
// or null for anything else.
export const PUSH_MAX = 199;
export function pushMessage(n) {
  if (n?.kind === "token" && FAILING.includes(n.state)) {
    return n.state === "missing" ? "Run gh auth login: the shift's gh isn't logged in, so it starts nothing." : "Run gh auth login: the shift's gh login expired, so it starts nothing.";
  }
  if (n?.kind !== "decision" || !isRepo(n.repo) || !Number.isInteger(n.number) || n.number <= 0) return null;
  const words = WAIT_WORDS[n.wait?.kind] ?? WAIT_WORDS.decision;
  const what = n.wait?.category && n.wait.kind !== "decision" ? `${words} (${n.wait.category})` : words;
  return `Decide ${n.repo}#${n.number}: ${what} waits on the Ship dashboard.`.slice(0, PUSH_MAX);
}

// What to raise for the decisions waiting: each one not notified at that stuck comment's time.
// The record keeps what still waits in the repos gathered, and every other repo's as it was.
// → {send, next}.
export function notifyPlan(notified, repos) {
  const prev = isObject(notified) ? notified : {};
  const seen = isObject(prev.decisions) ? prev.decisions : {};
  const gathered = new Set((repos ?? []).filter((r) => isRepo(r?.repo)).map((r) => r.repo.toLowerCase()));
  const decisions = Object.fromEntries(Object.entries(seen).filter(([k]) => !gathered.has(k.split("#")[0])));
  const send = [];
  for (const w of decisionWaits(repos)) {
    if (seen[w.key] !== w.at) {
      const push = pushMessage({ kind: "decision", repo: w.repo, number: w.number, wait: decisionKind(w.why) });
      send.push({ title: DECISION_TITLE, message: plain(`${w.repo}#${w.number}: ${w.why}`, 160), push });
    }
    decisions[w.key] = w.at;
  }
  return { send, next: { ...prev, decisions } };
}

// --- raising it on the Mac

// The AppleScript osascript runs: the title and message arrive as its arguments, so no text is
// ever part of the script.
export const NOTIFY_SCRIPT = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
export const notificationArgv = ({ title, message }) => ["/usr/bin/osascript", "-e", NOTIFY_SCRIPT, String(title), String(message)];

// Raises one notification. → whether osascript showed it (never off a Mac, or with SHIP_NO_NOTIFY).
export function raise(n, env = process.env) {
  if (process.platform !== "darwin" || env.SHIP_NO_NOTIFY) return false;
  const [cmd, ...args] = notificationArgv(n);
  return spawnSync(cmd, args, { stdio: "ignore", timeout: 15_000 }).status === 0;
}

// --- notified.json

const notifiedFile = (env) => join(shiftDirs(env).dir, "notified.json");

export function readNotified(env = process.env) {
  try {
    const v = JSON.parse(readFileSync(notifiedFile(env), "utf8"));
    return isObject(v) ? v : {};
  } catch { return {}; }
}

export function writeNotified(notified, env = process.env) {
  privateDirs(shiftDirs(env));
  const file = notifiedFile(env);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(notified, null, 2) + "\n", { mode: PRIVATE_FILE });
  renameSync(tmp, file);
}

// Runs `gh api user` with the owner's gh login. Its output goes nowhere but tokenState.
export function checkToken(env = process.env) {
  const r = spawnSync(env.SHIP_GH || "gh", ["api", "user", "--jq", ".login"], { env, encoding: "utf8", timeout: 30_000 });
  const stderr = r.error ? r.error.message : r.stderr;
  const loggedOut = /gh auth login|not logged in/i.test(String(stderr ?? ""));
  return tokenState({ hasToken: !loggedOut, status: r.error ? 1 : r.status, stderr });
}

// --- the command line

const print = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

export function main(argv, env = process.env) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "token": {
      const check = checkToken(env);
      const { send, next } = tokenPlan(readNotified(env), check);
      writeNotified(next, env);
      for (const n of send) raise(n, env);
      const token = next.token ?? null;
      return print({ ok: !tokenFailing(next), state: check.state, why: check.why, ...(token?.since ? { since: token.since } : {}), notified: send.length > 0, push: send.map((n) => n.push).filter(Boolean) });
    }
    case "notify": {
      const input = JSON.parse(readFileSync(0, "utf8") || "{}");
      const repos = Array.isArray(input?.repos) ? input.repos : [];
      const { send, next } = notifyPlan(readNotified(env), repos);
      writeNotified(next, env);
      for (const n of send) raise(n, env);
      return print({ sent: send.map(({ title, message }) => ({ title, message })), waiting: decisionWaits(repos).length, push: send.map((n) => n.push).filter(Boolean) });
    }
    default:
      throw new Error("usage: notify.mjs token|notify < pass.json");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`shift: ${e.message}\n`);
    process.exit(1);
  }
}
