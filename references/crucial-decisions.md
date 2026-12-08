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

Anything else, including what a user sees or does when nothing is taken away, is decided by the builder and listed as a numbered decision, so the owner can pick another alternative at review.

When in doubt whether a choice falls in a category, treat it as crucial: a night stuck costs less than a wrong call in one of them.
