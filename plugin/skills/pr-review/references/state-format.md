# Review state and how to write findings for people

The orchestrator keeps one state file per review at `.scratch/pr-review/<id>.json`. It is the single source of truth: re-runs read it, decisions are written to it, and `scripts/render-report.py` turns it into the human report (`<id>.md`) and the shareable page (`<id>.html`). Never hand-edit the `.md` or `.html`; change the JSON and re-render.

## Writing findings for people

Reviewers return findings in agent terms. Before saving a finding to state, rewrite its human fields:

- **`title`**: what goes wrong, for a user or maintainer, in plain words. Under 12 words. No code identifiers.
  - Agent: "`promptText` re-derives each face's question/answer; already differs from WordFace for listen"
  - Person: "The practice report and the practice screen can show different questions"
- **`why`**: one or two sentences: when it happens and what it costs. Code identifiers only where the reader needs them to find the spot.
- **`fix`**: one sentence naming the move, plus the test or check that proves it. For a `fix_kind: "property"` finding, name the property that must hold over all inputs, and say to add a seeded property test that fails on it first.
- **`theme`**: a short area name readers recognise, shared across findings so minors group well: `Accessibility`, `Security`, `Data and privacy`, `Performance`, `Duplication and type casts`, `Error handling`, `Tests`, `Docs and decisions`, `Layout on phones`, or another plain name. Nits always use `Polish`.
- One finding, one issue. Split a reviewer finding that packs several issues into several findings.

The agent-facing detail (`evidence`, `verification`, `sources`, `confidence`) is kept verbatim; the report shows it collapsed.

## The brief

`brief` is what the PR description's review section opens with: what changes, by area, and what is risky. It is written for the person deciding whether to ship, who will not read the diff. Same writing rules as findings: plain words, one item each. A run rewrites it whole.

Each `screens` entry has an optional `kind`: `image` (the default, also for a missing or unknown value) and `gif` show inline with their caption; `video` shows as a "Full video (MP4)" link after them.

`decisions` is the number of numbered `D<n>` entries in the PR body's `build:decisions` section (0 or absent when there is none), and the PR section opens with it.

## Schema

```json
{
  "schema": 1,
  "id": "pr-435",
  "title": "Knowledge: agent drafts, practice report, typed attempts",
  "url": "https://github.com/owner/repo/pull/435",
  "base": "9d6fe081",
  "artifact_url": null,
  "brief": {
    "changes": [
      { "area": "Calendar", "what": "An Event is added and edited through one Form." }
    ],
    "risks": ["Migration pocketbase/pb_migrations/1763_places.js adds the places collection."],
    "preview_url": null,
    "screens": [
      { "url": "https://…/hours.png", "caption": "The hours view on a phone" },
      { "url": "https://…/demo.gif", "caption": "Adding an hour", "kind": "gif" },
      { "url": "https://…/demo.mp4", "kind": "video" }
    ],
    "decisions": 3
  },
  "runs": [
    {
      "date": "2026-11-09 15:34",
      "head": "e9828ed0",
      "mode": "full",
      "ci": { "status": "passing", "failing": [], "note": "check, e2e ×4, CodeQL" },
      "spec": "issues #423, #424–#434",
      "lenses": [
        { "lens": "web-quality", "status": "ran", "note": "source-only: no preview found" },
        { "lens": "performance", "status": "skipped", "note": "no server code changed" }
      ],
      "dropped": [
        { "title": "…", "where": "file:line", "source": "security-and-hardening", "reason": "…" }
      ]
    }
  ],
  "findings": [
    {
      "id": "F1",
      "severity": "major",
      "status": "open",
      "first_seen": "2026-11-09 15:34",
      "fixed_in": null,
      "title": "Two listening prompts in a row: the second one never autoplays",
      "why": "…",
      "fix": "…",
      "theme": "Practice",
      "locations": ["apps/languages/src/components/ClipPlayer.tsx:36"],
      "sources": ["web-quality-audit", "code-review-and-quality"],
      "confidence": "high",
      "lane": "in",
      "verification": "confirmed: …",
      "evidence": "…",
      "fix_kind": null,
      "options": null,
      "spec_line": null,
      "decision": { "state": "pending", "reason": "", "date": "" },
      "ticket": null
    }
  ]
}
```

| Field | Rule |
|---|---|
| `runs` | Newest last. Append one per run; never rewrite earlier runs. |
| `runs[].mode` | `full` or `fix-round` (only the fix diff was re-checked, see SKILL.md "Fix round"). Absent means `full`. |
| `ci.status` | `passing`, `failing`, `pending`, `no-checks` (a PR whose only checks are the `ship` status and the Ship workflow's jobs) or `none` (not a PR). `failing` lists `{name, url}`; with no names it renders "CI failing" and `note`. |
| `lenses[].status` | `ran`, `skipped`, `failed`, `stale` (ran with a lens whose upstream drifted, not synced) or `unverified` (ran as written; the drift check couldn't compare). `stale` and `unverified` lenses show in the reviewer table with their note. |
| `lenses[].note` | Free text. For an `unverified` lens it starts `reason: <r>` (the reason `check-drift.py` printed); a fix-round run that fell back to a full review adds `full review: <reason>`; step 5 adds `agent: <type>`, followed by ` (brief mismatch)` when the lens's own agent was loaded with another brief hash. A skipped lens's note is its skip reason, `by type:`, `by size: <n> code lines` or `by content:`. After the dispatch, step 5's tree check appends `wrote inside the repo: <path> …` (step 7's verifier: `wrote inside the repo (verifier): <path> …`) after `agent:`. Parts are separated by `; `. |
| `findings[].id` | `F<n>`, assigned once and never reused. A finding keeps its id across runs. |
| `severity` | From `references/finding-format.md`. |
| `status` | `open` or `fixed`. Set `fixed` with `fixed_in` = the run date when a re-run no longer finds it. |
| `fix_kind` | Optional. `"property"` when the finding is about an algorithm's output over a space of inputs (set at verify): it is fixed when a seeded property test for it passes, not when the reported example does. The property itself is named in `fix`. Absent or `null` otherwise. |
| `options` | Optional. Set at verify (step 7) only for a finding whose fix is a choice for a person, or would change a line the spec settles: two to four `{ "name", "what" }`, the recommended one first. Absent or `null` otherwise. |
| `spec_line` | Optional. The quoted spec line the suggested fix would change, when that is why `options` is set. |
| `decision.state` | `pending`, `approved`, `rejected`, `deferred` or `needs-person` (unattended only: a blocker or major whose choice is crucial per `${CLAUDE_PLUGIN_ROOT}/references/crucial-decisions.md` (with `options`), or a `needs-approval` sign-off finding, left for a person; a non-crucial one with `options` is `approved` with its first option as `decision.reason`; the report shows "needs a person: <option names>"). `needs-person` is not a decision: the next attended run asks it (step 9) and replaces it with the answer. Rejected findings are never resurfaced: on a re-run, a new finding matching a rejected one (same root cause, same place) is discarded. |
| `origin` | Optional; `pre-existing` carried over from the finding format. The report tags it "already in base". |
| `ticket` | The ticket number once tickets are written. |

The PR section's footer ("reviewers:") names every lens with status `ran`, `stale` or `unverified`, marking the last two ("quality (stale)"), or "none".

## Re-runs

Match each new finding to an existing open finding by root cause and location. Matched: keep the existing id, decision and human fields, refresh `evidence` and `locations`. Unmatched new findings get new ids with `first_seen` set to this run. Existing open findings nothing matched become `fixed`.

**Fix rounds** (`mode: "fix-round"`): only a finding that got an explicit verdict changes. It becomes `fixed` (with `fixed_in`) when a lens asked about it says `fixed` and none says `still open`; any other answer, or none, keeps it open. Every other open finding carries over unchanged, and is never marked fixed for going unreported: the "nothing matched become `fixed`" rule above doesn't apply. New findings are matched for ids as above.

**Legacy reports**: if `<id>.md` exists without `<id>.json`, seed state from it once: each row of its Rejected table becomes a finding with `decision.state: "rejected"` and its reason.
