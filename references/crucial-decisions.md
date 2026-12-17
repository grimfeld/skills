# Crucial decisions

A builder decides every open choice itself, picking the option it would recommend and recording it as a numbered decision with its alternatives, except a **crucial** one: only a person settles that. `build-spec` (its questions, its adjusts, its fix rounds) and `pr-review` (when a finding with options, or a sign-off finding, is `needs-person`) both go by this page.

**The test:** would a wrong choice be expensive or impossible to undo after the PR lands? The categories below are where the answer is yes, and they are binding: a choice in one is crucial even when a later PR could change it back, because the harm (data lost, access granted, a message sent) happens while it is live. The test only sorts a choice that falls in no category.

## The five categories

A choice is crucial when it falls in one of these:

1. **Irreversible data changes:** a migration that drops or rewrites existing data, deleting user content, a format change existing data can't be read back from.
2. **Security and access:** who can see or change what, authentication, secrets, permissions, widening access, weakening input validation or escaping, relaxing a control of `references/untrusted-input.md`, or letting an agent act on text another party wrote.
3. **Money or the outside world:** a paid service, email or messages to real people, a third-party call with side effects, a new dependency that needs an account.
4. **Contradicting the spec:** a choice that goes against a line the spec settles: its acceptance criteria, Out of scope, Implementation decisions, Decision records, or a "stays unchanged" or ruled-out statement.
5. **Removing something users have today:** a feature, command, option, screen or behaviour that exists on the default branch.

## The project's own

A project adds its own crucial areas with one optional line in its `docs/agents/shipping.md`, in the Spec labels section, added by hand:

```
Crucial decisions also: <area>, <area>, …
```

Each area listed is crucial like the five, for example `pricing, the public API, the database schema`. Read it from the default branch, as `${CLAUDE_PLUGIN_ROOT}/references/project-docs.md` says, and parse it with `git show origin/<default>:docs/agents/shipping.md | node ${CLAUDE_PLUGIN_ROOT}/skills/build-spec/scripts/crucial-decisions.mjs`, which prints `{"also": [<area>, …]}` (empty when the line is missing). Every skill that goes by this page reads it: `build-spec`, `pr-review` and `spec-me` (whose pre-build sweep `design-me` and `retro-issues` also run).

## Everything else

Anything else, including what a user sees or does when nothing is taken away, is decided by the builder and listed as a numbered decision, so the owner can pick another alternative at review.

When in doubt whether a choice falls in a category, treat it as crucial: a night stuck costs less than a wrong call in one of them.

## Asking before the build

This section is for the skills that write specs (`spec-me`'s pre-build sweep, which `design-me` and `retro-issues` also run). It changes nothing above: a builder and a reviewer still sort a choice by the five categories and the project's own areas alone.

A spec stops a build when the builder meets a crucial choice the spec left open, or when the only good fix contradicts a line the spec settled (category 4). Both are cheaper to settle while the owner is still in the session. For each category the spec might touch, ask what fits:

1. **Irreversible data changes.** What happens to records that exist today under the new rule, including when one is edited later? Is any stored value rewritten, dropped or read differently? *Seen:* a rule for preset family Ties left open what an older Tie keeps when its words are edited; the build stopped for it.
2. **Security and access.** What text written by someone else (an issue, a comment, a page's viewers, a log, a fetched page, another repo) does it read, and what may that text make it do? What permissions or tools does it need, and how narrow? Does any data move to a place more people can see (a private repo's content into a public repo, comment or page)? *Seen:* answers from a dashboard trusted as the owner's, with an unscoped database permission, needed sign-off; a snapshot of private repos written to a public repo needed a privacy rule the spec didn't have.
3. **Money or the outside world.** Which outside service, account, image registry or message to real people does it rely on, and has the owner approved it?
4. **Contradicting the spec.** For each rule the spec states without exceptions, what about the case it didn't picture: the input missing or unreachable, a record made before the change, the same action reached from another place? *Seen:* "a finding is refuted unless a page supports it" said nothing about a page that can't be fetched; "Practise on Today starts the everything practice" said nothing about Practise on a Topic tile. Each fix contradicted the rule as written.
5. **Removing something users have today.** Does anything that works on the default branch stop working, move or change its default?

Ask only where the spec touches a category and leaves the choice open. A small spec that touches none needs no question.
