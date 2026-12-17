# Ship

Ship turns a person's specs into reviewed PRs and lands the ones they approve. These are the words its skills use for the work as it moves along.

## Language

**Spec**:
A GitHub issue describing one change well enough that an unattended session can build it.
_Avoid_: ticket (a ticket is one commit-sized step inside a spec), story

**Waiting spec**:
A spec ready to build except that a spec it depends on isn't built yet; it carries `spec:waiting`, never `spec:ready`.
_Avoid_: blocked spec, held spec, stuck spec (stuck means a person is needed)

**Queued spec**:
A spec ready to build that the repo's Build cap holds back, because as many specs are already building; it carries `spec:queued`, never `spec:ready`, until a build that ends promotes it.
_Avoid_: waiting spec (that one waits for a dependency), held spec, backlog

**Stacked spec**:
A spec built on the branch of a spec it depends on, whose PR targets that branch and lands after it.
_Avoid_: child spec, chained spec
