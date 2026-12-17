# <Product name>

<One sentence: what it is and who it's for.>

## Problem

<What is wrong or missing today, from the users' side.>

## Users

- <Who uses it, what they're trying to get done, on what device.>

## MVP scope

The smallest product that solves the problem for those users. Each feature is a spec, built through the ship pipeline.

| Feature | Spec | Depends on |
|---|---|---|
| <Feature, in the users' words> | #<n> | <feature, or —> |

## Out of scope

- <What the MVP deliberately leaves out, and when it might come back.>

## Decisions that shape every spec

- **Data:** <what's stored, where, how the schema changes (migrations tool), what happens to existing data.>
- **Access:** <who signs in, how, and who can see or change what.>
- **Secrets:** <which ones exist, where they live in each environment; names only.>
- **Outside services and money:** <paid services, accounts, emails or messages to real people; or "none".>
- **Hosting and environments:** <where it runs, preview per PR, production on merge, staging or not.>

See `docs/adr/` for the reasoning behind the stack.
