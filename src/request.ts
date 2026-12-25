import { stringify } from 'yaml';

import {
  containmentComponents,
  type AssessmentReport,
  type Benchmark,
  type Control,
  type EvidenceCheck,
} from './schema.js';

/**
 * Says what an agent or an accountable owner still has to supply for one repository: the controls
 * that accept a claim, and since v0.5 the structured records the scanner judges by itself.
 */
export type RecordKind = 'sessions' | 'authority' | 'merge_rules' | 'containment';

export interface RecordDates {
  collectedAt: Date;
  expiresAt: Date;
}

const recordRequests: Record<RecordKind, string> = {
  sessions:
    'Add a `sessions` record of what one agent session really ran with. Committed harness settings stay declared defaults without it.',
  authority: 'Add the `authority` record. A status claim is refused for this control.',
  merge_rules:
    'Add a `merge_rules` record for the branch the tracked contract names, next to the status claim. Neither is enough alone.',
  containment:
    'Add one `containment` record for each environment agents run in, named as the guidance names it. A status claim is refused for this control.',
};

const methodRequest =
  'A `met` claim needs a `method`: reference, denominator, exclusions, failure_classes, unclassified_results, corrections, trial_count, grader and infrastructure_failures. Give references and definitions, never pull-request text, prompts or log content.';

/** The records a control is judged from, whatever claims it also accepts. */
export function recordKinds(control: Control): RecordKind[] {
  const kinds = control.evidence.flatMap((check): RecordKind[] => {
    switch (check.type) {
      case 'authority_matrix':
        return ['authority'];
      case 'merge_rules':
      case 'containment':
        return [check.type];
      case 'harness_config':
        return check.facet === 'run-caps' ? [] : ['sessions'];
      default:
        return [];
    }
  });
  return [...new Set(kinds)];
}

export function manualCheckOf(
  control: Control,
): Extract<EvidenceCheck, { type: 'manual' }> | undefined {
  return control.evidence.find(
    (check): check is Extract<EvidenceCheck, { type: 'manual' }> => check.type === 'manual',
  );
}

/** Builds the human-readable request that belongs to an empty agent evidence bundle. */
export function evidenceRequest(
  benchmark: Benchmark,
  controls: Control[],
  baseline: Pick<AssessmentReport, 'controls'>,
  target: { repository: string; git_head: string | null },
  dates: RecordDates,
): string {
  const statuses = new Map(baseline.controls.map(({ id, status }) => [id, status]));
  const requested = controls.filter((control) => {
    const status = statuses.get(control.id);
    if (status === undefined || status === 'met' || status === 'not_applicable') return false;
    // Without a claim path only an unresolved result can change, and only through a record.
    return (
      control.allow_agent_evidence || (status === 'unknown' && recordKinds(control).length > 0)
    );
  });
  const kinds = [...new Set(requested.flatMap(recordKinds))];
  return [
    `# ADRB v${benchmark.version} evidence request`,
    '',
    `- Repository: ${target.repository}`,
    `- Git commit: ${target.git_head ?? 'unavailable'}`,
    `- Benchmark: ${benchmark.version}`,
    '',
    'Repository claims may cite only tracked paths from the bound commit and remain agent-collected, not repository-detected. Obtain authorization before accessing connected systems. Use read-only, least-privileged tools. Add only attempted claims to the bundle; partial or inconclusive evidence remains `unknown`. Never paste source excerpts, secrets, prompts, personal data, or raw sensitive content.',
    '',
    ...requested.flatMap(controlRequest),
    ...(kinds.length > 0 ? recordSection(benchmark, kinds, dates) : []),
  ].join('\n');
}

function controlRequest(control: Control): string[] {
  const manualCheck = manualCheckOf(control);
  const prompts = control.evidence.flatMap((check) => ('prompt' in check ? [check.prompt] : []));
  const scopes =
    control.agent_evidence_scopes.length > 0
      ? control.agent_evidence_scopes
      : [manualCheck?.scope ?? control.evidence[0]?.scope ?? 'organization'];
  return [
    `## ${control.id} — ${control.title}`,
    '',
    `- Scope: ${scopes.join(', ')}`,
    `- Request: ${prompts.length > 0 ? prompts.join(' ') : control.outcome}`,
    ...recordKinds(control).map((kind) => `- Record: ${recordRequests[kind]}`),
    ...(control.requires_method ? [`- Method: ${methodRequest}`] : []),
    `- Risk: ${control.risk}`,
    '',
  ];
}

function recordSection(benchmark: Benchmark, kinds: RecordKind[], dates: RecordDates): string[] {
  return [
    '## Record formats',
    '',
    'Copy the records you can establish into the bundle, next to `claims`, and replace every example value. Leave out a record you could not collect. Records hold names, states and references, never credential values.',
    '',
    '```yaml',
    stringify(recordExamples(benchmark, kinds, 'agent-collected', dates)).trimEnd(),
    '```',
    '',
  ];
}

/** Commented guidance below a generated attestation file; empty for catalogs without records. */
export function attestationNotes(
  benchmark: Benchmark,
  controls: Control[],
  dates: RecordDates,
): string {
  const kinds = [...new Set(controls.flatMap(recordKinds))];
  const examples = recordExamples(benchmark, kinds, 'attested', dates);
  const lines = [
    ...(controls.some((control) => control.requires_method)
      ? [`Level 4 controls. ${methodRequest}`]
      : []),
    ...(Object.keys(examples).length > 0
      ? [
          'Some controls are judged from records instead of a status. Uncomment a record only when you can vouch for it, replace every example value, and never write a credential.',
          ...stringify(examples).trimEnd().split('\n'),
        ]
      : []),
  ];
  return lines.map((line) => `# ${line}\n`).join('');
}

/** Example records in the shape each file accepts; every state is `unknown` until it is replaced. */
export function recordExamples(
  benchmark: Benchmark,
  kinds: RecordKind[],
  side: 'agent-collected' | 'attested',
  { collectedAt, expiresAt }: RecordDates,
): Record<string, unknown> {
  const collected = {
    collected_at: collectedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
  };
  const provenance =
    side === 'agent-collected'
      ? { references: ['TODO: durable reference'], ...collected }
      : {
          evidence: 'TODO: durable reference',
          owner: 'TODO',
          reviewed_at: collectedAt.toISOString().slice(0, 10),
          expires_at: expiresAt.toISOString().slice(0, 10),
        };
  const examples: Record<RecordKind, unknown> = {
    sessions: [
      {
        entry_path: 'interactive',
        project_settings_trusted: false,
        effective_hooks: [],
        effective_permission_rules: { allow: [], ask: [], deny: [] },
        ...collected,
      },
    ],
    authority: {
      agent_identity: 'TODO name of the agent identity',
      actions: Object.fromEntries(
        (benchmark.authority_actions ?? []).map(({ id }) => [id, 'unknown']),
      ),
      ...provenance,
    },
    merge_rules: [
      {
        branch: 'main',
        required_checks: ['TODO: name of a required check'],
        required_approvals: 0,
        drift_check: { enabled: false, last_success: null },
        ...provenance,
      },
    ],
    containment: [
      {
        environment: 'TODO: one agent environment',
        components: Object.fromEntries(
          containmentComponents.map((component) => [
            component,
            {
              state: 'unknown',
              enforcement: 'committed-settings',
              enforced_by: 'TODO: what enforces it',
            },
          ]),
        ),
        ...provenance,
      },
    ],
  };
  return Object.fromEntries(
    kinds
      .filter((kind) => side === 'agent-collected' || kind !== 'sessions')
      .map((kind) => [kind, examples[kind]]),
  );
}
