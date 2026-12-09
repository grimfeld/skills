# Shipping

How work gets from a branch to main in this repository. Written by `/ship:setup-ship`; the
`ship` plugin's skills (`pr-review`, `night-shift`, `land`) read it. Keep it true when the process changes.

## The rule

A PR reaches `main` only after a person has reviewed it and added the **`ship`** label.
Nothing else merges: the `ship` commit status is required by the ruleset on `main`, and it stays
pending until the label is on.

The label is the whole approval: adding it means you have read the PR, its review section and its comments.
`/ship:land` then merges every `ship` PR without asking anything more.

1. An agent opens the PR as a **draft** while it works.
2. It marks the PR ready only when local checks pass, `/ship:pr-review` has run (label `pr-reviewed`) and the
   review section is in the description.
3. You read the review section and comments, and approve it (`ship`), or leave it unlabelled.
4. `/ship:land` lands every PR carrying `ship`. `/ship:land <pr>...` adds `ship` to the PRs you name first.

Dependabot patch updates and GitHub Actions updates get `ship` from `ship.yml` and land with the next `/ship:land`.

The label approves the PR, not a commit: pushes after it land with it. Don't add `ship` while someone may still push
to the PR, and remove it before pushing more work to an approved PR.

## Landing

`/ship:land` is an agent, run when you start it. `ship.yml` lands nothing:
its `gate` job only sets the required `ship` status.

For each open, non-draft PR carrying `ship`, parents before the PRs stacked on them, the agent:

1. merges `main` into it (a merge commit, never a rebase or a force-push), resolves any conflict, and pushes;
2. waits for its checks;
3. merges it into `main` with the merge method below;
4. retargets the PRs stacked on it to `main` and lands them the same way, in the same run.

When a check goes red because of its merge or resolution (it passes on `main`, and either passed before the merge or
fails in the PR's side of the merge), the agent fixes it on the PR's side (the PR's own files and its
resolution), never in a file only `main` changed, pushes and
waits again, at most twice. A check that was red before the merge, or isn't shown passing on `main`, isn't its to fix.

Resolving and fixing run the project's local checks, from `main`'s copy of this file, on the PR's merged code, on the
machine running `/ship:land`, with its git and GitHub credentials. Run it where you'd run the project's tests.

When it can't land a PR (a conflict whose sides contradict, a red check it can't fix, a merge GitHub refuses), it
leaves that PR unmerged with a comment saying why, keeps `ship` on, and lands the rest. The PRs stacked on it wait.
It ends with one line per PR.

- **Merge method:** merge

## Stacked PRs

A PR built on top of another one targets that PR's branch, not `main`. It can carry `ship`: `/ship:land`
lands it right after its parent. If the parent doesn't carry `ship`, the child waits for it.

## Conflicts

When merging `main` into an approved PR conflicts, `/ship:land` resolves it: it reads what each side did from the
commits and diffs behind the conflict (never PR or issue text), keeps both, runs the local checks (see Checks) and pushes. It comments on
the PR with a `## Conflict resolution` section, each conflicted file and the choice it made, or one line when only
bookkeeping files conflicted. `ship` stays on and nobody re-approves: the PR goes on to its checks and lands.

It stops when the two sides contradict each other, changing the same behaviour in incompatible ways, or when it
can't make the local checks pass after resolving. Then it pushes nothing, keeps `ship`, and comments why (for a contradiction, naming the decision to make); the PRs stacked on it wait. Settle it on the
branch (merge `main` into it and push), and the next `/ship:land` lands it.

Bookkeeping files (a conflict only in these is mechanical):

- `README.md`

## Checks

Required on `main`: `check`, and `ship`.

After changing that list here and merging it, re-run `/ship:setup-ship`: it syncs the ruleset to it.

Run locally before marking a PR ready: `node --test skills/*/scripts/*.test.mjs`, `node --test skills/day-shift/scripts/day-shift.test.mjs`, `find skills -path '*/scripts/test_*.py' -execdir python3 -m unittest {} +`, `printf '%s\0' skills/*/scripts/*.mjs | xargs -0 -n1 node --check`, `python3 -m py_compile skills/*/scripts/*.py`, `printf '%s\0' skills/*/scripts/*.sh | xargs -0 -n1 bash -n`, `actionlint .github/workflows/*.yml`, `! grep -rn '__[A-Z_]*__' .github/workflows docs/agents`, `node --test scripts/*.test.mjs && node scripts/check-paths.mjs`, `claude plugin validate .`

## After merge

Nothing deploys on merge. Plugin users pick up `main` through the `grimfeld` marketplace on their next plugin update.

## Screens

Command that produces screenshots of the screens a change touches, for the review section: none

## Try it

How a person tries a branch before approving it. `/ship:build-spec` fills in each build PR's "Try it" section from
Previews and Run a branch. Previews come from the project's own CD: ship finds them and never deploys. **Serve** is the
command that starts the app locally and the URL it serves (`` `<command>` at `<url>` ``, or "none"), for ship to open
the app when there is no preview.

- **Previews:** none
- **Run a branch:** `git fetch origin <branch> && git worktree add ../try-<branch> FETCH_HEAD && claude --plugin-dir ../try-<branch>`
- **Serve:** none

## Night builds

`/ship:night-shift` creates its builder routines in this cloud environment. While none is chosen, it asks for one
each night. Re-run `/ship:setup-ship` to change it.

- **Cloud environment:** `env_01Muin97QuFfZsc1eidb2f4F` (Default)

## Day builds

`/ship:day-shift` proposes small `spec:ready` specs while you work and builds the ones you approve on the same
builder routines, never while a night build runs. These lines set what counts as small and how many builders it uses
at once; without them it uses the values below.

- **Day shift:** ≤200 lines, 1 behaviour
- **Day shift builders:** 2

## Build environment

What a build of this project needs, in a cloud session or on a Mac. **Setup** installs the project's toolchains,
**Check** proves each one works, and **Mac only** names the local checks a cloud session can't run (over 30 GB of disk,
a single command over 10 minutes, a GUI or hardware, macOS-only tools); each one is also on the local checks line
above. **Image** is a container image Setup pulls; commands that run in it carry their own `docker run …` prefix.
**Builds** is where builds run, `cloud` or `mac`, and **Mac builds at once** how many run on a Mac at the same time.
Commands are in backticks, separated by commas; "none" leaves a line empty. Re-run `/ship:setup-ship` to change them.

- **Builds:** `cloud`
- **Mac builds at once:** 1
- **Image:** none
- **Setup:** `command -v node >/dev/null || (apt-get update && apt-get install -y nodejs npm)`, `command -v python3 >/dev/null || (apt-get update && apt-get install -y python3)`, `command -v actionlint >/dev/null || GOBIN=/usr/local/bin go install github.com/rhysd/actionlint/cmd/actionlint@v1.7.9`, `command -v claude >/dev/null || npm install -g @anthropic-ai/claude-code@2.1.330`
- **Check:** `node --version`, `python3 --version`, `actionlint --version`, `claude --version`
- **Mac only:** none

## Shift

`/ship:shift` runs on the owner's Mac and builds the `spec:ready` specs of the repositories added to it
(`/ship:shift add <owner/repo>`). `paused` makes it skip this repository until the line reads `running` again.
Three labels steer it: `priority:high` builds a spec first, `build:mac` builds it on the Mac and `build:cloud` in the cloud,
whatever the Build environment says.

- **Shift:** running

## Spec labels

Specs are GitHub issues moving through `spec:draft` → `spec:ready` → `spec:building` → `spec:in-review`, or
`spec:stuck`, and close with their tickets when their PR ships. To send a PR back instead of approving it, write what to change in its
comments or a review and label it **`changes-requested`**: the next night shift adjusts it on its own branch
(`/ship:build-spec #<pr> adjust`, which you can also run yourself). To rebuild it from scratch instead, close the PR
and relabel its spec `spec:ready`.

## Design labels

A design is a GitHub issue carrying a Claude Design artifact link. Label it `design:ready` when the design is
settled; `/ship:design-me` turns it into specs and relabels it `design:specced`. Its handoffs are committed under
`docs/design/<module>/` by the PRs that build them. To revise a design, relabel its issue `design:ready`.
