# Changelog

## 0.5.0 - 2026-12-25

Benchmark v0.5.0 asks whether an agent can finish a pull request end to end. v0.4 and v0.5 scores
are not directly comparable. The reasons are in RFC 004, and
[`benchmark/v0.5/migration.md`](benchmark/v0.5/migration.md) lists what each profile has to add.

**Repositories that pass a profile on v0.4 can fail it on v0.5** until they add the new Level 2
guidance: `ADRB-CTX-002` for `planning`; also `ADRB-ENV-005` for `local-implementation`; also
`ADRB-GOV-005` and `ADRB-RES-002` for `pr-creation`. No readiness floor number changed.

- Add six controls: declared agent environments (`ADRB-ENV-005`), a mechanical preflight
  (`ADRB-ENV-006`), authority that matches the profile (`ADRB-SEC-008`), owners for agent
  configuration (`ADRB-GOV-005`), a distinct agent identity (`ADRB-GOV-006`), and caps on unattended
  runs and review loops (`ADRB-RES-005`). The catalog has 51 controls.
- Require `ADRB-CTX-002` to settle conflicts between repository files, installed instruction packs and
  organisation-managed instructions, and `ADRB-RES-002` to bound review rounds.
- Require `ADRB-GOV-003` to match declared merge rules with a recent successful drift check, and
  `ADRB-SEC-007` to rest on a containment record for every agent environment the guidance declares.
- Accept structured records in evidence bundles: `sessions`, `authority`, `merge_rules` and
  `containment`. `init` and `init-evidence` show each format.
- Refuse records whose names are shaped like a credential or whose timestamps cannot be right.
- Report `unknown`, not a pass, when a tracked file the new checks need is too large or unreadable.
- Require a documented method for every `met` claim on a Level 4 control.
- Judge every readiness profile with its own `ADRB-SEC-008` result.
- Report four findings that never change a score: required checks that skip draft pull requests,
  guidance larger than a harness loads, entry files that name the canonical guidance only in prose, and
  tool-server definitions with unpinned packages or inline secrets.
- Accept verification split across jobs of one GitHub Actions workflow, installs guarded by a complete
  cache key, validators named in a tracked control-binding file, and computed exit codes. Refs #13,
  #14, #15 and #16.
- Resolve `uses: $/` references to workflows and actions in the same repository.
- Lower the repository-detected ceiling from 23 to 22, because `ADRB-ENV-006` needs session evidence.
- Publish the 61-case calibration matrix and a pilot on four public repositories.
- Assess benchmark v0.5.0 by default. Benchmarks v0.1 to v0.4 are unchanged; use 0.4.1 to reproduce
  a v0.4 result.

## 0.4.1 - 2026-12-13

Reporting-only patch: benchmark v0.4.0, its evidence rules and every score are unchanged.

- Explain unmet `ci_command` evidence. For GitHub Actions, the summary now names the workflows,
  jobs and steps whose recognized commands were excluded and why: no trigger on every pull-request
  update or a path filter, a job or step condition that is not statically known (such as a
  cache-hit guard), a disabled or allowed-to-fail node, no preceding checkout, a working directory
  outside the repository root, a runner label that leaves the default shell unknown, or a configured
  shell that is not bash or sh. It also reports required command classes that are split across
  separate jobs or trigger events, and package scripts invoked in CI but not found in the root
  `package.json`. GitLab CI and Azure Pipelines exclusions are not
  itemized yet. Refs #13, #14 and #15.
- Fix a test whose attestation fixture had passed its expiry date.
- Pin the README, agent prompt and GitHub Actions example to 0.4.1.

## 0.4.0 - 2026-07-19

- Add semantic component evidence for `ADRB-RES-002`, including matched and missing containment
  components and partial references without partial scoring.
- Recognize conventional ownership files and structurally explicit ownership mappings for
  `ADRB-GOV-002` without allowing placeholders, vague ownership prose, or authority-free mappings;
  require approval and merge authority independently.
- Require an enabled integration-triggered CI scanner invocation for secret scanning, and split
  untrusted-input enforcement into the separate Level 3 `ADRB-SEC-007` control.
- Replace keyword inference for `ADRB-CTX-003` and `ADRB-TST-003` with enabled
  integration-triggered command classes, requiring both tests and static analysis for verification.
- Replace keyword inference for `ADRB-ENV-003`, `ADRB-SPC-003`, and `ADRB-LRN-003` with
  repository-bound locked-install, verification, traceability, and curation commands.
- Move repository-host, CI-provider, and environment-tool aliases out of portable controls and into
  versioned adapters.
- Resolve package-manager tasks, wrappers, and polyglot verification commands to tracked runnable
  implementations while rejecting display-only, discovery-only, dry-run, spoofed, or unresolved
  commands.
- Model GitHub, GitLab, and Azure integration gates conservatively, including checkout state,
  inherited working directories, supported fail-fast multiline scripts, failure propagation, and
  path, condition, or allow-failure exclusions.
- Require `ADRB-ENV-003` install, test, and static-analysis classes in one CI execution group, while
  preserving effective GitHub event partitions and aggregate verification where the benchmark
  outcome permits independent workflows.
- Validate ownership tables, mappings, contacts, CODEOWNERS targets and inline comments, while
  excluding retired, placeholder, bot-qualified, negated, or structurally ambiguous assignments.
- Validate guidance, specification, and knowledge-maintenance scripts by reachable executable
  behavior instead of filenames, inert source strings, or uncalled method bodies; make this
  repository's guidance check part of `npm run check`.
- Permit dated platform attestation for host-native secret scanning; bind v0.4 attestation files to
  one repository, reject unknown fields and malformed or unknown IDs, and keep platform scanning
  distinct from untrusted-input safeguards; reject future review dates and unresolved placeholders
  on active claims.
- Report required-check progress, stable blocker labels, actual mixed-evidence scope, and unresolved
  alternative controls separately from control-level confidence; attribute mixed-alternative
  results to the source that supplies the decisive status, and bind partial semantic summaries to
  the selected reference; serialize unresolved control confidence consistently as `none`.
- Keep repository reads canonical, bounded, generated-output-safe, and linear for long source lines;
  constrain agent-document links to the checkout and align the published evidence schemas with
  runtime validation without echoing untrusted target values in diagnostics.
- Preserve immutable v0.1–v0.3 catalogs and migrate the CLI, schemas, templates, and prompts to ADRB
  v0.4.0 with independently runnable historical and mature conformance fixtures.

## 0.3.1 - 2026-07-18

- Make the complete agent-assisted workflow the recommended copy-and-paste path while retaining a
  clearly labelled fast repository-only baseline.
- Warn when a tracked assessment includes uncommitted tracked-file contents or establishes no
  agent-collected or human-attested evidence.
- Lead Markdown reports with assessment mode and repository-detected progress before the normative
  readiness score, without changing controls, scoring, or readiness floors.
- Require coding-agent prompts to confirm a clean, current target before collecting commit-bound
  evidence or comparing results.

## 0.3.0 - 2026-07-18

- Recognize portable generic `.ai` harnesses, common agent-guidance case variants, and Cursor-native
  rules, skills, agents, and plans where control-specific.
- Add proximity-bounded content matching and prioritized per-pattern candidate limits to reduce
  large-corpus and distant-keyword false positives.
- Allow clean, commit-bound, tracked-path-backed semantic repository claims for explicitly eligible
  controls while preserving their `agent-collected` label.
- Report explanatory repository-detected progress against the offline collector's attainable
  ceiling without changing the normative 40-point score or readiness floors.
- Separate level-1 secret/sensitive-data boundaries from level-2 security reporting and response.
- Add Open Mercato- and Dialer-shaped accuracy regressions while retaining v0.1 and v0.2 behavior.
- Ignore version-mismatched artifacts only when they are discovered at default paths, with prominent
  report warnings; explicit evidence paths continue to fail closed.
- Validate repository citation line ranges and disclose when a passing target profile depends on
  agent-collected or human-attested evidence.
- Recognize conventional `docs/spec*.md` work artifacts and Python/uv verification vocabulary
  through portable paths and a language-tooling detector adapter.
- Align the published repository-reference grammar with runtime path and line-anchor validation.

## 0.2.0 - 2026-07-17

- Assess Git-tracked paths by default and expose provisional workspace scanning explicitly.
- Exclude generated reports, attestations, and evidence bundles from repository evidence.
- Require non-empty artifacts and co-located multi-term content evidence with precise references.
- Separate repository, platform, organization, and outcome evidence scopes in controls and reports.
- Add target-bound, expiring agent-collected evidence bundles for external controls.
- Split repository configuration from platform enforcement in specification, security, and testing.
- Add idempotence, untracked-file, evidence-locality, provenance, and target-binding tests.

## 0.1.0 - 2026-07-17

- Add the ten-dimension, four-level benchmark catalog.
- Add five non-compensating autonomy profiles.
- Add local evidence collectors and explicit manual attestations.
- Add JSON and Markdown reports, fixtures, tests, and a GitHub Actions example.
- Add copy-and-paste prompts for coding-agent-led assessments.
