---
name: dashboard
description: Publish the ship dashboard, one live claude.ai page: a main column "Your move" listing what needs you across every ship project (stuck specs to decide, reviewed PRs to approve, drafts to finish, PRs to unblock, designs to turn into specs), and a rail with the shift's last report and Specs and PRs panels showing where each spec and PR stands (pipeline stages from Draft to Landed, To review to Blocked). Republishes to the same page when it already exists.
disable-model-invocation: true
---

# Dashboard

You publish the ship dashboard: one private Artifact page that reads GitHub live, through the viewer's own connectors, and sorts every project's specs, designs and PRs by what they need from the user. The page does the reading. Your job is to build it and publish it to the same URL every time.

You must never:
- commit the built page (it goes under a scratch directory, never into the repository)
- publish a second dashboard when one already exists: find it and republish to its URL

## 1. Build

Build the page, with the bucketing module inlined:

```
node ${CLAUDE_SKILL_DIR}/scripts/build.mjs <out>
```

`<out>` is `dashboard/dashboard.html` in your scratchpad directory, if the session has one, else `.scratch/dashboard/dashboard.html`. The script prints the path it wrote. If it fails, stop and show the error.

## 2. Find the existing dashboard

List the user's artifacts with the Artifact tool, `action: "list"`, `limit: 200`. The dashboard is the one titled exactly **Ship dashboard**. If several are, take the most recently updated and mention the others.

## 3. Publish

Every publish passes these capabilities. `mcp` lists the connector tools the page calls, and must match `CONNECTORS` in `page/dashboard.html`. `db` is the dashboard's database: the shift (#292) writes its `shift/snapshot` document each pass, and the page's Shift panel reads it. Its rule lets only the owner and editors read or write it. The page writes only `answers/<owner>~<repo>~<spec>` documents to it: the owner's answer to a stuck spec's question from the snapshot (or Retry, guidance or Close when the shift tried twice), which the shift's next pass applies (copies into the spec, retries the build, or closes the spec and its draft PR and marks the specs waiting on it `spec:stuck`) and deletes. The page writes nothing else there, and an answer adds no GitHub write. `user` lets the page know its viewer, and names who gave an answer. Making someone an editor of the dashboard lets them answer, and so retry, close or guide builds: a Close closes the spec and its draft PR through the owner's `gh` login, and takes the specs that wait on it out of the build queue. The page's GitHub write is `issue_write` (Approve on Review rows, and Un-approve on approved PRs in the PRs panel). On Claude Code Remote, `list_repos` finds projects, and `list_environments` and `create_session` start a ship skill session from a Your move row (Continue, Start), and a `/swe-factory:land` session from a project row's Land. A capability can't be narrowed to a tool's methods, so the page holds the whole GitHub write tool: it could close or retitle issues. It only calls `issue_write`'s `update` with `labels`, through one function (`callWrite`) that refuses anything else (its database write is likewise one function, `writeAnswer`, which refuses any other path), and `create_session` from one place. The page likewise holds the whole `create_session` tool, so in principle it could start a session on any repo with any prompt and permission mode, including in an environment on the viewer's own machine; it only ever sends the four pinned fields (`prompt`: the row's ship command, or `/swe-factory:land` for Land, `title`: that command and the repo, `source_url`: the row's or project's repo, `environment_id`: the chosen environment). `build.test.mjs` checks every call site. Each tool's arguments, reply shape and the errors the page relies on are in `${CLAUDE_SKILL_DIR}/references/connectors.md`: add a tool there too.

```json
{
  "mcp": {
    "servers": [
      { "server": "github", "tools": ["list_issues", "list_pull_requests", "pull_request_read", "get_file_contents", "issue_read", "issue_write"] },
      { "server": "Claude Code Remote", "tools": ["list_repos", "list_environments", "create_session"] }
    ]
  },
  "db": { "rules": [{ "path": "", "read": "admin", "write": "admin" }] },
  "user": {}
}
```

- **Found:** read it first (`action: "read"` with its `url`), then publish the built file with `url` set to it and the capabilities above. Omit `icon`, so it keeps its own.
- **Not found:** publish the built file with the capabilities above, `icon: "dashboard"` and `description: "Every ship project's specs and PRs, sorted by what they need from you."`. Then offer, once, to pin it to the sidebar (`action: "pin"` on a yes), since it's a page to keep coming back to.

If a publish is refused because the page changed since you read it, read it again and publish once more. The page holds no content of its own, so the built file always replaces it whole; its database is kept across publishes.

## 4. Report

Print the link. Add one line on what the page needs: the GitHub connector, and Claude Code Remote to find projects on its own and to start skill sessions from Your move rows and `/swe-factory:land` from Land (without it, projects are added by name with **Add repo**, and the skill buttons and Land are hidden). The first open asks the viewer to allow them.
