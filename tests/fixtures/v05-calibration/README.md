# v0.5 calibration corpus

Synthetic repositories that fix the expected outcome of every control RFC 004 adds or changes,
before any v0.5 collector is written. Each file in `cases/` is one case. The public index is
[`benchmark/v0.5/calibration-matrix.md`](../../../benchmark/v0.5/calibration-matrix.md), and
`tests/v04-calibration.test.ts` checks both against each other.

## Case format

| Field         | Meaning                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Same as the file name.                                                                                                      |
| `title`       | The repository shape the case represents.                                                                                   |
| `source`      | The RFC 004 proposal or finding, and the public issue, that the case calibrates.                                            |
| `profile`     | Readiness profile for `readiness` expectations. Defaults to `pr-creation`.                                                  |
| `base`        | Optional. `mature` starts from `tests/fixtures/mature`, and `files` then replace or add paths.                              |
| `files`       | Path to contents. `{ repeat, times }` writes one line `times` times.                                                        |
| `evidence`    | Agent-collected or attested evidence from outside the repository that the case assumes.                                     |
| `assessed_at` | Assessment time. Defaults to `2026-12-13T12:00:00Z`; every `evidence` entry must be current then.                           |
| `expected`    | `v0.4` is what `agentic-scorecard` 0.4.x reports today, and the tests assert it. `v0.5` is the outcome proposed for review. |
| `note`        | Why the outcome is what it is.                                                                                              |
| `review`      | Present when the expected outcome rests on a calibration decision that reviewers should confirm.                            |

An expectation lists control statuses (`met`, `not_met` or `unknown`), report-only findings that
must be `present` or `absent`, and `readiness` (`passes` or `fails`) for the case profile.

As in v0.4, a control with several evidence alternatives is `not_met` only when every alternative
is resolved against it. A case that expects `not_met` for a control with an agent-collected or
attested alternative therefore carries negative evidence for that alternative, and a case without
it expects `unknown`.

## Evidence shape

The `evidence` entries use `source`, `scope`, `collected_at`, `expires_at` and free-form `claims`.
The claim names are illustrative until the v0.5 agent-evidence schema defines the authority and
environment matrices (RFC 004 rollout step 3); the corpus is updated to that schema in the same
change.

## Rules for new cases

- Fixtures are synthetic. Use `example` names, `example.invalid` hosts and obviously fake secret
  values such as `example-not-a-real-token`.
- Vendor-specific files appear only as harness or CI examples, balanced across vendors where a case
  allows either.
- Every new or changed v0.5 control keeps at least one `met` and one `not_met` case, and every
  report-only finding keeps at least one `present` and one `absent` case.
- Add the case to the calibration matrix in the same change.
