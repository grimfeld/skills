# Attended: asking the person

Read when you run without `unattended` and the Agent tool is there: a person ran you and can answer. Where SKILL.md would make a spec stuck over a question, you ask instead. Anything else that makes a spec stuck still does.

**A crucial question the spec doesn't answer** (step 2): ask the user one question (`AskUserQuestion`) naming the category, the choices with your recommendation first, and why. Record the answer under Decisions as "<question>: decided by the owner: <choice>", and go on.

**Blocking items when the fix rounds end** (step 5): for each item still blocking (a blocker, a major or a `needs-person` finding), ask one question as in step 2, naming the choices (for example a fix you describe, accepting it as is with a note, or leaving the spec stuck) and your recommendation. Record the answer under Decisions as in step 2 ("<item>: decided by the owner: <choice>") and apply it, with no third review round: the two-round cap still holds. An item settled this way counts as closed for step 6; one the owner leaves stuck keeps the spec stuck.

**An environment check that still fails:** `${CLAUDE_SKILL_DIR}/references/environment-failure.md`, its Attended part.
