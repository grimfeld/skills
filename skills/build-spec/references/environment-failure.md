# Environment failure

Read when `start` prints `next: "environment-failure"` or `"ask-environment"`: a Check command still fails after Setup.

**Unattended** (`next` is `environment-failure`): an **environment failure**. `start` has done the rest; stop the run: make no branch, commit or PR, and change no other label. A build moved each spec of the chain to `spec:stuck`, whatever its label (`environment-check.mjs`'s `environmentLabels`: off `spec:ready`, `spec:building` and `spec:waiting`): the check runs before the `spec:ready` → `spec:building` relabel, and `spec:ready` would start the build routine again into the same failure; a resume or an adjust changed no label (its PR exists, and a `spec:ready` spec with an open PR would be built again from scratch). On each spec it posted the `environment` status comment, built with a serializer, its last output line scrubbed (untrusted, `untrusted-input.md` rule 3):

```
<!-- night-shift {"status":"environment","mode":"build|resume|adjust","host":"cloud","pr":<n or null>,"reason":"<tool>: <command> failed","tool":"<tool>","command":"<command>","output":"<last output line>","decisions":0,"rounds":0} -->
night-shift: environment failure: `<command>` failed. Last output: <last output line>. <what happens next, for the mode>
```

End as step 7 says, with "environment failure: <reason>" for each spec.

**Attended** (`next` is `ask-environment`, nothing posted): show the person the failing command (`failed`), its last output line and what Setup did, and ask one question (`AskUserQuestion`): go on without it, install something first, or stop.
- **Go on without it:** add "environment check failed: `<command>`; the owner chose to go on without it" under Environment notes, and run `start` again with `--again` (in a resume or an adjust, just go on).
- **Install something first:** once it is installed (or you ran the command they name), check again (`git show origin/<default>:docs/agents/shipping.md | node ${CLAUDE_PLUGIN_ROOT}/skills/build-spec/scripts/environment-check.mjs run`); a check still failing asks again.
- **Stop:** post the `environment` comment on each spec (`environment-check.mjs comment --mode <mode> [--pr <pr>] [--adjust <pr>] < /tmp/build-spec-<n>/environment.json`, saved to a file and posted with the Comment row) and end as step 7 says.
