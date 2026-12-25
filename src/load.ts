import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fg from 'fast-glob';
import { parse } from 'yaml';

import {
  AgentEvidenceFileSchema,
  AgentEvidenceFileV03Schema,
  AgentEvidenceFileV04Schema,
  AgentEvidenceFileV05Schema,
  AttestationFileSchema,
  AttestationFileV04Schema,
  AttestationFileV05Schema,
  BenchmarkSchema,
  ControlFileSchema,
  DetectorAdapterSchema,
  LegacyAttestationFileSchema,
  LegacyControlFileSchema,
  dimensionIds,
  type AgentEvidenceFile,
  type ContainmentHarness,
  type GuidanceEntry,
  type GuidanceLimit,
  type Harness,
  type PermissionHarness,
  type RunCapHarness,
  type AttestationFile,
  type Benchmark,
  type Control,
  type DetectorAdapter,
} from './schema.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const defaultBenchmarkRoot = join(packageRoot, 'benchmark', 'v0.5');

export interface ArtifactLoadOptions {
  ignoreVersionMismatch?: boolean;
  onWarning?: (warning: string) => void;
}

async function readYaml(path: string): Promise<unknown> {
  return parse(await readFile(path, 'utf8')) as unknown;
}

export async function loadBenchmark(root = defaultBenchmarkRoot): Promise<{
  benchmark: Benchmark;
  controls: Control[];
}> {
  const benchmark = BenchmarkSchema.parse(await readYaml(join(root, 'benchmark.yaml')));
  const controlPaths = await fg('controls/*.yaml', { cwd: root, absolute: true, onlyFiles: true });
  const controls: Control[] = [];

  for (const path of controlPaths.sort()) {
    const file =
      benchmark.version === '0.1.0'
        ? LegacyControlFileSchema.parse(await readYaml(path))
        : ControlFileSchema.parse(await readYaml(path));
    controls.push(...file.controls.map((control) => ({ ...control, dimension: file.dimension })));
  }

  const adapterPaths = await fg('adapters/*.yaml', {
    cwd: root,
    absolute: true,
    onlyFiles: true,
  });
  for (const path of adapterPaths.sort()) {
    const adapter = DetectorAdapterSchema.parse(await readYaml(path));
    applyDetectorAdapter(benchmark, controls, adapter);
  }

  linkEnvironmentDeclarations(controls);
  validateCatalog(benchmark, controls);
  return { benchmark, controls };
}

/** Gives a containment check the passage rule of the control that declares agent environments. */
function linkEnvironmentDeclarations(controls: Control[]): void {
  for (const control of controls) {
    for (const check of control.evidence) {
      if (check.type !== 'containment' || !check.environments) continue;
      const { declared_by: declaredBy } = check.environments;
      const declaration = controls
        .find(({ id }) => id === declaredBy)
        ?.evidence.find((candidate) => candidate.type === 'content_groups');
      if (!declaration) {
        throw new Error(`${control.id} names ${declaredBy}, which has no content_groups evidence`);
      }
      check.environments.declaration = declaration;
    }
  }
}

function applyDetectorAdapter(
  benchmark: Benchmark,
  controls: Control[],
  adapter: DetectorAdapter,
): void {
  if (adapter.benchmark_version !== benchmark.version) {
    throw new Error(
      `Detector adapter ${adapter.id} targets ${adapter.benchmark_version}, not ${benchmark.version}`,
    );
  }
  applyFindingExtensions(benchmark, adapter);
  if (adapter.ci_invocation_grammar) {
    for (const control of controls) {
      for (const check of control.evidence) {
        if (check.type !== 'ci_command') continue;
        check.invocation_grammar = {
          wrappers: [
            ...new Map(
              [...check.invocation_grammar.wrappers, ...adapter.ci_invocation_grammar.wrappers].map(
                (wrapper) => [JSON.stringify(wrapper), wrapper],
              ),
            ).values(),
          ],
          wrapper_options_with_values: [
            ...new Set([
              ...check.invocation_grammar.wrapper_options_with_values,
              ...adapter.ci_invocation_grammar.wrapper_options_with_values,
            ]),
          ],
        };
      }
    }
  }
  for (const extension of adapter.extensions) {
    const control = controls.find(({ id }) => id === extension.control_id);
    if (!control) {
      throw new Error(`Detector adapter ${adapter.id} references unknown ${extension.control_id}`);
    }
    const check = control.evidence[extension.evidence_index];
    if (!check) {
      throw new Error(
        `Detector adapter ${adapter.id} references missing evidence index ${extension.evidence_index} on ${control.id}`,
      );
    }
    if (extension.patterns) {
      if (!('patterns' in check)) {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add patterns to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.patterns = [...new Set([...check.patterns, ...extension.patterns])];
    }
    if (extension.files) {
      if (!('files' in check)) {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add files to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.files = [...new Set([...check.files, ...extension.files])];
    }
    if (extension.covers) {
      if (check.type !== 'ownership_map' || !check.covers) {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add covered paths to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.covers = [...new Set([...check.covers, ...extension.covers])];
    }
    if (extension.terms) {
      if (check.type !== 'content_terms') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add terms to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.terms = [...new Set([...check.terms, ...extension.terms])];
    }
    if (extension.required_any_terms) {
      if (check.type !== 'content_terms') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add required terms to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.required_any_terms = [
        ...new Set([...(check.required_any_terms ?? []), ...extension.required_any_terms]),
      ];
    }
    if (extension.ci_providers) {
      if (check.type !== 'ci_command' && check.type !== 'harness_config') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add CI providers to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      const providers = new Map(check.providers.map((provider) => [provider.id, provider]));
      for (const extensionProvider of extension.ci_providers) {
        const provider = providers.get(extensionProvider.id);
        providers.set(extensionProvider.id, {
          id: extensionProvider.id,
          files: [...new Set([...(provider?.files ?? []), ...extensionProvider.files])],
        });
      }
      check.providers = [...providers.values()];
    }
    if (extension.ci_tools) {
      if (check.type !== 'ci_command') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add CI tools to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      const tools = new Map(check.tools.map((tool) => [tool.id, tool]));
      for (const extensionTool of extension.ci_tools) {
        const tool = tools.get(extensionTool.id);
        tools.set(extensionTool.id, {
          id: extensionTool.id,
          commands: [
            ...new Map(
              [...(tool?.commands ?? []), ...extensionTool.commands].map((command) => [
                JSON.stringify(command),
                command,
              ]),
            ).values(),
          ],
          standalone_executables: [
            ...new Set([
              ...(tool?.standalone_executables ?? []),
              ...extensionTool.standalone_executables,
            ]),
          ],
          actions: [...new Set([...(tool?.actions ?? []), ...extensionTool.actions])],
          prohibited_arguments: [
            ...new Set([
              ...(tool?.prohibited_arguments ?? []),
              ...extensionTool.prohibited_arguments,
            ]),
          ],
          prohibited_argument_sequences: [
            ...new Map(
              [
                ...(tool?.prohibited_argument_sequences ?? []),
                ...extensionTool.prohibited_argument_sequences,
              ].map((sequence) => [JSON.stringify(sequence), sequence]),
            ).values(),
          ],
          requires_final_exit_status:
            (tool?.requires_final_exit_status ?? false) || extensionTool.requires_final_exit_status,
        });
      }
      check.tools = [...tools.values()];
    }
    if (extension.ci_runtime_setups) {
      if (check.type !== 'ci_command') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add CI runtime setups to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.runtime_setups = uniqueByJson([
        ...check.runtime_setups,
        ...extension.ci_runtime_setups,
      ]);
    }
    if (extension.ci_cache_guards) {
      if (check.type !== 'ci_command') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add CI cache guards to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.cache_guards = uniqueByJson([...check.cache_guards, ...extension.ci_cache_guards]);
    }
    if (extension.harnesses) {
      if (check.type !== 'harness_config') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add harnesses to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.harnesses = mergeHarnesses(adapter.id, check.harnesses, extension.harnesses);
    }
    if (extension.permission_harnesses) {
      if (check.type !== 'harness_config') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add permission harnesses to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.permission_harnesses = mergeHarnesses(
        adapter.id,
        check.permission_harnesses,
        extension.permission_harnesses,
      );
    }
    if (extension.run_cap_harnesses) {
      if (check.type !== 'harness_config') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add run-cap harnesses to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.run_cap_harnesses = mergeHarnesses(
        adapter.id,
        check.run_cap_harnesses,
        extension.run_cap_harnesses,
      );
    }
    if (extension.containment_harnesses) {
      if (check.type !== 'containment') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add containment harnesses to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.harnesses = mergeHarnesses(
        adapter.id,
        check.harnesses,
        extension.containment_harnesses,
      );
    }
    if (extension.declarations) {
      if (check.type !== 'merge_rules') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add declaration files to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      check.declarations = [...new Set([...check.declarations, ...extension.declarations])];
    }
    if (extension.action_commands) {
      if (check.type !== 'harness_config') {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add action commands to ${control.id} evidence ${extension.evidence_index}`,
        );
      }
      for (const [action, commands] of Object.entries(extension.action_commands)) {
        check.action_commands[action] = [
          ...new Set([...(check.action_commands[action] ?? []), ...commands]),
        ];
      }
    }
  }
}

/** Findings are declared once in the benchmark; adapters add the vendor files and limits they read. */
function applyFindingExtensions(benchmark: Benchmark, adapter: DetectorAdapter): void {
  for (const extension of adapter.finding_extensions) {
    const finding = benchmark.findings?.find(({ id }) => id === extension.finding_id);
    if (!finding) {
      throw new Error(
        `Detector adapter ${adapter.id} references unknown finding ${extension.finding_id}`,
      );
    }
    finding.declarations = [...new Set([...finding.declarations, ...extension.declarations])];
    finding.ci_files = [...new Set([...finding.ci_files, ...extension.ci_files])];
    finding.guidance_limits = mergeHarnesses(
      adapter.id,
      finding.guidance_limits,
      extension.guidance_limits,
    );
    finding.guidance_entries = mergeHarnesses(
      adapter.id,
      finding.guidance_entries,
      extension.guidance_entries,
    );
    finding.tool_server_files = uniqueByJson([
      ...finding.tool_server_files,
      ...extension.tool_server_files,
    ]);
    finding.package_launchers = uniqueByJson([
      ...finding.package_launchers,
      ...extension.package_launchers,
    ]);
  }
}

type DeclaredHarness =
  Harness | PermissionHarness | RunCapHarness | ContainmentHarness | GuidanceLimit | GuidanceEntry;

function mergeHarnesses<Entry extends DeclaredHarness>(
  adapterId: string,
  current: Entry[],
  added: Entry[],
): Entry[] {
  const harnesses = new Map(current.map((harness) => [harness.id, harness]));
  for (const harness of added) {
    const existing = harnesses.get(harness.id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(harness)) {
      throw new Error(`Detector adapter ${adapterId} redefines harness ${harness.id}`);
    }
    harnesses.set(harness.id, harness);
  }
  return [...harnesses.values()];
}

function uniqueByJson<Value>(values: Value[]): Value[] {
  return [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];
}

function parseAttestationFile(rawFile: unknown, benchmarkVersion: string): AttestationFile {
  switch (benchmarkVersion) {
    case '0.1.0':
      return LegacyAttestationFileSchema.parse(rawFile);
    case '0.4.0':
      return AttestationFileV04Schema.parse(rawFile);
    case '0.5.0':
      return AttestationFileV05Schema.parse(rawFile);
    default:
      return AttestationFileSchema.parse(rawFile);
  }
}

export async function loadAttestations(
  path: string,
  benchmarkVersion: string,
  options: ArtifactLoadOptions = {},
): Promise<AttestationFile | null> {
  try {
    const rawFile = await readYaml(path);
    const artifactVersion = versionField(rawFile, 'benchmark_version');
    if (
      artifactVersion &&
      handleVersionMismatch(
        'Attestation',
        path,
        artifactVersion,
        benchmarkVersion,
        'init --force',
        options,
      )
    ) {
      return null;
    }
    const file = parseAttestationFile(rawFile, benchmarkVersion);
    if (file.benchmark_version !== benchmarkVersion) {
      throw new Error(
        `Attestation benchmark version ${file.benchmark_version} does not match ${benchmarkVersion}`,
      );
    }
    return file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function loadAgentEvidence(
  path: string,
  benchmarkVersion: string,
  options: ArtifactLoadOptions = {},
): Promise<AgentEvidenceFile | null> {
  try {
    const rawFile = await readYaml(path);
    const artifactVersion = versionField(rawFile, 'benchmark_version');
    const schemaVersion = versionField(rawFile, 'schema_version');
    const mismatchedVersion = [artifactVersion, schemaVersion].find(
      (version) => version && version !== benchmarkVersion,
    );
    if (
      mismatchedVersion &&
      handleVersionMismatch(
        'Agent evidence',
        path,
        mismatchedVersion,
        benchmarkVersion,
        'init-evidence --force',
        options,
      )
    ) {
      return null;
    }
    const file = (() => {
      if (benchmarkVersion === '0.2.0') return AgentEvidenceFileSchema.parse(rawFile);
      if (benchmarkVersion === '0.3.0') return AgentEvidenceFileV03Schema.parse(rawFile);
      if (benchmarkVersion === '0.4.0') return AgentEvidenceFileV04Schema.parse(rawFile);
      if (benchmarkVersion === '0.5.0') return AgentEvidenceFileV05Schema.parse(rawFile);
      throw new Error(`Agent evidence bundles are unsupported for benchmark ${benchmarkVersion}`);
    })();
    if (file.benchmark_version !== benchmarkVersion) {
      throw new Error(
        `Agent evidence benchmark version ${file.benchmark_version} does not match ${benchmarkVersion}`,
      );
    }
    return file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function versionField(value: unknown, field: string): string | null {
  if (!value || typeof value !== 'object' || !(field in value)) return null;
  const version = (value as Record<string, unknown>)[field];
  return typeof version === 'string' ? version : null;
}

function handleVersionMismatch(
  label: string,
  path: string,
  artifactVersion: string,
  benchmarkVersion: string,
  regenerateCommand: string,
  options: ArtifactLoadOptions,
): boolean {
  if (artifactVersion === benchmarkVersion) return false;
  const mismatch = `${label} file ${path} targets ADRB v${artifactVersion}, not v${benchmarkVersion}`;
  if (!options.ignoreVersionMismatch) {
    throw new Error(
      `${mismatch}. Regenerate it with \`agentic-scorecard ${regenerateCommand}\` or pass a v${benchmarkVersion} file.`,
    );
  }
  options.onWarning?.(
    `Ignored auto-loaded ${label.toLowerCase()} file ${path} because it targets ADRB v${artifactVersion}, not v${benchmarkVersion}. Regenerate it with \`agentic-scorecard ${regenerateCommand}\` before relying on its claims.`,
  );
  return true;
}

const ciCommandV05Versions = new Set(['0.5.0']);

function validateCiCommandExtensions(
  benchmark: Benchmark,
  controlId: string,
  check: Extract<Control['evidence'][number], { type: 'ci_command' }>,
): void {
  const usesV05Semantics =
    check.tools.some(({ commands }) =>
      commands.some(({ resolve_computed_exit_codes: resolves }) => resolves),
    ) ||
    check.tool_match_mode === 'same-workflow' ||
    check.job_required_tools.length > 0 ||
    check.job_requires_pinned_runtime ||
    check.runtime_setups.length > 0 ||
    check.cache_guards.length > 0 ||
    check.binding_declarations.length > 0 ||
    check.resolve_computed_exit_codes;
  if (usesV05Semantics && !ciCommandV05Versions.has(benchmark.version)) {
    throw new Error(
      `${controlId} uses CI evidence rules introduced in v0.5, which would change benchmark ${benchmark.version}`,
    );
  }
  const toolIds = new Set(check.tools.map(({ id }) => id));
  const unknownTool = check.job_required_tools.find((id) => !toolIds.has(id));
  if (unknownTool) {
    throw new Error(`${controlId} requires an undefined CI tool in every job: ${unknownTool}`);
  }
  const usesJobRequirements =
    check.job_required_tools.length > 0 || check.job_requires_pinned_runtime;
  if (usesJobRequirements && check.tool_match_mode !== 'same-workflow') {
    throw new Error(`${controlId} sets job requirements outside the same-workflow match mode`);
  }
  if (check.job_requires_pinned_runtime && check.runtime_setups.length === 0) {
    throw new Error(`${controlId} requires a pinned runtime without a runtime setup adapter`);
  }
}

function validateHarnessConfig(
  benchmark: Benchmark,
  controlId: string,
  check: Extract<Control['evidence'][number], { type: 'harness_config' }>,
): void {
  if (!ciCommandV05Versions.has(benchmark.version)) {
    throw new Error(
      `${controlId} uses the harness_config evidence type introduced in v0.5, which would change benchmark ${benchmark.version}`,
    );
  }
  if (check.facet === 'blocking-preflight' && check.harnesses.length === 0) {
    throw new Error(`${controlId} defines a harness_config collector without a harness adapter`);
  }
  if (check.facet === 'run-caps') validateRunCaps(controlId, check);
  if (check.facet === 'permission-rules') {
    if (check.permission_harnesses.length === 0) {
      throw new Error(
        `${controlId} defines a harness permission-rules collector without a harness adapter`,
      );
    }
    const actions = new Set((benchmark.authority_actions ?? []).map(({ id }) => id));
    const unknownAction = Object.keys(check.action_commands).find((id) => !actions.has(id));
    if (unknownAction) {
      throw new Error(
        `${controlId} maps commands for an undefined authority action: ${unknownAction}`,
      );
    }
  }
}

function validateRunCaps(
  controlId: string,
  check: Extract<Control['evidence'][number], { type: 'harness_config' }>,
): void {
  if (check.run_cap_harnesses.length === 0 || check.providers.length === 0) {
    throw new Error(
      `${controlId} defines a harness run-caps collector without harness and CI provider adapters`,
    );
  }
  if (check.round_terms.length === 0 || check.decision_terms.length === 0) {
    throw new Error(
      `${controlId} defines a harness run-caps collector without round and decision terms`,
    );
  }
}

/**
 * The authority matrix is judged once per readiness profile, so the benchmark must name its actions
 * and every profile must say which it needs and which it excludes.
 */
function validateAuthorityMatrix(benchmark: Benchmark, control: Control): void {
  if (!ciCommandV05Versions.has(benchmark.version)) {
    throw new Error(
      `${control.id} uses the authority_matrix evidence type introduced in v0.5, which would change benchmark ${benchmark.version}`,
    );
  }
  validateAuthorityActions(benchmark, control.id);
  const matrices = control.evidence.filter(({ type }) => type === 'authority_matrix');
  const others = control.evidence.filter(
    (check) =>
      check.type !== 'authority_matrix' &&
      !(check.type === 'harness_config' && check.facet === 'permission-rules'),
  );
  if (matrices.length !== 1 || others.length > 0 || control.evidence_mode !== 'all') {
    throw new Error(
      `${control.id} must combine one authority_matrix check with harness permission rules only`,
    );
  }
  if (control.allow_attestation || control.allow_agent_evidence) {
    throw new Error(
      `${control.id} takes an authority record, not a status claim or attestation, because its result is profile-bound`,
    );
  }
}

function validateAuthorityActions(benchmark: Benchmark, controlId: string): void {
  const actions = benchmark.authority_actions ?? [];
  if (actions.length === 0) {
    throw new Error(`${controlId} needs authority actions declared in the benchmark`);
  }
  const actionIds = new Set(actions.map(({ id }) => id));
  if (actionIds.size !== actions.length) {
    throw new Error('Benchmark declares duplicate authority actions');
  }
  for (const profile of benchmark.readiness_profiles) {
    if (!profile.authority) {
      throw new Error(`Profile ${profile.id} does not declare the authority actions it needs`);
    }
    const listed = [...profile.authority.needs, ...profile.authority.excludes];
    const unknown = listed.find((id) => !actionIds.has(id));
    if (unknown) throw new Error(`Profile ${profile.id} names unknown authority action ${unknown}`);
    if (new Set(listed).size !== listed.length) {
      throw new Error(`Profile ${profile.id} both needs and excludes an authority action`);
    }
  }
}

/** Later evidence rules in a published catalog would change what its historical scores mean. */
function refuseV05RulesInOlderCatalogs(benchmark: Benchmark, controls: Control[]): void {
  if (ciCommandV05Versions.has(benchmark.version)) return;
  const refuse = (subject: string) => {
    throw new Error(
      `${subject} introduced in v0.5, which would change benchmark ${benchmark.version}`,
    );
  };
  if (benchmark.findings) refuse('The benchmark declares report-only findings');
  for (const control of controls) {
    if (control.requires_method) refuse(`${control.id} requires a trend method, a rule`);
    const rule = control.evidence.map(v05RuleOf).find((found) => found !== null);
    if (rule) refuse(`${control.id} ${rule}`);
  }
}

function v05RuleOf(check: Control['evidence'][number]): string | null {
  switch (check.type) {
    case 'merge_rules':
    case 'containment':
      return `uses the ${check.type} evidence type`;
    case 'ownership_map':
      return check.covers ? 'uses ownership path coverage' : null;
    case 'content_groups':
      return check.groups.some((group) => group.allow_negated)
        ? 'counts negated statements, a rule'
        : null;
    default:
      return null;
  }
}

/** A platform record decides its check, so a status claim alone must not be able to replace it. */
function validateRecordChecks(control: Control): void {
  const recordChecks = control.evidence.filter(
    ({ type }) => type === 'merge_rules' || type === 'containment',
  );
  if (recordChecks.length === 0) return;
  const others = control.evidence.filter((check) => !recordChecks.includes(check));
  const claimable = control.allow_agent_evidence || control.allow_attestation;
  if (
    recordChecks.length > 1 ||
    control.evidence_mode !== 'all' ||
    others.some(({ type }) => type !== 'manual') ||
    claimable !== others.length > 0
  ) {
    throw new Error(
      `${control.id} must combine one platform record check with manual checks only, and accept claims only for those`,
    );
  }
}

function validateFindings(benchmark: Benchmark): void {
  const findings = benchmark.findings ?? [];
  if (new Set(findings.map(({ id }) => id)).size !== findings.length) {
    throw new Error('Benchmark declares duplicate findings');
  }
  const needs = {
    draft_skipped_check: ['declarations', 'ci_files'],
    guidance_load_limit: ['guidance_limits'],
    guidance_pointer: ['canonical_guidance', 'guidance_entries'],
    tool_server_definitions: ['tool_server_files', 'package_launchers'],
  } as const;
  for (const finding of findings) {
    const missing = needs[finding.type].find((field) => finding[field].length === 0);
    if (missing) throw new Error(`Finding ${finding.id} has no ${missing}; add an adapter`);
  }
}

export function validateCatalog(benchmark: Benchmark, controls: Control[]): void {
  refuseV05RulesInOlderCatalogs(benchmark, controls);
  validateFindings(benchmark);
  const ids = new Set<string>();
  for (const control of controls) {
    if (ids.has(control.id)) throw new Error(`Duplicate control id: ${control.id}`);
    ids.add(control.id);
    if (
      ['0.2.0', '0.3.0', '0.4.0', '0.5.0'].includes(benchmark.version) &&
      control.evidence.some(({ type }) => type === 'content_any' || type === 'content_all')
    ) {
      throw new Error(
        `${control.id} uses a legacy broad content collector in benchmark ${benchmark.version}`,
      );
    }
    const manualScopes = control.evidence
      .filter(({ type }) => type === 'manual')
      .map(({ scope }) => scope);
    const allowedAgentScopes =
      control.agent_evidence_scopes.length > 0 ? control.agent_evidence_scopes : manualScopes;
    if (control.allow_agent_evidence && allowedAgentScopes.length === 0) {
      throw new Error(`${control.id} allows agent evidence without an eligible evidence scope`);
    }
    if (!control.allow_agent_evidence && control.agent_evidence_scopes.length > 0) {
      throw new Error(`${control.id} declares agent evidence scopes but does not allow it`);
    }
    if (
      benchmark.version === '0.2.0' &&
      control.agent_evidence_scopes.some((scope) => scope === 'repository')
    ) {
      throw new Error(`${control.id} changes immutable v0.2 repository evidence semantics`);
    }
    if (
      ['0.2.0', '0.3.0', '0.4.0', '0.5.0'].includes(benchmark.version) &&
      control.allow_attestation &&
      !control.evidence.some(({ type }) => type === 'manual')
    ) {
      throw new Error(`${control.id} allows attestation for repository-detected evidence`);
    }
    if (control.evidence.some(({ type }) => type === 'authority_matrix')) {
      validateAuthorityMatrix(benchmark, control);
    }
    validateRecordChecks(control);
    if (control.evidence_mode === 'any' && control.evidence.length < 2) {
      throw new Error(`${control.id} uses alternative evidence without multiple evidence checks`);
    }
    for (const check of control.evidence) {
      if (check.type === 'content_terms' && check.min_terms > check.terms.length) {
        throw new Error(`${control.id} requires more content terms than it defines`);
      }
      if (check.type === 'ci_command' && check.providers.length === 0) {
        throw new Error(`${control.id} defines a CI command collector without a provider adapter`);
      }
      if (check.type === 'ci_command' && check.tools.length === 0) {
        throw new Error(`${control.id} defines a CI command collector without a tool adapter`);
      }
      if (check.type === 'ci_command' && check.min_tools > check.tools.length) {
        throw new Error(`${control.id} requires more CI tools than it defines`);
      }
      if (check.type === 'ci_command') validateCiCommandExtensions(benchmark, control.id, check);
      if (check.type === 'harness_config') validateHarnessConfig(benchmark, control.id, check);
      if (
        check.type === 'harness_config' &&
        check.facet === 'permission-rules' &&
        !control.evidence.some(({ type }) => type === 'authority_matrix')
      ) {
        throw new Error(`${control.id} reads harness permission rules without an authority matrix`);
      }
      if (check.type === 'content_groups') {
        const groupIds = check.groups.map(({ id }) => id);
        if (new Set(groupIds).size !== groupIds.length) {
          throw new Error(`${control.id} defines duplicate semantic evidence groups`);
        }
        if (check.min_groups > check.groups.length) {
          throw new Error(`${control.id} requires more semantic groups than it defines`);
        }
      }
    }
  }

  const benchmarkDimensions = benchmark.dimensions.map(({ id }) => id);
  if (benchmarkDimensions.join(',') !== dimensionIds.join(',')) {
    throw new Error('Benchmark dimensions must use the canonical order and complete dimension set');
  }

  for (const dimension of dimensionIds) {
    for (const level of [1, 2, 3, 4] as const) {
      const count = controls.filter(
        (control) => control.dimension === dimension && control.level === level,
      ).length;
      if (count === 0) throw new Error(`Dimension ${dimension} has no level ${level} control`);
    }
  }
}
