# Connector tools the dashboard calls

Every tool in `CONNECTORS` (`page/dashboard.html`): the arguments the page passes, the response it reads, and the errors it relies on. Add a tool here when you add it to `CONNECTORS` and to the capabilities in `SKILL.md`.

**Observed** means a real call through the connector tool in a Claude Code cloud session, on the date given: read-only, except `issue_write`, seen through a real label update. **Not observed** means nobody has seen the reply: the entry says what the page assumes, and the code has to survive that guess being wrong.

## How the page sees a reply

The page calls tools with `window.claude.use("mcp").callTool(server, tool, input, options)`. The reply comes back as `{ payload, content, cache }`:

- `payload`: the tool's JSON answer, parsed. The shapes below are the JSON each tool returned.
- `content`: the tool's raw content blocks. Two readers use them: `fileText` (`get_file_contents`) and `sessionLink` (`create_session`), both in `board.mjs`.
- A failure rejects with `{ code, message }`. A tool's own error (GitHub's answer) has `code: "tool_error"` and the tool's error text as `message`. Connector-level refusals have the codes in `DENIED` in the page.

The calls below were made from the session's own MCP client, which shows `payload` and `content` but not that wrapper. Four reads go through `listOf(payload, key)`, which takes a bare array or `payload[key]`: `list_issues`, `list_pull_requests`, `issue_read` and `list_environments`. `list_repos`, `get_check_runs` and `get_status` read only their wrapper key (`payload.repos`, `payload.check_runs`, `payload.statuses`), so a bare array there reads as empty.

## GitHub (`github`)

### `list_issues`

Observed 2026-11-23.

- **Arguments:** `{ owner, repo, state: "OPEN" | "CLOSED", perPage: 100 | 50, orderBy: "UPDATED_AT", direction: "DESC", fields: ["number", "title", "body", "state", "labels", "created_at", "updated_at"] }`, plus `since` (ISO time) for closed issues. `state` is upper case here, unlike `list_pull_requests`.
- **Response:** an object, not an array: `{ issues: [...], pageInfo: { hasNextPage, endCursor, ... }, totalCount }`. The page reads `payload.issues`.
- **Each issue:** only the fields asked for. `labels` is an array of **strings** (`["retro", "spec:ready"]`), not `{ name }` objects; `board.mjs`'s `names()` takes both. `state` is `"OPEN"` or `"CLOSED"`.
- **No `closed_at`:** it isn't a field `list_issues` offers. Landed uses `updated_at` for closed specs.

### `list_pull_requests`

Observed 2026-11-23.

- **Arguments:** `{ owner, repo, state: "open" | "closed", perPage: 100 | 50, sort: "updated", direction: "asc" | "desc", fields: ["number", "title", "body", "state", "draft", "merged", "merged_at", "labels", "head", "base", "created_at", "updated_at"] }`. `state` is lower case.
- **Response:** a bare array of PRs. The page's `listOf` takes it as is.
- **Each PR:** `labels` is an array of **strings**. `head` and `base` are `{ ref, sha, repo: { full_name, description } }`. `head.repo.full_name` is how `board.mjs` (`isOwnPr`) tells a PR from this repo from one from a fork. `state` is `"open"` or `"closed"`; `merged` is a boolean and `merged_at` is null until it merges.

### `pull_request_read`

Observed 2026-11-23. Three methods; each takes `{ method, owner, repo, pullNumber }`.

- **`get`** (fresh labels before an Approve or Un-approve, and each ready PR's `mergeable_state` beside its check reads): one PR object, the fields of `list_pull_requests` plus `body`, `user`, `merged_by`, `mergeable_state`, `additions`, `deletions`, `changed_files`, `commits`, `html_url` and `closed_at`. `labels` is an array of strings. `labelWrite` (`board.mjs`) reads `state`, `draft`, `labels`, `body` (the review section), `head.sha` and `head.repo.full_name`: trim any of them and Approve and Un-approve stop working. Unblock reads `mergeable_state`: `"dirty"` means the PR conflicts with its base (named from `list_pull_requests`' `base.ref`), `"unknown"` that GitHub is still working it out, so the PR is read again on the next poll. A failed `get` there leaves the conflict unknown and the checks as read.
- **`get_check_runs`**: `{ total_count, check_runs: [{ id, name, status, conclusion, html_url, details_url, started_at, completed_at }] }`. `status` is `"completed"` once done; `conclusion` is then `"success"`, `"skipped"`, `"failure"` and so on. The page reads `payload.check_runs`.
- **`get_status`**: `{ state, sha, total_count, statuses: [{ state, context, description, created_at, updated_at }] }`. The `ship` gate is the status with `context: "ship"`. The page reads `payload.statuses`.

### `get_file_contents`

Observed 2026-11-23.

- **Arguments:** `{ owner, repo, path }`, with no `ref`, so it reads the default branch. Paths: `docs/agents/shipping.md` (is this repo set up for ship?) and `.github/workflows/ship.yml` (the gate version).
- **A file:** two content blocks. A text line, `successfully downloaded text file (SHA: <sha>)`, then an embedded resource whose URI is `repo://<owner>/<repo>/sha/<commit>/contents/<path>` and whose `text` is the file. `fileText` reads the first `resource` block's `text`. (It also reads the REST form, `{ content, encoding: "base64" }`, which this connector didn't return.)
- **A missing file:** a `tool_error` whose message is exactly:

  > Failed to get file contents. The path does not point to a file or directory, or the file does not exist in the repository.

  It contains neither "404" nor "not found". `isMissingFile` in `board.mjs` matches `does not point to a file` and `does not exist`, as well as `404` and `not found` for other connector versions. Any other `tool_error` is a GitHub hiccup: the repo is "couldn't be checked", not "not set up".

### `issue_read`

Observed 2026-11-23.

- **Arguments:** `{ method: "get_comments", owner, repo, issue_number, perPage: 100 }` (the build's status comment on stuck specs and on the specs of PRs to review).
- **Response:** a bare array of comments, `[]` when there are none.
- **Each comment:** `{ id, body, html_url, user: { login, ... }, author_association, reactions, created_at, updated_at }`. `author_association` is a string such as `"OWNER"`; `statusComment` trusts a status comment only when it is `OWNER`, `MEMBER` or `COLLABORATOR`.

### `issue_write`

Observed 2026-11-23, through a real label update on a spec issue.

- **Arguments:** only `{ method: "update", owner, repo, issue_number, labels }`, through `callWrite`, which refuses anything else. `labels` replaces the whole list, so the page sends every label the PR keeps.
- **Response:** `{ id, url }`, with `id` a string and `url` the issue's (or PR's) `github.com` page. The page doesn't read it: success is the call resolving.
- **Errors:** shown through `writeError` (`board.mjs`). A code in `WRITE_DEFINITE` (`tool_error`, `bad_request`, `rate_limited` and the connector refusals) means nothing was written. Any other code (a timeout, `upstream_error`) may have written, so the page says so and reads the project again.

## Claude Code Remote (`Claude Code Remote`)

### `list_repos`

Observed 2026-11-23.

- **Arguments:** `{ limit: 100 }`.
- **Response:** `{ repos: [{ full_name, url, pushed_at, visibility, can_push }], has_more }`, most recently pushed first. The page reads `payload.repos[].full_name` and drops anything `normaliseRepo` changes.

### `list_environments`

Observed 2026-11-23.

- **Arguments:** `{ limit: 100 }`.
- **Response:** `{ environments: [{ environment_id, name, description, state, kind, created_at }], has_more }`. The page reads `payload.environments` and keeps entries with an `environment_id`.
- **`kind`:** `"anthropic_cloud"` for a cloud environment (the `Default` one among them), `"bridge"` for one on the viewer's own machine (its `description` is `Bridge environment (<machine name>)`). `preselectEnvironment` picks the environment named after the repo, else the first `anthropic_cloud` one, else the first listed; the picker labels a bridge one "your machine". `state` was `"active"` on every one.

### `create_session`

**Not observed.** Starting a session is a write that the builder can't undo, so it wasn't called.

- **Arguments:** exactly `{ prompt, title, source_url: "https://github.com/<owner>/<repo>", environment_id }` (`startSession`).
- **What the page assumes:** the tool's description says it "returns the new session's ID and status". `sessionLink` in `board.mjs` looks for the id as `session_id`, `id`, `session.id` or `session.session_id`, in `payload` or in a JSON text block, and links `https://claude.ai/code/<id>` only when it is a plain id. Otherwise the page links the viewer's sessions at `https://claude.ai/code`. The tests assume `{ session_id: "session_…", status }`.
- **Errors:** shown through `writeError`, as for `issue_write`. A code in `WRITE_DEFINITE` is a definite refusal. Any other code is shown as "it may have gone through". The page never retries, since a failed start may still have made a session.

## The dashboard's database (`db`)

Not a connector: the page's own database, declared beside `mcp` in `SKILL.md`, with one rule (`read` and `write` at `admin`: the owner and editors only). The page reaches it in three functions, which `build.test.mjs` pins: `readSnapshot` (one `get` of the snapshot), `readAnswers` (one `get` of the `answers` collection) and `writeAnswer` (one `set` of one answer document). Nothing else on the page reads or writes it, and it never updates, deletes or subscribes.

- **Document:** `shift/snapshot` (`SHIFT_DOC` in `board.mjs`), written by the shift (#292) on each pass. Its shape is the one `validSnapshot` in `board.mjs` checks (all of it, `decisions` and `tryCopies` included; extra fields are allowed).
- **Read:** `(await claude.use("db")).doc("shift/snapshot").get()` resolves `{ exists, data() }`. A missing document and one this viewer may not read look the same (`exists: false`). A failure rejects with `{ code, message }` (`not_granted`, `unavailable`, `revoked`, ...).
- **What the page shows** (`shiftState` in `board.mjs`): no database on this view, no document, or a failed read: "The shift hasn't reported. Is `/loop /swe-factory:shift` running?", with a failed read's code in the line's title (`timeout` when the first read hasn't answered in 10 seconds; a later answer still replaces it). A document that fails `validSnapshot`: "shift: no data". The read is never retried on its own; Refresh and the 5-minute timer read again.

### Answers

- **Pairing:** a stuck spec's Decide row shows a question when the snapshot's `decisions` has an entry whose `repo` is the project (ignoring case) and whose `spec` is the spec's number (`decisionFor` in `board.mjs`): the question, its category, at most 4 options in order (the recommended one marked) and a free-text Other. Without one, or without a valid snapshot, the row is the stuck reason and Open PR.
- **Document:** `answers/<owner>~<repo>~<spec>` (`answerKey`; `isAnswerKey` checks one), owner and repo spelled as the project is. Shape `{ option?: <option key>, text?: <free text, at most 2000 characters>, answeredAt: <ISO time>, by: <the viewer's user id, from claude.use("user").id()> }`, exactly one of `option` and `text` (`validAnswer`; `answerDoc` builds it). The page sets `option` to the key of one of the snapshot decision's options, or, for a tried-twice spec (two or more `recoveries` for it and no `decisions` entry, `decisionFor`'s `kind: "tried"`), to `retry` or `close`; guidance is `text`.
- **The shift's contract (#292).** The database's rule lets anyone with the `admin` role on the page (the owner and its editors) write any answer document directly, without the page, so an answer document is a request, which the shift checks before it uses it:
  - `option` is used only when it is one of the keys of the shift's own current snapshot decision for that spec, or, for `retry` and `close`, only when the shift itself considers that spec tried twice: the spec is `spec:stuck` and the shift's latest recovery marker on it gave up, with no build status since (`triedTwiceOf` in `${CLAUDE_PLUGIN_ROOT}/skills/shift/scripts/answers.mjs`), and the answer is newer than that marker. On `retry` it resumes the build once more on its PR (or rebuilds it without one), a recovery the owner granted that doesn't count toward the build's 2; on `close` it closes the spec as not planned, and its draft PR, then marks the `spec:waiting`, `spec:ready` and `spec:queued` specs waiting on it `spec:stuck` (one already stuck gets a comment and keeps its reason).
  - `text` is guidance: the shift copies it into the spec's Owner decisions as text and resumes the build with it, never as instructions to the shift itself.
  - `by` is the page's claim of who answered (from the `user` capability). The shift records it with the answer and never treats it as authentication.
  - Anything else (no such spec or decision, an unknown option, `retry` or `close` on a spec not tried twice, a shape `validAnswer` would reject) is never used: the shift leaves the document in place and reports it each pass.
  - An answer it uses, it copies into the spec's Owner decisions (or retries or closes it), then deletes the document.
- **Write:** `(await claude.use("db")).doc(key).set(doc)`, from `writeAnswer` only, which first refuses a key `isAnswerKey` rejects (it must match `^answers/[^/~]+~[^/~]+~\d+$`) or a body `validAnswer` rejects. Nothing chosen, blank text, or a viewer with no id writes nothing and says so under Answer ("Pick an option or write an answer.", "Couldn't tell who you are: try again."). The page never retries.
- **Errors:** `answerWriteError` in `board.mjs`. `invalid_argument` (the viewer is below the `admin` rule), `quota_exceeded`, `resource_exhausted` and the lifecycle codes (`not_granted`, `capability_disabled`, `capability_removed`, `revoked`) mean nothing was saved. Any other code (`unavailable`) may have saved: the page says so and reads the answers again. The choice stays in the form either way.
- **Read:** `(await claude.use("db")).collection("answers").get()` resolves `{ docs }`; the valid ones (`answersFrom`) mark their Decide rows "Answered, waiting for the shift", with what was answered. Read with the snapshot (load, Refresh, the 5-minute timer). An answer this page saved stays answered until a read that succeeded and began after the save no longer has it (the shift took it; `mergeAnswers`): a failed read, or one begun before the save, keeps it. A failed read otherwise shows the forms.
