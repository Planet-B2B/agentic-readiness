# Agent instructions

Scope: these instructions apply to every path in this repository.

Precedence: organisation-managed instructions come first, then the constitution, which contains the
repository-wide architecture invariants, then this file, then a nested AGENTS.md for its own
directory, then installed skill or plugin packs. When two sources conflict, follow the earlier one
and report the conflict. Deeper instructions may narrow scope but must not override a constraint.

Use only documented tools with least privilege; tool failure must stop safely, escalate to the
responsible human, and any fallback needs human approval and audit evidence.

## Agent environments

Agents run in three environments. For each required gate, credential and tool, the table says how it
is satisfied there, or the hand-off when it cannot be.

| Environment    | Required gate, credential or tool | How it is satisfied                              |
| -------------- | --------------------------------- | ------------------------------------------------ |
| Local checkout | `npm run check`                   | Installed by `npm ci`                            |
| Local checkout | Hosting platform credential       | The operator's own sign-in                       |
| Hosted sandbox | `npm run check`                   | Installed by the sandbox setup script            |
| Hosted sandbox | Hosting platform credential       | Not provisioned: hand off to the operator        |
| CI runner      | `npm run check`                   | Run by the verify workflow on every pull request |
| CI runner      | Hosting platform credential       | Not needed: CI never changes the pull request    |

## Limits and stop conditions

Edit only allowed paths and respect the task time and cost budget and the maximum attempts. If the
request crosses that boundary, halt work and escalate to the coordinator. Review and repair loops
stop after three rounds on one pull request. At that round budget, narrow the claim, change the
mechanism, or hand the pull request to a human. The recovery owner uses the kill switch and is
accountable for the rollback runbook.

Every task has acceptance criteria, a data classification, allowed tools and mutations, and a
responsible human. Work is isolated. Human review and approval are required before merge.

Corrections enter the lessons log. A release curation process promotes durable lessons, identifies
stale or contradictory knowledge, and assigns an owner.
