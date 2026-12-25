import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  AssessmentReport,
  AgentEvidenceFile,
  AssessmentScope,
  AttestationFile,
  AttestedAuthority,
  Benchmark,
  CollectedAuthority,
  CollectedRecord,
  ContainmentRecord,
  Control,
  ControlResult,
  DimensionId,
  HarnessSession,
  DimensionResult,
  Level,
  MergeRulesRecord,
  ProfileResult,
} from './schema.js';
import { hasTokenPrefix, looksLikeCredential } from './authority.js';
import {
  evaluateControl,
  repositoryFileReader,
  type AuthorityContext,
  type ActiveRecords,
  type PlatformRecords,
} from './evidence.js';
import { evaluateFindings } from './findings.js';
import {
  createRepositoryContext,
  normalizeRepositoryTarget,
  repositoryEvidenceTarget,
  type RepositoryContext,
} from './repository.js';

function controlPasses(control: ControlResult): boolean {
  return control.status === 'met' || control.status === 'not_applicable';
}

function usesModernEvidence(version: string): version is '0.3.0' | '0.4.0' | '0.5.0' {
  return version === '0.3.0' || version === '0.4.0' || version === '0.5.0';
}

function usesTargetedAttestations(version: string): boolean {
  return version === '0.4.0' || version === '0.5.0';
}

function reportSchemaVersion(version: string): AssessmentReport['schema_version'] {
  if (usesModernEvidence(version)) {
    return version;
  }
  return '0.2.0';
}

function dimensionScore(controls: ControlResult[], dimension: DimensionId): Level {
  let score: Level = 0;
  for (const level of [1, 2, 3, 4] as const) {
    const atLevel = controls.filter(
      (control) => control.dimension === dimension && control.level === level,
    );
    if (atLevel.length === 0 || !atLevel.every(controlPasses)) break;
    score = level;
  }
  return score;
}

/** Hook and permission settings score only once a session record confirms they were in effect. */
function scoresFromTrackedFiles(check: Control['evidence'][number]): boolean {
  const needsSession = check.type === 'harness_config' && check.facet !== 'run-caps';
  return check.scope === 'repository' && !needsSession;
}

function isRepositoryDetectable(control: Control): boolean {
  const repositoryChecks = control.evidence.filter(scoresFromTrackedFiles);
  return control.evidence_mode === 'any'
    ? repositoryChecks.length > 0
    : repositoryChecks.length === control.evidence.length;
}

function repositoryScore(
  catalog: Control[],
  results: ControlResult[],
  dimensions: Benchmark['dimensions'],
): { achieved: number; ceiling: number; percentage: number } {
  let achieved = 0;
  let ceiling = 0;
  const resultsById = new Map(results.map((result) => [result.id, result]));

  for (const { id: dimension } of dimensions) {
    let dimensionAchieved: Level = 0;
    let dimensionCeiling: Level = 0;
    let achievedOpen = true;
    let ceilingOpen = true;

    for (const level of [1, 2, 3, 4] as const) {
      const controlsAtLevel = catalog.filter(
        (control) => control.dimension === dimension && control.level === level,
      );
      const repositoryDetectable = controlsAtLevel.every(isRepositoryDetectable);
      if (ceilingOpen && repositoryDetectable) {
        dimensionCeiling = level;
      } else {
        ceilingOpen = false;
      }

      const repositoryEstablished = controlsAtLevel.every((control) => {
        const result = resultsById.get(control.id);
        return result?.status === 'met' && result.confidence === 'repository-detected';
      });
      if (achievedOpen && repositoryDetectable && repositoryEstablished) {
        dimensionAchieved = level;
      } else {
        achievedOpen = false;
      }
    }

    achieved += dimensionAchieved;
    ceiling += dimensionCeiling;
  }

  return {
    achieved,
    ceiling,
    percentage: ceiling === 0 ? 0 : Math.round((achieved / ceiling) * 100),
  };
}

/**
 * A profile-bound control (ADRB-SEC-008) carries a result for every profile; each profile's floor
 * check uses its own result, so a pass for one profile never carries over to another.
 */
function profileControls(controls: ControlResult[], profileId: string): ControlResult[] {
  return controls.map((control) => {
    const bound = control.authority?.profiles.find(({ id }) => id === profileId);
    return bound ? { ...control, status: bound.status, confidence: bound.confidence } : control;
  });
}

function assessProfiles(benchmark: Benchmark, allControls: ControlResult[]): ProfileResult[] {
  return benchmark.readiness_profiles.map((profile) => {
    const controls = profileControls(allControls, profile.id);
    const blockers = benchmark.dimensions.flatMap(({ id }) => {
      const actual = dimensionScore(controls, id);
      const required = profile.floors[id];
      if (actual >= required) return [];
      return [
        {
          dimension: id,
          actual,
          required,
          control_ids: controls
            .filter(
              (control) =>
                control.dimension === id && control.level <= required && !controlPasses(control),
            )
            .map(({ id: controlId }) => controlId),
        },
      ];
    });
    const requiredControls = controls.filter(
      (control) => control.level <= profile.floors[control.dimension] && controlPasses(control),
    );
    return {
      id: profile.id,
      title: profile.title,
      passed: blockers.length === 0,
      blockers,
      ...(usesModernEvidence(benchmark.version)
        ? {
            evidence_dependencies: {
              agent_collected: requiredControls.filter(
                ({ confidence }) => confidence === 'agent-collected',
              ).length,
              attested: requiredControls.filter(({ confidence }) => confidence === 'attested')
                .length,
            },
          }
        : {}),
    };
  });
}

interface Baseline {
  controls: ControlResult[];
  authority: AuthorityContext | null;
  records: PlatformRecords;
}

/** What limits how far the result can be reproduced or read as a whole. */
function evidenceWarnings(
  context: RepositoryContext,
  scope: AssessmentScope,
  { controls, authority, records }: Baseline,
): string[] {
  const warnings: string[] = [];
  if (scope === 'tracked' && context.metadata.tracked_tree_dirty) {
    warnings.push(
      'Tracked assessment includes uncommitted tracked-file contents, so the result is not reproducible from git_head alone. Use a clean worktree before comparing scores or collecting agent evidence.',
    );
  }
  if (isRepositoryOnlyBaseline(controls, authority, records)) {
    warnings.push(
      'Repository-only baseline: no active agent-collected or human-attested evidence was supplied. Platform, organization, and outcome evidence remains unresolved until authorized evidence is collected with init-evidence or supplied by accountable owners.',
    );
  }
  return warnings;
}

export async function assess(
  repo: string,
  benchmark: Benchmark,
  catalog: Control[],
  profileId: string,
  options: {
    scope?: AssessmentScope;
    attestations?: AttestationFile | null;
    agentEvidence?: AgentEvidenceFile | null;
    now?: Date;
    excludedPaths?: string[];
    warnings?: string[];
  } = {},
): Promise<AssessmentReport> {
  const profile = benchmark.readiness_profiles.find(({ id }) => id === profileId);
  if (!profile) {
    throw new Error(
      `Unknown profile ${profileId}. Choose: ${benchmark.readiness_profiles.map(({ id }) => id).join(', ')}`,
    );
  }

  const scope = options.scope ?? 'tracked';
  const now = options.now ?? new Date();
  const modernEvidence = usesModernEvidence(benchmark.version);
  const schemaVersion = reportSchemaVersion(benchmark.version);
  const context = await createRepositoryContext(repo, scope, options.excludedPaths);
  validateAttestations(benchmark, catalog, context, options.attestations ?? null, now);
  await validateAgentEvidence(benchmark, catalog, context, options.agentEvidence ?? null, now);

  const authority = authorityContext(benchmark, profileId, options);
  const records = platformRecords(options, now);
  const controls = await Promise.all(
    catalog.map(async (control) =>
      evaluateControl(
        context,
        control,
        options.attestations ?? null,
        options.agentEvidence?.claims[control.id] ?? null,
        now,
        { sessions: harnessSessions(options.agentEvidence ?? null), authority, records },
      ),
    ),
  );
  const findings = benchmark.findings
    ? await evaluateFindings(
        benchmark.findings,
        repositoryFileReader(context),
        records.mergeRules.records,
      )
    : undefined;
  const warnings = [...(options.warnings ?? [])];
  if (modernEvidence) {
    warnings.push(...evidenceWarnings(context, scope, { controls, authority, records }));
  }
  const dimensions: DimensionResult[] = benchmark.dimensions.map(({ id, title }) => {
    const dimensionControls = controls.filter((control) => control.dimension === id);
    return {
      id,
      title,
      score: dimensionScore(controls, id),
      controls_met: dimensionControls.filter(controlPasses).length,
      controls_total: dimensionControls.length,
    };
  });
  const profiles = assessProfiles(benchmark, controls);
  const total = dimensions.reduce((sum, { score }) => sum + score, 0);
  const repository = modernEvidence
    ? repositoryScore(catalog, controls, benchmark.dimensions)
    : undefined;
  const highestProfile = [...profiles].reverse().find(({ passed }) => passed)?.id ?? null;
  const targetPassed = profiles.find(({ id }) => id === profileId)?.passed ?? false;

  return {
    schema_version: schemaVersion,
    benchmark: { id: benchmark.id, version: benchmark.version },
    target: {
      repository: repo,
      profile: profileId,
      scope,
      git_head: context.metadata.git_head,
      git_remote: context.metadata.git_remote,
      working_tree_dirty: context.metadata.working_tree_dirty,
    },
    assessed_at: now.toISOString(),
    ...(modernEvidence ? { warnings } : {}),
    score: {
      total,
      maximum: 40,
      percentage: Math.round((total / 40) * 100),
      ...(repository ? { repository } : {}),
    },
    evidence_summary: {
      repository_detected: controls.filter(
        ({ confidence, status }) => confidence === 'repository-detected' && status === 'met',
      ).length,
      agent_collected: controls.filter(
        ({ confidence, status }) => confidence === 'agent-collected' && status === 'met',
      ).length,
      attested: controls.filter(
        ({ confidence, status }) => confidence === 'attested' && status === 'met',
      ).length,
      unmet: controls.filter(({ status }) => status === 'not_met').length,
      unknown: controls.filter(({ status }) => status === 'unknown').length,
      ...(modernEvidence
        ? {
            resolved: controls.filter(({ status }) => status !== 'unknown').length,
            total: controls.length,
          }
        : {}),
    },
    dimensions,
    controls,
    ...(findings ? { findings } : {}),
    profiles,
    readiness: { highest_profile: highestProfile, target_passed: targetPassed },
    limitations: [
      scope === 'tracked'
        ? 'Tracked mode considers only Git-tracked paths, using current working-tree contents; uncommitted edits to tracked files can affect the result.'
        : 'Workspace mode includes untracked local files and is provisional; do not compare it directly with tracked-mode reports.',
      'Repository-detected evidence proves a qualifying artifact match, not consistent practice or external enforcement.',
      ...(modernEvidence
        ? [
            'Repository-detected progress uses only deterministic offline evidence and its attainable ceiling; it is explanatory and does not replace the normative score or readiness floors.',
            'Agent-collected repository evidence is semantic, target-bound, and source-backed but is not independently verified or relabelled as repository-detected.',
          ]
        : []),
      'Agent-collected evidence and human attestations are reported separately and are not independently verified.',
      ...(findings
        ? [
            'Report-only findings are observations from tracked files. They never change a control, the score or a readiness floor.',
          ]
        : []),
      'This assessment does not grant production access, deployment authority, or certification.',
    ],
  };
}

function validateAttestations(
  benchmark: Benchmark,
  catalog: Control[],
  context: RepositoryContext,
  attestations: AttestationFile | null,
  now: Date,
): void {
  if (!attestations || !usesTargetedAttestations(benchmark.version)) return;
  if (attestations.benchmark_version !== benchmark.version) {
    throw new Error(
      `Attestation benchmark ${attestations.benchmark_version} does not match ${benchmark.version}`,
    );
  }
  const expectedTarget = normalizeRepositoryTarget(
    repositoryEvidenceTarget(context.metadata).repository,
  );
  if (!attestations.target) {
    throw new Error(`ADRB v${benchmark.version} attestations require a repository target`);
  }
  if (normalizeRepositoryTarget(attestations.target.repository) !== expectedTarget) {
    throw new Error('Attestation target does not match the assessed repository');
  }
  if (attestations.authority) validateAttestedAuthority(benchmark, attestations.authority, now);
  validateAttestedRecords(attestations, now);
  rejectRecordOnlyAttestations(catalog, attestations);
  const controlIds = new Set(catalog.map(({ id }) => id));
  for (const [controlId, attestation] of Object.entries(attestations.attestations)) {
    if (!/^ADRB-[A-Z]{3}-\d{3}$/.test(controlId)) {
      throw new Error(`Attestation uses malformed control ID ${controlId}`);
    }
    if (!controlIds.has(controlId)) {
      throw new Error(`Attestation references unknown control ${controlId}`);
    }
    if (new Date(`${attestation.reviewed_at}T00:00:00.000Z`) > now) {
      throw new Error(`${controlId} has a future review date`);
    }
    if (
      attestation.status !== 'unknown' &&
      [attestation.owner, attestation.evidence].some((value) => /^\s*TODO(?:\b|:)/i.test(value))
    ) {
      throw new Error(`${controlId} contains unresolved TODO attestation evidence`);
    }
  }
}

/** No supplied evidence is active while a control still needs evidence from outside the repository. */
function isRepositoryOnlyBaseline(
  controls: ControlResult[],
  authority: AuthorityContext | null,
  records: PlatformRecords,
): boolean {
  const hasActiveSupplementalEvidence =
    authority?.collected != null ||
    authority?.attested != null ||
    records.mergeRules.source !== null ||
    records.containment.source !== null ||
    controls.some(
      ({ agent_evidence: agentEvidence, attestation, evidence }) =>
        agentEvidence !== null ||
        attestation !== null ||
        evidence.some(({ confirmed_by: confirmedBy }) => confirmedBy !== undefined),
    );
  if (hasActiveSupplementalEvidence) return false;
  return controls.some(
    ({ evidence, status }) =>
      (status === 'unknown' || status === 'not_met') &&
      evidence.some(({ scope }) => ['platform', 'organization', 'outcome'].includes(scope)),
  );
}

function harnessSessions(evidence: AgentEvidenceFile | null): HarnessSession[] {
  return evidence && 'sessions' in evidence ? evidence.sessions : [];
}

function collectedAuthority(evidence: AgentEvidenceFile | null): CollectedAuthority | null {
  return evidence && 'authority' in evidence ? (evidence.authority ?? null) : null;
}

function collectedRecords(evidence: AgentEvidenceFile): CollectedRecord[] {
  if (!('sessions' in evidence)) return [];
  return [...(evidence.merge_rules ?? []), ...(evidence.containment ?? [])];
}

function authorityContext(
  benchmark: Benchmark,
  profileId: string,
  options: { attestations?: AttestationFile | null; agentEvidence?: AgentEvidenceFile | null },
): AuthorityContext | null {
  if (!benchmark.authority_actions) return null;
  return {
    actions: benchmark.authority_actions,
    profiles: benchmark.readiness_profiles,
    targetProfile: profileId,
    collected: collectedAuthority(options.agentEvidence ?? null),
    attested: options.attestations?.authority ?? null,
  };
}

/** Active records of one kind: every one must agree, whichever side it came from. */
function activeRecords<Entry>(
  collected: (Entry & { expires_at: string; references: string[] })[] | undefined,
  attested: (Entry & { expires_at: string; evidence: string })[] | undefined,
  now: Date,
): ActiveRecords<Entry> {
  const active = ({ expires_at: expiry }: { expires_at: string }) => new Date(expiry) >= now;
  const fromCollector = (collected ?? []).filter(active);
  const fromOwner = (attested ?? []).filter(active);
  const collectedOnly = fromCollector.length > 0 ? 'agent-collected' : null;
  return {
    records: [...fromCollector, ...fromOwner],
    // A result that rests partly on an owner's statement is no stronger than that statement.
    source: fromOwner.length > 0 ? 'attested' : collectedOnly,
    references: [
      ...fromCollector.flatMap(({ references }) => references),
      ...fromOwner.map(({ evidence }) => evidence),
    ],
  };
}

function platformRecords(
  options: { attestations?: AttestationFile | null; agentEvidence?: AgentEvidenceFile | null },
  now: Date,
): PlatformRecords {
  const evidence = options.agentEvidence ?? null;
  const collected = evidence && 'sessions' in evidence ? evidence : null;
  return {
    mergeRules: activeRecords<MergeRulesRecord>(
      collected?.merge_rules,
      options.attestations?.merge_rules,
      now,
    ),
    containment: activeRecords<ContainmentRecord>(
      collected?.containment,
      options.attestations?.containment,
      now,
    ),
  };
}

function validateAttestedRecords(attestations: AttestationFile, now: Date): void {
  const records = [...(attestations.merge_rules ?? []), ...(attestations.containment ?? [])];
  for (const record of records) {
    const label = `The attested ${recordLabel(record)}`;
    refuseCredentials(label, record);
    if (new Date(`${record.reviewed_at}T00:00:00.000Z`) > now) {
      throw new Error(`${label} has a future review date`);
    }
    if ([record.owner, record.evidence].some((value) => /^\s*TODO(?:\b|:)/i.test(value))) {
      throw new Error(`${label} contains unresolved TODO evidence`);
    }
  }
}

function validateCollectedRecords(records: CollectedRecord[], now: Date): void {
  for (const record of records) {
    const label = `The agent-collected ${recordLabel(record)}`;
    refuseCredentials(label, record);
    if (new Date(record.collected_at) > new Date(record.expires_at)) {
      throw new Error(`${label} expires before it was collected`);
    }
    if (new Date(record.collected_at) > now) {
      throw new Error(`${label} has a future collection timestamp`);
    }
    if (record.references.some((reference) => reference.startsWith('TODO'))) {
      throw new Error(`${label} contains unresolved TODO evidence`);
    }
  }
}

function validateSessions(sessions: HarnessSession[], now: Date): void {
  for (const session of sessions) {
    if (looksLikeCredential(session.entry_path)) {
      throw new Error('A session record must name its entry path, never a credential value');
    }
    const label = `The session record for ${session.entry_path}`;
    if (new Date(session.collected_at) > new Date(session.expires_at)) {
      throw new Error(`${label} expires before it was collected`);
    }
    if (new Date(session.collected_at) > now) {
      throw new Error(`${label} has a future collection timestamp`);
    }
  }
}

/** Names a record in an error, without repeating a name that may be a credential. */
function recordLabel(record: MergeRulesRecord | ContainmentRecord): string {
  if ('branch' in record) {
    const name = hasTokenPrefix(record.branch) ? '' : ` for ${record.branch}`;
    return `merge-rules record${name}`;
  }
  const name = looksLikeCredential(record.environment) ? '' : ` for ${record.environment}`;
  return `containment record${name}`;
}

/** Records name branches, checks, environments and boundaries; reports print those names. */
function refuseCredentials(label: string, record: MergeRulesRecord | ContainmentRecord): void {
  if ('branch' in record) {
    if ([record.branch, ...record.required_checks].some(hasTokenPrefix)) {
      throw new Error(`${label} must name branches and checks, never a credential value`);
    }
    return;
  }
  if (looksLikeCredential(record.environment)) {
    throw new Error(`${label} must name the environment, never a credential value`);
  }
  const stated = Object.values(record.components).flatMap(({ enforced_by: name, detail }) => [
    name,
    detail ?? '',
  ]);
  if (stated.flatMap((text) => text.split(/\s+/)).some(looksLikeCredential)) {
    throw new Error(`${label} must describe containment, never carry a credential value`);
  }
}

/** These controls are judged from a structured record, never from a status attestation. */
function rejectRecordOnlyAttestations(catalog: Control[], attestations: AttestationFile): void {
  const profileBound = catalog.find(
    ({ id, evidence }) =>
      id in attestations.attestations && evidence.some(({ type }) => type === 'authority_matrix'),
  );
  if (profileBound) {
    throw new Error(
      `${profileBound.id} is judged per profile from the authority record; attest the authority record instead of a status`,
    );
  }
  const recordOnly = catalog.find(
    ({ id, evidence }) =>
      id in attestations.attestations && evidence.every(({ type }) => type === 'containment'),
  );
  if (recordOnly) {
    throw new Error(
      `${recordOnly.id} is judged from containment records; attest a containment record instead of a status`,
    );
  }
}

function validateAttestedAuthority(
  benchmark: Benchmark,
  authority: AttestedAuthority,
  now: Date,
): void {
  validateAuthorityRecord(benchmark, 'The attested authority record', authority);
  if (new Date(`${authority.reviewed_at}T00:00:00.000Z`) > now) {
    throw new Error('The attested authority record has a future review date');
  }
  if ([authority.owner, authority.evidence].some((value) => /^\s*TODO(?:\b|:)/i.test(value))) {
    throw new Error('The attested authority record contains unresolved TODO evidence');
  }
}

function validateCollectedAuthority(
  benchmark: Benchmark,
  authority: CollectedAuthority,
  now: Date,
): void {
  validateAuthorityRecord(benchmark, 'The agent-collected authority record', authority);
  if (new Date(authority.collected_at) > new Date(authority.expires_at)) {
    throw new Error('The agent-collected authority record expires before it was collected');
  }
  if (new Date(authority.collected_at) > now) {
    throw new Error('The agent-collected authority record has a future collection timestamp');
  }
  if (authority.references.some((reference) => reference.startsWith('TODO'))) {
    throw new Error('The agent-collected authority record contains unresolved TODO evidence');
  }
}

/** Authority records name actions the benchmark declares and identities, never credentials. */
function validateAuthorityRecord(
  benchmark: Benchmark,
  label: string,
  record: { agent_identity: string; actions: Record<string, unknown> },
): void {
  const actions = new Set((benchmark.authority_actions ?? []).map(({ id }) => id));
  if (actions.size === 0) {
    throw new Error(`ADRB v${benchmark.version} does not define authority actions for ${label}`);
  }
  const unknown = Object.keys(record.actions).find((action) => !actions.has(action));
  if (unknown) throw new Error(`${label} names unknown authority action ${unknown}`);
  if (looksLikeCredential(record.agent_identity)) {
    throw new Error(`${label} must name the agent identity, never a credential value`);
  }
}

async function validateAgentEvidence(
  benchmark: Benchmark,
  catalog: Control[],
  context: RepositoryContext,
  evidence: AgentEvidenceFile | null,
  now: Date,
): Promise<void> {
  if (!evidence) return;
  if (evidence.benchmark_version !== benchmark.version) {
    throw new Error(
      `Agent evidence benchmark ${evidence.benchmark_version} does not match ${benchmark.version}`,
    );
  }
  const expectedTarget = repositoryEvidenceTarget(context.metadata);
  if (evidence.target.repository !== expectedTarget.repository) {
    throw new Error('Agent evidence target does not match the assessed repository');
  }
  if (evidence.target.git_head !== expectedTarget.git_head) {
    throw new Error(
      `Agent evidence commit ${evidence.target.git_head ?? 'unavailable'} does not match ${expectedTarget.git_head ?? 'an unavailable Git commit'}`,
    );
  }
  if (usesModernEvidence(benchmark.version) && context.metadata.tracked_tree_dirty) {
    throw new Error(
      `ADRB v${benchmark.version} agent evidence requires tracked files to match the bound commit`,
    );
  }

  const controls = new Map(catalog.map((control) => [control.id, control]));
  const authority = collectedAuthority(evidence);
  if (authority) validateCollectedAuthority(benchmark, authority, now);
  const records = collectedRecords(evidence);
  validateCollectedRecords(records, now);
  validateSessions(harnessSessions(evidence), now);
  if (
    (Object.keys(evidence.claims).length > 0 ||
      harnessSessions(evidence).length > 0 ||
      records.length > 0 ||
      authority !== null) &&
    (evidence.collector.name.startsWith('TODO') || evidence.collector.version.startsWith('TODO'))
  ) {
    throw new Error(
      'Agent evidence with claims, sessions or records must identify the collector name and version',
    );
  }
  for (const [controlId, claim] of Object.entries(evidence.claims)) {
    const control = controls.get(controlId);
    if (!control) throw new Error(`Agent evidence references unknown control ${controlId}`);
    if (!control.allow_agent_evidence) {
      throw new Error(`${controlId} does not permit agent-collected evidence`);
    }
    const manualScopes = control.evidence
      .filter(({ type }) => type === 'manual')
      .map(({ scope: evidenceScope }) => evidenceScope);
    const allowedScopes =
      control.agent_evidence_scopes.length > 0 ? control.agent_evidence_scopes : manualScopes;
    if (!allowedScopes.includes(claim.scope)) {
      throw new Error(`${controlId} does not accept ${claim.scope} evidence`);
    }
    if (claim.scope === 'repository') {
      if (context.includedPaths === null) {
        throw new Error(
          `${controlId} uses repository-scoped agent evidence, which requires --scope tracked`,
        );
      }
      for (const reference of claim.references) {
        const parsedReference = repositoryReference(reference);
        if (
          !parsedReference ||
          !context.includedPaths.has(parsedReference.path) ||
          context.excludedPaths.has(parsedReference.path)
        ) {
          throw new Error(`${controlId} references an unavailable tracked path: ${reference}`);
        }
        if (parsedReference.lines) {
          const contents = await readFile(
            join(context.metadata.root, parsedReference.path),
            'utf8',
          );
          const lineCount = countLines(contents);
          if (
            parsedReference.lines.start < 1 ||
            parsedReference.lines.end < parsedReference.lines.start
          ) {
            throw new Error(`${controlId} references an invalid line range: ${reference}`);
          }
          if (parsedReference.lines.end > lineCount) {
            throw new Error(
              `${controlId} references lines beyond ${parsedReference.path}'s ${lineCount} lines: ${reference}`,
            );
          }
        }
      }
    }
    if (new Date(claim.collected_at) > new Date(claim.expires_at)) {
      throw new Error(`${controlId} expires before it was collected`);
    }
    if (new Date(claim.collected_at) > now) {
      throw new Error(`${controlId} has a future collection timestamp`);
    }
    if (
      claim.summary.startsWith('TODO') ||
      claim.references.some((reference) => reference.startsWith('TODO'))
    ) {
      throw new Error(`${controlId} contains unresolved TODO evidence`);
    }
  }
}

function repositoryReference(reference: string): {
  path: string;
  lines: { start: number; end: number } | null;
} | null {
  if (!reference.startsWith('repo:')) return null;
  const withoutPrefix = reference.slice('repo:'.length);
  const lineMatch = withoutPrefix.match(/#L(\d+)(?:-L?(\d+))?$/);
  const path = lineMatch ? withoutPrefix.slice(0, lineMatch.index) : withoutPrefix;
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('#') ||
    path.includes('\\') ||
    path.split('/').some((part) => part === '..' || part === '.')
  ) {
    return null;
  }
  const start = lineMatch ? Number(lineMatch[1]) : null;
  const end = lineMatch ? Number(lineMatch[2] ?? lineMatch[1]) : null;
  return {
    path,
    lines: start === null || end === null ? null : { start, end },
  };
}

function countLines(contents: string): number {
  if (contents.length === 0) return 0;
  const lines = contents.split('\n').length;
  return contents.endsWith('\n') ? lines - 1 : lines;
}
