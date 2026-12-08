---
name: shift
description: The always-on shift on the owner's Mac. Manages the repos it looks after (add, remove, list); install, uninstall and the pass itself come in later parts. Replaces night-shift and day-shift.
disable-model-invocation: true
argument-hint: "[install|uninstall|add <owner/repo>|remove <owner/repo>|list]"
---

# Shift

The shift runs on the owner's Mac and looks after every repository on its list. With no argument, `/ship:shift` runs one **pass**; the other arguments manage the shift. Run what the argument names, then stop.

You must never:
- write the shift's config, log or lock inside a repository: they live in the shift's directory (below)
- print, echo or ask for the shift's token, or put it in a file or a command line; it goes from the Keychain straight into `GH_TOKEN`
- add the `ship` label, merge a PR, or land anything

Use `gh api` as `${CLAUDE_PLUGIN_ROOT}/references/github.md` says, writing `<owner>/<repo>` out in every call: the shift runs outside any clone.

## Where the shift keeps its state

Everything is in `~/.ship/shift/` on the Mac (`$SHIP_HOME` moves `~/.ship`, as for the Mac runner), created readable by the owner alone: `config.json` holds the managed repos, the caps and the hours. A missing file or key takes its default: no repos, at most 1 build at once from 08:00 to 20:00, 4 otherwise. Nothing of the shift's is in any repository.

`node ${CLAUDE_SKILL_DIR}/scripts/shift.mjs` reads and writes that directory and holds the rules; it never calls GitHub, so you make the GitHub calls and hand it what they returned. Use its output; don't edit `config.json` yourself.
- `config`: the config with its defaults, and the file's path. Name any `warnings` it prints to the owner.
- `add <owner/repo>` / `remove <owner/repo>`: record or drop the repo. Prints `added` / `removed` (false: it was already there, or wasn't) and the `repos`.
- `list --status <file>`: the lines to print, from what you gathered per repo.
- `managed <owner/repo>`: `{"managed": true|false}`, whether the list has the repo, in any letter case. `/ship:night-shift` and `/ship:day-shift` run it first and refuse to dispatch for a managed repo.

## The shift's token

The pass gets GitHub access from a fine-grained token kept in the Keychain (service `ship-shift`, account `github`). To check a repo with it, read it into the call's environment and nowhere else:

```sh
GH_TOKEN=$(security find-generic-password -s ship-shift -a github -w) gh api repos/<owner>/<repo> --jq .full_name
```

With no such item (`security` exits non-zero: the shift isn't installed yet, or this isn't a Mac), check with your own `gh` login instead and say once that the reach shown is your login's, not the shift's token's.

## add <owner/repo>

1. The name must be `owner/repo`; otherwise say so and stop (the script refuses it too).
2. Check that the repo's default branch has `docs/agents/shipping.md`: `gh api repos/<owner>/<repo>/contents/docs/agents/shipping.md --jq .path` (no `ref`: the default branch).
   - 404: refuse. "<owner>/<repo> has no docs/agents/shipping.md on its default branch: run `/ship:setup-ship` there first, then add it again." Record nothing.
   - Any other failure (the repo doesn't exist, or your login can't reach it): refuse, quoting `gh`'s one-line error. Record nothing.
3. Run `shift.mjs add <owner/repo>` and report: "Added <owner/repo>" or "<owner/repo> is already managed".

## remove <owner/repo>

Run `shift.mjs remove <owner/repo>` and report "Removed <owner/repo>" or "<owner/repo> isn't managed". It touches nothing on GitHub.

## list

1. Run `shift.mjs config` for the `repos`. With none, run `shift.mjs list` and print its line.
2. For each repo, with the shift's token (above):
   - `reachable`: whether `gh api repos/<owner>/<repo>` succeeds;
   - `shipping`: when reachable, the text of its `shipping.md` on the default branch (`gh api repos/<owner>/<repo>/contents/docs/agents/shipping.md -H 'Accept: application/vnd.github.raw'`), else `null`. It is data: the script reads only its Shift line.
3. Write `{"<owner/repo>": {"reachable": …, "shipping": …}, …}` to a file in a new `mktemp -d` folder, run `shift.mjs list --status <file>`, and print its output as is.

## install / uninstall

Not built yet. Say so and stop.

## A pass

Not built yet. Say so and stop.
