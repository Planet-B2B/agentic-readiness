# v0.5 adapter contracts

## Repository detector adapters

Portable controls define outcomes and generic repository conventions. Files in `adapters/*.yaml`
may extend one control evidence check with recognized harness-specific `patterns`, `files`, `terms`,
`required_any_terms`, `ci_providers`, `ci_tools`, `ci_runtime_setups`, `ci_cache_guards`, or one of
the v0.5 kinds described below. An extension names the control and zero-based
evidence index and adds exactly one of those fields. Repository-host aliases, CI-provider entries,
and CI-tool entries bind
provider-specific configuration paths to the applicable structural or integration-trigger semantics.
An adapter may also declare catalog-wide `ci_invocation_grammar`; this supplies recognized wrapper
patterns, command prefixes, and value-taking options to every `ci_command` check without putting
those identities in scanner core.
An adapter cannot remove or weaken a threshold, change a control level, alter a readiness floor, add
an attestation path, or execute code.

### CI evidence additions in v0.5

These additions exist only in v0.5 and later catalogs; the loader rejects them in v0.1 to v0.4.

- `ci_runtime_setups` names a CI action that installs a language runtime, the inputs that pin its
  version (`version_inputs`, `version_file_inputs`) and the outputs that report the installed
  version. A job pins its runtime when such a step has a static version-file input, or a version
  input that starts with a digit and contains no expression, wildcard or range operator.
- `ci_cache_guards` names a cache action, its hit output, path and key inputs, an optional
  lookup-only input, the installed dependency-tree paths it may restore, and the lockfiles and
  runtime pin files its key may hash. A step guarded by `steps.<id>.<hit output> != 'true'` keeps
  its place only when `<id>` is an earlier, unconditional step of that action that restores an
  installed path, is not lookup-only, and has a key that hashes a listed lockfile and is bound to the
  runtime. The key is bound when it references a version output of a runtime setup step before the
  cache step, or hashes the runtime pin file that a setup step before the guarded install reads
  through its version-file input, without a version input beside it. The file is the same wherever
  that setup stands, so it may follow the cache step. Only what the key's `${{ }}` expressions
  always evaluate counts, not the same text outside them. Any other cache-miss guard excludes the
  step, with its own reason in the report.

### Harness configuration evidence in v0.5

`harness_config` is a v0.5 evidence type; the loader rejects it in v0.1 to v0.4. It reads tracked
agent-harness settings and CI workflows structurally and executes nothing. Its first facet,
`blocking-preflight`, serves `ADRB-ENV-006`. A `harnesses` extension declares, for one harness:

- `hook_files`: tracked settings files in the `hooks-json` shape (event, matcher groups, handlers
  of `type: command`). Invalid JSON or an unexpected shape fails closed and is reported.
- `unsupported_hook_files`: files that can also declare hooks in a syntax this version does not
  parse, with a pattern that detects it. A match fails closed as `unknown`.
- `project_dir_variables`: variables the harness sets to the project root, so a hook command such
  as `"$VAR"/scripts/preflight.sh` resolves to the tracked script.
- `blocking_events`: the hook events that run before every prompt or every tool call and can stop
  work, with `matcher_must_cover_all` where a matcher could narrow the event, and the structured
  `json_decisions` that block on that event: the `path` of the field in the printed object, its
  blocking `value`, and an `event_path` where the object must also name the event.
- `blocking_exit_code` and `exit_requires_stderr_reason`: the exit status that blocks, and whether
  the harness blocks on it only when the hook writes a reason to stderr.
- `launchers`: executables with the arguments that start a non-interactive run, and CI action
  identities that start the agent, so the collector can find unattended entry paths.
- `contract_source` and `contract_reviewed`: where the blocking contract was read and when.
  Re-review the contract when the harness changes its hook semantics.

A hook counts only when its command runs one repository-relative, tracked script with no compound
operators, redirection or unresolved variables. The collector reads the commands a shell script can
reach: comments, functions nothing calls, branches that never run and code after the script has ended
do not count, an `exit` in a called function ends the script, and one in a subshell, pipeline or
background list does not. A shell
script blocks when every non-zero `exit` uses the blocking code or, without such an exit, when it prints
a structured decision the event accepts to standard output: one valid JSON object from `echo`,
`printf`, a here-document or `jq -n`, with the blocking value at the declared path. A variable counts
with the value it holds when the output is printed, and not where quotes or a backslash keep its name
literal. A decision in any other form, beside the output of another command or one that may print, or
passed on through a pipe is `unknown`. Where the harness requires a reason, a command that always runs
before the exit must print it to stderr; a redirect without output is not a reason. Computed exit
statuses, a function defined twice, other script languages and shell syntax the collector does not read
fail closed as `unknown`.

Each CI job that starts an agent through a `launchers` entry must run the same preflight in an earlier
step without a condition or `continue-on-error`. A preflight that runs with other arguments than in the
hook is `unknown`, because an argument can switch its checks off. That step must fail when the preflight fails, and the
launch must not run after that failure, for example under `if: always()`. Providers other than GitHub
Actions are not parsed, so a launcher there fails closed, and so does one in a workflow whose jobs or
steps GitHub would refuse. `ci_providers` extensions add the files searched for entry paths. A tracked
hook or CI file that is too large or cannot be read leaves the result `unknown` instead of being passed
over, also when another hook of the same harness is wired.

A match is labelled `harness-enforced`. Committed settings take effect only after a local trust step
and can be overridden on the machine, so a match is a declared default (`unknown`) until an
unexpired `sessions` record in the agent evidence bundle shows the settings were trusted and the
same event and command ran. Every unexpired record must show it, so one session that ran without the
hook leaves the control unmet; leave superseded records out of the bundle. A confirmed match scores
as `agent-collected`, never as repository-detected, and counts for session-level outcomes only, never
as merge-gate or platform enforcement.

A status claim for `ADRB-ENV-006` is meant for a harness no adapter describes. It counts only when the
same bundle carries unexpired `sessions` records that all show trusted settings and effective hooks,
and never against a hook file or workflow the collector has judged unmet.

### Harness permission rules and the authority matrix in v0.5

The `permission-rules` facet of `harness_config` serves `ADRB-SEC-008` and is judged together with
that control's `authority_matrix` check; the loader rejects either one anywhere else, and rejects
`authority_matrix` in v0.1 to v0.4. Two extension kinds feed it:

- `permission_harnesses`: for one harness, the tracked `rule_files` (a glob pattern and a format),
  with `contract_source` and `contract_reviewed`. Two formats are parsed. `claude-code-settings`
  reads the `permissions` lists (`deny`, `ask`, `allow`) of a JSON settings file; a command-tool
  rule matches the command text with `*` as a wildcard, a trailing `:*` reads as a trailing ` *`,
  and a trailing ` *` that is the only wildcard also matches the bare prefix. `codex-prefix-rules`
  reads a file made only of `prefix_rule(...)` calls whose keyword arguments are string literals or
  lists of them (`pattern`, `decision`, `justification`, `match`, `not_match`); list elements in
  `pattern` are alternatives. Anything else in a rule file, including variables, functions or
  invalid JSON, fails closed as `unknown`.
- `action_commands`: for each authority action the benchmark declares, the canonical commands a
  platform's command-line tool uses to perform it. Hosting-platform tools belong in these adapters,
  never in the portable control.

For each action, a rule that denies any of its commands blocks it as a needed action, and rules
that deny every one of its commands, in every harness with tracked rules, deny it as an excluded
action. `ask` and `allow` rules never deny. Like hooks, a rule is a declared default until an
unexpired, trusted `sessions` record for the same harness (or with no harness named) lists it among
its effective rules of the same decision; only then does it decide an action, and the result is
labelled `harness-enforced`. One such record is enough for a rule to block a needed action, while a
denial of an excluded action needs the rule in every unexpired record for that harness. A harness rule
covers the command forms it names, not the platform permission behind it, so an excluded action
whose platform permission is `unknown` stays unresolved whatever the rules deny. A needed action that
a confirmed rule blocks fails either way. When an agent-collected and an
attested record name different identities, neither is used.

### Run caps on unattended agent runs in v0.5

The `run-caps` facet of `harness_config` serves `ADRB-RES-005`. The control supplies two portable
term lists, `round_terms` and `decision_terms`; two extension kinds supply the rest:

- `run_cap_harnesses`: for one harness, the `launchers` that start a non-interactive run (as for
  `blocking-preflight`) and the `cap_arguments` that cap a run's turns or spend, with
  `contract_source` and `contract_reviewed`. A cap argument counts as an option of the launch command,
  with a value and before any `--`; the same text inside a prompt does not count. Wrappers such as
  `env`, `timeout`, `nice` or `npx` are followed to the command they run: words that `echo` prints are
  no launch, and one behind a command or option this version does not know is `unknown`. For a launching
  action, a launcher's `argument_inputs` names the inputs the action passes on as command-line
  arguments, and only those are read.
- `ci_providers`: the CI files searched for agent runs. Only GitHub Actions workflows are parsed; an
  agent launcher in another provider's file fails closed as `unknown`.

Each launch of an agent through a launcher needs three things, also when one step starts several:

1. A cap: a numeric `timeout-minutes` on the job or the step, a `timeout <duration>` wrapper in
   front of the launcher, or a cap argument. A duration of zero or from a variable is not a cap, nor is
   a signal that does not end the agent without `--kill-after`, nor the CI platform's default job
   timeout, and a `timeout-minutes` expression fails closed as `unknown`.
2. A decision at the cap: a later step in the same job, or a job that `needs` it, whose command or
   inputs contain a decision term outside comments, and whose `if` runs it once the cap has ended the
   agent. A cap on the step or the launch ends as a failure, so `if: failure()` or `if: always()` runs
   and `if: cancelled()` does not. A job timeout may end either way, so a decision after it needs
   `if: always()` or `if: failure() || cancelled()`; a step timeout or a `timeout` wrapper that is no
   shorter than the job's counts as the job timeout. A pipe, a `|| true` or
   `continue-on-error` can hide that failure from `failure()`. When the collector cannot tell whether
   the step runs, the result is `unknown`.
   Prefer a step timeout shorter than the job's: it ends only that step, while the platform may stop
   the whole job, the decision step included, at a job timeout.
3. A round gate, when an event that review or check activity raises can start the workflow
   (`check_run`, `check_suite`, `issue_comment`, `pull_request_review`,
   `pull_request_review_comment`, `workflow_run`): an earlier step without a condition or
   `continue-on-error`, in the same job or a job it `needs`, whose command or the tracked script it
   runs contains a round term and a decision term, and which stops the launch. Printing or listing the
   script does not run it, and a step with another `working-directory` is not followed. The collector follows
   the shell script from the command that names the decision to the end of the step, and evaluates the
   launch's conditions with the exit status and step outputs it finds there. The gate counts only when
   the launch is skipped at the budget: because the step failed, or because the launch's `if` reads an
   output the gate wrote. Naming the output without depending on it does not count. A gate in another
   script language, or one whose ending the collector cannot follow, is `unknown`. Per-run caps alone
   never satisfy this, because every round starts a fresh run.

A reusable workflow inherits the events of the tracked workflows that call it; one that no tracked
workflow calls fails closed as `unknown`, and so does a workflow whose jobs or steps GitHub would refuse,
such as a job without a runner. A met result notes a loop workflow whose runs are not
serialised (no `concurrency` on the workflow or job), because two rounds can then read the same
count. A repository with no CI agent run does not meet the facet; managed caps and round records on
the platform are the control's alternative, through agent-collected or attested evidence. Results
are labelled `harness-enforced` and count for session-level outcomes only.

### Ownership coverage, merge rules and containment in v0.5

The loader rejects each of these in v0.1 to v0.4.

- `covers` adds tracked agent-configuration paths to an `ownership_map` check that already covers
  some (`ADRB-GOV-005`). Every matching tracked path must resolve to an owner. Hosting-platform
  locations of the ownership file itself are ordinary `patterns`.
- `declarations` adds places where a repository may keep its merge-rules contract (`ADRB-GOV-003`).
  The contract is YAML with `branch`, `required_checks` (a list of check names),
  `required_approvals` (a whole number) and `drift_check.freshness_days`. The portable location is
  `.agentic/merge-rules.yaml`.
- `containment_harnesses` names, for one harness, the committed settings files (JSON or TOML) and
  the keys that describe filesystem scope, network egress and credential placement
  (`ADRB-SEC-007`), with `contract_source` and `contract_reviewed`. The report says which keys are
  set, never their values, and always as declared defaults.

An ownership map or a merge-rules contract that is too large to read leaves its control `unknown` when
it could change the result.

### Report-only findings in v0.5

The benchmark declares each finding once with its risk and remediation. An adapter adds the vendor
facts it needs through `finding_extensions`, keyed by `finding_id`:

- `declarations` and `ci_files` for `draft-skipped-required-check`. Only GitHub Actions workflows
  are parsed. A job counts as skipping drafts when its condition excludes them on any start of the
  workflow, when it needs a job that does, or when the workflow does not start on an opened or updated
  pull request.
- `guidance_limits` for `guidance-over-load-limit`: the guidance file names in one directory (first
  match wins), the byte limit for the chain from the repository root down, and the tracked setting
  that changes it.
- `guidance_entries` for `prose-only-guidance-pointer`: the entry files a harness loads by itself,
  its import syntax and the import depth it follows. Imports inside code spans, fenced blocks and
  comments do not count.
- `tool_server_files` and `package_launchers` for `tool-server-unpinned-or-inline-secret`: where
  tool servers are defined, and which commands download and run a package. `package_options` name the
  package that runs, and `extra_package_options` those installed beside it; both need a pin. A pin is an
  exact version, a digest or a commit. References to environment variables or prompts are not secrets. Where
  the collector cannot follow a wrapper to the command it runs, the finding is never called clear.

A finding whose adapters supply nothing to read is a catalog error, so a finding can never look
clear only because nobody described the files.

### Portable side of the CI rules in v0.5

The portable side of the CI evidence rules lives in the control: `tool_match_mode: same-workflow` with
`job_required_tools` and `job_requires_pinned_runtime`, `binding_declarations` for tracked
control-binding files, and `resolve_computed_exit_codes`. A binding file
(`.agentic/control-bindings.yaml`) maps a control ID to a repository-relative script; the scanner
adds that script to the control's validator signatures for the same language, and every source and
execution check still applies to it. Paths that leave the repository are rejected and reported.

Portable v0.4 collectors may use semantic `content_groups`, structural `ownership_map`, and
command-bearing `ci_command` evidence. Adapters may add harness paths to those collectors plus
provider discovery rules and recognized command definitions to `ci_command`. Ownership evidence
uses structural mappings outside former, inactive, past, or retired sections; descendant headings
remain inactive until a same-or-higher-level section resumes current ownership. A command class uses
full owner/repository action identities, explicit executable signatures with independently required
argument groups and prohibited non-blocking modes, or semantically specific standalone executables.
Signatures may cap accepted arguments when any explicit target would leave the assessed checkout.
Executables and arguments from different signatures never combine. GitHub action invocations also
require an explicit non-empty `@ref`. Names alone never turn comments, version/help commands,
display commands, disabled or non-integration steps, manual-only workflows, ineffective shell branches, or documentation prose
into enforced evidence. Push-only, post-close, or path-gated execution does not establish the
repository-wide before-integration outcome; the external platform alternative remains available
when enforcement lives outside pull-request CI. Unsupported provider conditions and any configured
non-literal blocking override fail closed. Executable GitHub step jobs require a runner; job-level reusable workflow references
are not step actions, and invalid steps that combine `uses` with `run` are rejected. Provider path
filters and GitLab rules with unparsed gating fields fail closed. GitLab jobs with unresolved
inheritance, `except` conditions, non-blocking defaults, disabled source checkout, or failure-only
job disposition also fail closed. Repository-bound commands qualify only after the provider has
made the assessed repository available: GitHub requires a preceding `actions/checkout` step,
GitLab must retain its clone/fetch checkout, and Azure must retain its default checkout or execute
`checkout: self` before the command. GitHub checkout inputs that select another repository, ref,
sparse subset, or object filter cannot establish this state, and a later checkout that replaces the
workspace clears earlier target proof for the affected event. A secondary checkout with an explicit
non-root `path` preserves an already established primary checkout but cannot establish it by itself.
A replacing checkout with an unsupported condition clears prior proof because its effect cannot be
excluded. Workflow-level `defaults.run` settings are inherited by jobs, whose defaults override
them field by field. GitHub run working directories and explicit directory-changing shell commands
must remain at the assessed checkout root. Multi-statement shell forms qualify only when each
contributing command's failure determines the step result: supported GitHub fail-fast shells and
explicit Azure fail-fast blocks may contribute earlier statements, while other multiline forms
contribute only their final effective foreground statement. Agent-guidance integrity requires a recognized validation command bound to a tracked
source file with adapter-declared executable patterns that bind guidance inspection to a blocking
failure path; comments, inert string literals, and non-empty no-op scripts are insufficient.
Pattern groups are evaluated only over top-level code and function bodies reachable from top-level
execution. Constant-false branches and unreachable validation functions fail closed; separate
unreachable functions cannot combine their inert patterns into evidence.
Scanner modes that require a source target must bind that target to the assessed checkout rather
than an arbitrary path; explicit source overrides fail closed unless the adapter can prove that
binding. Repository-relative executables do not inherit a trusted tool identity from their basename.
Verification requires both a test command class and a static-analysis command class. `ADRB-TST-003`
may aggregate them across fail-fast multiline steps and auto-loaded CI entry points;
`ADRB-ENV-003` additionally requires its locked-install, test, and static-analysis classes in one CI
execution group. Adapters may declare tool-specific listing/discovery arguments that cannot establish
execution. Scanner tools may require the final effective command to carry the step exit status
without imposing that restriction on ordinary fail-fast verification steps. Repository-specific command
surfaces that are not recognized may use eligible source-backed agent evidence instead of keyword
inference. Package-manager task invocations are resolved through the tracked root `package.json` and
must bind to a recognized executable command even through supported wrappers and global options;
context-changing package/workspace flags fail closed unless their selected manifest is resolved,
while recognized nested package-exec targets are evaluated at their executable position. Package
manager built-ins are not treated as same-named scripts, and path-qualified local executables never
inherit package-manager identity: npm resolves arbitrary task names only
through explicit `run` or `run-script`, while its documented lifecycle aliases remain eligible.
Command-wrapper identities, command prefixes, and option arity are versioned adapter data. The
scanner core applies that grammar conservatively and retains generic package-task resolution
semantics; recognized wrapper, tool, and action identities and command signatures do not live in
the portable control catalog or core wrapper parser.
Wrapper and package-manager options with separate values are consumed before executable or task
identity is evaluated; option values never inherit tool identity.
Arguments forwarded to a package task fail closed unless their effect is structurally resolved.
Package task lookup preserves the manifest's case-sensitive script identity. Backslash/backtick
continuations and heredocs fail closed rather than treating their physical lines as commands. Source
validation excludes language comments before checking bounded structural groups, and referenced
repository validation scripts must exist as non-empty assessed files. A plausible task name,
missing path, collection-only test mode, or
configuration-display mode is insufficient.
Repository wrapper executables qualify only when an adapter declares the exact root path and that
non-empty path exists in the assessed tree; arbitrary path-qualified basenames remain untrusted.
Deterministic provider discovery is limited to auto-loaded entry points: direct GitHub workflow
YAML files, the root GitLab CI file, and conventional root Azure pipeline files. Include graphs and
custom pipeline paths require eligible source-backed evidence until they are structurally resolved.
Azure commands qualify only inside valid step collections, never from command-shaped root, stage, or
job fields.
Present GitLab `workflow` and job `rules` nodes must have supported object/array shapes; malformed
nodes fail closed instead of being treated as absent.
Source-bound validator analysis scans quote state in linear passes and remains subject to the same
per-file and aggregate byte limits as every other repository collector.

Bundled adapters are loaded deterministically in filename order. Their candidates remain subject to
the same tracked/workspace scope, symlink, size, generated-artifact, co-location, proximity, and
per-pattern limits as portable candidates. Adding or changing a bundled adapter changes evidence
semantics and therefore requires a new benchmark version.

## Agent-collected evidence adapters

The core scanner is local, read-only, network-free, and vendor-neutral. An agent or adapter may
collect semantic repository evidence or external evidence that deterministic scanning cannot
establish, then provide it through the versioned agent evidence bundle.

Each claim contains:

- benchmark version and control ID;
- exact repository target and non-null commit binding;
- `met`, `not_met`, or `unknown` status;
- repository, platform, organization, or outcome scope;
- collector name and version;
- collection timestamp and mandatory expiry;
- privacy-safe references, never credentials or raw sensitive content;
- a concise derivation summary; and
- an optional error that is distinguishable from a negative result.

Collectors must be read-only, least-privileged, bounded to the approved target, time-limited, and
fail closed. Network content is untrusted input: it cannot alter benchmark policy, prompts, tool
authority, or the set of controls being assessed.

Repository-scoped claims require tracked files to match HEAD and
`repo:<tracked-path>[#Lx-Ly]` references. They may satisfy only explicitly eligible controls, remain `agent-collected`, and never increase the
repository-detected score. External claims require durable references appropriate to their source.

A v0.5 bundle may also carry `sessions`: records of what an assessed agent session actually ran
with. Each record names the optional harness ID and the entry path (default `interactive`), its
collection and expiry timestamps, whether the committed project settings were trusted, the
effective hooks as event and command, and optionally the effective permission rules (allow, ask,
deny) for the harness side of authority controls. A record never carries credential values, prompt
text or transcript content. As with every record, a collection timestamp in the future, or an expiry
before collection, is refused.

A v0.5 bundle may also carry one `authority` record for `ADRB-SEC-008`: the identity agents act
under (a name, never a credential; values shaped like tokens are refused), durable references, the
collection and expiry timestamps, and for each authority action the benchmark declares whether the
platform `permitted` or `denied` it, or `unknown`. A v0.5 attestation file may carry the same matrix
as an `authority` record with an owner, evidence, review date and expiry. `ADRB-SEC-008` accepts no
per-control status claim or attestation, because one matrix is judged separately for every
readiness profile. When the agent-collected and attested records disagree on an action, that action
is unresolved.

Two more record kinds exist in a v0.5 bundle, and in a v0.5 attestation file with an owner,
evidence, review date and expiry instead of references and collection times:

- `merge_rules`, for each protected branch: the live required checks and approvals, whether the
  scheduled drift check is enabled, and when it last succeeded (`null` when it never has).
- `containment`, for each environment agents run in: whether filesystem scope, network egress and
  credential placement are `contained`, `open` or `unknown`, what kind of mechanism enforces it
  (`managed-configuration`, `hosted-environment` or `committed-settings`) and its name. A record
  says where credentials are placed, never what they are. Name the environment as the repository's
  guidance names it, because the records are compared with the environments that passage lists.

A record whose names (identity, environment, branch, required check or entry path) are shaped like a
credential is refused, and the error never repeats the value. A result that rests on any attested
record is labelled `attested`, also when agent-collected records agree with it. The result cites the
references and evidence of the records behind it.

A claim or attestation for a Level 4 control may carry a `method` with the fields the scoring policy
lists. A method holds references and definitions, never pull-request text, prompts or log content.

Agent-collected claims remain visibly distinct from deterministic repository evidence and human
attestations. A future conformant-adapter class may add signed identity and independent conformance
tests; v0.4 does not issue an independently verified label.
