# v0.5 public repository pilot

RFC 004 rollout step 4 asks for the #16 pilot shape, which is the `pilot-16-shape` case in the
[calibration matrix](calibration-matrix.md), plus
at least two public repositories on other stacks. Four were assessed on 2026-12-25 from a clean
checkout, with repository evidence only. Expected results came from reading each repository and were
written down before the scanner ran.

This is evidence about the scanner, not a rating of these projects. They did not take part, no
platform or organisation evidence was collected, and a control that is not shown may well be met
outside the repository.

| Repository             | Stack              | Commit         | v0.4 repository score | v0.5 repository score | Results as expected |
| ---------------------- | ------------------ | -------------- | --------------------- | --------------------- | ------------------- |
| `pydantic/pydantic-ai` | Python             | `8c7aa67952ad` | 10/23                 | 9/22                  | 17 of 19            |
| `apache/airflow`       | Python, TypeScript | `bf4b625b9719` | 10/23                 | 8/22                  | 17 of 19            |
| `astral-sh/uv`         | Rust               | `26bb5c78b06c` | 8/23                  | 6/22                  | 18 of 19            |
| `openai/codex`         | Rust               | `f8cc658d4616` | 4/23                  | 3/22                  | 18 of 19            |

## Results

Each repository was compared on 19 results: the six new controls, CTX-002, CTX-003, ENV-003, GOV-003,
LRN-003, RES-002, SEC-007, SPC-003, the four findings and `pr-creation` readiness, which all four
fail on both versions.

| Result                                | `pydantic-ai` | `airflow`   | `uv`        | `codex`     |
| ------------------------------------- | ------------- | ----------- | ----------- | ----------- |
| CTX-002                               | not_met       | not_met     | not_met     | not_met     |
| CTX-003                               | not_met       | **not_met** | not_met     | not_met     |
| ENV-003                               | **not_met**   | **not_met** | **not_met** | **not_met** |
| ENV-005                               | not_met       | not_met     | not_met     | not_met     |
| ENV-006                               | not_met       | not_met     | not_met     | not_met     |
| GOV-005                               | not_met       | not_met     | not_met     | not_met     |
| LRN-003, RES-002, SPC-003             | not_met       | not_met     | not_met     | not_met     |
| GOV-003, GOV-006, SEC-007, SEC-008    | unknown       | unknown     | unknown     | unknown     |
| RES-005                               | unknown       | unknown     | unknown     | unknown     |
| draft-skipped-required-check          | **unknown**   | absent      | absent      | absent      |
| guidance-over-load-limit              | present       | present     | absent      | absent      |
| prose-only-guidance-pointer           | absent        | absent      | absent      | absent      |
| tool-server-unpinned-or-inline-secret | absent        | absent      | absent      | absent      |

## Differences

Results in bold differ from the expectation:

- **ENV-003, all four.** Reading the workflows shows locked installs and checks on clean runners, so
  `met` was expected. The scanner does not follow reusable workflows, composite actions or job
  conditions computed at run time, and RFC 004 keeps separate workflow files from combining. v0.4
  reports the same. Kept: the rule fails closed, and an agent-collected claim that cites the
  workflows can establish the control.
- **CTX-003, `airflow`.** A script checks the agent skills through a commit-hook runner that CI
  starts. The scanner counts only a validator that a CI step runs directly. Kept for the same reason.
- **draft-skipped-required-check, `pydantic-ai`.** `absent` was expected because no required check is
  known to skip drafts. Several jobs start only on a label and the repository does not declare its
  required checks, so the scanner cannot tell. `unknown` is the more accurate answer.

## What it showed about the new rules

- **ENV-005 and partial declarations.** `airflow` names its host and container, and what to do when
  the container cannot run, but no hosted or CI environment and no credentials. It does not pass, as
  expected. This is one example: the limit stated in the
  [scoring policy](scoring-policy.md) still applies to a declaration that uses the right terms for
  only some environments.
- **GOV-005 finds real gaps.** `airflow` assigns owners to `.claude/skills/`, which holds only links,
  but not to the `.agents/skills/` files they point at. `pydantic-ai` covers its root configuration
  but not the skills nested in a package.
- **CTX-002 is the common loss.** `pydantic-ai`, `airflow` and `uv` meet it on v0.4 and not on v0.5,
  because none says how conflicts with installed packs and managed instructions are settled.
  `pydantic-ai` and `airflow` drop from the `planning` profile to `read-only-analysis` as a result,
  so the migration note names this loss.
- **One scanner defect, fixed before release.** `uv` calls its reusable workflows with the
  `$/` self-repository prefix, which RES-005 did not recognise, so it reported that nothing calls
  them. It now resolves the prefix like `./`. The status stays `unknown`; the reasons are now right.
