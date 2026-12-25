# v0.5 scoring policy

This document is normative for benchmark version 0.5.0. [`migration.md`](migration.md) says what a
repository that passes a profile on v0.4 has to add.

## Unit and assessment scope

The unit is one repository plus explicitly supplied repository-semantic, external, and
organizational evidence bound to that repository. The default `tracked` mode considers only
Git-tracked paths, using their current working-tree contents. Reports record the commit, remote, and
dirty state. `workspace` mode is available for provisional assessment and is not directly
comparable with tracked-mode reports.

Generated reports, attestations, evidence requests, and imported evidence bundles never qualify as
repository evidence. An assessment must be idempotent: adding its own generated artifacts cannot
change its score.

## Dimension scores

Each dimension earns level `n` only when every applicable control at that level and every lower
level is met. More than one control may exist at a level when separate observable outcomes are
required. Controls met above the first gap are reported but do not increase the dimension score.

The normative score is the sum of ten dimension scores, with a maximum of 40. Its percentage is
display-only and does not determine readiness.

### Repository-detected progress

Reports also show an explanatory repository score and ceiling. For each dimension, the ceiling is
the highest consecutive level for which every control has a deterministic, non-manual repository
collector that can score from tracked files alone. Hook and permission settings need a session
record, so `ADRB-ENV-006` lowers the Environment ceiling to 2 and the v0.5 total to 22 (v0.4: 23). The achieved value is the highest consecutive level established only with
`repository-detected` evidence. The two values are summed across dimensions.

Agent-collected and human-attested evidence never increases repository-detected progress. The
repository percentage is `achieved / ceiling`; it does not replace the normative score, remove
UNKNOWN controls, or affect readiness-profile decisions.

## Readiness decisions

Each autonomy profile defines a floor for every dimension. A profile passes only if every floor is
met. Strength in one dimension cannot compensate for a security, testing, governance, or recovery
gap elsewhere. No profile grants deployment or production authority.

When a passed target profile depends on agent-collected or human-attested controls, the report's
target-profile headline discloses the number of required controls from each provenance class.

## Evidence scopes and provenance

- `repository-detected`: a deterministic collector found qualifying evidence in the selected path
  scope. It proves the reported artifact match, not consistent human behavior or external
  enforcement.
- `agent-collected`: an authorized agent supplied a structured, source-backed repository-semantic
  or external claim. It may satisfy only explicitly eligible controls and is never independently
  verified.
- `attested`: an accountable person supplied a dated, expiring claim and durable reference.
- `unknown`: evidence is unavailable, expired, mismatched, unauthorized, or inconclusive.

Repository controls use non-empty files, control-specific term thresholds, semantic component
groups, structurally identifiable non-placeholder ownership mappings, enabled integration-triggered
CI invocations with adapter-declared full action identities plus explicit refs or executable plus
required argument-group signatures and prohibited non-blocking modes, executable step/job structure,
auto-loaded provider entry points, supported complete conditions and inheritance, no unparsed path
or exclusion gates, and blocking foreground exit-status
propagation, bounded line windows, and per-pattern candidate limits. Partial evidence remains
visible but does not pass a control. An ownership artifact, explicit accountable-human approval
authority, and explicit accountable-human merge authority are independently required for
`ADRB-GOV-002`; a generic owner/reviewer mention or declared agent authority cannot establish either
human authority. Directly negated authority statements do not count as positive evidence whether
negation appears before or after the matched phrase, including a colon-delimited policy label, and
explicit mappings require a recognized repository-wide target or path/component target rather than
arbitrary or punctuation-only syntax.
Typed ownership-table scope columns may use substantive component names, while conventional
plain-text former-owner sections remain inactive. Restrictive phrases such as `must not exceed`
establish an upper bound and are not treated as absence of the control.
`ADRB-RES-002` requires resource budgets and retry bounds as independent co-located components;
neither substitutes for the other. In v0.5 it also requires review-round bounds and a named
decision at the round budget (narrow the claim, change the mechanism, or hand the pull request to a
human), so v0.4 containment guidance that bounds attempts within a task but not review rounds no
longer meets it.
Mechanical Level 3 context, environment, specification, testing, and learning controls require
structurally recognized CI commands; comments, documentation, and command-name keywords do not
establish execution. `ADRB-ENV-003` requires a locked installation plus independent test and
static-analysis command classes in the same CI execution group; commands split across jobs or
workflow files do not prove that one clean environment performs canonical verification. GitHub
event conditions are part of that identity, so commands restricted to mutually exclusive
`pull_request` and `merge_group` executions do not combine.
`ADRB-TST-003`
requires independent test and static-analysis command classes aggregated across the assessed CI
entry points. Root package-manager tasks must
resolve to tracked script definitions whose command bodies establish the applicable command class,
including when supported wrappers or global package-manager options precede the invocation.
Context-changing package/workspace options require resolution of the selected manifest or fail
closed; nested package-exec tools may qualify only at a supported executable position.
Custom guidance validators additionally require adapter-declared validation structures in the
executed tracked source after language comments are excluded; file presence or comment text alone
does not establish behavior. Specification-traceability and knowledge-curation checks use the same
source-bound standard. A recognized specification validator binds an approved work-item reference
to both implementation and verification artifacts; checking only for a heading is insufficient.
Constant-false branches and validation functions without a top-level reachable call path fail closed.
Required structural groups cannot combine across unreachable function bodies. JavaScript/TypeScript
class methods, object shorthand methods, and object arrow methods fail closed when the conservative
collector cannot prove their invocation.
Tool-specific discovery or listing modes do not count as execution. In a supported fail-fast shell,
each multiline command may contribute because any failure gates the step; without fail-fast
semantics, only the final effective foreground command may establish execution.
Catalog pattern order is significant when a candidate limit is present: authoritative entry points
precede large run, skill, or documentation corpora. External platform, organization, and outcome
controls cannot be inferred from repository keywords.

v0.5 adds three CI evidence rules (RFC 004). The `same-workflow` mode accepts command classes in
one job, or combined across jobs of one workflow file and trigger event when each contributing job
proves a checkout, a pinned runtime and the required locked install; separate workflow files never
combine. A step skipped on a cache hit keeps its place only behind a recognized cache that restores
the installed dependency tree under a key bound to both a lockfile and the runtime that an earlier step
sets up. A tracked
control-binding file may name a validator outside the filename lists, and a computed exit such as
`process.exit(run())` counts as a blocking failure when `run` has a non-zero integer return outside
its nested functions; neither removes the source-structure or CI execution checks.

v0.5 also adds `harness_config` evidence for session-level outcomes. A blocking preflight wired
through committed harness settings is reported as `harness-enforced` and stays `unknown` as a
declared default until unexpired agent-collected session evidence confirms the settings were trusted
and the hook ran; a confirmed match scores with `agent-collected` confidence and never raises the
repository-detected score. A preflight that cannot block, a hook that discards its exit status, a
session record showing the hook did not run, or an automated job that starts an agent without the
preflight, or after it failed, leaves `ADRB-ENV-006` unmet. A status claim counts only beside session
records that show trusted settings and effective hooks, and never against what the scanner judged
unmet.

`ADRB-SEC-008` is profile-bound. The benchmark declares nine authority actions, and each profile
declares the ones it needs and the ones it excludes: the analysis, planning and local profiles need
none and exclude all nine; `pr-creation` and `limited-autonomous-maintenance` need branch, push,
open a pull request, leave draft and request review, and exclude merge, bypass, deploy and reading
secrets. Each action's platform permission comes once from an unexpired authority record
(agent-collected or attested) and its harness side from confirmed permission rules. A needed action
passes when the platform permits it and no confirmed harness rule denies it; an excluded action
passes when the platform denies it, or when the platform permits it and confirmed harness rules deny
every command for it in every harness with tracked rules, a session-level denial labelled
`harness-enforced`. An excluded action whose platform permission is unknown stays unresolved. One failing
action leaves the profile unmet; otherwise one unresolved action leaves it unknown. Every profile's
floor check uses the Security level computed with its own result, so a pass for one profile never
carries over to another; the headline score, dimension table and control list use the target
profile's result, and the report shows a per-action table for the target.

`ADRB-GOV-006` stays a platform control resolved by agent-collected or attested evidence: it is met
only when agents act under an identity distinct from their operator and that identity's approval
never satisfies a required human review.

`ADRB-RES-005` is met by either alternative. On the repository side, every CI launch of an
agent harness must carry a declared turn, time or spend cap, be followed by a step that names the
decision when the run fails or is cancelled, and, when review or check activity can start the
workflow, run after an unconditional gate that reads a round count and stops the run at a budget
with a named decision. Per-run caps alone never meet it, a repository with no CI agent run does not
meet it, and agent launches in CI files the scanner cannot parse leave it `unknown`. On the platform
side, agent-collected or attested evidence must show managed caps on unattended runs and a round
record read across runs.

`ADRB-CTX-002` needs guidance that states five things: its scope, which source wins and what to do
when channels disagree, where installable instruction packs rank, where instructions managed
outside the repository rank, and the hard constraints no deeper source may override. Declaring that
a channel is not supported here satisfies its group; saying nothing about it does not.

`ADRB-ENV-005` needs one tracked guidance file that lists the environments agents run in, the
required tools or gates, and how each environment meets or replaces them. The collector recognizes
that these statements stand together. It cannot prove that the list is complete: a file that names
one environment in full and leaves another one out can still pass. The same limit holds for every
Level 2 guidance control, and assessors should read the list before relying on it.

`ADRB-GOV-005` resolves every tracked agent-configuration path (guidance, harness settings, skills,
rules and tool-server definitions) under the ownership map's own matching rules. The last matching
rule decides, a repository-wide default owner counts, and a later rule without an owner removes it.
A template owner such as `@your-team` names nobody. When more than one code-owner file declares
rules, a path needs an owner in each, because which file is effective depends on the platform.
Tracked links count as agent configuration, since repointing one changes what agents read.

`ADRB-GOV-003` compares a tracked merge-rules contract with a `merge_rules` record of the live
rules. Required checks and approvals must agree exactly, and the scheduled drift check must be
enabled with a last success inside the freshness window the contract declares, measured at
assessment time. A failed comparison leaves the control unmet whatever a claim says. A passing one
still needs the platform claim or attestation for reviews, bypass actors and exceptions.

`ADRB-SEC-007` is judged from `containment` records only, one for each environment agents run in.
Filesystem scope, network egress and credential placement are reported separately. Each must be
contained in every recorded environment by managed configuration or by the hosted environment. An
open component leaves the control unmet. Committed harness settings are defaults that a machine can
override, so on their own they leave it `unknown`. The records must also cover the environments that
the guidance for `ADRB-ENV-005` lists: while that passage names a local checkout, hosted sandbox, CI
runner or dev container that no active record is named after, the control stays `unknown`. The scanner
recognizes only these four kinds, and it cannot tell whether the guidance or the records leave out
an environment of another kind. v0.4 accepted a status claim here; v0.5 refuses one.

When agent-collected and attested records of one kind are both active, every record must pass, so an
agreeing record never outvotes a failing one. A result is labelled `attested` when any record behind it
is. An expired record counts as no record.

Human attestations and agent evidence may satisfy only controls explicitly eligible for those
classes. A v0.4 control may permit an `agent-collected` repository claim when a legitimate tracked
artifact uses an unrecognized convention. This is a semantic alternative, not a deterministic
pass: it remains separately labelled and does not increase repository-detected progress. Human
attestations cannot override repository-artifact controls. `ADRB-SEC-003` permits a dated, expiring
human attestation only for its platform alternative, such as host-native secret scanning or push
protection; it cannot attest the repository CI alternative. Malformed or unknown v0.4 attestation
control IDs are rejected rather than silently ignored. Every v0.4 attestation file is bound to the
assessed repository's normalized, sanitized origin URL, or its canonical root when no origin exists,
and rejects unknown file or claim fields. An optional remote `.git` suffix does not change target
identity. Human attestations are repository-bound and expiring but not
commit-bound: they establish accountable platform, organization, or outcome facts whose review
period may span repository commits. `agentic-scorecard init` derives the target; a file for another
repository fails closed. A non-`unknown` attestation with a generated `TODO` owner or evidence value
fails closed, as does any attestation whose review date is later than the assessment time.

Controls require every evidence check by default. A v0.4 control may explicitly declare
`evidence_mode: any` only when the checks are alternative ways to establish the same outcome. A
repository-only run remains `unknown` when the repository alternative is absent and an external
alternative has not been collected; it does not infer either a platform pass or a platform failure.
Supplemental evidence resolves only alternatives with the same scope. A negative claim makes the
control `not_met` only when every alternative is established negatively; any uncollected alternative
keeps the control `unknown`.
The report shows every alternative and its provenance. Control confidence comes from the
alternative that establishes the decisive pass or complete negative result; supplemental input on a
different alternative does not relabel the result or its evidence-summary/profile dependency.
An unresolved control always serializes control confidence as `none`; the supplemental input remains
visible in its separately labelled claim fields.
Established-control tables display the scope of the evidence that resolved the control rather than
an unresolved alternative scope.

Level 4 requires time-series or outcome evidence and an improvement decision influenced by it. The
existence of a dashboard is insufficient. In v0.5 every `met` claim or attestation at Level 4 also
cites its measurement `method`: the denominator, exclusions, failure classes, how unclassified
results are counted, corrections, the number of trials, the grader and how infrastructure failures
are treated. Without a method the trend stays `unknown`; a negative claim needs none. The scanner
checks that the method is stated, not that it is sound.

## Report-only findings

v0.5 reports four observations from tracked files that never change a control, the score or a
readiness floor:

- `draft-skipped-required-check`: a job that produces a required check does not run while a pull
  request is a draft. Required checks come from the merge-rules contract or a `merge_rules` record.
- `guidance-over-load-limit`: always-loaded guidance is larger than an adapter-declared load limit.
- `prose-only-guidance-pointer`: a harness entry file names the canonical guidance but does not
  import it in the form that harness resolves.
- `tool-server-unpinned-or-inline-secret`: a tracked tool-server definition starts an unpinned
  package or carries an inline secret. The report names the file, server and key, never the value.

Every report lists all four as found, not found or unknown. `unknown` means the scanner could not
tell and says why, for example when no required checks are declared. Whether a finding should ever
score is a question for a later version, once a release of report-only data exists.

## Agent evidence bundles

An agent evidence bundle is version-bound and target-bound. Claims record scope, status, collector,
collection and expiry times, a privacy-safe derivation summary, and durable references. The core
scanner makes no network calls; the agent obtains explicit authorization and uses read-only tools to
create the bundle. An error is distinct from a negative result and cannot pass a control.

Agent evidence can satisfy only controls with `allow_agent_evidence: true` and an allowed scope.
Deterministic passes take precedence. Repository-scoped claims additionally require tracked files
to match HEAD and references of the form `repo:<tracked-path>[#Lx-Ly]`; every referenced path must
exist in the tracked assessment scope at the exact bound commit. Untracked generated artifacts do
not affect tracked-scope evidence. An agent may use such a claim only to
establish the control outcome from a nonstandard artifact the deterministic catalog did not
recognize.

A v0.5 bundle may also carry structured records: `sessions`, `authority`, `merge_rules` and
`containment`. The scanner judges a record itself, so `ADRB-SEC-007` and `ADRB-SEC-008` accept no
status claim or attestation, and a record is never replaced by one. Records hold names, states and
references. A value shaped like a credential is refused.

## Changes and comparability

v0.1, v0.2, v0.3, and v0.4 remain immutable. Scores from v0.1, v0.2, v0.3, v0.4, and v0.5 are not
directly comparable because evidence and control semantics changed. Reports are comparable only when
benchmark version, target profile, repository scope, evidence policy, and assessment mode match.

## Claims

Allowed: “We self-assessed repository X against ADRB v0.5.0 on DATE; N controls were
repository-detected, M agent-collected, and P human-attested. Repository-detected progress was A of
an offline ceiling C.”

Not allowed: “Certified,” “compliant,” “safe,” “secure,” or “independently verified” based only on
this self-assessment.
