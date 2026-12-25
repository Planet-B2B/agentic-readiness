# Migrating from ADRB v0.4 to v0.5

v0.4 and v0.5 scores are not directly comparable. The evidence rules changed, so a different score
does not show that a repository got better or worse. Keep the old report, run a new baseline, and
compare control by control. v0.4 results stay reproducible with `agentic-scorecard` 0.4.1.

The ten dimensions, four levels, 40-point maximum and every readiness floor number are unchanged.
The catalog grows from 45 to 51 controls.

## What a v0.4 pass has to add

| Profile                          | New or stricter requirements                                                                                         |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `read-only-analysis`             | None                                                                                                                 |
| `planning`                       | `ADRB-CTX-002`                                                                                                       |
| `local-implementation`           | `ADRB-CTX-002`, `ADRB-ENV-005`                                                                                       |
| `pr-creation`                    | `ADRB-CTX-002`, `ADRB-ENV-005`, `ADRB-GOV-005`, `ADRB-RES-002`                                                       |
| `limited-autonomous-maintenance` | All of the above, and `ADRB-ENV-006`, `ADRB-GOV-003`, `ADRB-GOV-006`, `ADRB-RES-005`, `ADRB-SEC-007`, `ADRB-SEC-008` |

A repository that only met the v0.4 wording of `ADRB-CTX-002` can drop from `planning` to
`read-only-analysis`.

### Level 2: guidance and ownership

- **`ADRB-CTX-002`, changed.** The words "scope" and "architecture" no longer pass on their own. State
  where the guidance applies, which source wins when sources disagree, where installed skill or plugin
  packs rank, where instructions managed outside the repository rank, and which constraints are not
  negotiable. Saying that a channel is not supported covers that channel.
- **`ADRB-ENV-005`, new.** List each environment agents run in. For every required gate, credential and
  tool, say how it is satisfied there, or whom to hand off to when it cannot be.
- **`ADRB-GOV-005`, new.** Give every tracked agent-configuration path a named owner: guidance, harness
  settings, hooks, permission rules, skills and tool-server definitions. A repository-wide default owner
  counts unless a later rule removes it.
- **`ADRB-RES-002`, changed.** Also bound the number of review rounds, and name the decision taken when
  that budget is reached.

### Level 3: enforcement

- **`ADRB-ENV-006`, new.** A tracked preflight must be able to stop work before the first action on every
  entry path. Committed settings alone leave it unknown; a current `sessions` record confirms that the
  hook was trusted and ran.
- **`ADRB-GOV-003`, changed.** The live rules must match a contract the repository declares, and a
  scheduled drift check must have succeeded within the declared window. Record the live rules in
  `merge_rules`.
- **`ADRB-GOV-006`, new.** Agents need their own identity, and its approval must never satisfy a required
  human review.
- **`ADRB-RES-005`, new.** Unattended runs need an enforced turn, time or spend cap that ends in a named
  decision, and review loops must count rounds across runs.
- **`ADRB-SEC-007`, changed.** A status claim no longer resolves it. Give a `containment` record for every
  declared agent environment, covering filesystem scope, network egress and credential placement. Name
  each record as the guidance names the environment: while the guidance lists a local checkout, hosted
  sandbox, CI runner or dev container without a record, the control stays `unknown`.
- **`ADRB-SEC-008`, new.** An `authority` record must show that the agent identity can do what the profile
  needs and is denied what the profile excludes. The result differs by profile.

### Level 4: trends

A `met` claim for any Level 4 control now needs a `method`: where it is documented, the denominator,
exclusions, failure classes, unclassified results, corrections, trial count, grader, and how
infrastructure failures are separated. Without it the control stays unknown.

## What can improve without a repository change

v0.5 accepts verification that is split across jobs of one workflow, installs guarded by a
dependency cache with a complete key, validators named in a tracked control-binding file, and
computed exit codes. This can affect `ADRB-CTX-003`, `ADRB-ENV-003`, `ADRB-LRN-003`,
`ADRB-SPC-003` and `ADRB-TST-003`.

The repository-detected ceiling falls from 23 to 22, because `ADRB-ENV-006` needs session evidence.

## Steps

1. Keep the v0.4 report and run a new baseline with `agentic-scorecard` 0.5.0.
2. Recreate `.agentic/attestations.yaml` with `init` and the evidence request with `init-evidence`.
   v0.5 ignores or rejects files that name an older benchmark version.
3. Review each old claim again before copying it. Do not change only the version number.
4. Add the records the request asks for, and leave out any record you could not observe.
5. Read the four report-only findings. They never change a score or a profile.
