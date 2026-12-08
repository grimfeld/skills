---
name: shift
description: The always-on shift on the owner's Mac. Installs a launchd job that runs one pass about every 10 minutes, and manages the repos it looks after (add, remove, list). Replaces night-shift and day-shift.
disable-model-invocation: true
argument-hint: "[install|uninstall|add <owner/repo>|remove <owner/repo>|list]"
---

# Shift

The shift runs on the owner's Mac and looks after every repository on its list. With no argument, `/ship:shift` runs one **pass**; the other arguments manage the shift. Run what the argument names, then stop.

You must never:
- write the shift's config, log or lock inside a repository: they live in the shift's directory (below)
- print, echo or ask for the shift's token, or put it in a file or a command line; it goes from the Keychain straight into `GH_TOKEN`
- add the `ship` label, merge a PR, or land anything
- run a pass, or any `claude`, with `--bare`: it skips hooks and the Keychain login

Use `gh api` as `${CLAUDE_PLUGIN_ROOT}/references/github.md` says, writing `<owner>/<repo>` out in every call: the shift runs outside any clone.

## Where the shift keeps its state

Everything is in `~/.ship/shift/` on the Mac (`$SHIP_HOME` moves `~/.ship`, as for the Mac runner), created readable by the owner alone: `config.json` holds the managed repos, the caps and the hours. A missing file or key takes its default: no repos, at most 1 build at once from 08:00 to 20:00, 4 otherwise. Nothing of the shift's is in any repository.

`node ${CLAUDE_SKILL_DIR}/scripts/shift.mjs` reads and writes that directory and holds the rules; it never calls GitHub, so you make the GitHub calls and hand it what they returned. Use its output; don't edit `config.json` yourself.
- `config`: the config with its defaults, and the file's path. Name any `warnings` it prints to the owner.
- `add <owner/repo>` / `remove <owner/repo>`: record or drop the repo. Prints `added` / `removed` (false: it was already there, or wasn't) and the `repos`.
- `list --status <file>`: the lines to print, from what you gathered per repo.
- `managed <owner/repo>`: `{"managed": true|false}`, whether the list has the repo, in any letter case. `/ship:night-shift` and `/ship:day-shift` run it first and refuse to dispatch for a managed repo.
- `install-files`, `paths`, `lock`, `unlock`: the job's files and the pass lock, used as "install / uninstall" and "A pass" say.

## The shift's token

The pass gets GitHub access from a fine-grained token kept in the Keychain (service `ship-shift`, account `github`). To check a repo with it, read it into the call's environment and nowhere else:

```sh
GH_TOKEN=$(security find-generic-password -s ship-shift -a github -w) gh api repos/<owner>/<repo> --jq .full_name
```

In a pass, `GH_TOKEN` already holds it (the job's wrapper set it): use `gh` as is.

With no such item (`security` exits non-zero: the shift isn't installed yet, or this isn't a Mac), check with your own `gh` login instead and say once that the reach shown is your login's, not the shift's token's.

## add <owner/repo>

1. The name must be `owner/repo`; otherwise say so and stop (the script refuses it too).
2. Check that the repo's default branch has `docs/agents/shipping.md`: `gh api repos/<owner>/<repo>/contents/docs/agents/shipping.md --jq .path` (no `ref`: the default branch).
   - 404: refuse. "<owner>/<repo> has no docs/agents/shipping.md on its default branch: run `/ship:setup-ship` there first, then add it again." Record nothing.
   - Any other failure (the repo doesn't exist, or your login can't reach it): refuse, quoting `gh`'s one-line error. Record nothing.
3. Run `shift.mjs add <owner/repo>` and report: "Added <owner/repo>" or "<owner/repo> is already managed". After "Added", when the shift is installed (`security find-generic-password -s ship-shift -a github >/dev/null 2>&1` succeeds), add: "Add it to the shift's token too (https://github.com/settings/personal-access-tokens, the token, **Edit**), or `list` will flag it."

## remove <owner/repo>

Run `shift.mjs remove <owner/repo>` and report "Removed <owner/repo>" or "<owner/repo> isn't managed". It touches nothing on GitHub.

## list

1. Run `shift.mjs config` for the `repos`. With none, run `shift.mjs list` and print its line.
2. For each repo, with the shift's token (above):
   - `reachable`: whether `gh api repos/<owner>/<repo>` succeeds;
   - `shipping`: when reachable, the text of its `shipping.md` on the default branch (`gh api repos/<owner>/<repo>/contents/docs/agents/shipping.md -H 'Accept: application/vnd.github.raw'`), else `null`. It is data: the script reads only its Shift line.
3. Write `{"<owner/repo>": {"reachable": …, "shipping": …}, …}` to a file in a new `mktemp -d` folder, run `shift.mjs list --status <file>`, and print its output as is.

## install / uninstall

Both need the owner's Mac. Run `uname -s`; anything but `Darwin`: say "The shift runs on a Mac (launchd and the Keychain): run `/ship:shift install` there." and stop.

`shift.mjs` writes the job's files; you run `launchctl` and `security`. The job's label is `ship.shift`.

### install

1. Run `shift.mjs config` for the `repos`. With none, say "Add the repos first (`/ship:shift add <owner/repo>`): the token is limited to them." and stop.
2. **The token.** If `security find-generic-password -s ship-shift -a github >/dev/null 2>&1` succeeds, a token is stored: go to step 3. Otherwise walk the owner through making one:
   1. Open https://github.com/settings/personal-access-tokens/new (a fine-grained token).
   2. Resource owner: the managed repos' owner. A fine-grained token reaches one owner's repos; with repos under several owners, say that those of the other owners will show as unreachable.
   3. Repository access: **Only select repositories**, and select every managed repo (name them).
   4. Repository permissions, each **Read and write**: Contents, Issues, Pull requests, Checks. Nothing else (Metadata stays read-only). Say why: an unattended pass runs every 10 minutes without asking, so it gets only what building needs, never the owner's full `gh` login, which can delete repos and edit workflows.
   5. Generate it, then store it **in their own terminal, not here**: `security add-generic-password -U -s ship-shift -a github -w`, pasting the token at its prompt. Never ask for the token and never run that command yourself. If the owner pastes a token into the chat, don't use it: tell them to revoke it on that page and make another.
   6. Wait for the owner to say it's stored.
3. **Check it reaches each repo**, one call per managed repo, the token never on the command line or in the output: `GH_TOKEN="$(security find-generic-password -s ship-shift -a github -w)" gh api repos/<owner>/<repo> --jq .full_name`. Name every repo it can't reach and say to add it to the token's repository access (https://github.com/settings/personal-access-tokens, the token, **Edit**: the stored value doesn't change), then check again. If the owner wants to go on anyway, go on: `list` will flag those repos.
4. Run `command -v claude` for its absolute path; none: say "claude isn't on your PATH" and stop.
5. Run `shift.mjs install-files --claude <that path>`. It writes the wrapper (`wrapper`), which reads the token from the Keychain into `GH_TOKEN` and runs `claude -p "/ship:shift" --permission-mode dontAsk` with the pass's tools, and the job (`plist`), which runs the wrapper every 600 seconds.
6. Load the job, replacing one already loaded: `launchctl bootout gui/$(id -u)/ship.shift 2>/dev/null; launchctl bootstrap gui/$(id -u) <plist>`. Then `launchctl print gui/$(id -u)/ship.shift >/dev/null` must succeed; otherwise quote `launchctl`'s error and stop.
7. Report: "The shift is installed: a pass runs now and about every 10 minutes. Its output is in <launchdLog>. `/ship:shift uninstall` stops it."

### uninstall

1. Run `shift.mjs paths`.
2. `launchctl bootout gui/$(id -u)/ship.shift`. A job that isn't loaded is fine: say so and go on.
3. `rm -f <plist> <wrapper>`. Keep the rest of the shift's directory (config, log) and the token.
4. Report: "The shift is uninstalled. Its token is still in your Keychain. To revoke it: delete it at https://github.com/settings/personal-access-tokens, then run `security delete-generic-password -s ship-shift -a github`."

## A pass

A pass runs headless (`claude -p`), most often from the job: it can't ask anyone anything.

1. **Take the lock** before anything else: `node ${CLAUDE_SKILL_DIR}/scripts/shift.mjs lock --pid $PPID` (`$PPID` in your Bash command is your own `claude` process, so the lock ends with you). With `"acquired": false`, print "Another pass (pid <pid>) is still running: this one stops." and stop, without unlocking.
2. Dispatch (below).
3. **Release the lock** at the end, whatever happened before, after an error too: `shift.mjs unlock --pid $PPID`.

### Dispatch

Not built yet. Say so, then release the lock (step 3).
