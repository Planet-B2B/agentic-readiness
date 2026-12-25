import { describe, expect, it } from 'vitest';

import { evaluateContainment } from '../src/containment.js';
import { evaluateMergeRules } from '../src/mergerules.js';
import { ownershipCoverage, ownsPath } from '../src/ownership.js';
import type { ContainmentHarness, ContainmentRecord, MergeRulesRecord } from '../src/schema.js';

describe('ownership coverage', () => {
  const paths = ['.claude/settings.json', 'AGENTS.md', 'packages/api/AGENTS.md'];
  const unowned = (text: string, path = 'CODEOWNERS') =>
    ownershipCoverage([{ path, text }], paths).unowned;

  it.each([
    ['*', 'any/file.md', true],
    ['AGENTS.md', 'packages/api/AGENTS.md', true],
    ['/AGENTS.md', 'packages/api/AGENTS.md', false],
    ['/.claude/', '.claude/hooks/check.sh', true],
    ['.claude', '.claude/settings.json', true],
    ['/.claude/*', '.claude/hooks/check.sh', false],
    ['/.claude/**', '.claude/hooks/check.sh', true],
    ['**/AGENTS.md', 'AGENTS.md', true],
    ['packages/*/AGENTS.md', 'packages/api/AGENTS.md', true],
    ['packages/*/AGENTS.md', 'packages/api/src/AGENTS.md', false],
    ['*.md', 'docs/guide.md', true],
    ['AGENTS.md/', 'AGENTS.md', false],
    ['docs/', 'src/docs/guide.md', true],
  ])('matches %s against %s as %s', (pattern, path, expected) => {
    expect(ownsPath(pattern, path)).toBe(expected);
  });

  it('lets the last matching rule decide, including one without an owner', () => {
    expect(unowned('* @acme/platform\n')).toEqual([]);
    expect(unowned('* @acme/platform\n/.claude/\n')).toEqual(['.claude/settings.json']);
    expect(unowned('/.claude/\n* @acme/platform\n')).toEqual([]);
    expect(unowned('* @acme/platform\nAGENTS.md not-an-owner\n')).toEqual([
      'AGENTS.md',
      'packages/api/AGENTS.md',
    ]);
  });

  it('does not count template owners or commented-out rules', () => {
    expect(unowned('* @your-team\n')).toEqual(paths);
    expect(unowned('* @org/team\n')).toEqual(paths);
    expect(unowned('* owner@example.com\n')).toEqual(paths);
    expect(unowned('# * @acme/platform\n')).toEqual(paths);
    expect(unowned('* # @acme/platform\n')).toEqual(paths);
  });

  it('reads section headers with default owners and lets one owning section suffice', () => {
    const text = ['[Docs] @acme/docs', '*.md', '', '^[Agents][2] @acme/platform', '/.claude/'];
    expect(unowned(text.join('\n'))).toEqual([]);
    expect(unowned(['[Agents]', '/.claude/', ''].join('\n'))).toEqual(paths);
  });

  it('needs every code-owner file that declares rules to own the path', () => {
    const files = [
      { path: '.github/CODEOWNERS', text: '* @acme/platform\n' },
      { path: 'CODEOWNERS', text: '/docs/ @acme/docs\n' },
      { path: 'docs/CODEOWNERS', text: '# empty\n' },
    ];
    expect(ownershipCoverage(files, ['AGENTS.md'])).toEqual({
      sources: ['.github/CODEOWNERS', 'CODEOWNERS'],
      unowned: ['AGENTS.md'],
      undecided: [],
    });
  });

  it('says which unread map could change the answer', () => {
    const undecided = (text: string, path: string, unread: string[]) =>
      ownershipCoverage([{ path, text }], ['AGENTS.md'], unread).undecided;
    const second = '.github/CODEOWNERS';
    expect(undecided('* @acme/platform\n', 'CODEOWNERS', [second])).toEqual([second]);
    expect(undecided('/docs/ @acme/docs\n', 'CODEOWNERS', [second])).toEqual([]);
    const document = '| Path | Owner |\n| --- | --- |\n| docs/ | @acme/docs |';
    const beside = ['docs/governance/owners.md', 'docs/governance/chart.png'];
    expect(undecided(document, 'OWNERS.md', beside)).toEqual(['docs/governance/owners.md']);
    expect(undecided(document, 'OWNERS.md', [second])).toEqual([second]);
  });

  it('accepts ownership documents when no code-owner file declares a rule', () => {
    const table = [
      '| Path | Owner |',
      '| --- | --- |',
      '| `.claude/`, `AGENTS.md` | @acme/platform |',
      '| packages/api/AGENTS.md | TBD |',
    ].join('\n');
    expect(unowned(table, 'docs/ownership.md')).toEqual(['packages/api/AGENTS.md']);
    expect(unowned('- @acme/platform\n', 'OWNERS')).toEqual([]);
    expect(unowned('Entire repository: @acme/platform\n', 'docs/ownership.md')).toEqual([]);
  });
});

describe('merge rules compared with the declared contract', () => {
  const now = new Date('2026-12-25T12:00:00Z');
  const contract = (text: string) => [{ path: '.agentic/merge-rules.yaml', text }];
  const declared = contract(
    'branch: main\nrequired_checks: [verify, lint]\nrequired_approvals: 1\ndrift_check:\n  workflow: drift.yml\n  freshness_days: 7\n',
  );
  const record = (overrides: Partial<MergeRulesRecord> = {}): MergeRulesRecord => ({
    branch: 'main',
    required_checks: ['lint', 'verify'],
    required_approvals: 1,
    drift_check: { enabled: true, last_success: '2026-12-24T12:00:00Z' },
    ...overrides,
  });
  const judge = (records: MergeRulesRecord[], contractFiles = declared) =>
    evaluateMergeRules({ contractFiles, records, now });

  it('is met when the rules agree in any order and the drift check is fresh', () => {
    expect(judge([record()]).status).toBe('met');
    const edge = record({ drift_check: { enabled: true, last_success: '2026-12-18T12:00:00Z' } });
    expect(judge([edge]).status).toBe('met');
  });

  it('stays unknown while a contract is unread, unless a readable one already fails', () => {
    const unread = ['.agentic/merge-rules.yaml is too large to read'];
    const compare = (contractFiles: typeof declared, live = record()) =>
      evaluateMergeRules({ contractFiles, unread, records: [live], now });
    expect(compare([])).toMatchObject({ status: 'unknown' });
    expect(compare(declared).summary).toContain('too large to read');
    expect(compare(declared).status).toBe('unknown');
    expect(compare(declared, record({ required_checks: ['lint'] })).status).toBe('not_met');
  });

  it('stays unknown without a record, whatever the contract says', () => {
    expect(judge([]).status).toBe('unknown');
    expect(judge([], []).summary).toContain('No tracked merge-rules contract');
  });

  it.each([
    ['a check missing live', { required_checks: ['lint'] }, 'not required live: verify'],
    [
      'an undeclared live check',
      { required_checks: ['lint', 'verify', 'e2e'] },
      'not declared: e2e',
    ],
    ['another approval count', { required_approvals: 0 }, '1 approval(s) declared, 0 required'],
    ['a record for another branch', { branch: 'release' }, 'no active record covers branch main'],
    ['no drift check', { drift_check: undefined }, 'not enabled'],
    [
      'a disabled drift check',
      { drift_check: { enabled: false, last_success: '2026-12-24T12:00:00Z' } },
      'not enabled',
    ],
    [
      'a drift check that never succeeded',
      { drift_check: { enabled: true, last_success: null } },
      'never succeeded',
    ],
    [
      'a drift check dated in the future',
      { drift_check: { enabled: true, last_success: '2026-12-26T12:00:00Z' } },
      'dated in the future',
    ],
    [
      'a stale drift check',
      { drift_check: { enabled: true, last_success: '2026-12-01T12:00:00Z' } },
      '24 day(s) ago, outside its 7-day window',
    ],
  ])('fails on %s', (_name, overrides, reason) => {
    const outcome = judge([record(overrides)]);
    expect(outcome.status).toBe('not_met');
    expect(outcome.summary).toContain(reason);
  });

  it('does not let an agreeing record outvote a failing one', () => {
    expect(judge([record(), record({ required_approvals: 0 })]).status).toBe('not_met');
  });

  it.each([
    ['no contract', []],
    [
      'no freshness window',
      contract('branch: main\nrequired_checks: [lint, verify]\nrequired_approvals: 1\n'),
    ],
    ['no named checks', contract('branch: main\nrequired_approvals: 1\n')],
    ['invalid YAML', contract('branch: [main\n')],
  ])('fails when rules were recorded but there is %s', (_name, files) => {
    expect(judge([record()], files).status).toBe('not_met');
  });
});

describe('containment components', () => {
  const harness: ContainmentHarness = {
    id: 'example',
    name: 'Example harness',
    contract_source: 'https://example.invalid/docs',
    contract_reviewed: '2026-12-25',
    settings_files: [
      {
        path: '.example/config.toml',
        format: 'toml',
        keys: { network_egress: ['sandbox.network_access'] },
      },
    ],
  };
  const settingsFiles = [
    { path: '.example/config.toml', text: '[sandbox]\nnetwork_access = false\n' },
  ];
  const managed = {
    state: 'contained',
    enforcement: 'managed-configuration',
    enforced_by: 'managed agent settings',
  } as const;
  const environment = (
    name: string,
    overrides: Partial<ContainmentRecord['components']> = {},
  ): ContainmentRecord => ({
    environment: name,
    components: {
      filesystem_scope: managed,
      network_egress: managed,
      credential_placement: managed,
      ...overrides,
    },
  });
  const judge = (records: ContainmentRecord[], gaps: string[] = []) =>
    evaluateContainment({ records, harnesses: [harness], settingsFiles, gaps });

  it('is met only when every component is contained in every environment', () => {
    expect(judge([environment('laptop'), environment('ci')]).status).toBe('met');
    const open = environment('ci', { network_egress: { ...managed, state: 'open' } });
    const outcome = judge([environment('laptop'), open]);
    expect(outcome.status).toBe('not_met');
    expect(outcome.summary).toContain('network egress: open in ci');
    expect(outcome.summary).toContain('filesystem scope: contained by managed agent settings');
  });

  it('never counts committed settings as enforcement', () => {
    const committed = environment('laptop', {
      network_egress: { ...managed, enforcement: 'committed-settings' },
    });
    expect(judge([committed]).status).toBe('unknown');
    expect(judge([]).status).toBe('unknown');
    expect(judge([]).summary).toContain('sandbox.network_access in .example/config.toml');
    expect(judge([]).summary).not.toContain('false');
  });

  it('stays unknown while one component is unknown', () => {
    const partial = environment('laptop', {
      credential_placement: { ...managed, state: 'unknown' },
    });
    expect(judge([partial]).status).toBe('unknown');
  });

  it('stays unknown while a declared environment has no record, unless one is open', () => {
    const gap = 'no active record names the CI runner that AGENTS.md declares';
    const outcome = judge([environment('laptop')], [gap]);
    expect(outcome.status).toBe('unknown');
    expect(outcome.summary).toContain(gap);
    expect(judge([], [gap]).summary).not.toContain(gap);
    const open = environment('laptop', { network_egress: { ...managed, state: 'open' } });
    expect(judge([open], [gap]).status).toBe('not_met');
  });
});
