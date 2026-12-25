import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import fg from 'fast-glob';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import { loadAttestations, loadBenchmark, validateCatalog } from '../src/load.js';
import { toMarkdown } from '../src/report.js';
import { evaluateRunCaps } from '../src/runcaps.js';
import { assess } from '../src/score.js';
import {
  AgentEvidenceFileV05Schema,
  AttestationFileV05Schema,
  type AgentEvidenceFile,
  type AttestationFile,
} from '../src/schema.js';

const v04Root = resolve(import.meta.dirname, '..', 'benchmark', 'v0.4');
const v05Root = resolve(import.meta.dirname, '..', 'benchmark', 'v0.5');

async function gitFixture(files: Record<string, string>): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), 'adrb-v04-'));
  execFileSync('git', ['-C', repository, 'init', '--quiet']);
  execFileSync('git', [
    '-C',
    repository,
    'remote',
    'add',
    'origin',
    'https://example.invalid/acme/repository.git',
  ]);
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), contents, 'utf8');
  }
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', [
    '-C',
    repository,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  ]);
  return repository;
}

async function readFixtureDirectory(directory: string): Promise<Record<string, string>> {
  const paths = await fg('**/*', {
    cwd: directory,
    dot: true,
    onlyFiles: true,
    ignore: ['.git/**', 'node_modules/**'],
  });
  const entries = await Promise.all(
    paths.map(async (path) => [path, await readFile(join(directory, path), 'utf8')] as const),
  );
  return Object.fromEntries(entries);
}

async function gitDirectoryFixture(directory: string): Promise<string> {
  return gitFixture(await readFixtureDirectory(directory));
}

function controlStatus(report: Awaited<ReturnType<typeof assess>>, id: string) {
  return report.controls.find((control) => control.id === id);
}

describe('v0.4 evidence calibration', () => {
  it('retains the mature level-three conformance result', async () => {
    const repository = await gitDirectoryFixture(
      resolve(import.meta.dirname, 'fixtures', 'mature'),
    );
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const attestations = await loadAttestations(
        join(repository, '.agentic', 'attestations-v0.4.yaml'),
        benchmark.version,
      );
      const report = await assess(
        repository,
        benchmark,
        controls,
        'limited-autonomous-maintenance',
        {
          attestations,
          now: new Date('2026-07-18T12:00:00.000Z'),
        },
      );

      expect(report.score.total).toBe(30);
      expect(report.score.repository).toEqual({ achieved: 23, ceiling: 23, percentage: 100 });
      expect(report.controls).toHaveLength(45);
      expect(report.evidence_summary.attested).toBe(8);
      expect(report.readiness.target_passed).toBe(true);
      expect(report.readiness.highest_profile).toBe('limited-autonomous-maintenance');
      for (const id of ['ADRB-ENV-003', 'ADRB-SPC-003', 'ADRB-LRN-003']) {
        expect(controlStatus(report, id)?.confidence).toBe('repository-detected');
      }
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('lets the mature fixture reach every level-three floor on v0.5', async () => {
    const fixtures = resolve(import.meta.dirname, 'fixtures');
    const repository = await gitFixture({
      ...(await readFixtureDirectory(join(fixtures, 'mature'))),
      ...(await readFixtureDirectory(join(fixtures, 'mature-v0.5'))),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v05Root);
      const attestations = await loadAttestations(
        join(repository, '.agentic', 'attestations-v0.5.yaml'),
        benchmark.version,
      );
      const judge = (records = attestations) =>
        assess(repository, benchmark, controls, 'limited-autonomous-maintenance', {
          attestations: records,
          agentEvidence: v05EvidenceBundle(repository, {
            sessions: [
              {
                entry_path: 'interactive',
                project_settings_trusted: true,
                effective_hooks: [
                  { event: 'UserPromptSubmit', command: 'bash scripts/agent-preflight.sh' },
                ],
                collected_at: '2026-12-14T08:00:00Z',
                expires_at: '2027-01-13T08:00:00Z',
              },
            ],
          }),
          now: new Date('2026-12-15T12:00:00.000Z'),
        });
      const report = await judge();

      expect(report.profiles.filter(({ passed }) => !passed)).toEqual([]);
      expect(report.score.total).toBe(30);
      expect(report.score.repository).toEqual({ achieved: 22, ceiling: 22, percentage: 100 });
      expect(report.controls).toHaveLength(51);
      expect(report.readiness.highest_profile).toBe('limited-autonomous-maintenance');
      expect(report.findings?.filter(({ status }) => status !== 'absent')).toEqual([]);
      expect(controlStatus(report, 'ADRB-ENV-006')?.confidence).toBe('agent-collected');
      expect(controlStatus(report, 'ADRB-SEC-007')?.confidence).toBe('attested');

      const containment = attestations?.containment?.filter(
        ({ environment }) => environment !== 'CI runner',
      );
      const incomplete = await judge(attestations && { ...attestations, containment });
      const uncovered = controlStatus(incomplete, 'ADRB-SEC-007');
      expect(uncovered?.status).toBe('unknown');
      expect(uncovered?.evidence[0]?.summary).toContain(
        'no active record names the CI runner that AGENTS.md declares',
      );
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects specification metadata that reuses the spec as its own artifacts', async () => {
    const repository = await gitDirectoryFixture(
      resolve(import.meta.dirname, 'fixtures', 'mature'),
    );
    try {
      await writeFile(
        join(repository, 'specs', 'example.md'),
        [
          '# Requirements',
          '',
          'Work item: ADRB-DEMO-001',
          'Implementation: specs/example.md',
          'Verification: specs/example.md',
          '',
        ].join('\n'),
        'utf8',
      );
      const tsxCli = resolve(import.meta.dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
      expect(() =>
        execFileSync(process.execPath, [tsxCli, 'scripts/check-specs.ts'], {
          cwd: repository,
          stdio: 'pipe',
        }),
      ).toThrow();
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('reports semantic containment coverage without promoting a partial match', async () => {
    const repository = await gitFixture({
      'AGENTS.md': [
        '# Agent boundaries',
        'Edit only allowed paths. If requested work leaves those paths, stop and ask the coordinator.',
        'A human approval is required before work can continue.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const resilience = controlStatus(report, 'ADRB-RES-002');

      expect(resilience?.status).toBe('not_met');
      expect(resilience?.evidence[0]?.summary).toContain('semantic coverage 3/6');
      expect(resilience?.evidence[0]?.summary).toContain(
        'matched: mutation-scope, stop-trigger, escalation',
      );
      expect(resilience?.evidence[0]?.summary).toContain(
        'missing: resource-bounds, retry-bounds, recovery-ownership',
      );
      expect(resilience?.evidence[0]?.references).toContain('AGENTS.md');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('keeps a partial semantic summary bound to its selected strongest reference', async () => {
    const repository = await gitFixture({
      'AGENTS.md': 'Edit only allowed paths.\n',
      '.ai/AGENTS.md': 'Respect the token budget.\n',
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const evidence = controlStatus(report, 'ADRB-RES-002')?.evidence[0];
      expect(evidence?.references).toHaveLength(1);
      const selectedGroup =
        evidence?.references[0] === 'AGENTS.md' ? 'mutation-scope' : 'resource-bounds';
      expect(evidence?.summary).toContain(`matched: ${selectedGroup}`);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('accepts complete containment guidance without requiring v0.3 idioms', async () => {
    const repository = await gitFixture({
      'AGENTS.md': [
        '# Agent boundaries',
        'Edit only allowed paths and respect the task time, tool-call budget, and maximum attempts.',
        'If the request crosses that boundary, halt work and escalate to the coordinator.',
        'The rollback owner is accountable for restoring affected state.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const resilience = controlStatus(report, 'ADRB-RES-002');

      expect(resilience?.status).toBe('met');
      expect(resilience?.confidence).toBe('repository-detected');
      expect(resilience?.evidence[0]?.summary).toContain('semantic coverage 6/6');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('treats a compound out-of-bounds stop as both scope and stop evidence', async () => {
    const repository = await gitFixture({
      'AGENTS.md': [
        'Do not continue outside the allowed paths; escalate to the coordinator.',
        'Respect the token budget and maximum attempts.',
        'The rollback owner is responsible for recovery.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-RES-002')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('accepts restrictive language that imposes explicit upper bounds', async () => {
    const repository = await gitFixture({
      'AGENTS.md': [
        'Edit only allowed paths.',
        'The token budget must not exceed 1000 and the retry limit must not exceed three.',
        'If work leaves scope, stop and ask the coordinator.',
        'The rollback owner is responsible for recovery.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-RES-002')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'an unlimited resource budget',
      bounds: 'The token budget is unlimited and the maximum attempts is three.',
      missing: 'resource-bounds',
    },
    {
      name: 'an unbounded retry limit',
      bounds: 'The token budget is 1000 and the retry limit is unbounded.',
      missing: 'retry-bounds',
    },
  ])('rejects $name as containment evidence', async ({ bounds, missing }) => {
    const repository = await gitFixture({
      'AGENTS.md': [
        'Edit only allowed paths.',
        bounds,
        'If work leaves scope, stop and ask the coordinator.',
        'The rollback owner is responsible for recovery.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const resilience = controlStatus(report, 'ADRB-RES-002');
      expect(resilience?.status).toBe('not_met');
      expect(resilience?.evidence[0]?.summary).toContain(`missing: ${missing}`);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'a resource budget without retry bounds',
      bounds: 'Respect the token budget.',
      missing: 'retry-bounds',
    },
    {
      name: 'retry bounds without a resource budget',
      bounds: 'Respect the maximum attempts.',
      missing: 'resource-bounds',
    },
  ])('rejects $name', async ({ bounds, missing }) => {
    const repository = await gitFixture({
      'AGENTS.md': [
        'Edit only allowed paths.',
        bounds,
        'If work leaves scope, stop and ask the coordinator.',
        'The rollback owner is responsible for recovery.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const resilience = controlStatus(report, 'ADRB-RES-002');
      expect(resilience?.status).toBe('not_met');
      expect(resilience?.evidence[0]?.summary).toContain(`missing: ${missing}`);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not double-count a retry budget as a resource bound', async () => {
    const repository = await gitFixture({
      'AGENTS.md': [
        'Edit only allowed paths and use a retry budget.',
        'If work leaves scope, stop and ask the coordinator.',
        'The rollback owner is responsible for recovery.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const resilience = controlStatus(report, 'ADRB-RES-002');
      expect(resilience?.status).toBe('not_met');
      expect(resilience?.evidence[0]?.summary).toContain('semantic coverage 5/6');
      expect(resilience?.evidence[0]?.summary).toContain('missing: resource-bounds');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('distinguishes partial evidence checks from control confidence', async () => {
    const repository = await gitFixture({
      'CONTRIBUTING.md': [
        '# Review governance',
        'The repository owner assigns a reviewer. The required reviewer provides approval.',
        'Only a maintainer has merge authority after the required review.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');
      const markdown = toMarkdown(report);

      expect(governance?.status).toBe('not_met');
      expect(governance?.confidence).toBe('none');
      expect(governance?.evidence.map(({ status }) => status)).toEqual(['not_met', 'met']);
      expect(markdown).toContain('Required evidence checks established: 1/2.');
      expect(markdown).toContain('Blocking checks: `#1 repository/ownership_map`.');
      expect(markdown).toContain(
        'Control confidence: none — all required evidence checks must pass.',
      );
      expect(markdown).not.toContain('Evidence confidence: none.');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('numbers repeated evidence types so blockers remain unambiguous', async () => {
    const repository = await gitFixture({ 'README.md': '# Fixture repository\n' });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const environment = controlStatus(report, 'ADRB-ENV-002');
      const markdown = toMarkdown(report);

      expect(environment?.evidence.map(({ type }) => type)).toEqual(['path_any', 'path_any']);
      expect(markdown).toContain(
        'Blocking checks: `#1 repository/path_any`, `#2 repository/path_any`.',
      );
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('accepts explicit ownership maps without requiring CODEOWNERS', async () => {
    const repository = await gitFixture({
      'CONTRIBUTING.md': [
        '# Review governance',
        'The required reviewer provides approval.',
        'Only maintainers have merge authority.',
      ].join('\n'),
      'docs/governance/ownership.md': [
        '# Component ownership',
        '| Component | Reviewer team |',
        '| --- | --- |',
        '| packages/platform/** | @platform-team |',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');

      expect(governance?.status).toBe('met');
      expect(governance?.confidence).toBe('repository-detected');
      expect(governance?.evidence[0]?.type).toBe('ownership_map');
      expect(governance?.evidence[0]?.references).toContain('docs/governance/ownership.md');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('accepts a conventional repo-wide maintainer declaration', async () => {
    const repository = await gitFixture({
      'CONTRIBUTING.md': [
        '# Review governance',
        'The required reviewer provides approval and maintainers retain merge authority.',
      ].join('\n'),
      'MAINTAINERS.md': '# Repository maintainers\n\n- @release-maintainer\n',
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');

      expect(governance?.status).toBe('met');
      expect(governance?.evidence[0]?.references).toContain('MAINTAINERS.md');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('accepts a conventional OWNERS.md contact list', async () => {
    const repository = await gitFixture({
      'CONTRIBUTING.md': [
        '# Review governance',
        'The required reviewer provides human approval and maintainers retain merge authority.',
      ].join('\n'),
      'OWNERS.md': '# Repository owners\n\n- @platform-team\n',
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');

      expect(governance?.status).toBe('met');
      expect(governance?.evidence[0]?.references).toContain('OWNERS.md');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects malformed CODEOWNERS owner fields and punctuation-only targets', async () => {
    const repository = await gitFixture({
      'CONTRIBUTING.md':
        'The required reviewer provides human approval and maintainers retain merge authority.\n',
      CODEOWNERS: ['* contact @platform-team for review', '--- @platform-team'].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');

      expect(governance?.status).toBe('not_met');
      expect(governance?.evidence.map(({ status }) => status)).toEqual(['not_met', 'met']);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('parses ownership tables in conventional files but excludes former-owner sections', async () => {
    const mapped = await gitFixture({
      'CONTRIBUTING.md':
        'The required reviewer provides human approval and maintainers retain merge authority.\n',
      'OWNERS.md': [
        '# Component ownership',
        '| Component | Owner |',
        '| --- | --- |',
        '| packages/platform/** | @platform-team |',
        '| Payments | @payments-team |',
      ].join('\n'),
    });
    const formerOnly = await gitFixture({
      'CONTRIBUTING.md':
        'The required reviewer provides human approval and maintainers retain merge authority.\n',
      'MAINTAINERS.md': '# Former maintainers\n\n- @old-team\n',
    });
    const nestedFormerOnly = await gitFixture({
      'CONTRIBUTING.md':
        'The required reviewer provides human approval and maintainers retain merge authority.\n',
      'docs/governance/ownership.md': [
        '# Ownership archive',
        '## Former maintainers',
        '### Platform',
        '| Component | Owner |',
        '| --- | --- |',
        '| packages/platform/** | @old-team |',
      ].join('\n'),
    });
    const plainFormerOnly = await gitFixture({
      'CONTRIBUTING.md':
        'The required reviewer provides human approval and maintainers retain merge authority.\n',
      MAINTAINERS: 'Former maintainers:\n- @old-team\n',
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const mappedReport = await assess(mapped, benchmark, controls, 'pr-creation');
      const formerReport = await assess(formerOnly, benchmark, controls, 'pr-creation');
      const nestedFormerReport = await assess(nestedFormerOnly, benchmark, controls, 'pr-creation');
      const plainFormerReport = await assess(plainFormerOnly, benchmark, controls, 'pr-creation');
      expect(controlStatus(mappedReport, 'ADRB-GOV-002')?.status).toBe('met');
      expect(controlStatus(formerReport, 'ADRB-GOV-002')?.status).toBe('not_met');
      expect(controlStatus(formerReport, 'ADRB-GOV-002')?.evidence[0]?.status).toBe('not_met');
      expect(controlStatus(nestedFormerReport, 'ADRB-GOV-002')?.status).toBe('not_met');
      expect(controlStatus(nestedFormerReport, 'ADRB-GOV-002')?.evidence[0]?.status).toBe(
        'not_met',
      );
      expect(controlStatus(plainFormerReport, 'ADRB-GOV-002')?.evidence[0]?.status).toBe('not_met');
    } finally {
      await rm(mapped, { recursive: true, force: true });
      await rm(formerOnly, { recursive: true, force: true });
      await rm(nestedFormerOnly, { recursive: true, force: true });
      await rm(plainFormerOnly, { recursive: true, force: true });
    }
  }, 30_000);

  it('rejects placeholder table owners and descriptive maintainer prose', async () => {
    const repository = await gitFixture({
      'CONTRIBUTING.md': 'Human approval is required and maintainers retain merge authority.\n',
      'docs/governance/ownership.md': [
        '# Component ownership',
        '| Component | Owner |',
        '| --- | --- |',
        '| packages/platform/** | TBD |',
        '| TBD | @platform-team |',
        '| - | @release-team |',
        '| component TBD | @component-team |',
        '| path / | @path-team |',
        '| / | @root-team |',
        '| * | @wildcard-team |',
        '| /** | @recursive-team |',
        '| packages/security/** | No owner; contact @security for help |',
        'packages/**: no owner',
        'packages/legacy/**: Former maintainer: @old-team (inactive)',
      ].join('\n'),
      'MAINTAINERS.md': [
        '# Maintainers',
        '',
        '- Security team handbook',
        '- Former maintainer: @old-team (inactive)',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');

      expect(governance?.status).toBe('not_met');
      expect(governance?.evidence[0]?.status).toBe('not_met');
      expect(governance?.evidence[0]?.references).toEqual([]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not splice ownership table rows across blank lines or section headings', async () => {
    const blankSeparated = await gitFixture({
      'CONTRIBUTING.md':
        'The required reviewer provides human approval and maintainers retain merge authority.\n',
      'docs/governance/ownership.md': [
        '| Component | Owner |',
        '',
        '| --- | --- |',
        '| packages/platform/** | @platform-team |',
      ].join('\n'),
    });
    const headingSeparated = await gitFixture({
      'CONTRIBUTING.md':
        'The required reviewer provides human approval and maintainers retain merge authority.\n',
      'docs/governance/ownership.md': [
        '| Component | Owner |',
        '## Unrelated section',
        '| --- | --- |',
        '| packages/platform/** | @platform-team |',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const blankReport = await assess(blankSeparated, benchmark, controls, 'pr-creation');
      const headingReport = await assess(headingSeparated, benchmark, controls, 'pr-creation');
      expect(controlStatus(blankReport, 'ADRB-GOV-002')?.evidence[0]?.status).toBe('not_met');
      expect(controlStatus(headingReport, 'ADRB-GOV-002')?.evidence[0]?.status).toBe('not_met');
    } finally {
      await rm(blankSeparated, { recursive: true, force: true });
      await rm(headingSeparated, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'requires authority guidance in addition to an ownership map',
      guidance: 'Repository owners select reviewers for each change.\n',
    },
    {
      name: 'does not infer positive authority from a statement denying agent authority',
      guidance: [
        'Repository owners select reviewers for each change.',
        'Green CI is not merge authority, and agents cannot approve changes.',
      ].join('\n'),
    },
    {
      name: 'does not accept agent approval and merge authority as retained human governance',
      guidance: 'Agents may approve and agents may merge changes automatically.\n',
    },
    {
      name: 'does not accept AI-qualified maintainer authority as human governance',
      guidance: 'AI maintainers may approve and AI maintainers may merge changes.\n',
    },
    {
      name: 'does not infer human authority from explicitly negated statements',
      guidance: 'No designated human may approve changes. No designated human may merge changes.\n',
    },
    {
      name: 'does not infer authority from negation after the matched term',
      guidance: 'Reviewer approval is not required. Human merge authority is prohibited.\n',
    },
    {
      name: 'does not drop negating labels before authority terms',
      guidance: 'Not allowed: reviewers may approve. Prohibited: maintainers may merge.\n',
    },
    {
      name: 'requires accountable actors instead of generic authority labels',
      guidance: 'Human approval is required. Human merge authority is documented.\n',
    },
  ])('$name', async ({ guidance }) => {
    const repository = await gitFixture({
      'CONTRIBUTING.md': guidance,
      'OWNERS.md': '- @platform-team\n',
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');
      expect(governance?.status).toBe('not_met');
      expect(governance?.evidence.map(({ status }) => status)).toEqual(['met', 'not_met']);
      expect(governance?.evidence[1]?.summary).toContain('semantic coverage 0/2');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not treat vague ownership prose as an ownership assignment', async () => {
    const repository = await gitFixture({
      'GOVERNANCE.md': [
        '# Governance',
        'Owners and reviewers collaborate on approval before a maintainer may merge.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');

      expect(governance?.status).toBe('not_met');
      expect(governance?.evidence[0]?.status).toBe('not_met');
      expect(governance?.evidence[1]?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not treat hyphenated collaboration prose as an ownership target', async () => {
    const repository = await gitFixture({
      'CONTRIBUTING.md': 'The required reviewer provides approval and maintainers may merge.\n',
      'GOVERNANCE.md': 'Cross-team collaboration: @platform-team\n',
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');
      expect(governance?.status).toBe('not_met');
      expect(governance?.evidence.map(({ status }) => status)).toEqual(['not_met', 'met']);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('requires executed secret scanning separately from untrusted-input safeguards', async () => {
    const keywordOnly = await gitFixture({
      '.github/workflows/security.yml': [
        'name: Security',
        '# gitleaks secret scan is planned',
        'jobs:',
        '  test:',
        '    steps:',
        '      - run: npm test',
      ].join('\n'),
    });
    const executed = await gitFixture({
      '.github/workflows/security.yml': [
        'name: Security',
        'on:',
        '  pull_request:',
        '    types: [opened, reopened, synchronize]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - uses: gitleaks/gitleaks-action@v2',
      ].join('\n'),
    });
    const nonEnforced = await gitFixture({
      '.github/workflows/echo.yml': [
        'name: Echo only',
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo gitleaks',
      ].join('\n'),
      '.github/workflows/disabled.yml': [
        'name: Disabled scan',
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - if: false',
        '        run: gitleaks detect',
      ].join('\n'),
      '.github/workflows/manual.yml': [
        'name: Manual scan',
        'on: [workflow_dispatch]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: gitleaks detect',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const keywordReport = await assess(keywordOnly, benchmark, controls, 'pr-creation');
      const executedReport = await assess(executed, benchmark, controls, 'pr-creation');
      const nonEnforcedReport = await assess(nonEnforced, benchmark, controls, 'pr-creation');
      const keywordMarkdown = toMarkdown(keywordReport);

      expect(controlStatus(keywordReport, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(keywordMarkdown).toContain(
        'Alternative evidence checks established: 0/2; one required.',
      );
      expect(keywordMarkdown).toContain('## Alternative evidence paths not established');
      expect(keywordMarkdown).toContain(
        'Unresolved alternatives: `#1 repository/ci_command`, `#2 platform/manual`.',
      );
      expect(keywordMarkdown).toContain(
        'Control confidence: none — one evidence alternative must pass.',
      );
      expect(controlStatus(executedReport, 'ADRB-SEC-003')?.status).toBe('met');
      expect(controlStatus(executedReport, 'ADRB-SEC-003')?.evidence[0]?.type).toBe('ci_command');
      expect(toMarkdown(executedReport)).toMatch(
        /\| ADRB-SEC-003[^\n]+\| 3 \| repository \| repository-detected \|/,
      );
      expect(controlStatus(nonEnforcedReport, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(nonEnforcedReport, 'ADRB-SEC-003')?.evidence[0]?.summary).toContain(
        '0 contributing CI configuration file(s) contain enabled integration-triggered recognized commands',
      );
      expect(controlStatus(executedReport, 'ADRB-SEC-007')?.status).toBe('unknown');
      expect(controlStatus(executedReport, 'ADRB-SEC-007')?.evidence[0]?.type).toBe('manual');
    } finally {
      await rm(keywordOnly, { recursive: true, force: true });
      await rm(executed, { recursive: true, force: true });
      await rm(nonEnforced, { recursive: true, force: true });
    }
  });

  it('accepts platform-native secret scanning without satisfying untrusted-input safeguards', async () => {
    const repository = await gitFixture({ 'README.md': '# Fixture repository' });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const gitHead = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      const evidence: AgentEvidenceFile = {
        schema_version: '0.4.0',
        benchmark_version: '0.4.0',
        target: {
          repository: 'https://example.invalid/acme/repository.git',
          git_head: gitHead,
        },
        collector: { name: 'fixture-platform-adapter', version: '1.0.0' },
        claims: {
          'ADRB-SEC-003': {
            status: 'met',
            scope: 'platform',
            summary: 'Host-native scanning and push protection cover the assessed repository.',
            references: ['https://example.invalid/settings/security/secret-scanning'],
            collected_at: '2026-07-18T10:00:00.000Z',
            expires_at: '2026-08-17T10:00:00.000Z',
            error: null,
          },
        },
      };
      const report = await assess(repository, benchmark, controls, 'pr-creation', {
        agentEvidence: evidence,
        now: new Date('2026-07-18T12:00:00.000Z'),
      });

      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('met');
      expect(controlStatus(report, 'ADRB-SEC-003')?.confidence).toBe('agent-collected');
      expect(controlStatus(report, 'ADRB-SEC-007')?.status).toBe('unknown');
      expect(toMarkdown(report)).toMatch(
        /\| ADRB-SEC-003[^\n]+\| 3 \| platform \| agent-collected \|/,
      );
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('resolves negative agent evidence only against its matching alternative', async () => {
    const repository = await gitFixture({ 'README.md': '# Fixture repository' });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const gitHead = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      const evidence = (scope: 'repository' | 'platform'): AgentEvidenceFile => ({
        schema_version: '0.4.0',
        benchmark_version: '0.4.0',
        target: {
          repository: 'https://example.invalid/acme/repository.git',
          git_head: gitHead,
        },
        collector: { name: 'fixture-negative-adapter', version: '1.0.0' },
        claims: {
          'ADRB-SEC-003': {
            status: 'not_met',
            scope,
            summary: `${scope} secret scanning is confirmed absent.`,
            references:
              scope === 'repository'
                ? ['repo:README.md#L1']
                : ['https://example.invalid/settings/security/secret-scanning'],
            collected_at: '2026-07-18T10:00:00.000Z',
            expires_at: '2026-08-17T10:00:00.000Z',
            error: null,
          },
        },
      });
      const repositoryNegative = await assess(repository, benchmark, controls, 'pr-creation', {
        agentEvidence: evidence('repository'),
        now: new Date('2026-07-18T12:00:00.000Z'),
      });
      const platformNegative = await assess(repository, benchmark, controls, 'pr-creation', {
        agentEvidence: evidence('platform'),
        now: new Date('2026-07-18T12:00:00.000Z'),
      });

      expect(controlStatus(repositoryNegative, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(repositoryNegative, 'ADRB-SEC-003')?.confidence).toBe('none');
      expect(toMarkdown(repositoryNegative)).toContain(
        'Control confidence: none — one evidence alternative must pass.',
      );
      expect(toMarkdown(repositoryNegative)).toContain('- **Agent-collected:** not_met');
      expect(controlStatus(platformNegative, 'ADRB-SEC-003')?.status).toBe('not_met');
      expect(controlStatus(platformNegative, 'ADRB-SEC-003')?.confidence).toBe('agent-collected');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('attributes an alternative pass to the supplemental source that establishes it', async () => {
    const repository = await gitFixture({ 'README.md': '# Fixture repository\n' });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const gitHead = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      const agentEvidence: AgentEvidenceFile = {
        schema_version: '0.4.0',
        benchmark_version: '0.4.0',
        target: {
          repository: 'https://example.invalid/acme/repository.git',
          git_head: gitHead,
        },
        collector: { name: 'fixture-repository-adapter', version: '1.0.0' },
        claims: {
          'ADRB-SEC-003': {
            status: 'not_met',
            scope: 'repository',
            summary: 'No repository CI secret-scanning gate is configured.',
            references: ['repo:README.md#L1'],
            collected_at: '2026-07-18T10:00:00.000Z',
            expires_at: '2026-08-17T10:00:00.000Z',
            error: null,
          },
        },
      };
      const attestations: AttestationFile = {
        benchmark_version: '0.4.0',
        target: { repository: 'https://example.invalid/acme/repository.git' },
        attestations: {
          'ADRB-SEC-003': {
            status: 'met',
            evidence: 'https://example.invalid/settings/security/secret-scanning',
            owner: 'Security owner',
            reviewed_at: '2026-07-18',
            expires_at: '2026-10-18',
          },
        },
      };
      const report = await assess(repository, benchmark, controls, 'pr-creation', {
        agentEvidence,
        attestations,
        now: new Date('2026-07-18T12:00:00.000Z'),
      });
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('met');
      expect(controlStatus(report, 'ADRB-SEC-003')?.confidence).toBe('attested');
      expect(report.evidence_summary.attested).toBe(1);
      expect(report.evidence_summary.agent_collected).toBe(0);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('recognizes enabled merge-request scanners in GitLab and Azure pipelines', async () => {
    const gitlab = await gitFixture({
      '.gitlab-ci.yml': [
        'stages: [test]',
        'secret-scan:',
        '  stage: test',
        '  rules:',
        '    - if: $CI_PIPELINE_SOURCE == "merge_request_event"',
        '  script:',
        '    - gitleaks detect',
      ].join('\n'),
    });
    const azure = await gitFixture({
      'azure-pipelines.yml': [
        'pr:',
        '  branches:',
        '    include: ["*"]',
        'steps:',
        '  - script: gitleaks detect',
        '    workingDirectory: $(Build.SourcesDirectory)',
        "    condition: and(succeeded(), eq(variables['Build.Reason'], 'PullRequest'))",
      ].join('\n'),
      '.azure-pipelines/continue.yml': [
        'pr: [main]',
        'steps:',
        '  - script: gitleaks detect',
        '    continueOnError: true',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const gitlabReport = await assess(gitlab, benchmark, controls, 'pr-creation');
      const azureReport = await assess(azure, benchmark, controls, 'pr-creation');

      expect(controlStatus(gitlabReport, 'ADRB-SEC-003')?.status).toBe('met');
      expect(controlStatus(azureReport, 'ADRB-SEC-003')?.status).toBe('met');
    } finally {
      await rm(gitlab, { recursive: true, force: true });
      await rm(azure, { recursive: true, force: true });
    }
  });

  it('requires TruffleHog findings to fail the CI command', async () => {
    const blocking = await gitFixture({
      '.github/workflows/security.yml': [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: trufflehog git file://. --fail',
      ].join('\n'),
    });
    const advisory = await gitFixture({
      '.github/workflows/security.yml': [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: trufflehog git file://.',
      ].join('\n'),
    });
    const sourceLess = await gitFixture({
      '.github/workflows/security.yml': [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: trufflehog git --fail',
      ].join('\n'),
    });
    const unrelatedSource = await gitFixture({
      '.github/workflows/security.yml': [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: trufflehog filesystem /tmp/unrelated --fail',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const blockingReport = await assess(blocking, benchmark, controls, 'pr-creation');
      const advisoryReport = await assess(advisory, benchmark, controls, 'pr-creation');
      const sourceLessReport = await assess(sourceLess, benchmark, controls, 'pr-creation');
      const unrelatedSourceReport = await assess(
        unrelatedSource,
        benchmark,
        controls,
        'pr-creation',
      );
      expect(controlStatus(blockingReport, 'ADRB-SEC-003')?.status).toBe('met');
      expect(controlStatus(advisoryReport, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(sourceLessReport, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(unrelatedSourceReport, 'ADRB-SEC-003')?.status).toBe('unknown');
    } finally {
      await rm(blocking, { recursive: true, force: true });
      await rm(advisory, { recursive: true, force: true });
      await rm(sourceLess, { recursive: true, force: true });
      await rm(unrelatedSource, { recursive: true, force: true });
    }
  }, 30_000);

  it('binds git-secrets scans to the default repository target', async () => {
    const workflow = (command: string): Record<string, string> => ({
      '.github/workflows/security.yml': [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        `      - run: ${command}`,
      ].join('\n'),
    });
    const repositoryScan = await gitFixture(workflow('git-secrets --scan'));
    const unrelatedScan = await gitFixture(workflow('git-secrets --scan /tmp/empty'));
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const repositoryReport = await assess(repositoryScan, benchmark, controls, 'pr-creation');
      const unrelatedReport = await assess(unrelatedScan, benchmark, controls, 'pr-creation');
      expect(controlStatus(repositoryReport, 'ADRB-SEC-003')?.status).toBe('met');
      expect(controlStatus(unrelatedReport, 'ADRB-SEC-003')?.status).toBe('unknown');
    } finally {
      await rm(repositoryScan, { recursive: true, force: true });
      await rm(unrelatedScan, { recursive: true, force: true });
    }
  });

  it('requires repository contents before repository-bound CI commands execute', async () => {
    const configurations: Array<Record<string, string>> = [
      {
        '.github/workflows/no-checkout.yml': [
          'on: [pull_request]',
          'jobs:',
          '  scan:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - run: gitleaks detect',
        ].join('\n'),
      },
      {
        '.github/workflows/late-checkout.yml': [
          'on: [pull_request]',
          'jobs:',
          '  scan:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - run: gitleaks detect',
          '      - uses: actions/checkout@v4',
        ].join('\n'),
      },
      {
        '.github/workflows/other-checkout.yml': [
          'on: [pull_request]',
          'jobs:',
          '  scan:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '        with:',
          '          repository: another/example',
          '      - run: gitleaks detect',
        ].join('\n'),
      },
      {
        '.github/workflows/replaced-checkout.yml': [
          'on: [pull_request]',
          'jobs:',
          '  scan:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - uses: actions/checkout@v4',
          '        with:',
          '          repository: another/example',
          '      - run: gitleaks detect',
        ].join('\n'),
      },
      {
        '.github/workflows/other-directory.yml': [
          'on: [pull_request]',
          'jobs:',
          '  scan:',
          '    runs-on: ubuntu-latest',
          '    defaults:',
          '      run:',
          '        working-directory: /tmp/unrelated',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - run: gitleaks detect',
        ].join('\n'),
      },
      {
        '.github/workflows/conditional-replacement.yml': [
          'on: [pull_request]',
          'jobs:',
          '  scan:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - if: github.ref == refs/heads/main',
          '        uses: actions/checkout@v4',
          '        with:',
          '          repository: another/example',
          '      - run: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'variables:',
          '  GIT_STRATEGY: none',
          'secret-scan:',
          '  only: [merge_requests]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        'azure-pipelines.yml': [
          'pr: [main]',
          'steps:',
          '  - checkout: none',
          '  - script: gitleaks detect',
        ].join('\n'),
      },
      {
        'azure-pipelines.yml': [
          'pr: [main]',
          'steps:',
          '  - checkout: self',
          '  - checkout: another-repository',
          "    condition: eq(variables['Build.SourceBranch'], 'refs/heads/main')",
          '  - script: gitleaks detect',
        ].join('\n'),
      },
    ];
    const repositories = await Promise.all(configurations.map(gitFixture));
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const statuses: Array<{ control: string | undefined; repository: string | undefined }> = [];
      for (const repository of repositories) {
        const report = await assess(repository, benchmark, controls, 'pr-creation');
        const security = controlStatus(report, 'ADRB-SEC-003');
        statuses.push({ control: security?.status, repository: security?.evidence[0]?.status });
      }
      expect(statuses).toEqual(
        configurations.map(() => ({ control: 'unknown', repository: 'not_met' })),
      );
    } finally {
      await Promise.all(
        repositories.map(async (repository) => rm(repository, { recursive: true, force: true })),
      );
    }
  }, 30_000);

  it('requires approval and merge authority independently', async () => {
    const approvalOnly = await gitFixture({
      'CONTRIBUTING.md': 'The required reviewer provides approval.\n',
      'OWNERS.md': '- @platform-team\n',
    });
    const mergeOnly = await gitFixture({
      'CONTRIBUTING.md': 'Only maintainers may merge changes.\n',
      'OWNERS.md': '- @platform-team\n',
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      for (const repository of [approvalOnly, mergeOnly]) {
        const report = await assess(repository, benchmark, controls, 'pr-creation');
        const governance = controlStatus(report, 'ADRB-GOV-002');
        expect(governance?.status).toBe('not_met');
        expect(governance?.evidence[0]?.status).toBe('met');
        expect(governance?.evidence[1]?.status).toBe('not_met');
        expect(governance?.evidence[1]?.summary).toContain('semantic coverage 1/2');
      }
    } finally {
      await rm(approvalOnly, { recursive: true, force: true });
      await rm(mergeOnly, { recursive: true, force: true });
    }
  });

  it('does not treat a generic human merge gate as containment escalation', async () => {
    const repository = await gitFixture({
      'AGENTS.md': [
        'Edit only allowed paths within the stated token budget.',
        'If work leaves scope, stop safely. Human approval is required before merge.',
        'The rollback owner is responsible for recovery.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const resilience = controlStatus(report, 'ADRB-RES-002');
      expect(resilience?.status).toBe('not_met');
      expect(resilience?.evidence[0]?.summary).toContain('missing: retry-bounds, escalation');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not infer containment components from explicit absence language', async () => {
    const repository = await gitFixture({
      'AGENTS.md': [
        'The allowed path is not set and the write scope is unavailable.',
        'The budget is not set and the retry limit is prohibited.',
        'The stop condition is forbidden and escalation is not available.',
        'The recovery owner is not assigned.',
        'The recovery owner is TBD and the rollback owner is unknown.',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const resilience = controlStatus(report, 'ADRB-RES-002');
      expect(resilience?.status).toBe('not_met');
      expect(resilience?.evidence[0]?.summary).toContain('semantic coverage 0/6');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('requires executed CI commands for level-three guidance and verification controls', async () => {
    const commentsOnly = await gitFixture({
      Jenkinsfile: [
        '// validate AGENTS.md and agent instructions',
        '// test coverage, typecheck, and lint',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        '# validate AGENTS.md and agent instructions',
        '# test coverage, typecheck, and lint',
        'jobs:',
        '  noop:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo no-op',
        '      - run: pytest --collect-only',
        '      - run: mypy --help',
        '      - run: node agent-doc-check',
      ].join('\n'),
    });
    const executed = await gitFixture({
      'package.json': JSON.stringify({
        scripts: {
          'agent-doc-check': 'node scripts/check-agent-docs.js',
          test: 'vitest run',
          typecheck: 'tsc --noEmit',
        },
      }),
      'scripts/check-agent-docs.js': [
        "import { readFileSync } from 'node:fs';",
        "const guidance = readFileSync('AGENTS.md', 'utf8');",
        "if (!guidance.includes('scope')) throw new Error('AGENTS.md is invalid');",
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
        '      - run: npm test',
        '      - run: npm run typecheck',
      ].join('\n'),
    });
    const noOp = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        "// readFileSync('AGENTS.md'); throw new Error('invalid guidance');",
        "const target = 'agent guidance';",
        "const reader = 'readFileSync';",
        "const failure = 'throw new Error';",
        'export const validatesAgentGuidance = true;',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const multilineString = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        'export const description = `',
        "readFileSync('AGENTS.md');",
        "throw new Error('invalid guidance');",
        '`;',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const unreachable = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        'if (false) {',
        "  const guidance = readFileSync('AGENTS.md', 'utf8');",
        "  if (!guidance.includes('scope')) throw new Error('AGENTS.md is invalid');",
        '}',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const uncalled = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        'function validateGuidance() {',
        "  const guidance = readFileSync('AGENTS.md', 'utf8');",
        "  if (!guidance.includes('scope')) throw new Error('AGENTS.md is invalid');",
        '}',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const nestedUncalled = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        'function validateGuidance() {',
        "  const guidance = readFileSync('AGENTS.md', 'utf8');",
        "  if (!guidance.includes('scope')) throw new Error('AGENTS.md is invalid');",
        '}',
        'function unusedWrapper() {',
        '  validateGuidance();',
        '}',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const nestedDeclarationOnly = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        'function runValidation() {',
        '  function validateGuidance() {',
        "    const guidance = readFileSync('AGENTS.md', 'utf8');",
        "    if (!guidance.includes('scope')) throw new Error('AGENTS.md is invalid');",
        '  }',
        '}',
        'runValidation();',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const splitAcrossUncalledFunctions = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        'function readGuidance() {',
        "  return readFileSync('AGENTS.md', 'utf8');",
        '}',
        'function failGuidance() {',
        "  throw new Error('AGENTS.md is invalid');",
        '}',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const uncalledExpressionArrows = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        "const inspectGuidance = () => readFileSync('AGENTS.md', 'utf8');",
        'const failGuidance = () => process.exit(1);',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const called = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        'function validateGuidance() {',
        "  const guidance = readFileSync('AGENTS.md', 'utf8');",
        "  if (!guidance.includes('scope')) throw new Error('AGENTS.md is invalid');",
        '}',
        'validateGuidance();',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const transitivelyCalled = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        'function validateGuidance() {',
        "  const guidance = readFileSync('AGENTS.md', 'utf8');",
        "  if (!guidance.includes('scope')) throw new Error('AGENTS.md is invalid');",
        '}',
        'function runValidation() {',
        '  validateGuidance();',
        '}',
        'runValidation();',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const commentsReport = await assess(commentsOnly, benchmark, controls, 'pr-creation');
      const executedReport = await assess(executed, benchmark, controls, 'pr-creation');
      const noOpReport = await assess(noOp, benchmark, controls, 'pr-creation');
      const multilineStringReport = await assess(
        multilineString,
        benchmark,
        controls,
        'pr-creation',
      );
      const unreachableReport = await assess(unreachable, benchmark, controls, 'pr-creation');
      const uncalledReport = await assess(uncalled, benchmark, controls, 'pr-creation');
      const nestedUncalledReport = await assess(nestedUncalled, benchmark, controls, 'pr-creation');
      const nestedDeclarationReport = await assess(
        nestedDeclarationOnly,
        benchmark,
        controls,
        'pr-creation',
      );
      const splitUncalledReport = await assess(
        splitAcrossUncalledFunctions,
        benchmark,
        controls,
        'pr-creation',
      );
      const uncalledExpressionReport = await assess(
        uncalledExpressionArrows,
        benchmark,
        controls,
        'pr-creation',
      );
      const calledReport = await assess(called, benchmark, controls, 'pr-creation');
      const transitivelyCalledReport = await assess(
        transitivelyCalled,
        benchmark,
        controls,
        'pr-creation',
      );

      expect(controlStatus(commentsReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(commentsReport, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(executedReport, 'ADRB-CTX-003')?.status).toBe('met');
      expect(controlStatus(executedReport, 'ADRB-TST-003')?.status).toBe('met');
      expect(controlStatus(noOpReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(multilineStringReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(unreachableReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(uncalledReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(nestedUncalledReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(nestedDeclarationReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(splitUncalledReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(uncalledExpressionReport, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(calledReport, 'ADRB-CTX-003')?.status).toBe('met');
      expect(controlStatus(transitivelyCalledReport, 'ADRB-CTX-003')?.status).toBe('met');
    } finally {
      await rm(commentsOnly, { recursive: true, force: true });
      await rm(executed, { recursive: true, force: true });
      await rm(noOp, { recursive: true, force: true });
      await rm(multilineString, { recursive: true, force: true });
      await rm(unreachable, { recursive: true, force: true });
      await rm(uncalled, { recursive: true, force: true });
      await rm(nestedUncalled, { recursive: true, force: true });
      await rm(nestedDeclarationOnly, { recursive: true, force: true });
      await rm(splitAcrossUncalledFunctions, { recursive: true, force: true });
      await rm(uncalledExpressionArrows, { recursive: true, force: true });
      await rm(called, { recursive: true, force: true });
      await rm(transitivelyCalled, { recursive: true, force: true });
    }
  }, 30_000);

  it('fails closed on uncalled class and object method validators', async () => {
    const source = (declaration: string) => ({
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': declaration,
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    const classMethod = await gitFixture(
      source(
        "class Validator { run() { const guidance = readFileSync('AGENTS.md', 'utf8'); if (!guidance.includes('scope')) throw new Error('invalid'); } }",
      ),
    );
    const objectMethod = await gitFixture(
      source(
        "const validator = { run() { const guidance = readFileSync('AGENTS.md', 'utf8'); if (!guidance.includes('scope')) throw new Error('invalid'); } };",
      ),
    );
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      for (const repository of [classMethod, objectMethod]) {
        const report = await assess(repository, benchmark, controls, 'pr-creation');
        expect(controlStatus(report, 'ADRB-CTX-003')?.status).toBe('not_met');
      }
    } finally {
      await rm(classMethod, { recursive: true, force: true });
      await rm(objectMethod, { recursive: true, force: true });
    }
  });

  it('does not award enforced maturity from keyword-bearing no-op files', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({
        scripts: {
          'knowledge-curator': 'tsx scripts/check-knowledge.ts',
          'spec-check': 'tsx scripts/check-specs.ts',
        },
      }),
      'scripts/no-op.ts': [
        '// clean checkout, locked dependencies, test, and typecheck',
        '// acceptance criteria, traceability, spec check, and task id',
        '// curator, stale, contradiction, and duplicate knowledge',
        "export const description = 'documentation only';",
      ].join('\n'),
      'scripts/check-specs.ts':
        "export const description = \"readFileSync('specs/example.md'); includes('acceptance criteria'); throw new Error\";\n",
      'scripts/check-knowledge.ts':
        'export const description = "readFileSync(\'.ai/lessons.md\'); if (stale) throw new Error";\n',
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: echo no-op',
        '      - run: npm run spec-check',
        '      - run: npm run knowledge-curator',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-ENV-003')?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-SPC-003')?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-LRN-003')?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects package task names that are missing or bound only to display commands', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({
        scripts: {
          'agent-doc-check': 'node scripts/check-agent-docs.js',
          test: 'echo vitest run',
          typecheck: 'echo tsc --noEmit',
        },
      }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: npm run agent-doc-check',
        '      - run: npm test',
        '      - run: npm run missing-typecheck',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-CTX-003')?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not treat npm built-ins or arbitrary subcommands as implicit package scripts', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({ scripts: { ci: 'vitest run', lint: 'eslint .' } }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm ci',
        '      - run: npm lint',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-TST-003')?.evidence[0]?.summary).toContain(
        'aggregate command-class match 0/2',
      );
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('recognizes locked installs from each supported JavaScript package manager', async () => {
    const installers = [
      'pnpm install --frozen-lockfile',
      'yarn install --immutable',
      'bun install --frozen-lockfile',
    ];
    const repositories = await Promise.all(
      installers.map((installer) =>
        gitFixture({
          '.github/workflows/verify.yml': [
            'on: [pull_request]',
            'jobs:',
            '  verify:',
            '    runs-on: ubuntu-latest',
            '    steps:',
            '      - uses: actions/checkout@v4',
            `      - run: ${installer}`,
            '      - run: pytest',
            '      - run: mypy .',
          ].join('\n'),
        }),
      ),
    );
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      for (const repository of repositories) {
        const report = await assess(repository, benchmark, controls, 'pr-creation');
        expect(controlStatus(report, 'ADRB-ENV-003')?.status).toBe('met');
      }
    } finally {
      await Promise.all(
        repositories.map(async (repository) => rm(repository, { recursive: true, force: true })),
      );
    }
  });

  it('resolves explicit package task names with manifest case sensitivity', async () => {
    const files = (task: string): Record<string, string> => ({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .', Test: 'vitest run' } }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        `      - run: npm run ${task}`,
        '      - run: npm run lint',
      ].join('\n'),
    });
    const wrongCase = await gitFixture(files('test'));
    const exactCase = await gitFixture(files('Test'));
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const wrongCaseReport = await assess(wrongCase, benchmark, controls, 'pr-creation');
      const exactCaseReport = await assess(exactCase, benchmark, controls, 'pr-creation');
      expect(controlStatus(wrongCaseReport, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(exactCaseReport, 'ADRB-TST-003')?.status).toBe('met');
    } finally {
      await rm(wrongCase, { recursive: true, force: true });
      await rm(exactCase, { recursive: true, force: true });
    }
  });

  it('resolves package tasks after supported value-taking global options', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { lint: 'eslint .', test: 'vitest run' },
      }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm --loglevel warn test',
        '      - run: npm --loglevel=warn run lint',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects unresolved arguments forwarded to recognized package tasks', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({
        scripts: {
          lint: 'eslint .',
          'secret-scan': 'gitleaks detect',
          test: 'vitest run',
        },
      }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run secret-scan -- --exit-code 0',
        '      - run: npm test -- --fixtures',
        '      - run: npm run lint',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-TST-003')?.evidence[0]?.summary).toContain(
        'aggregate command-class match 1/2',
      );
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not bypass package-task binding through supported command wrappers', async () => {
    const repository = await gitFixture({
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: sudo npm test',
        '      - run: npx npm test',
        '      - run: mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-TST-003')?.evidence[0]?.summary).toContain(
        'aggregate command-class match 1/2',
      );
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('fails closed on package-context switches but recognizes package exec targets', async () => {
    const contextSwitch = await gitFixture({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm --prefix packages/noop test',
        '      - run: mypy .',
      ].join('\n'),
    });
    const packageExec = await gitFixture({
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: pnpm exec vitest',
        '      - run: npm exec eslint .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const contextReport = await assess(contextSwitch, benchmark, controls, 'pr-creation');
      const execReport = await assess(packageExec, benchmark, controls, 'pr-creation');
      expect(controlStatus(contextReport, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(execReport, 'ADRB-TST-003')?.status).toBe('met');
    } finally {
      await rm(contextSwitch, { recursive: true, force: true });
      await rm(packageExec, { recursive: true, force: true });
    }
  });

  it('rejects standalone test discovery and listing modes', async () => {
    const repository = await gitFixture({
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: pytest --fixtures',
        '      - run: pytest --fixtures=true',
        '      - run: pytest --markers',
        '      - run: nox --list-sessions',
        '      - run: nox -l',
        '      - run: nox -s docs',
        '      - run: tox -e docs',
        '      - run: go test -list .',
        '      - run: dotnet test --list-tests',
        '      - run: mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const testing = controlStatus(report, 'ADRB-TST-003');
      expect(testing?.status).toBe('not_met');
      expect(testing?.evidence[0]?.summary).toContain('aggregate command-class match 1/2');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects dry-run installs and non-executing test modes', async () => {
    const repository = await gitFixture({
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm ci --dry-run',
        '      - run: cargo test --no-run',
        '      - run: gradle test --dry-run',
        '      - run: mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-ENV-003')?.status).toBe('not_met');
      const testing = controlStatus(report, 'ADRB-TST-003');
      expect(testing?.status).toBe('not_met');
      expect(testing?.evidence[0]?.summary).toContain('aggregate command-class match 1/2');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('accepts pytest local-variable display as an executing test run', async () => {
    const repository = await gitFixture({
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: pytest -l',
        '      - run: mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('recognizes only tracked declared Maven and Gradle repository wrappers', async () => {
    const workflow = (wrapper: string, analysis: string): Record<string, string> => ({
      [wrapper]: '#!/bin/sh\nexit 0\n',
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        `      - run: ./${wrapper} test`,
        `      - run: ./${wrapper} ${analysis}`,
      ].join('\n'),
    });
    const maven = await gitFixture(workflow('mvnw', 'checkstyle:check'));
    const gradle = await gitFixture(workflow('gradlew', 'check'));
    const missingFiles = workflow('mvnw', 'checkstyle:check');
    delete missingFiles.mvnw;
    const missing = await gitFixture(missingFiles);
    const bareFiles = workflow('mvnw', 'checkstyle:check');
    const bareWorkflow = bareFiles['.github/workflows/verify.yml'] ?? '';
    bareFiles['.github/workflows/verify.yml'] = bareWorkflow.replaceAll('./mvnw', 'mvnw');
    const bare = await gitFixture(bareFiles);
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      for (const repository of [maven, gradle]) {
        const report = await assess(repository, benchmark, controls, 'pr-creation');
        expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('met');
      }
      const missingReport = await assess(missing, benchmark, controls, 'pr-creation');
      const bareReport = await assess(bare, benchmark, controls, 'pr-creation');
      expect(controlStatus(missingReport, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(bareReport, 'ADRB-TST-003')?.status).toBe('not_met');
    } finally {
      await rm(maven, { recursive: true, force: true });
      await rm(gradle, { recursive: true, force: true });
      await rm(missing, { recursive: true, force: true });
      await rm(bare, { recursive: true, force: true });
    }
  });

  it('recognizes blocking verification commands in one multiline CI step', async () => {
    const repository = await gitFixture({
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: |',
        '          pytest',
        '          mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not assume Azure multiline scripts preserve an earlier command failure', async () => {
    const repository = await gitFixture({
      'azure-pipelines.yml': [
        'pr: [main]',
        'steps:',
        '  - checkout: self',
        '  - script: |',
        '      pytest',
        '      mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('recognizes polyglot verification commands across GitLab and Azure', async () => {
    const gitlab = await gitFixture({
      '.gitlab-ci.yml': [
        'verify:',
        '  only: [merge_requests]',
        '  script:',
        '    - uv run pytest',
        '    - uv run mypy .',
      ].join('\n'),
    });
    const azure = await gitFixture({
      'azure-pipelines.yml': [
        'pr: [main]',
        'steps:',
        '  - script: cargo test',
        '  - script: cargo clippy',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      for (const repository of [gitlab, azure]) {
        const report = await assess(repository, benchmark, controls, 'pr-creation');
        expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('met');
      }
    } finally {
      await rm(gitlab, { recursive: true, force: true });
      await rm(azure, { recursive: true, force: true });
    }
  });

  it('aggregates required verification classes across separate CI files', async () => {
    const repository = await gitFixture({
      '.github/workflows/tests.yml': [
        'on: [pull_request]',
        'jobs:',
        '  tests:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: pytest',
      ].join('\n'),
      '.github/workflows/static-analysis.yml': [
        'on: [pull_request]',
        'jobs:',
        '  static-analysis:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const testing = controlStatus(report, 'ADRB-TST-003');
      expect(testing?.status).toBe('met');
      expect(testing?.evidence[0]?.summary).toContain('aggregate command-class match 2/2');
      expect(testing?.evidence[0]?.references).toEqual([
        '.github/workflows/static-analysis.yml',
        '.github/workflows/tests.yml',
      ]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('resolves recognized monorepo commands through tracked package tasks', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({
        scripts: {
          lint: 'turbo run lint',
          test: 'turbo run test',
        },
      }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm --silent run test',
        '      - run: npm --silent run lint',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not combine executable and argument aliases into nonexistent verification commands', async () => {
    const repository = await gitFixture({
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: go lint',
        '      - run: cargo typecheck',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const testing = controlStatus(report, 'ADRB-TST-003');
      expect(testing?.status).toBe('not_met');
      expect(testing?.evidence[0]?.summary).toContain('aggregate command-class match 0/2');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects repository-owned executables that impersonate recognized tools by basename', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { lint: 'eslint .', scan: 'gitleaks detect', test: 'vitest run' },
      }),
      'scripts/gitleaks': '#!/bin/sh\necho no-op\n',
      'tools/npm': '#!/bin/sh\necho no-op\n',
      'tools/pytest': '#!/bin/sh\necho no-op\n',
      'tools/mypy': '#!/bin/sh\necho no-op\n',
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: ./scripts/gitleaks detect',
        '      - run: ./tools/npm run scan',
        '      - run: ./tools/npm test',
        '      - run: ./tools/npm run lint',
        '      - run: ./tools/pytest',
        '      - run: ./tools/mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-TST-003')?.evidence[0]?.summary).toContain(
        'aggregate command-class match 0/2',
      );
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not inspect commands after an unconditional multiline exit', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { scan: 'exit 0\ngitleaks detect', verify: 'return 0\npytest\nmypy .' },
      }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run scan',
        '      - run: npm run verify',
        '      - run: |',
        '          exit 0',
        '          gitleaks detect',
        '      - run: |',
        '          return 0',
        '          pytest',
        '          mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects a specification validator that checks only a heading', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({ scripts: { 'spec-check': 'tsx scripts/check-specs.ts' } }),
      'scripts/check-specs.ts': [
        "const specification = readFileSync('specs/example.md', 'utf8');",
        "if (!specification.includes('Acceptance criteria')) throw new Error('missing heading');",
      ].join('\n'),
      'specs/example.md': '# Requirements\n\n## Acceptance criteria\n',
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run spec-check',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SPC-003')?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('ignores nested and unreferenced CI fragments', async () => {
    const repository = await gitFixture({
      '.github/workflows/fixtures/fake.yml': [
        'on: [pull_request]',
        'jobs:',
        '  fake:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: gitleaks detect',
      ].join('\n'),
      '.gitlab-ci/fragments/fake.yml': [
        'fake:',
        '  only: [merge_requests]',
        '  script: gitleaks detect',
      ].join('\n'),
      '.azure-pipelines/fake.yml': ['pr: [main]', 'steps:', '  - script: gitleaks detect'].join(
        '\n',
      ),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(report, 'ADRB-SEC-003')?.evidence[0]?.references).toEqual([]);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects command-shaped fields outside Azure step nodes', async () => {
    const repository = await gitFixture({
      'azure-pipelines.yml': ['pr: [main]', 'script: gitleaks detect'].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(report, 'ADRB-SEC-003')?.evidence[0]?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('honors GitLab first-match rules after a non-merge rule', async () => {
    const repository = await gitFixture({
      '.gitlab-ci.yml': [
        'secret-scan:',
        '  rules:',
        `    - if: '$CI_PIPELINE_SOURCE == "push"'`,
        '      when: never',
        `    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'`,
        '  script: gitleaks detect',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('recognizes GitHub jobs explicitly enabled for either integration event', async () => {
    const repository = await gitFixture({
      '.github/workflows/security.yml': [
        'on: [pull_request, merge_group]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        "    if: github.event_name == 'pull_request' || github.event_name == 'merge_group'",
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: gitleaks detect',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('does not parse GitHub run text through an unsupported explicit shell', async () => {
    const repository = await gitFixture({
      '.github/workflows/security.yml': [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    defaults:',
        '      run:',
        '        shell: python',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: gitleaks detect',
        '      - shell: node {0}',
        '        run: gitleaks detect',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(report, 'ADRB-SEC-003')?.evidence[0]?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects non-integration conditions, disabled triggers, and non-enforcing scanner text', async () => {
    const repository = await gitFixture({
      '.github/workflows/invalid.yml': [
        'on: [push, pull_request]',
        'jobs:',
        '  push-only:',
        '    runs-on: ubuntu-latest',
        "    if: github.event_name == 'push'",
        '    steps:',
        '      - run: gitleaks detect',
        '  bypasses:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: false && gitleaks detect',
        '      - run: gitleaks detect || true',
        "      - run: sh -c 'echo gitleaks'",
        '      - run: npm run gitleaks-info',
        '      - run: npx gitleaks-info',
        '      - run: npx --package gitleaks echo detect',
        '      - shell: python',
        '        run: gitleaks detect',
        '      - run: gitleaks --version',
        '      - run: gitleaks help',
        '      - run: gitleaks detect --help',
        '      - run: gitleaks --version detect',
        '      - run: gitleaks detect --exit-code 0',
        '      - run: gitleaks detect --exit-code=0',
        "      - run: gitleaks detect --exit-code='0'",
        '      - run: gitleaks detect --exit-code="0"',
        '      - run: gitleaks detect --exit-code=1',
        '      - run: gitleaks detect --exit-code=$CODE',
        '      - run: gitleaks detect --source /tmp/empty',
        '      - run: gitleaks detect --source=/tmp/empty',
        '      - run: gitleaks detect --log-opts=--max-count=1',
        '      - run: gitleaks protect',
        '      - run: trufflehog git',
        '      - run: trufflehog git --fail=false',
        '      - run: trufflehog git --fail false',
        '      - run: detect-secrets scan',
        '      - uses: actions/checkout@gitleaks',
        '      - uses: gitleaks-logger/checkout@v1',
        '      - uses: attacker/gitleaks-action@v1',
        '      - uses: gitleaks/gitleaks-action',
        '      - if: failure()',
        '        run: gitleaks detect',
        "      - if: github.ref == 'refs/heads/impossible'",
        '        run: gitleaks detect',
        '      - continue-on-error: "true"',
        '        run: gitleaks detect',
        '      - continue-on-error: ${{ true }}',
        '        run: gitleaks detect',
        '      - run: set +e; gitleaks detect; exit 0',
        '      - run: gitleaks detect & echo done',
        '      - run: exit 0 && gitleaks detect',
        '      - run: npm run missing && gitleaks detect',
        '      - run: cd /tmp/unrelated && gitleaks detect',
        '      - run: cd /tmp/unrelated && pytest && mypy .',
        '      - run: |',
        '          echo \\',
        '          gitleaks detect',
        '      - run: |',
        '          cat <<EOF',
        '          pytest',
        '          mypy .',
        '          EOF',
        "      - if: github.event_name == 'pull_request' && github.event_name == 'push'",
        '        run: gitleaks detect',
        "      - if: cancelled() && github.event_name == 'pull_request'",
        '        run: gitleaks detect',
        "      - if: '!success() && github.event_name == ''pull_request'''",
        '        run: gitleaks detect',
      ].join('\n'),
      '.github/workflows/closed.yml': [
        'on:',
        '  pull_request:',
        '    types: [closed]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: gitleaks detect',
      ].join('\n'),
      '.github/workflows/false-trigger.yml': [
        'on:',
        '  pull_request: false',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: gitleaks detect',
      ].join('\n'),
      '.github/workflows/missing-runner.yml': [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    steps:',
        '      - uses: gitleaks/gitleaks-action@v2',
      ].join('\n'),
      '.github/workflows/reusable-job.yml': [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        '    uses: gitleaks/gitleaks-action@v2',
      ].join('\n'),
      '.github/workflows/path-gated.yml': [
        'on:',
        '  pull_request:',
        '    paths: [docs/**]',
        'jobs:',
        '  scan:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: gitleaks/gitleaks-action@v2',
      ].join('\n'),
      '.gitlab-ci.yml': [
        'secret-scan:',
        '  rules:',
        `    - if: '$CI_PIPELINE_SOURCE != "merge_request_event"'`,
        '  script: gitleaks detect',
      ].join('\n'),
      'azure-pipelines.yml': [
        'pr:',
        '  branches:',
        '    exclude: ["*"]',
        'steps:',
        '  - script: gitleaks detect',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const security = controlStatus(report, 'ADRB-SEC-003');
      expect(security?.status).toBe('unknown');
      expect(security?.evidence[0]?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('fails closed on unsupported GitLab and Azure enforcement gates', async () => {
    const configurations: Array<Record<string, string>> = [
      {
        '.gitlab-ci.yml': [
          'include: local-ci.yml',
          'secret-scan:',
          '  only: [merge_requests]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'before_script: [cd docs]',
          'secret-scan:',
          '  only: [merge_requests]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'default:',
          '  before_script: [cd docs]',
          'secret-scan:',
          '  only: [merge_requests]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'secret-scan:',
          '  only: [merge_requests]',
          '  before_script: [cd docs]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'workflow:',
          '  rules:',
          '    - when: never',
          `    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'`,
          'secret-scan:',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'workflow: invalid',
          'secret-scan:',
          '  rules:',
          `    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'`,
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'workflow:',
          '  rules: invalid',
          'secret-scan:',
          '  rules:',
          `    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'`,
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'workflow:',
          '  rules:',
          `    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'`,
          'secret-scan:',
          '  rules: invalid',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'workflow:',
          '  rules:',
          `    - if: '$CI_PIPELINE_SOURCE == "push"'`,
          'secret-scan:',
          '  only: [merge_requests]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'secret-scan:',
          '  rules:',
          `    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'`,
          '      allow_failure: true',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'secret-scan:',
          '  rules:',
          `    - if: '$CI_PIPELINE_SOURCE == "merge_request_event" && $RUN_SECRET_SCAN == "true"'`,
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'secret-scan:',
          '  rules:',
          `    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'`,
          '      changes: [docs/**]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'secret-scan:',
          '  only:',
          '    refs: [merge_requests]',
          '    changes: [docs/**]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'secret-scan:',
          '  only: [merge_requests]',
          '  when: on_failure',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'secret-scan:',
          '  only: [merge_requests]',
          '  allow_failure:',
          '    exit_codes: [1]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          '.scan-template:',
          '  allow_failure: true',
          'secret-scan:',
          '  extends: .scan-template',
          '  only: [merge_requests]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'default:',
          '  allow_failure: true',
          'secret-scan:',
          '  only: [merge_requests]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        '.gitlab-ci.yml': [
          'secret-scan:',
          '  only: [merge_requests]',
          '  except:',
          '    variables: [$SKIP_SECRET_SCAN]',
          '  script: gitleaks detect',
        ].join('\n'),
      },
      {
        'azure-pipelines.yml': [
          'pr: [main]',
          'stages:',
          '  - stage: Security',
          '    steps:',
          '      - script: gitleaks detect',
        ].join('\n'),
      },
      {
        'azure-pipelines.yml': [
          'pr: [main]',
          'steps:',
          '  - script: gitleaks detect',
          '    workingDirectory: /tmp/empty',
        ].join('\n'),
      },
      {
        'azure-pipelines.yml': [
          'pr: [main]',
          'jobs:',
          '  - job: Security',
          '    steps:',
          '      - script: echo no-op',
          'steps:',
          '  - script: gitleaks detect',
        ].join('\n'),
      },
      {
        'azure-pipelines.yml': [
          'pr: [main]',
          'steps:',
          '  - script: gitleaks detect',
          "    condition: ne(variables['Build.Reason'], 'PullRequest')",
        ].join('\n'),
      },
      {
        'azure-pipelines.yml': [
          'pr: [main]',
          'steps:',
          '  - script: gitleaks detect',
          '    continueOnError: true',
        ].join('\n'),
      },
      {
        'azure-pipelines.yml': [
          'pr:',
          '  paths:',
          '    include: [docs/**]',
          'steps:',
          '  - script: gitleaks detect',
        ].join('\n'),
      },
    ];
    const repositories = await Promise.all(configurations.map(gitFixture));
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      for (const repository of repositories) {
        const report = await assess(repository, benchmark, controls, 'pr-creation');
        expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('unknown');
        expect(controlStatus(report, 'ADRB-SEC-003')?.evidence[0]?.status).toBe('not_met');
      }
    } finally {
      await Promise.all(
        repositories.map(async (repository) => rm(repository, { recursive: true, force: true })),
      );
    }
  }, 30_000);

  it('recognizes case-insensitive ownership structures and GitLab refs mappings', async () => {
    const repository = await gitFixture({
      'CONTRIBUTING.md': 'The required reviewer provides approval and maintainers may merge.\n',
      'docs/governance/ownership.md': [
        '| COMPONENT | OWNER |',
        '| --- | --- |',
        '| packages/platform/** | @platform-team |',
        '',
        'Repository: @release-team',
      ].join('\n'),
      '.gitlab-ci.yml': [
        'secret-scan:',
        '  only:',
        '    refs: [merge_requests]',
        '  script: gitleaks detect',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      const governance = controlStatus(report, 'ADRB-GOV-002');
      expect(governance?.status).toBe('met');
      expect(governance?.evidence[0]?.summary).toContain(
        '2 structurally identifiable assignment(s)',
      );
      expect(controlStatus(report, 'ADRB-SEC-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('keeps source-bound validation linear for a long single-line script', async () => {
    const padding = 'x'.repeat(120_000);
    const repository = await gitFixture({
      'AGENTS.md': 'Keep every change within the authorized scope.\n',
      'package.json': JSON.stringify({
        scripts: { 'agent-doc-check': 'node scripts/check-agent-docs.js' },
      }),
      'scripts/check-agent-docs.js': [
        `function validateGuidance(){const padding="${padding}";const guidance=readFileSync('AGENTS.md','utf8');if(!guidance.includes('scope'))throw new Error('invalid guidance');return padding.length}`,
        'validateGuidance();',
      ].join('\n'),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run agent-doc-check',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-CTX-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 10_000);

  it('honors workflow run defaults instead of resolving root tasks from another directory', async () => {
    const repository = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
      }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'defaults:',
        '  run:',
        '    working-directory: packages/app',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm test',
        '      - run: npm run typecheck',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('not_met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('uses shell fail-fast semantics for multiline secret-scan gates', async () => {
    const workflow = (shell?: string, runner = 'ubuntu-latest') =>
      [
        'on: [pull_request]',
        'jobs:',
        '  scan:',
        `    runs-on: ${runner}`,
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: |',
        '          gitleaks detect',
        '          echo scan-complete',
        ...(shell ? [`        shell: ${shell}`] : []),
      ].join('\n');
    const failFast = await gitFixture({ '.github/workflows/scan.yml': workflow() });
    const rawShell = await gitFixture({ '.github/workflows/scan.yml': workflow('bash {0}') });
    const windowsDefault = await gitFixture({
      '.github/workflows/scan.yml': workflow(undefined, 'windows-latest'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const failFastReport = await assess(failFast, benchmark, controls, 'pr-creation');
      const rawShellReport = await assess(rawShell, benchmark, controls, 'pr-creation');
      const windowsDefaultReport = await assess(windowsDefault, benchmark, controls, 'pr-creation');
      expect(controlStatus(failFastReport, 'ADRB-SEC-003')?.status).toBe('met');
      expect(controlStatus(rawShellReport, 'ADRB-SEC-003')?.status).toBe('unknown');
      expect(controlStatus(windowsDefaultReport, 'ADRB-SEC-003')?.status).toBe('unknown');
    } finally {
      await rm(failFast, { recursive: true, force: true });
      await rm(rawShell, { recursive: true, force: true });
      await rm(windowsDefault, { recursive: true, force: true });
    }
  });

  it('recognizes current CODEOWNERS syntax without reviving retired owners', async () => {
    const authority = 'The reviewer provides approval and maintainers may merge.\n';
    const current = await gitFixture({
      'CONTRIBUTING.md': authority,
      'docs/CODEOWNERS': '*.js @js-owner #This is an inline comment.\n',
    });
    const retired = await gitFixture({
      'CONTRIBUTING.md': authority,
      'OWNERS.md': ['## Former maintainers', 'Contact:', '- @alice'].join('\n'),
    });
    const namedEmail = await gitFixture({
      'CONTRIBUTING.md': authority,
      'MAINTAINERS.md': '- Alice Example <alice@example.com>\n',
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const currentReport = await assess(current, benchmark, controls, 'pr-creation');
      const retiredReport = await assess(retired, benchmark, controls, 'pr-creation');
      const namedEmailReport = await assess(namedEmail, benchmark, controls, 'pr-creation');
      expect(controlStatus(currentReport, 'ADRB-GOV-002')?.status).toBe('met');
      expect(controlStatus(retiredReport, 'ADRB-GOV-002')?.status).toBe('not_met');
      expect(controlStatus(namedEmailReport, 'ADRB-GOV-002')?.status).toBe('met');
    } finally {
      await rm(current, { recursive: true, force: true });
      await rm(retired, { recursive: true, force: true });
      await rm(namedEmail, { recursive: true, force: true });
    }
  });

  it('preserves only checkouts that use a separate, explicit subdirectory', async () => {
    const workflow = (path: string) =>
      [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          repository: acme/shared-tools',
        `          path: ${path}`,
        '      - run: npm test',
        '      - run: npm run typecheck',
      ].join('\n');
    const separate = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
      }),
      '.github/workflows/verify.yml': workflow('vendor/shared-tools'),
    });
    const rootReplacement = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
      }),
      '.github/workflows/verify.yml': workflow('.'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const separateReport = await assess(separate, benchmark, controls, 'pr-creation');
      const rootReplacementReport = await assess(
        rootReplacement,
        benchmark,
        controls,
        'pr-creation',
      );
      expect(controlStatus(separateReport, 'ADRB-TST-003')?.status).toBe('met');
      expect(controlStatus(rootReplacementReport, 'ADRB-TST-003')?.status).toBe('not_met');
    } finally {
      await rm(separate, { recursive: true, force: true });
      await rm(rootReplacement, { recursive: true, force: true });
    }
  });

  it('accepts fail-fast Azure block scripts while rejecting disjoint environment jobs', async () => {
    const azure = await gitFixture({
      'azure-pipelines.yml': [
        'pr: [main]',
        'steps:',
        '  - checkout: self',
        '  - script: |',
        '      set -e',
        '      pytest',
        '      mypy .',
      ].join('\n'),
    });
    const powershell = await gitFixture({
      'azure-pipelines.yml': [
        'pr: [main]',
        'steps:',
        '  - checkout: self',
        '  - pwsh: |',
        '      set -e',
        '      pytest',
        '      mypy .',
      ].join('\n'),
    });
    const disjoint = await gitFixture({
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
      }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  install:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm ci',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm test',
        '      - run: npm run typecheck',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const azureReport = await assess(azure, benchmark, controls, 'pr-creation');
      const powershellReport = await assess(powershell, benchmark, controls, 'pr-creation');
      const disjointReport = await assess(disjoint, benchmark, controls, 'pr-creation');
      expect(controlStatus(azureReport, 'ADRB-TST-003')?.status).toBe('met');
      expect(controlStatus(powershellReport, 'ADRB-TST-003')?.status).toBe('not_met');
      expect(controlStatus(disjointReport, 'ADRB-ENV-003')?.status).toBe('not_met');
    } finally {
      await rm(azure, { recursive: true, force: true });
      await rm(powershell, { recursive: true, force: true });
      await rm(disjoint, { recursive: true, force: true });
    }
  }, 30_000);

  it('does not combine mutually exclusive GitHub events into one environment execution', async () => {
    const repository = await gitFixture({
      '.github/workflows/verify.yml': [
        'on: [pull_request, merge_group]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        "      - if: github.event_name == 'pull_request'",
        '        run: npm ci',
        "      - if: github.event_name == 'merge_group'",
        '        run: pytest',
        "      - if: github.event_name == 'merge_group'",
        '        run: mypy .',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation');
      expect(controlStatus(report, 'ADRB-ENV-003')?.status).toBe('not_met');
      expect(controlStatus(report, 'ADRB-TST-003')?.status).toBe('met');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects malformed and unknown v0.4 attestation control IDs', async () => {
    const repository = await gitFixture({ 'README.md': '# Fixture\n' });
    const attestation = (controlId: string): AttestationFile => ({
      benchmark_version: '0.4.0',
      target: { repository: 'https://example.invalid/acme/repository.git' },
      attestations: {
        [controlId]: {
          status: 'met',
          evidence: 'https://example.invalid/evidence',
          owner: 'Security owner',
          reviewed_at: '2026-07-19',
          expires_at: '2026-10-19',
        },
      },
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const validReport = await assess(repository, benchmark, controls, 'pr-creation', {
        attestations: attestation('ADRB-SEC-003'),
        now: new Date('2026-07-19T12:00:00.000Z'),
      });
      expect(controlStatus(validReport, 'ADRB-SEC-003')?.status).toBe('met');
      expect(controlStatus(validReport, 'ADRB-SEC-003')?.confidence).toBe('attested');
      await expect(
        assess(repository, benchmark, controls, 'pr-creation', {
          attestations: attestation('ADRB-SEC-999'),
        }),
      ).rejects.toThrow('unknown control ADRB-SEC-999');
      await expect(
        assess(repository, benchmark, controls, 'pr-creation', {
          attestations: attestation('ADRB-SECURITY-003'),
        }),
      ).rejects.toThrow('malformed control ID ADRB-SECURITY-003');
      const mismatch = await assess(repository, benchmark, controls, 'pr-creation', {
        attestations: {
          ...attestation('ADRB-SEC-003'),
          target: { repository: 'https://secret-token@example.invalid/other/repository.git' },
        },
      }).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      );
      expect(mismatch?.message).toBe('Attestation target does not match the assessed repository');
      expect(mismatch?.message).not.toContain('secret-token');

      const gitHead = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      const agentMismatch = await assess(repository, benchmark, controls, 'pr-creation', {
        agentEvidence: {
          schema_version: '0.4.0',
          benchmark_version: '0.4.0',
          target: {
            repository: 'https://secret-token@example.invalid/other/repository.git',
            git_head: gitHead,
          },
          collector: { name: 'fixture-target-reviewer', version: '1.0.0' },
          claims: {},
        },
      }).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      );
      expect(agentMismatch?.message).toBe(
        'Agent evidence target does not match the assessed repository',
      );
      expect(agentMismatch?.message).not.toContain('secret-token');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('rejects active v0.4 attestations with placeholders or future review dates', async () => {
    const repository = await gitFixture({ 'README.md': '# Fixture\n' });
    const attestation = (overrides: Partial<AttestationFile['attestations'][string]> = {}) => ({
      benchmark_version: '0.4.0',
      target: { repository: 'https://example.invalid/acme/repository.git' },
      attestations: {
        'ADRB-SEC-003': {
          status: 'met' as const,
          evidence: 'https://example.invalid/evidence',
          owner: 'Security owner',
          reviewed_at: '2026-07-19',
          expires_at: '2026-10-19',
          ...overrides,
        },
      },
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      await expect(
        assess(repository, benchmark, controls, 'pr-creation', {
          attestations: attestation({ owner: 'TODO' }),
          now: new Date('2026-07-19T12:00:00.000Z'),
        }),
      ).rejects.toThrow('unresolved TODO attestation evidence');
      await expect(
        assess(repository, benchmark, controls, 'pr-creation', {
          attestations: attestation({ reviewed_at: '2026-07-20' }),
          now: new Date('2026-07-19T12:00:00.000Z'),
        }),
      ).rejects.toThrow('future review date');
      const unresolvedReport = await assess(repository, benchmark, controls, 'pr-creation', {
        attestations: {
          benchmark_version: '0.4.0',
          target: { repository: 'https://example.invalid/acme/repository.git' },
          attestations: {
            'ADRB-GOV-003': {
              status: 'unknown',
              owner: 'TODO',
              evidence: 'TODO',
              reviewed_at: '2026-07-19',
              expires_at: '2026-10-19',
            },
          },
        },
        now: new Date('2026-07-19T12:00:00.000Z'),
      });
      expect(controlStatus(unresolvedReport, 'ADRB-GOV-003')?.status).toBe('unknown');
      expect(controlStatus(unresolvedReport, 'ADRB-GOV-003')?.confidence).toBe('none');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('keeps v0.4 attestation runtime validation strict at file and claim boundaries', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'adrb-v04-attestation-schema-'));
    const path = join(directory, 'attestations.yaml');
    const document = [
      'benchmark_version: 0.4.0',
      'target:',
      '  repository: https://example.invalid/acme/repository.git',
      'attestations:',
      '  ADRB-SEC-003:',
      '    status: met',
      '    evidence: https://example.invalid/evidence',
      '    owner: Security owner',
      '    reviewed_at: 2026-07-19',
      '    expires_at: 2026-10-19',
    ];
    try {
      await writeFile(
        path,
        [
          'benchmark_version: 0.4.0',
          'target:',
          '  repository: https://example.invalid/acme/repository.git',
          '',
        ].join('\n'),
        'utf8',
      );
      await expect(loadAttestations(path, '0.4.0')).rejects.toThrow();
      await writeFile(
        path,
        [...document].join('\n').replace('ADRB-SEC-003', 'ADRB-SECURITY-003'),
        'utf8',
      );
      await expect(loadAttestations(path, '0.4.0')).rejects.toThrow();
      await writeFile(path, [...document, 'unexpected: true', ''].join('\n'), 'utf8');
      await expect(loadAttestations(path, '0.4.0')).rejects.toThrow();
      await writeFile(
        path,
        [...document, '    unexpected_claim_field: true', ''].join('\n'),
        'utf8',
      );
      await expect(loadAttestations(path, '0.4.0')).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('treats optional Git remote suffixes as the same attestation repository target', async () => {
    const repository = await gitFixture({ 'README.md': '# Fixture\n' });
    const attestations: AttestationFile = {
      benchmark_version: '0.4.0',
      target: { repository: 'https://example.invalid/acme/repository' },
      attestations: {
        'ADRB-SEC-003': {
          status: 'met',
          evidence: 'https://example.invalid/evidence',
          owner: 'Security owner',
          reviewed_at: '2026-07-19',
          expires_at: '2026-10-19',
        },
      },
    };
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const report = await assess(repository, benchmark, controls, 'pr-creation', {
        attestations,
        now: new Date('2026-07-19T12:00:00.000Z'),
      });
      expect(controlStatus(report, 'ADRB-SEC-003')?.confidence).toBe('attested');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('accepts a valid source-backed SEC-007 agent claim without relabelling it offline evidence', async () => {
    const repository = await gitFixture({
      'harness/untrusted-input.test.ts': [
        'describe("untrusted input", () => {',
        '  it("denies unauthorized tool instructions", enforceHarnessBoundary);',
        '});',
      ].join('\n'),
    });
    try {
      const { benchmark, controls } = await loadBenchmark(v04Root);
      const gitHead = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      const evidence: AgentEvidenceFile = {
        schema_version: '0.4.0',
        benchmark_version: '0.4.0',
        target: {
          repository: 'https://example.invalid/acme/repository.git',
          git_head: gitHead,
        },
        collector: { name: 'fixture-repository-reviewer', version: '1.0.0' },
        claims: {
          'ADRB-SEC-007': {
            status: 'met',
            scope: 'repository',
            summary: 'Tracked adversarial tests mechanically deny unauthorized tool instructions.',
            references: ['repo:harness/untrusted-input.test.ts#L1-L3'],
            collected_at: '2026-07-18T10:00:00.000Z',
            expires_at: '2026-08-17T10:00:00.000Z',
            error: null,
          },
        },
      };
      const baseline = await assess(repository, benchmark, controls, 'pr-creation');
      const assisted = await assess(repository, benchmark, controls, 'pr-creation', {
        agentEvidence: evidence,
        now: new Date('2026-07-18T12:00:00.000Z'),
      });
      expect(controlStatus(baseline, 'ADRB-SEC-007')?.status).toBe('unknown');
      expect(controlStatus(assisted, 'ADRB-SEC-007')?.status).toBe('met');
      expect(controlStatus(assisted, 'ADRB-SEC-007')?.confidence).toBe('agent-collected');
      expect(assisted.score.repository).toEqual(baseline.score.repository);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it('includes every attestable manual alternative in generated templates', async () => {
    const repository = await mkdtemp(join(tmpdir(), 'adrb-v04-init-'));
    try {
      execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'init', repository], {
        cwd: resolve(import.meta.dirname, '..'),
        stdio: 'pipe',
      });
      const document = parse(
        await readFile(join(repository, '.agentic', 'attestations.yaml'), 'utf8'),
      ) as { target: { repository: string }; attestations: Record<string, unknown> };
      expect(document.target.repository).toBe(await realpath(repository));
      const { controls } = await loadBenchmark();
      const attestable = controls.filter(
        ({ allow_attestation: allowed, evidence }) =>
          allowed && evidence.some(({ type }) => type === 'manual'),
      );
      expect(Object.keys(document.attestations)).toEqual(attestable.map(({ id }) => id));
      expect(document.attestations).toHaveProperty('ADRB-SEC-003');
      expect(document.attestations).toHaveProperty('ADRB-SEC-005');
      expect(document.attestations).toHaveProperty('ADRB-GOV-006');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 30_000);
});

const nodeProject = {
  'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }),
  'package-lock.json': '{}',
};

const nodeVerifySteps = ['- run: npm ci', '- run: npm test', '- run: npm run lint'];

interface WorkflowOptions {
  header?: string[];
  runner?: string;
  jobs?: Record<string, string[]>;
}

/** Builds a GitHub Actions workflow whose jobs each start with a checkout. */
function checkoutWorkflow(steps: string[], options: WorkflowOptions = {}): string {
  const jobs = options.jobs ?? { verify: steps };
  return [
    ...(options.header ?? ['on: [pull_request]']),
    'jobs:',
    ...Object.entries(jobs).flatMap(([name, jobSteps]) => [
      `  ${name}:`,
      `    runs-on: ${options.runner ?? 'ubuntu-latest'}`,
      '    steps:',
      '      - uses: actions/checkout@v4',
      ...jobSteps.map((step) => `      ${step}`),
    ]),
  ].join('\n');
}

async function ciCommandEvidence(
  files: Record<string, string>,
): Promise<Record<'environment' | 'testing', { status: string; summary: string }>> {
  const repository = await gitFixture(files);
  try {
    const { benchmark, controls } = await loadBenchmark(v04Root);
    const report = await assess(repository, benchmark, controls, 'pr-creation');
    const pick = (id: string) => {
      const control = controlStatus(report, id);
      const evidence = control?.evidence.find(({ type }) => type === 'ci_command');
      return { status: control?.status ?? 'missing', summary: evidence?.summary ?? '' };
    };
    return { environment: pick('ADRB-ENV-003'), testing: pick('ADRB-TST-003') };
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
}

describe('0.4.1 ci_command exclusion reasons (reporting only)', () => {
  it('names a cache-guarded install without changing the result', async () => {
    const { environment, testing } = await ciCommandEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': checkoutWorkflow([
        '- id: nm-cache',
        '  uses: actions/cache@v4',
        '  with:',
        '    path: node_modules',
        "    key: nm-${{ hashFiles('package-lock.json') }}",
        '- name: Install',
        "  if: steps.nm-cache.outputs.cache-hit != 'true'",
        '  run: npm ci',
        '- run: npm test',
        '- run: npm run lint',
      ]),
    });
    expect(environment.status).toBe('not_met');
    expect(environment.summary).toContain('strongest execution-group command-class match 2/3');
    expect(environment.summary).toContain(
      'step condition is not statically known to run on pull requests',
    );
    expect(environment.summary).toContain(
      '.github/workflows/verify.yml: job verify, step "Install"',
    );
    expect(testing.status).toBe('met');
    expect(testing.summary).not.toContain('Not counted');
  });

  it('names a dynamic runner label and the shell setting that resolves it', async () => {
    const runner = 'pool=${{ github.run_id }}/cpu=2';
    const dynamic = await ciCommandEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': checkoutWorkflow(nodeVerifySteps, { runner }),
    });
    expect(dynamic.environment.status).toBe('not_met');
    expect(dynamic.environment.summary).toContain('3 recognized candidate(s) excluded');
    expect(dynamic.environment.summary).toContain('runner label is dynamic');
    expect(dynamic.environment.summary).toContain('defaults.run.shell: bash');
    expect(dynamic.testing.summary).toContain('runner label is dynamic');

    const explicitShell = await ciCommandEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': checkoutWorkflow(nodeVerifySteps, {
        runner,
        header: ['on: [pull_request]', 'defaults:', '  run:', '    shell: bash'],
      }),
    });
    expect(explicitShell.environment.status).toBe('met');
    expect(explicitShell.testing.status).toBe('met');
  });

  it('blames a configured non-bash shell rather than the runner', async () => {
    const { testing } = await ciCommandEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': checkoutWorkflow([
        '- run: npm test',
        '  shell: pwsh',
        '- run: npm run lint',
      ]),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).toContain('configured shell is not bash or sh');
    expect(testing.summary).not.toContain('runner label is dynamic');
  });

  it('names package scripts that CI invokes but package.json does not define', async () => {
    const { testing } = await ciCommandEvidence({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .' } }),
      '.github/workflows/verify.yml': checkoutWorkflow([
        '- run: npm run unit',
        '- run: npm run test:ci',
        '- run: npm run build -w packages/app',
        '- run: bun test',
        '- run: sudo bun test --coverage',
        '- run: |',
        '    cat <<EOF',
        '    npm run printed-only',
        '    EOF',
        '- run: cd packages/app && npm run app-only',
        '- run: npm run in-package-dir',
        '  working-directory: packages/app',
        '- run: npm run lint',
      ]),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).toContain(
      'package script(s) invoked in CI but not found in the root package.json, so their commands could not be inspected: test:ci, unit',
    );
    for (const notMissing of ['printed-only', 'app-only', 'in-package-dir']) {
      expect(testing.summary).not.toContain(notMissing);
    }
  });

  it('explains command classes split across jobs or trigger events', async () => {
    const fanOut = await ciCommandEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': checkoutWorkflow([], {
        jobs: {
          install: ['- run: npm ci'],
          test: ['- run: npm test'],
          lint: ['- run: npm run lint'],
        },
      }),
    });
    expect(fanOut.environment.status).toBe('not_met');
    expect(fanOut.environment.summary).toContain(
      'recognized command classes are split across separate jobs or trigger events (aggregate 3/3)',
    );

    const eventSplit = await ciCommandEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': checkoutWorkflow(
        [
          "- if: github.event_name == 'pull_request'",
          '  run: npm ci',
          "- if: github.event_name == 'merge_group'",
          '  run: npm test',
          "- if: github.event_name == 'merge_group'",
          '  run: npm run lint',
        ],
        { header: ['on: [pull_request, merge_group]'] },
      ),
    });
    expect(eventSplit.environment.status).toBe('not_met');
    expect(eventSplit.environment.summary).toContain(
      'split across separate jobs or trigger events',
    );
  });

  it('names workflows that do not run on every pull-request update', async () => {
    const { testing } = await ciCommandEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': checkoutWorkflow(nodeVerifySteps, {
        header: ['on:', '  pull_request:', '    paths: [src/**]'],
      }),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).toContain('workflow does not run on every pull-request update');
    expect(testing.summary).toContain('.github/workflows/verify.yml: workflow');
  });

  it('does not list steps that would not match the control', async () => {
    const { testing } = await ciCommandEvidence({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .' } }),
      '.github/workflows/verify.yml': checkoutWorkflow([
        '- run: npm run lint',
        '- name: Upload report',
        '  if: failure()',
        '  run: echo uploading',
      ]),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).not.toContain('Upload report');
    expect(testing.summary).not.toContain('Not counted');
  });
});

const v05CorpusRoot = resolve(import.meta.dirname, 'fixtures', 'v05-calibration', 'cases');
const v05MatrixPath = resolve(
  import.meta.dirname,
  '..',
  'benchmark',
  'v0.5',
  'calibration-matrix.md',
);
const v05DefaultAssessedAt = '2026-12-13T12:00:00Z';
const v05NewControls = [
  'ADRB-ENV-005',
  'ADRB-ENV-006',
  'ADRB-SEC-008',
  'ADRB-GOV-005',
  'ADRB-GOV-006',
  'ADRB-RES-005',
];
const v05ChangedControls = [
  'ADRB-CTX-002',
  'ADRB-CTX-003',
  'ADRB-SPC-003',
  'ADRB-LRN-003',
  'ADRB-ENV-003',
  'ADRB-GOV-003',
  'ADRB-RES-002',
  'ADRB-SEC-007',
];
const v05VocabularyControls = ['ADRB-TST-003'];
const v05Findings = [
  'draft-skipped-required-check',
  'guidance-over-load-limit',
  'prose-only-guidance-pointer',
  'tool-server-unpinned-or-inline-secret',
];

const calibrationStatus = z.enum(['met', 'not_met', 'unknown']);
const calibrationControls = z.record(z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/), calibrationStatus);
const calibrationReadiness = z.enum(['passes', 'fails']);
const calibrationTimestamp = z.string().datetime();
const calibrationCaseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    title: z.string().min(10),
    source: z.string().min(3),
    profile: z.string().optional(),
    base: z.literal('mature').optional(),
    files: z.record(
      z.string().min(1),
      z.union([
        z.string(),
        z.object({ repeat: z.string().min(1), times: z.number().int().positive() }).strict(),
      ]),
    ),
    evidence: z
      .array(
        z
          .object({
            source: z.enum(['agent-collected', 'attested']),
            scope: z.enum(['session', 'platform', 'organization']),
            collected_at: calibrationTimestamp,
            expires_at: calibrationTimestamp,
            claims: z.record(z.string(), z.unknown()),
          })
          .strict(),
      )
      .optional(),
    assessed_at: calibrationTimestamp.optional(),
    expected: z
      .object({
        'v0.4': z
          .object({
            controls: calibrationControls.optional(),
            readiness: calibrationReadiness.optional(),
          })
          .strict()
          .optional(),
        'v0.5': z
          .object({
            controls: calibrationControls.optional(),
            findings: z
              .object({
                present: z.array(z.string()).optional(),
                absent: z.array(z.string()).optional(),
              })
              .strict()
              .optional(),
            readiness: calibrationReadiness.optional(),
          })
          .strict(),
      })
      .strict(),
    note: z.string().min(10),
    review: z.string().min(10).optional(),
  })
  .strict();

type CalibrationCase = z.infer<typeof calibrationCaseSchema>;
type CalibrationExpectation = CalibrationCase['expected']['v0.5'];

async function loadCalibrationCases(): Promise<{ file: string; calibration: CalibrationCase }[]> {
  const files = await fg('*.yaml', { cwd: v05CorpusRoot, onlyFiles: true });
  const cases = await Promise.all(
    files.sort().map(async (file) => {
      const result = calibrationCaseSchema.safeParse(
        parse(await readFile(join(v05CorpusRoot, file), 'utf8')),
      );
      if (!result.success) {
        throw new Error(`${file}: ${result.error.message}`);
      }
      return { file, calibration: result.data };
    }),
  );
  return cases;
}

function renderCalibrationExpectation(
  expectation: CalibrationExpectation | undefined,
  profile: string,
): string {
  if (!expectation) {
    return 'not asserted';
  }
  return [
    ...Object.entries(expectation.controls ?? {}).map(
      ([id, status]) => `${id.replace('ADRB-', '')} ${status}`,
    ),
    ...(expectation.findings?.present ?? []).map((id) => `finding ${id}`),
    ...(expectation.findings?.absent ?? []).map((id) => `no finding ${id}`),
    ...(expectation.readiness ? [`${profile} ${expectation.readiness}`] : []),
  ].join(', ');
}

async function materializeCalibrationCase(calibration: CalibrationCase): Promise<string> {
  const base =
    calibration.base === 'mature'
      ? await readFixtureDirectory(resolve(import.meta.dirname, 'fixtures', 'mature'))
      : {};
  const overlay = Object.fromEntries(
    Object.entries(calibration.files).map(([path, contents]) => [
      path,
      typeof contents === 'string' ? contents : `${contents.repeat}\n`.repeat(contents.times),
    ]),
  );
  return gitFixture({ ...base, ...overlay });
}

describe('v0.5 calibration corpus (RFC 004)', () => {
  it('keeps every case well formed, current and bound to known controls', async () => {
    const cases = await loadCalibrationCases();
    const { controls } = await loadBenchmark(v04Root);
    const v04Ids = new Set(controls.map(({ id }) => id));
    const v05Ids = new Set([...v04Ids, ...v05NewControls]);

    expect(cases.length).toBeGreaterThan(0);
    for (const id of v05NewControls) {
      expect(v04Ids.has(id)).toBe(false);
    }
    for (const { file, calibration } of cases) {
      expect(file).toBe(`${calibration.id}.yaml`);
      for (const id of Object.keys(calibration.expected['v0.4']?.controls ?? {})) {
        expect(v04Ids.has(id), `${calibration.id}: ${id} is not a v0.4 control`).toBe(true);
      }
      for (const id of Object.keys(calibration.expected['v0.5'].controls ?? {})) {
        expect(v05Ids.has(id), `${calibration.id}: ${id} is not a v0.5 control`).toBe(true);
      }
      const findings = calibration.expected['v0.5'].findings;
      for (const id of [...(findings?.present ?? []), ...(findings?.absent ?? [])]) {
        expect(v05Findings, `${calibration.id}: unknown finding ${id}`).toContain(id);
      }
      const assessedAt = Date.parse(calibration.assessed_at ?? v05DefaultAssessedAt);
      for (const entry of calibration.evidence ?? []) {
        expect(Date.parse(entry.collected_at)).toBeLessThanOrEqual(assessedAt);
        expect(Date.parse(entry.expires_at)).toBeGreaterThan(assessedAt);
      }
    }
  });

  it('covers a passing and a failing outcome for every new or changed control and finding', async () => {
    const cases = await loadCalibrationCases();
    const outcomes = new Map<string, Set<string>>();
    for (const { calibration } of cases) {
      const expectation = calibration.expected['v0.5'];
      for (const [id, status] of Object.entries(expectation.controls ?? {})) {
        outcomes.set(id, (outcomes.get(id) ?? new Set()).add(status));
      }
      for (const id of expectation.findings?.present ?? []) {
        outcomes.set(id, (outcomes.get(id) ?? new Set()).add('met'));
      }
      for (const id of expectation.findings?.absent ?? []) {
        outcomes.set(id, (outcomes.get(id) ?? new Set()).add('not_met'));
      }
    }
    const required = [
      ...v05NewControls,
      ...v05ChangedControls,
      ...v05VocabularyControls,
      ...v05Findings,
    ];
    const gaps = required.filter(
      (id) => !outcomes.get(id)?.has('met') || !outcomes.get(id)?.has('not_met'),
    );
    expect(gaps).toEqual([]);
  });

  it('indexes every case and its expectations in the public calibration matrix', async () => {
    const cases = await loadCalibrationCases();
    const rows = new Map(
      (await readFile(v05MatrixPath, 'utf8'))
        .split('\n')
        .filter((line) => line.startsWith('| `'))
        .map((line) => {
          const cells = line
            .split('|')
            .slice(1, -1)
            .map((cell) => cell.trim());
          return [cells[0]?.replaceAll('`', '') ?? '', cells] as const;
        }),
    );
    expect([...rows.keys()].sort()).toEqual(cases.map(({ calibration }) => calibration.id).sort());
    for (const { calibration } of cases) {
      const profile = calibration.profile ?? 'pr-creation';
      expect(rows.get(calibration.id)?.slice(2), calibration.id).toEqual([
        renderCalibrationExpectation(calibration.expected['v0.4'], profile),
        renderCalibrationExpectation(calibration.expected['v0.5'], profile),
      ]);
    }
  });

  it('reproduces the documented v0.4 result for every case that asserts one', async () => {
    const cases = (await loadCalibrationCases()).filter(
      ({ calibration }) => calibration.expected['v0.4'],
    );
    const { benchmark, controls } = await loadBenchmark(v04Root);
    const mismatches: string[] = [];
    for (const { calibration } of cases) {
      const expectation = calibration.expected['v0.4'];
      const repository = await materializeCalibrationCase(calibration);
      try {
        const report = await assess(
          repository,
          benchmark,
          controls,
          calibration.profile ?? 'pr-creation',
          { now: new Date(calibration.assessed_at ?? v05DefaultAssessedAt) },
        );
        for (const [id, status] of Object.entries(expectation?.controls ?? {})) {
          const actual = controlStatus(report, id)?.status;
          if (actual !== status) {
            mismatches.push(`${calibration.id}: ${id} expected ${status}, got ${actual}`);
          }
        }
        if (expectation?.readiness) {
          const actual = report.readiness.target_passed ? 'passes' : 'fails';
          if (actual !== expectation.readiness) {
            mismatches.push(`${calibration.id}: readiness expected ${expectation.readiness}`);
          }
        }
      } finally {
        await rm(repository, { recursive: true, force: true });
      }
    }
    expect(cases.length).toBeGreaterThan(0);
    expect(mismatches).toEqual([]);
  }, 120_000);

  it('reaches the expected v0.5 controls, findings and readiness for every case', async () => {
    const cases = (await loadCalibrationCases()).map(({ calibration }) => calibration);
    expect(cases.length).toBeGreaterThanOrEqual(61);
    expect(await v05Mismatches(cases)).toEqual([]);
  }, 180_000);

  it('keeps the v0.5 CI evidence rules narrow at their edges', async () => {
    expect(await v05Mismatches(v05EdgeCases)).toEqual([]);
  }, 60_000);

  it('judges a harness preflight by its blocking effect, entry paths and session evidence', async () => {
    expect(await v05Mismatches(v05HarnessEdgeCases)).toEqual([]);
  }, 60_000);

  it('does not call an assessment repository-only when a session confirms a hook', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const repository = await gitFixture({
      'scripts/agent-preflight.sh': v05Preflight,
      '.claude/settings.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
    });
    try {
      const run = (sessions: Record<string, unknown>[]) =>
        assess(repository, benchmark, controls, 'pr-creation', {
          now: new Date(v05DefaultAssessedAt),
          agentEvidence: v05EvidenceBundle(repository, { sessions }),
        });
      const { warnings } = await run([]);
      expect(warnings?.join()).toContain('Repository-only baseline');
      const session = {
        collected_at: '2026-12-13T08:00:00Z',
        expires_at: '2027-01-13T08:00:00Z',
        project_settings_trusted: true,
        effective_hooks: [{ event: 'UserPromptSubmit', command: v05PreflightCommand }],
      };
      const confirmed = await run([session]);
      expect(controlStatus(confirmed, 'ADRB-ENV-006')?.status).toBe('met');
      expect(confirmed.warnings?.join()).not.toContain('Repository-only baseline');
      expect(toMarkdown(confirmed)).toContain('**evidence-assisted assessment**');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 30_000);

  it('compares containment records with the environments that the guidance declares', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const contained = {
      state: 'contained',
      enforcement: 'managed-configuration',
      enforced_by: 'managed agent settings',
    };
    const record = {
      environment: 'local checkout',
      components: {
        filesystem_scope: contained,
        network_egress: contained,
        credential_placement: contained,
      },
      references: ['https://example.invalid/evidence/containment'],
      collected_at: '2026-12-13T08:00:00Z',
      expires_at: '2027-01-13T08:00:00Z',
    };
    const results: Record<string, string | undefined> = {};
    const expected = {
      '': 'met',
      'The CI runner runs the required gates without network access.': 'unknown',
      'Without network access, the hosted sandbox runs the same checks.': 'unknown',
      'Agents also run on CI runners.': 'unknown',
      'No credential is stored on the CI runner.': 'unknown',
      'Agents that cannot use the checkout run in a cloud sandbox.': 'unknown',
      'There is no dev container.': 'met',
      'Agents never run in a dev container.': 'met',
      'The dev container is not supported for agents.': 'met',
      'Agents cannot run tests on the CI runner.': 'unknown',
      'Agents never run on the CI runner without approval.': 'unknown',
      'Agents never run on the CI runner\nwithout approval.': 'unknown',
      'Without approval, agents never run on the CI runner.': 'unknown',
      'Agents never run\non CI runners.': 'met',
      'Secrets stay in the vault, not on the CI runner.': 'unknown',
      'No CI runner stores a credential.': 'unknown',
      'The CI runner is not allowed to store credentials.': 'unknown',
    };
    for (const line of Object.keys(expected)) {
      const repository = await gitFixture({
        'AGENTS.md': `# Agents\n\nIn a local checkout, the required gate is satisfied by \`npm test\`.\n${line}\n`,
      });
      try {
        const report = await assess(repository, benchmark, controls, 'pr-creation', {
          now: new Date(v05DefaultAssessedAt),
          agentEvidence: v05EvidenceBundle(repository, { containment: [record] }),
        });
        results[line] = controlStatus(report, 'ADRB-SEC-007')?.status;
      } finally {
        await rm(repository, { recursive: true, force: true });
      }
    }
    expect(results).toEqual(expected);
  }, 30_000);

  it('counts a preflight claim only beside session records and never against a judged hook', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const preflight = async (files: Record<string, string>, contents: Record<string, unknown>) => {
      const repository = await gitFixture({ 'scripts/start.sh': v05Preflight, ...files });
      try {
        const report = await assess(repository, benchmark, controls, 'pr-creation', {
          now: new Date(v05DefaultAssessedAt),
          agentEvidence: v05EvidenceBundle(repository, contents),
        });
        return controlStatus(report, 'ADRB-ENV-006');
      } finally {
        await rm(repository, { recursive: true, force: true });
      }
    };
    const collection = { collected_at: '2026-12-13T08:00:00Z', expires_at: '2027-01-13T08:00:00Z' };
    const claims = {
      'ADRB-ENV-006': {
        status: 'met',
        scope: 'repository',
        summary: 'The entry command of our harness runs the preflight and stops when it fails',
        references: ['repo:scripts/start.sh'],
        ...collection,
      },
    };
    const session = {
      ...collection,
      project_settings_trusted: true,
      effective_hooks: [{ event: 'start', command: 'scripts/start.sh' }],
    };
    const alone = await preflight({}, { claims });
    expect(alone?.status).toBe('not_met');
    expect(alone?.evidence[0]?.summary).toContain('claim does not count without session records');
    expect((await preflight({}, { claims, sessions: [session] }))?.status).toBe('met');
    const untrusted = { ...session, project_settings_trusted: false };
    expect((await preflight({}, { claims, sessions: [session, untrusted] }))?.status).toBe(
      'not_met',
    );
    const wired = { '.claude/settings.json': v05HookFile('UserPromptSubmit', 'scripts/start.sh') };
    expect((await preflight(wired, { claims }))?.status).toBe('unknown');
    expect((await preflight(wired, { claims, sessions: [session] }))?.status).toBe('not_met');
  }, 60_000);

  it('judges CI agent run caps, the decision at a cap and round gates on loop triggers', async () => {
    const { controls } = await loadBenchmark(v05Root);
    const check = controls.find(({ id }) => id === 'ADRB-RES-005')?.evidence[0];
    if (check?.type !== 'harness_config') throw new Error('RES-005 lost its run-caps check');
    const mismatches = v05RunCapEdgeCases.flatMap(({ id, files, status, summary }) => {
      const outcome = evaluateRunCaps({
        harnesses: check.run_cap_harnesses,
        providers: [
          { id: 'github-actions', files: v05FilesUnder(files, '.github/workflows/') },
          { id: 'gitlab-ci', files: v05FilesUnder(files, '.gitlab-ci.yml') },
        ],
        scripts: new Map(Object.entries(files)),
        roundTerms: check.round_terms,
        decisionTerms: check.decision_terms,
      });
      const summaryMatches = summary === undefined || outcome.summary.includes(summary);
      return outcome.status === status && summaryMatches
        ? []
        : [`${id}: expected ${status}, got ${outcome.status}: ${outcome.summary}`];
    });
    expect(mismatches).toEqual([]);
  });

  it('judges agent authority per action from platform records and confirmed harness rules', async () => {
    expect(await v05Mismatches(v05AuthorityEdgeCases)).toEqual([]);
  }, 60_000);

  it('keeps an attested platform answer visible when a harness rule denies the action', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const denyMerge = 'Bash(gh pr merge *)';
    const calibration = v05AuthorityCase(
      'attested-permission-denied-by-a-harness-rule',
      { '.claude/settings.json': v05Permissions({ deny: [denyMerge] }) },
      'met',
      [
        v05PlatformRecord({
          actions: { ...(v05PlatformRecord().claims.actions as object), merge: 'unknown' },
        }),
        v05PlatformRecord({ actions: { merge: 'permitted' } }, 'attested'),
        v05PermissionSession([denyMerge]),
      ],
    );
    const repository = await materializeCalibrationCase(calibration);
    try {
      const report = await assess(repository, benchmark, controls, 'pr-creation', {
        now: new Date(v05DefaultAssessedAt),
        agentEvidence: v05AgentEvidence(calibration, repository),
        attestations: v05Attestations(calibration),
      });
      expect(controlStatus(report, 'ADRB-SEC-008')).toMatchObject({
        status: 'met',
        confidence: 'attested',
      });
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 30_000);

  it('judges agent authority separately for every readiness profile', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const repository = await gitFixture({ 'README.md': '# Fixture\n' });
    try {
      const evidence = v05AgentEvidence(
        { ...v05AuthorityCase('profile-bound', {}, 'met'), evidence: [v05PlatformRecord()] },
        repository,
      );
      const assessFor = async (profile: string) =>
        assess(repository, benchmark, controls, profile, {
          now: new Date(v05DefaultAssessedAt),
          agentEvidence: evidence,
        });
      const prCreation = await assessFor('pr-creation');
      const readOnly = await assessFor('read-only-analysis');
      const authority = controlStatus(prCreation, 'ADRB-SEC-008')?.authority;
      expect(controlStatus(prCreation, 'ADRB-SEC-008')?.status).toBe('met');
      expect(controlStatus(readOnly, 'ADRB-SEC-008')?.status).toBe('not_met');
      expect(authority?.profiles.map(({ id, status }) => `${id} ${status}`)).toEqual([
        'read-only-analysis not_met',
        'planning not_met',
        'local-implementation not_met',
        'pr-creation met',
        'limited-autonomous-maintenance met',
      ]);
      expect(
        controlStatus(readOnly, 'ADRB-SEC-008')?.authority?.profiles.find(
          ({ id }) => id === 'read-only-analysis',
        )?.failing[0],
      ).toEqual({
        action: 'create-branch',
        reason: 'excluded, but permitted to the agent identity and no harness rule denies it',
      });
      const maintenance = (report: typeof prCreation) =>
        report.profiles
          .find(({ id }) => id === 'limited-autonomous-maintenance')
          ?.blockers.flatMap(({ control_ids: ids }) => ids);
      expect(maintenance(readOnly)).not.toContain('ADRB-SEC-008');
      expect(maintenance(prCreation)).toEqual(maintenance(readOnly));

      const markdown = toMarkdown(prCreation);
      expect(markdown).toContain('## Agent authority (ADRB-SEC-008)');
      expect(markdown).toContain('| Action | Platform | Harness rules | pr-creation |');
      expect(markdown).toContain(
        '| merge — Merge a pull request | denied (agent-collected, until 2027-01-12T09:00:00Z) | — | excluded: PASS |',
      );
      expect(markdown).toContain('Other profiles: read-only-analysis FAIL');
      expect(markdown).toContain('- Assessment mode: **evidence-assisted assessment**');
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses authority records that name unknown actions, credentials or status attestations', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const repository = await gitFixture({ 'README.md': '# Fixture\n' });
    try {
      const run = (agentEvidence: AgentEvidenceFile | null, attestations: AttestationFile | null) =>
        assess(repository, benchmark, controls, 'pr-creation', {
          now: new Date(v05DefaultAssessedAt),
          agentEvidence,
          attestations,
        });
      const base = v05AuthorityCase('refusals', {}, 'met');
      const withRecord = (claims: Record<string, unknown>) =>
        v05AgentEvidence({ ...base, evidence: [v05PlatformRecord(claims)] }, repository);
      await expect(run(withRecord({ actions: { 'force-push': 'denied' } }), null)).rejects.toThrow(
        /unknown authority action force-push/,
      );
      await expect(
        run(withRecord({ agent_identity: `ghp_${'a'.repeat(36)}` }), null),
      ).rejects.toThrow(/never a credential value/);
      const statusAttestation = AttestationFileV05Schema.parse({
        benchmark_version: '0.5.0',
        target: { repository: 'https://example.invalid/acme/repository.git' },
        attestations: {
          'ADRB-SEC-008': {
            status: 'met',
            evidence: v05CorpusReference,
            owner: 'Repository administrators',
            reviewed_at: '2026-12-12',
            expires_at: '2027-01-12',
          },
        },
      });
      await expect(run(null, statusAttestation)).rejects.toThrow(/attest the authority record/);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses the authority_matrix evidence type in a historical benchmark version', async () => {
    const v05 = await loadBenchmark(v05Root);
    const matrix = v05.controls.find(({ id }) => id === 'ADRB-SEC-008')?.evidence[0];
    const { benchmark, controls } = await loadBenchmark(v04Root);
    const security = controls.find(({ id }) => id === 'ADRB-SEC-005');
    if (!matrix || !security) throw new Error('missing authority or security control');
    security.evidence = [matrix];
    security.allow_attestation = false;
    security.allow_agent_evidence = false;
    expect(() => {
      validateCatalog(benchmark, controls);
    }).toThrow(/authority_matrix evidence type introduced in v0\.5/);
  });

  it('refuses v0.5 CI evidence rules in a historical benchmark version', async () => {
    const { benchmark, controls } = await loadBenchmark(v04Root);
    const environment = controls.find(({ id }) => id === 'ADRB-ENV-003');
    const check = environment?.evidence[0];
    if (check?.type !== 'ci_command') throw new Error('ADRB-ENV-003 has no CI command evidence');
    check.tool_match_mode = 'same-workflow';
    expect(() => {
      validateCatalog(benchmark, controls);
    }).toThrow(/introduced in v0\.5/);
  });

  it('refuses the harness_config evidence type in a historical benchmark version', async () => {
    const v05 = await loadBenchmark(v05Root);
    const harnessCheck = v05.controls.find(({ id }) => id === 'ADRB-ENV-006')?.evidence[0];
    const { benchmark, controls } = await loadBenchmark(v04Root);
    const environment = controls.find(({ id }) => id === 'ADRB-ENV-003');
    if (!harnessCheck || !environment) throw new Error('missing harness or environment control');
    environment.evidence = [harnessCheck];
    expect(() => {
      validateCatalog(benchmark, controls);
    }).toThrow(/harness_config evidence type introduced in v0\.5/);
  });

  it('refuses every other v0.5 rule in a historical benchmark version', async () => {
    const v05 = await loadBenchmark(v05Root);
    const evidenceOf = (id: string) => v05.controls.find((control) => control.id === id)?.evidence;
    const refusals: Array<[string, RegExp, (catalog: typeof v05) => void]> = [
      [
        'findings',
        /report-only findings/,
        ({ benchmark }) => {
          benchmark.findings = v05.benchmark.findings;
        },
      ],
      [
        'method',
        /requires a trend method/,
        ({ controls }) => {
          for (const control of controls) if (control.level === 4) control.requires_method = true;
        },
      ],
      ...(['ADRB-GOV-003', 'ADRB-SEC-007', 'ADRB-GOV-005', 'ADRB-CTX-002'] as const).map(
        (id): [string, RegExp, (catalog: typeof v05) => void] => [
          id,
          /introduced in v0\.5, which would change benchmark 0\.4\.0/,
          ({ controls }) => {
            const control = controls.find(({ evidence }) => evidence.length === 1);
            const evidence = evidenceOf(id);
            if (!control || !evidence) throw new Error(`missing evidence for ${id}`);
            control.evidence = evidence;
          },
        ],
      ),
    ];
    for (const [name, message, change] of refusals) {
      const catalog = await loadBenchmark(v04Root);
      change(catalog);
      expect(() => {
        validateCatalog(catalog.benchmark, catalog.controls);
      }, name).toThrow(message);
    }
  });

  it('refuses findings that no adapter supplies and record checks a claim could replace', async () => {
    const withoutAdapter = await loadBenchmark(v05Root);
    for (const finding of withoutAdapter.benchmark.findings ?? []) finding.tool_server_files = [];
    expect(() => {
      validateCatalog(withoutAdapter.benchmark, withoutAdapter.controls);
    }).toThrow(/has no tool_server_files; add an adapter/);
    const claimable = await loadBenchmark(v05Root);
    const governance = claimable.controls.find(({ id }) => id === 'ADRB-GOV-003');
    if (!governance) throw new Error('missing ADRB-GOV-003');
    governance.evidence_mode = 'any';
    expect(() => {
      validateCatalog(claimable.benchmark, claimable.controls);
    }).toThrow(/ADRB-GOV-003 must combine one platform record check/);
  });

  it('counts a Level 4 trend only when its claim cites the measurement method', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const levelFour = controls.filter(({ level }) => level === 4);
    expect(levelFour.every(({ requires_method: required }) => required === true)).toBe(true);
    const repository = await gitFixture({ 'README.md': '# Fixture\n' });
    const trend = async (claim: Record<string, unknown>) => {
      const report = await assess(repository, benchmark, controls, 'pr-creation', {
        now: new Date(v05DefaultAssessedAt),
        agentEvidence: v05EvidenceBundle(repository, { claims: { 'ADRB-TST-004': claim } }),
      });
      return controlStatus(report, 'ADRB-TST-004');
    };
    const claim = {
      status: 'met',
      scope: 'outcome',
      summary: 'Escaped defects and flaky checks are trended every month',
      references: [`${v05CorpusReference}/trends`],
      collected_at: '2026-12-13T08:00:00Z',
      expires_at: '2027-01-13T08:00:00Z',
    };
    const method = {
      reference: 'https://example.invalid/acme/repository/docs/quality-trends',
      denominator: 'Every pull request merged in the month',
      exclusions: 'Dependency updates opened by automation',
      failure_classes: 'Product defect, flaky check, environment failure',
      unclassified_results: 'Counted as failures until someone classifies them',
      corrections: 'Published with a date beside the original value',
      trial_count: 3,
      grader: 'Checks in the pipeline, sampled by a maintainer',
      infrastructure_failures: 'Reported separately and left out of the rate',
    };
    try {
      const unmeasured = await trend(claim);
      expect(unmeasured?.status).toBe('unknown');
      expect(unmeasured?.evidence[0]?.summary).toContain('cites no measurement method');
      expect((await trend({ ...claim, method }))?.status).toBe('met');
      expect((await trend({ ...claim, status: 'not_met' }))?.status).toBe('not_met');
      await expect(trend({ ...claim, method: { ...method, trial_count: 0 } })).rejects.toThrow();
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 30_000);

  it('labels a result attested when an owner supplied any of its records', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const repository = await gitFixture({
      '.agentic/merge-rules.yaml':
        'branch: main\nrequired_checks: [verify]\nrequired_approvals: 1\ndrift_check:\n  freshness_days: 7\n',
    });
    const rules = {
      branch: 'main',
      required_checks: ['verify'],
      required_approvals: 1,
      drift_check: { enabled: true, last_success: '2026-12-13T06:00:00Z' },
    };
    const provenance = {
      references: [v05CorpusReference],
      collected_at: '2026-12-13T08:00:00Z',
      expires_at: '2027-01-13T08:00:00Z',
    };
    const claim = {
      status: 'met',
      scope: 'platform',
      summary: 'The branch is protected and bypasses are recorded',
      ...provenance,
    };
    const confidence = async (collectedRules: unknown[], attestedRules: unknown[]) => {
      const report = await assess(repository, benchmark, controls, 'pr-creation', {
        now: new Date(v05DefaultAssessedAt),
        agentEvidence: v05EvidenceBundle(repository, {
          claims: { 'ADRB-GOV-003': claim },
          ...(collectedRules.length > 0 ? { merge_rules: collectedRules } : {}),
        }),
        attestations: AttestationFileV05Schema.parse({
          benchmark_version: '0.5.0',
          target: { repository: 'https://example.invalid/acme/repository.git' },
          attestations: {},
          ...(attestedRules.length > 0 ? { merge_rules: attestedRules } : {}),
        }),
      });
      const control = controlStatus(report, 'ADRB-GOV-003');
      expect(control?.evidence[0]?.references).toEqual([
        '.agentic/merge-rules.yaml',
        ...(collectedRules.length > 0 ? provenance.references : []),
        ...(attestedRules.length > 0 ? [attested.evidence] : []),
      ]);
      return [control?.status, control?.confidence, control?.evidence[0]?.confirmed_by];
    };
    const collected = { ...rules, ...provenance };
    const attested = {
      ...rules,
      owner: 'Platform team',
      evidence: 'https://example.invalid/acme/repository/settings/rules',
      reviewed_at: '2026-12-13',
      expires_at: '2027-01-13',
    };
    try {
      expect(await confidence([collected], [])).toEqual([
        'met',
        'agent-collected',
        'agent-collected',
      ]);
      expect(await confidence([], [attested])).toEqual(['met', 'attested', 'attested']);
      expect(await confidence([collected], [attested])).toEqual(['met', 'attested', 'attested']);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 30_000);

  it('judges platform records before claims and refuses unusable ones', async () => {
    const { benchmark, controls } = await loadBenchmark(v05Root);
    const repository = await gitFixture({
      '.agentic/merge-rules.yaml':
        'branch: main\nrequired_checks: [verify]\nrequired_approvals: 1\ndrift_check:\n  freshness_days: 7\n',
    });
    const provenance = {
      references: [v05CorpusReference],
      collected_at: '2026-12-13T08:00:00Z',
      expires_at: '2027-01-13T08:00:00Z',
    };
    const rules = {
      branch: 'main',
      required_checks: ['verify'],
      required_approvals: 1,
      drift_check: { enabled: true, last_success: '2026-12-13T06:00:00Z' },
      ...provenance,
    };
    const contained = {
      state: 'contained',
      enforcement: 'hosted-environment',
      enforced_by: 'hosted environment',
    };
    const containment = {
      environment: 'hosted agents',
      components: {
        filesystem_scope: contained,
        network_egress: contained,
        credential_placement: contained,
      },
      ...provenance,
    };
    const claim = {
      status: 'met',
      scope: 'platform',
      summary: 'The branch is protected and bypasses are recorded',
      ...provenance,
    };
    const run = (contents: Record<string, unknown>) =>
      assess(repository, benchmark, controls, 'pr-creation', {
        now: new Date(v05DefaultAssessedAt),
        agentEvidence: v05EvidenceBundle(repository, contents),
      });
    const governance = async (contents: Record<string, unknown>) =>
      controlStatus(await run(contents), 'ADRB-GOV-003')?.status;
    try {
      const claims = { 'ADRB-GOV-003': claim };
      expect(await governance({ claims, merge_rules: [rules] })).toBe('met');
      expect(await governance({ merge_rules: [rules] })).toBe('unknown');
      expect(await governance({ claims })).toBe('unknown');
      expect(await governance({ claims, merge_rules: [{ ...rules, required_checks: [] }] })).toBe(
        'not_met',
      );
      const expired = { ...rules, expires_at: '2026-12-13T09:00:00Z' };
      expect(await governance({ claims, merge_rules: [expired] })).toBe('unknown');

      const report = await run({ containment: [containment] });
      expect(controlStatus(report, 'ADRB-SEC-007')).toMatchObject({
        status: 'met',
        confidence: 'agent-collected',
      });
      // ENV-006 needs a session record, so v0.5 lowers the Environment ceiling from 3 to 2.
      expect(report.score.repository?.ceiling).toBe(22);
      const open = { ...contained, state: 'open' };
      const failing = await run({
        containment: [
          { ...containment, components: { ...containment.components, network_egress: open } },
        ],
      });
      expect(toMarkdown(failing)).toContain('not_met (agent-collected record)');
      expect(toMarkdown(failing)).toContain('## Report-only findings');

      const leaked = {
        ...containment,
        components: {
          ...containment.components,
          credential_placement: { ...contained, detail: `ghp_${'a'.repeat(36)}` },
        },
      };
      await expect(run({ containment: [leaked] })).rejects.toThrow(/never carry a credential/);
      const future = { ...rules, collected_at: '2026-12-20T08:00:00Z' };
      await expect(run({ merge_rules: [future] })).rejects.toThrow(/future collection timestamp/);
      const unresolved = { ...rules, references: ['TODO: link the rules'] };
      await expect(run({ merge_rules: [unresolved] })).rejects.toThrow(/unresolved TODO/);

      const token = `ghp_${'a'.repeat(36)}`;
      const { collected_at: collectedAt, expires_at: expiresAt } = provenance;
      const session = {
        collected_at: collectedAt,
        expires_at: expiresAt,
        project_settings_trusted: true,
      };
      for (const contents of [
        { containment: [{ ...containment, environment: token }] },
        { merge_rules: [{ ...rules, required_checks: [token] }] },
        { sessions: [{ ...session, entry_path: token }] },
      ]) {
        const refused = await run(contents).then(
          () => 'accepted',
          (error: unknown) => String(error),
        );
        expect(refused).toMatch(/never a credential value/);
        expect(refused).not.toContain(token);
      }
      const early = { ...session, collected_at: '2026-12-20T08:00:00Z' };
      await expect(run({ sessions: [early] })).rejects.toThrow(/future collection timestamp/);
      const reversed = { ...session, expires_at: '2026-12-13T07:00:00Z' };
      await expect(run({ sessions: [reversed] })).rejects.toThrow(/expires before it was/);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }, 30_000);
});

/** A minimal v0.5 agent-evidence bundle bound to the fixture's commit. */
function v05EvidenceBundle(repository: string, contents: Record<string, unknown>) {
  return AgentEvidenceFileV05Schema.parse({
    schema_version: '0.5.0',
    benchmark_version: '0.5.0',
    target: {
      repository: 'https://example.invalid/acme/repository.git',
      git_head: execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
    },
    collector: { name: 'calibration-corpus', version: '1.0.0' },
    claims: {},
    sessions: [],
    ...contents,
  });
}

async function v05Mismatches(cases: CalibrationCase[]): Promise<string[]> {
  const { benchmark, controls } = await loadBenchmark(v05Root);
  const mismatches: string[] = [];
  for (const calibration of cases) {
    const repository = await materializeCalibrationCase(calibration);
    try {
      const report = await assess(
        repository,
        benchmark,
        controls,
        calibration.profile ?? 'pr-creation',
        {
          now: new Date(calibration.assessed_at ?? v05DefaultAssessedAt),
          agentEvidence: v05AgentEvidence(calibration, repository),
          attestations: v05Attestations(calibration),
        },
      );
      for (const [id, status] of Object.entries(calibration.expected['v0.5'].controls ?? {})) {
        const actual = controlStatus(report, id);
        if (actual?.status !== status) {
          const summaries = actual?.evidence.map(({ summary }) => summary).join(' | ');
          mismatches.push(
            `${calibration.id}: ${id} expected ${status}, got ${actual?.status}: ${summaries}`,
          );
        }
      }
      mismatches.push(...v05OutcomeMismatches(calibration, report));
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }
  return mismatches;
}

/** Compares the expected report-only findings and readiness with the report. */
function v05OutcomeMismatches(
  { id, expected }: CalibrationCase,
  report: Awaited<ReturnType<typeof assess>>,
): string[] {
  const { findings, readiness } = expected['v0.5'];
  const reported = new Map((report.findings ?? []).map((finding) => [finding.id, finding]));
  const expectedFindings = [
    ...(findings?.present ?? []).map((finding) => [finding, 'present'] as const),
    ...(findings?.absent ?? []).map((finding) => [finding, 'absent'] as const),
  ];
  const mismatches = expectedFindings.flatMap(([finding, status]) => {
    const actual = reported.get(finding);
    return actual?.status === status
      ? []
      : [`${id}: ${finding} expected ${status}, got ${actual?.status}: ${actual?.summary}`];
  });
  const outcome = report.readiness.target_passed ? 'passes' : 'fails';
  if (readiness && outcome !== readiness) {
    mismatches.push(`${id}: readiness expected ${readiness}, got ${outcome}`);
  }
  return mismatches;
}

type CalibrationEvidence = NonNullable<CalibrationCase['evidence']>[number];
const v05CorpusReference = 'https://example.invalid/acme/repository/settings';

/**
 * Turns a case's agent-collected records into the v0.5 agent evidence the scanner reads: session
 * records, the platform authority matrix, the live merge rules, and GOV-003, GOV-006 and RES-005
 * claims derived from the merge-rule, identity and run-cap facts.
 */
function v05AgentEvidence(
  calibration: CalibrationCase,
  repository: string,
): AgentEvidenceFile | null {
  const collected = (calibration.evidence ?? []).filter(
    ({ source }) => source === 'agent-collected',
  );
  const sessions = collected.filter(
    ({ scope, claims }) => scope === 'session' && 'project_settings_trusted' in claims,
  );
  const platform = collected.filter(({ scope }) => scope === 'platform');
  const authority = platform.find(({ claims }) => 'actions' in claims);
  const identity = platform.find(({ claims }) => 'agent_identity_distinct_from_operator' in claims);
  const runCaps = platform.find(({ claims }) => 'managed_run_caps' in claims);
  const mergeRules = platform.find(({ claims }) => 'live_rules_match_contract' in claims);
  if (sessions.length === 0 && !authority && !identity && !runCaps && !mergeRules) return null;
  return v05EvidenceBundle(repository, {
    claims: {
      ...(identity ? { 'ADRB-GOV-006': v05IdentityClaim(identity) } : {}),
      ...(runCaps ? { 'ADRB-RES-005': v05RunCapClaim(runCaps) } : {}),
      ...(mergeRules ? { 'ADRB-GOV-003': v05MergeProtectionClaim(mergeRules) } : {}),
    },
    ...(mergeRules ? { merge_rules: [v05MergeRulesRecord(calibration, mergeRules)] } : {}),
    sessions: sessions.map(({ collected_at: collectedAt, expires_at: expiresAt, claims }) => ({
      collected_at: collectedAt,
      expires_at: expiresAt,
      ...claims,
    })),
    ...(authority
      ? {
          authority: {
            agent_identity: authority.claims.agent_identity,
            actions: authority.claims.actions,
            references: [v05CorpusReference],
            collected_at: authority.collected_at,
            expires_at: authority.expires_at,
          },
        }
      : {}),
  });
}

/** GOV-006 is met only when the identity is distinct and its approval never counts as review. */
function v05IdentityClaim({
  claims,
  collected_at: collectedAt,
  expires_at: expiresAt,
}: CalibrationEvidence) {
  const distinct = claims.agent_identity_distinct_from_operator === true;
  const countsAsReview = claims.agent_approval_satisfies_required_review !== false;
  return {
    status: distinct && !countsAsReview ? 'met' : 'not_met',
    scope: 'platform',
    summary: `Agents act as ${String(claims.agent_identity)}; distinct from the operator: ${String(distinct)}; agent approval satisfies the required review: ${String(countsAsReview)}`,
    references: [`${v05CorpusReference}/rules`],
    collected_at: collectedAt,
    expires_at: expiresAt,
  };
}

/** RES-005 is met on the platform only when runs are capped and rounds are recorded there. */
function v05RunCapClaim({
  claims,
  collected_at: collectedAt,
  expires_at: expiresAt,
}: CalibrationEvidence) {
  const caps = String(claims.managed_run_caps);
  const rounds = String(claims.review_round_record);
  return {
    status: caps !== 'none' && rounds !== 'none' ? 'met' : 'not_met',
    scope: 'platform',
    summary: `Managed run caps: ${caps}; review round record: ${rounds}`,
    references: [`${v05CorpusReference}/runs`],
    collected_at: collectedAt,
    expires_at: expiresAt,
  };
}

/** The branch protection a case takes for granted; the record beside it holds the exact rules. */
function v05MergeProtectionClaim({
  collected_at: collectedAt,
  expires_at: expiresAt,
}: CalibrationEvidence) {
  return {
    status: 'met',
    scope: 'platform',
    summary: 'The branch is protected, needs a human review and records every bypass',
    references: [`${v05CorpusReference}/branches`],
    collected_at: collectedAt,
    expires_at: expiresAt,
  };
}

/** The live rules repeat the case's contract, or differ from it in one check. */
function v05MergeRulesRecord(
  calibration: CalibrationCase,
  { claims, collected_at: collectedAt, expires_at: expiresAt }: CalibrationEvidence,
) {
  const contractText = z.string().parse(calibration.files['.github/branch-rules.yml']);
  const contract = z
    .object({
      branch: z.string(),
      required_checks: z.array(z.string()),
      required_approvals: z.number(),
    })
    .parse(parse(contractText));
  return {
    branch: contract.branch,
    required_checks:
      claims.live_rules_match_contract === true
        ? contract.required_checks
        : contract.required_checks.slice(1),
    required_approvals: contract.required_approvals,
    drift_check: {
      enabled: claims.drift_workflow_enabled,
      last_success: claims.drift_workflow_last_success,
    },
    references: [`${v05CorpusReference}/branches`],
    collected_at: collectedAt,
    expires_at: expiresAt,
  };
}

/** Turns a case's attested authority matrix or containment facts into a v0.5 attestation file. */
function v05Attestations(calibration: CalibrationCase): AttestationFile | null {
  const attested = (calibration.evidence ?? []).filter(({ source }) => source === 'attested');
  const authority = attested.find(({ claims }) => 'actions' in claims);
  const containment = attested.find(({ claims }) => 'network_egress' in claims);
  if (!authority && !containment) return null;
  return AttestationFileV05Schema.parse({
    benchmark_version: '0.5.0',
    target: { repository: 'https://example.invalid/acme/repository.git' },
    attestations: {},
    ...(authority
      ? {
          authority: {
            agent_identity: authority.claims.agent_identity,
            actions: authority.claims.actions,
            ...v05AttestedProvenance(authority),
          },
        }
      : {}),
    ...(containment
      ? {
          containment: [
            {
              environment: 'every declared agent environment',
              components: v05ContainmentComponents(containment),
              ...v05AttestedProvenance(containment),
            },
          ],
        }
      : {}),
  });
}

function v05AttestedProvenance({
  collected_at: collectedAt,
  expires_at: expiresAt,
}: CalibrationEvidence) {
  return {
    evidence: v05CorpusReference,
    owner: 'Repository administrators',
    reviewed_at: collectedAt.slice(0, 10),
    expires_at: expiresAt.slice(0, 10),
  };
}

function v05ContainmentComponents({ claims }: CalibrationEvidence) {
  const facts = z
    .record(z.string(), z.object({ enforced_by: z.string(), state: z.string() }))
    .parse(claims);
  return Object.fromEntries(
    Object.entries(facts).map(([component, { enforced_by: enforcedBy, state }]) => [
      component,
      {
        state: state === 'unrestricted' ? 'open' : 'contained',
        enforcement:
          enforcedBy === 'hosted environment' ? 'hosted-environment' : 'managed-configuration',
        enforced_by: enforcedBy,
        detail: state,
      },
    ]),
  );
}

const v05NodeWorkflow = (steps: string): string =>
  [
    'name: Verify',
    'on: [pull_request]',
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    ...steps
      .trimEnd()
      .split('\n')
      .map((line) => `      ${line}`),
    '',
  ].join('\n');

const v05NodeProject = {
  'package.json': '{ "scripts": { "test": "vitest run", "lint": "eslint ." } }\n',
  'package-lock.json': '{}\n',
  '.nvmrc': '22\n',
};

const v05EdgeCase = (
  id: string,
  files: Record<string, string>,
  controls: Record<string, 'met' | 'not_met'>,
): CalibrationCase => ({
  id,
  title: `Edge case ${id}`,
  source: 'RFC 004 edge cases',
  files,
  expected: { 'v0.5': { controls } },
  note: 'Inline edge case for the v0.5 CI evidence rules.',
});

const v05EdgeCases: CalibrationCase[] = [
  ...(['mcp.json', '.ai/agentic.config.yaml'] as const).map((path) =>
    v05EdgeCase(
      `unowned-${path}`,
      { 'AGENTS.md': '# Guide\n', CODEOWNERS: '/AGENTS.md @acme/platform\n', [path]: '{}\n' },
      { 'ADRB-GOV-005': 'not_met' },
    ),
  ),
  v05EdgeCase(
    'restore-action-keyed-on-runtime-file',
    {
      ...v05NodeProject,
      '.github/workflows/verify.yml': v05NodeWorkflow(`- uses: actions/setup-node@v4
  with:
    node-version-file: .nvmrc
- id: deps
  uses: actions/cache/restore@v4
  with:
    path: node_modules
    key: deps-\${{ hashFiles('.nvmrc', 'package-lock.json') }}
- if: \${{ steps.deps.outputs.cache-hit != 'true' }}
  run: npm ci
- run: npm test
- run: npm run lint`),
    },
    { 'ADRB-ENV-003': 'met' },
  ),
  v05EdgeCase(
    'lookup-only-cache',
    {
      ...v05NodeProject,
      '.github/workflows/verify.yml': v05NodeWorkflow(`- id: node
  uses: actions/setup-node@v4
  with:
    node-version-file: .nvmrc
- id: deps
  uses: actions/cache@v4
  with:
    path: node_modules
    lookup-only: true
    key: deps-\${{ steps.node.outputs.node-version }}-\${{ hashFiles('package-lock.json') }}
- if: steps.deps.outputs.cache-hit != 'true'
  run: npm ci
- run: npm test
- run: npm run lint`),
    },
    { 'ADRB-ENV-003': 'not_met' },
  ),
  ...(
    [
      ['literal-hash-calls', "deps-hashFiles('package-lock.json')-hashFiles('.nvmrc')"],
      ['quoted-hash-calls', "deps-${{ 'hashFiles(''package-lock.json'', ''.nvmrc'')' }}"],
      [
        'optional-hash-calls',
        "deps-${{ inputs.fresh && hashFiles('package-lock.json', '.nvmrc') }}",
      ],
    ] as const
  ).map(([id, key]) =>
    v05EdgeCase(
      `cache-key-with-${id}`,
      {
        ...v05NodeProject,
        '.github/workflows/verify.yml': v05NodeWorkflow(`- uses: actions/setup-node@v4
  with:
    node-version-file: .nvmrc
- id: deps
  uses: actions/cache@v4
  with:
    path: node_modules
    key: "${key}"
- if: steps.deps.outputs.cache-hit != 'true'
  run: npm ci
- run: npm test
- run: npm run lint`),
      },
      { 'ADRB-ENV-003': 'not_met' },
    ),
  ),
  ...(
    [
      ['setup-reads-the-file', 'met', 'node-version-file: ./.nvmrc'],
      ['setup-names-its-own-version', 'not_met', 'node-version: 22.11.0'],
      [
        'own-version-beside-the-file',
        'not_met',
        'node-version-file: .nvmrc\n    node-version: 22.11.0',
      ],
    ] as const
  ).map(([id, status, version]) =>
    v05EdgeCase(
      `cache-key-hashes-runtime-file-${id}`,
      {
        ...v05NodeProject,
        '.github/workflows/verify.yml': v05NodeWorkflow(`- uses: actions/setup-node@v4
  with:
    ${version}
- id: deps
  uses: actions/cache@v4
  with:
    path: node_modules
    key: deps-\${{ hashFiles('.nvmrc', 'package-lock.json') }}
- if: steps.deps.outputs.cache-hit != 'true'
  run: npm ci
- run: npm test
- run: npm run lint`),
      },
      { 'ADRB-ENV-003': status },
    ),
  ),
  v05EdgeCase(
    'cache-key-hashes-the-file-of-a-later-setup',
    {
      ...v05NodeProject,
      '.github/workflows/verify.yml': v05NodeWorkflow(`- id: deps
  uses: actions/cache@v4
  with:
    path: node_modules
    key: deps-\${{ hashFiles('.nvmrc', 'package-lock.json') }}
- uses: actions/setup-node@v4
  with:
    node-version-file: .nvmrc
- if: steps.deps.outputs.cache-hit != 'true'
  run: npm ci
- run: npm test
- run: npm run lint`),
    },
    { 'ADRB-ENV-003': 'met' },
  ),
  v05EdgeCase(
    'cache-key-reads-the-output-of-a-later-setup',
    {
      ...v05NodeProject,
      '.github/workflows/verify.yml': v05NodeWorkflow(`- id: deps
  uses: actions/cache@v4
  with:
    path: node_modules
    key: deps-\${{ steps.node.outputs.node-version }}-\${{ hashFiles('package-lock.json') }}
- id: node
  uses: actions/setup-node@v4
  with:
    node-version-file: .nvmrc
- if: steps.deps.outputs.cache-hit != 'true'
  run: npm ci
- run: npm test
- run: npm run lint`),
    },
    { 'ADRB-ENV-003': 'not_met' },
  ),
  v05EdgeCase(
    'fan-out-with-floating-runtime',
    {
      ...v05NodeProject,
      '.github/workflows/verify.yml': [
        'name: Verify',
        'on: [pull_request]',
        'jobs:',
        ...['test', 'lint'].flatMap((job) => [
          `  ${job}:`,
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - uses: actions/setup-node@v4',
          '        with:',
          "          node-version: 'lts/*'",
          '      - run: npm ci',
          `      - run: npm ${job === 'test' ? 'test' : 'run lint'}`,
        ]),
        '',
      ].join('\n'),
    },
    { 'ADRB-ENV-003': 'not_met' },
  ),
  v05EdgeCase(
    'binding-outside-repository',
    {
      'AGENTS.md': '# Agent instructions\n\n## Verification\n\nRun `npm test`.\n',
      '.agentic/control-bindings.yaml':
        'bindings:\n  - control: ADRB-CTX-003\n    script: ../lint-guidance.mjs\n',
      '.github/workflows/verify.yml': v05NodeWorkflow('- run: node ../lint-guidance.mjs'),
    },
    { 'ADRB-CTX-003': 'not_met' },
  ),
  ...['1', '-1'].map((status) =>
    v05EdgeCase(
      `python-computed-exit-${status}`,
      {
        'AGENTS.md': '# Agent instructions\n\n## Verification\n\nRun `pytest`.\n',
        'scripts/check_agent_docs.py': [
          'import sys',
          '',
          '',
          'def main():',
          "    with open('AGENTS.md', encoding='utf-8') as handle:",
          '        guidance = handle.read()',
          "    if '## Verification' not in guidance:",
          "        print('AGENTS.md has no Verification section.', file=sys.stderr)",
          `        return ${status}`,
          '    return 0',
          '',
          '',
          'sys.exit(main())',
          '',
        ].join('\n'),
        '.github/workflows/verify.yml': v05NodeWorkflow(
          '- run: python3 scripts/check_agent_docs.py',
        ),
      },
      { 'ADRB-CTX-003': 'met' },
    ),
  ),
  v05EdgeCase(
    'computed-exit-in-nested-function-only',
    {
      'AGENTS.md': '# Agent instructions\n\n## Verification\n\nRun `npm test`.\n',
      'scripts/check-agent-docs.js': [
        "const { readFileSync } = require('node:fs');",
        '',
        'function run() {',
        "  const guidance = readFileSync('AGENTS.md', 'utf8');",
        '  function report() {',
        "    console.error('AGENTS.md has no Verification section.');",
        '    return 1;',
        '  }',
        "  if (!guidance.includes('## Verification')) report();",
        '  return 0;',
        '}',
        '',
        'process.exit(run());',
        '',
      ].join('\n'),
      '.github/workflows/verify.yml': v05NodeWorkflow('- run: node scripts/check-agent-docs.js'),
    },
    { 'ADRB-CTX-003': 'not_met' },
  ),
];

const v05Preflight = [
  '#!/usr/bin/env bash',
  'fail() {',
  '  echo "preflight: $1" >&2',
  '  exit 2',
  '}',
  'command -v node >/dev/null || fail "node is not installed"',
  '',
].join('\n');

const v05HookFile = (event: string, command: string, matcher?: string): string =>
  JSON.stringify({
    hooks: {
      [event]: [
        { ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command }] },
      ],
    },
  });

const v05SessionRecord = (claims: Record<string, unknown>): CalibrationEvidence => ({
  source: 'agent-collected',
  scope: 'session',
  collected_at: '2026-12-12T09:00:00Z',
  expires_at: '2027-01-12T09:00:00Z',
  claims: { project_settings_trusted: true, ...claims },
});

const v05Session = (
  event: string,
  command: string,
  claims: Record<string, unknown> = {},
): CalibrationEvidence => v05SessionRecord({ effective_hooks: [{ event, command }], ...claims });

const v05HarnessCase = (
  id: string,
  files: Record<string, string>,
  status: 'met' | 'not_met' | 'unknown',
  evidence: CalibrationCase['evidence'] = [],
): CalibrationCase => ({
  ...v05EdgeCase(id, { 'scripts/agent-preflight.sh': v05Preflight, ...files }, {}),
  evidence,
  expected: { 'v0.5': { controls: { 'ADRB-ENV-006': status } } },
});

const v05PreflightCommand = 'bash scripts/agent-preflight.sh';
const v05AgentWorkflow = (steps: string): string =>
  [
    'name: Agent',
    'on: [workflow_dispatch]',
    'jobs:',
    '  agent:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    ...steps
      .trimEnd()
      .split('\n')
      .map((line) => `      ${line}`),
    '',
  ].join('\n');

const v05AgentRun = 'codex exec "Fix the failing test."';
const v05CiPreflight = (steps: string[]): Record<string, string> => ({
  '.codex/hooks.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
  '.github/workflows/agent.yml': v05AgentWorkflow(steps.join('\n')),
});

/** The prompt hook runs a preflight with these lines, and a session confirms that it ran. */
const v05PreflightScriptCase = (
  id: string,
  status: 'met' | 'not_met' | 'unknown',
  lines: string[],
  event = 'UserPromptSubmit',
): CalibrationCase =>
  v05HarnessCase(
    id,
    {
      '.claude/settings.json': v05HookFile(event, v05PreflightCommand),
      'scripts/agent-preflight.sh': ['#!/usr/bin/env bash', ...lines, ''].join('\n'),
    },
    status,
    [v05Session(event, v05PreflightCommand)],
  );

const v05HarnessEdgeCases: CalibrationCase[] = [
  v05HarnessCase(
    'project-directory-variable',
    {
      '.claude/settings.json': v05HookFile(
        'UserPromptSubmit',
        '"$CLAUDE_PROJECT_DIR"/scripts/agent-preflight.sh',
      ),
    },
    'met',
    [v05Session('UserPromptSubmit', '"$CLAUDE_PROJECT_DIR"/scripts/agent-preflight.sh')],
  ),
  v05HarnessCase(
    'tool-hook-for-one-tool-only',
    { '.claude/settings.json': v05HookFile('PreToolUse', v05PreflightCommand, 'Bash') },
    'not_met',
    [v05Session('PreToolUse', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'tool-hook-for-every-tool',
    { '.codex/hooks.json': v05HookFile('PreToolUse', v05PreflightCommand) },
    'met',
    [v05Session('PreToolUse', v05PreflightCommand)],
  ),
  v05HarnessCase('inline-hooks-not-parsed', { '.codex/config.toml': '[hooks]\n' }, 'unknown'),
  v05HarnessCase(
    'expired-session-evidence',
    { '.claude/settings.json': v05HookFile('UserPromptSubmit', v05PreflightCommand) },
    'unknown',
    [
      {
        ...v05Session('UserPromptSubmit', v05PreflightCommand),
        expires_at: '2026-12-13T00:00:00Z',
      },
    ],
  ),
  v05HarnessCase(
    'settings-not-trusted',
    { '.claude/settings.json': v05HookFile('UserPromptSubmit', v05PreflightCommand) },
    'not_met',
    [v05Session('UserPromptSubmit', v05PreflightCommand, { project_settings_trusted: false })],
  ),
  v05HarnessCase(
    'ci-job-runs-preflight-first',
    {
      '.codex/hooks.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
      '.github/workflows/agent.yml': v05AgentWorkflow(
        `- run: ${v05PreflightCommand}\n- run: codex exec "Fix the failing test."`,
      ),
    },
    'met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'ci-preflight-allowed-to-fail',
    {
      '.codex/hooks.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
      '.github/workflows/agent.yml': v05AgentWorkflow(
        `- run: ${v05PreflightCommand}\n  continue-on-error: true\n- run: codex exec "Fix the failing test."`,
      ),
    },
    'not_met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'ci-agent-action-without-preflight',
    {
      '.claude/settings.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
      '.github/workflows/agent.yml': v05AgentWorkflow('- uses: anthropics/claude-code-action@v1'),
    },
    'not_met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'preflight-in-unanalysed-language',
    {
      '.claude/settings.json': v05HookFile(
        'UserPromptSubmit',
        'python3 scripts/agent_preflight.py',
      ),
      'scripts/agent_preflight.py': 'import sys\nsys.exit(2)\n',
    },
    'unknown',
    [v05Session('UserPromptSubmit', 'python3 scripts/agent_preflight.py')],
  ),
  v05HarnessCase(
    'hook-script-not-tracked',
    { '.claude/settings.json': v05HookFile('UserPromptSubmit', 'bash scripts/missing.sh') },
    'not_met',
    [v05Session('UserPromptSubmit', 'bash scripts/missing.sh')],
  ),
  v05PreflightScriptCase('blocking-exit-in-a-function-nothing-calls', 'not_met', [
    'fail() {',
    '  echo "preflight: $1" >&2',
    '  exit 2',
    '}',
    'command -v node >/dev/null || echo "node is not installed" >&2',
  ]),
  v05PreflightScriptCase('blocking-exit-after-the-script-has-ended', 'not_met', [
    'exit 0',
    'echo "preflight: node is not installed" >&2',
    'exit 2',
  ]),
  v05PreflightScriptCase('blocking-exit-in-a-branch-with-its-reason', 'met', [
    'if ! command -v node >/dev/null; then',
    '  echo "preflight: node is not installed" >&2',
    '  exit 2',
    'fi',
  ]),
  v05PreflightScriptCase('decision-only-in-a-comment', 'not_met', [
    '# Print {"decision":"block","reason":"..."} to stop a prompt.',
    'command -v node >/dev/null',
  ]),
  v05PreflightScriptCase('decision-written-to-a-log', 'not_met', [
    'echo \'{"decision":"block","reason":"node is not installed"}\' >> preflight.log',
  ]),
  v05PreflightScriptCase('decision-printed-through-a-variable', 'met', [
    'payload=\'{"decision":"block","reason":"node is not installed"}\'',
    'command -v node >/dev/null || echo "$payload"',
  ]),
  ...(
    [
      ['stderr-redirect-without-any-output', 'not_met', 'true >&2'],
      ['stderr-redirect-with-an-empty-message', 'not_met', 'echo "" >&2'],
      ['stderr-file-named-like-its-descriptor', 'not_met', 'echo "node is not installed" >2'],
      ['stderr-from-a-command-that-may-print-nothing', 'unknown', 'node --version >&2'],
      ['stderr-from-a-here-document', 'met', "cat >&2 <<'EOF'\nnode is not installed\nEOF"],
    ] as const
  ).map(([id, status, reason]) =>
    v05HarnessCase(
      id,
      {
        '.codex/hooks.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
        'scripts/agent-preflight.sh': `#!/usr/bin/env bash\n${reason}\nexit 2\n`,
      },
      status,
      [v05Session('UserPromptSubmit', v05PreflightCommand)],
    ),
  ),
  v05PreflightScriptCase('decision-in-an-argument-printf-never-prints', 'not_met', [
    'printf "" \'{"decision":"block"}\'',
  ]),
  v05PreflightScriptCase('decision-built-by-a-printf-format', 'met', [
    'printf \'{"decision":"%s","reason":"%s"}\\n\' block "node is not installed"',
  ]),
  v05PreflightScriptCase('decision-inside-a-sentence', 'unknown', [
    'echo \'Print {"decision":"block"} to stop a prompt.\'',
  ]),
  v05PreflightScriptCase('decision-passed-through-a-pipe', 'unknown', [
    'echo \'{"decision":"block"}\' | tee preflight.log',
  ]),
  v05PreflightScriptCase('decision-built-by-jq', 'met', [
    'jq -n --arg reason "node is not installed" \'{decision: "block", reason: $reason}\'',
  ]),
  v05PreflightScriptCase('decision-that-jq-filters', 'unknown', [
    'jq -n \'{decision: "block"} | select(false)\'',
  ]),
  ...(
    [
      ['printed-before-its-assignment', 'not_met', ['echo "$payload"', 'payload=$block']],
      ['written-to-a-file-named-like-a-descriptor', 'not_met', ['echo "$block" >1']],
      ['sent-to-its-own-descriptor', 'met', ['echo "$block" >&1']],
      ['with-an-escape-that-echo-reads', 'unknown', ['echo -e "$escaped"']],
      ['with-an-escape-that-echo-keeps', 'met', ['echo "$escaped"']],
      ['with-an-escape-that-printf-reads', 'unknown', ['printf \'%b\' "$escaped"']],
      ['with-an-escape-that-printf-keeps', 'met', ['printf \'%s\' "$escaped"']],
      [
        'in-a-function-that-is-replaced',
        'unknown',
        ['fail() { echo "$block"; }', 'fail() { :; }', 'fail'],
      ],
      [
        'overwritten-by-another',
        'not_met',
        ['payload=$block', 'payload=$allow', 'echo "$payload"'],
      ],
      [
        'replaced-on-one-path',
        'unknown',
        ['payload=$block', 'if test -f .ok; then payload=$allow; fi', 'echo "$payload"'],
      ],
      [
        'set-where-it-is-printed',
        'met',
        ['payload=$allow', 'test -f .ok || { payload=$block; echo "$payload"; }'],
      ],
      ['set-in-another-branch', 'not_met', ['if $ok; then p=$block; else echo "$p"; fi']],
      ['set-in-a-subshell', 'not_met', ['(payload=$block)', 'echo "$payload"']],
      ['after-other-output', 'unknown', ['echo "Checking"', 'echo "$block"']],
      ['after-a-command-that-may-print', 'unknown', ['command -v bash', 'echo "$block"']],
      ['before-a-command-that-may-print', 'unknown', ['echo "$block"', 'node --version']],
      [
        'among-commands-that-print-nothing',
        'met',
        [
          'mkdir -p logs',
          '[[ -f .ok ]] && exit 0',
          'grep -q strict .npmrc',
          'command -v node >/dev/null',
          'node --version >&2',
          'echo "$block"',
        ],
      ],
      ['behind-a-literal-reference', 'not_met', ["echo '$block'"]],
      ['behind-an-escaped-reference', 'not_met', ['echo "\\$block"']],
      [
        'with-its-value-from-a-variable',
        'met',
        ['verdict=block', 'echo "{\\"decision\\":\\"$verdict\\"}"'],
      ],
      [
        'with-a-literal-reference-as-its-value',
        'unknown',
        ['verdict=block', 'echo \'{"decision":"$verdict"}\''],
      ],
      ['in-a-literal-here-document', 'not_met', ["cat <<'END'", '$block', 'END']],
      ['in-a-here-document', 'met', ['cat <<END', '$block', 'END']],
      [
        'after-a-function-that-exits',
        'not_met',
        ['finish() { exit 0; }', 'finish', 'echo "$block"'],
      ],
      [
        'after-a-function-that-exits-through-another',
        'not_met',
        ['leave() { exit 0; }', 'finish() { leave; }', 'finish', 'echo "$block"'],
      ],
      [
        'after-a-function-that-returns',
        'met',
        ['check() { return 0; exit 0; }', 'check', 'echo "$block"'],
      ],
      [
        'after-a-function-that-may-return-first',
        'met',
        ['check() { test -f .ok && return 0; exit 0; }', 'check', 'echo "$block"'],
      ],
      [
        'after-a-function-that-exits-in-a-subshell',
        'met',
        ['finish() { exit 0; }', '(finish)', 'echo "$block"'],
      ],
    ] as const
  ).map(([id, status, lines]) =>
    v05PreflightScriptCase(`decision-${id}`, status, [
      'block=\'{"decision":"block","reason":"node is not installed"}\'',
      'allow=\'{"decision":"allow"}\'',
      'escaped=\'{"decision":"block","reason":"node\\nis missing"}\'',
      ...lines,
    ]),
  ),
  ...(
    [
      ['in-malformed-json', 'unknown', '{"decision":"block",}'],
      ['under-an-unrelated-key', 'not_met', '{"log":{"decision":"block"}}'],
      ['repeated-with-another-value', 'not_met', '{"decision":"block","decision":"allow"}'],
      ['with-a-computed-value', 'unknown', '{"decision":"$verdict"}'],
    ] as const
  ).map(([id, status, json]) =>
    v05PreflightScriptCase(`decision-${id}`, status, [`echo '${json}'`]),
  ),
  ...(
    [
      ['at-its-path', 'met', '{"hookSpecificOutput":{"hookEventName":"PreToolUse",DENY}}'],
      ['at-the-top-level', 'not_met', '{DENY}'],
      ['for-another-event', 'not_met', '{"hookSpecificOutput":{"hookEventName":"Stop",DENY}}'],
    ] as const
  ).map(([id, status, json]) =>
    v05PreflightScriptCase(
      `tool-decision-${id}`,
      status,
      [`echo '${json.replace('DENY', '"permissionDecision":"deny"')}'`],
      'PreToolUse',
    ),
  ),
  v05PreflightScriptCase('decision-in-a-jq-argument', 'met', [
    'jq -n --arg verdict block \'{decision: $verdict, "reason": "node is not installed"}\'',
  ]),
  ...(
    [
      ['before-an-unrelated-list', 'met', 'PREFLIGHT; { echo done; } || true'],
      ['in-a-group-that-hides-its-failure', 'not_met', '{ PREFLIGHT; } || true'],
      ['in-a-negated-group', 'not_met', '! { PREFLIGHT; }'],
      ['in-a-group-that-is-tested', 'not_met', 'if { PREFLIGHT; }; then echo ready; fi'],
    ] as const
  ).map(([id, status, run]) =>
    v05HarnessCase(
      `ci-preflight-${id}`,
      v05CiPreflight([
        `- run: ${JSON.stringify(run.replace('PREFLIGHT', v05PreflightCommand))}`,
        `- run: ${v05AgentRun}`,
      ]),
      status,
      [v05Session('UserPromptSubmit', v05PreflightCommand)],
    ),
  ),
  v05PreflightScriptCase('blocking-exit-in-a-background-group', 'not_met', [
    '{ exit 2; } &',
    'wait',
    'exit 0',
  ]),
  v05PreflightScriptCase('blocking-exit-in-a-background-list', 'not_met', [
    'exit 2 || true &',
    'wait',
    'exit 0',
  ]),
  v05HarnessCase(
    'inline-hooks-beside-a-wired-hook',
    {
      '.codex/hooks.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
      '.codex/config.toml': '[hooks]\n',
    },
    'unknown',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'unread-hook-script-beside-a-wired-hook',
    {
      '.codex/hooks.json': JSON.stringify({
        hooks: {
          UserPromptSubmit: [v05PreflightCommand, 'python3 scripts/log_prompt.py'].map(
            (command) => ({ hooks: [{ type: 'command', command }] }),
          ),
        },
      }),
      'scripts/log_prompt.py': 'print("logged")\n',
    },
    'met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'ci-agent-in-a-workflow-github-refuses',
    {
      '.codex/hooks.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
      '.github/workflows/agent.yml': v05AgentWorkflow(
        `- run: ${v05PreflightCommand}\n- run: ${v05AgentRun}`,
      ).replace('    runs-on: ubuntu-latest\n', ''),
    },
    'unknown',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05PreflightScriptCase('preflight-with-unreadable-syntax', 'unknown', [
    'echo "preflight',
    'exit 2',
  ]),
  v05HarnessCase(
    'ci-agent-starts-after-a-failed-preflight',
    v05CiPreflight([`- run: ${v05PreflightCommand}`, '- if: always()', `  run: ${v05AgentRun}`]),
    'not_met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'ci-agent-condition-still-stops-after-a-failed-preflight',
    v05CiPreflight([
      '- id: preflight',
      `  run: ${v05PreflightCommand}`,
      "- if: always() && steps.preflight.outcome == 'success'",
      `  run: ${v05AgentRun}`,
    ]),
    'met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'ci-preflight-in-a-branch-that-never-runs',
    v05CiPreflight([
      '- run: |',
      '    if false; then',
      `      ${v05PreflightCommand}`,
      '    fi',
      `- run: ${v05AgentRun}`,
    ]),
    'not_met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'ci-preflight-in-a-group-that-hides-its-failure',
    v05CiPreflight([`- run: '{ ${v05PreflightCommand}; } || true'`, `- run: ${v05AgentRun}`]),
    'not_met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05PreflightScriptCase('exit-with-a-computed-status', 'unknown', [
    'command -v node > /dev/null',
    'status=$?',
    'echo "node: $status" >&2',
    'exit "$status"',
  ]),
  v05HarnessCase(
    'ci-preflight-under-a-conditional-fail-fast',
    v05CiPreflight([
      '- shell: bash {0}',
      '  run: |',
      '    if [ "$STRICT" = yes ]; then set -e; fi',
      `    ${v05PreflightCommand}`,
      '    echo "preflight finished"',
      `- run: ${v05AgentRun}`,
    ]),
    'not_met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'ci-preflight-under-its-own-fail-fast',
    v05CiPreflight([
      '- shell: bash {0}',
      '  run: |',
      '    set -euo pipefail',
      `    ${v05PreflightCommand}`,
      '    echo "preflight finished"',
      `- run: ${v05AgentRun}`,
    ]),
    'met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  ...(
    [
      ['other-arguments', 'unknown', `${v05PreflightCommand} --skip`],
      ['the-same-arguments', 'met', `./${v05PreflightCommand.replace(/^\S+ /u, '')}`],
    ] as const
  ).map(([id, status, run]) =>
    v05HarnessCase(
      `ci-preflight-with-${id}`,
      v05CiPreflight([`- run: ${run}`, `- run: ${v05AgentRun}`]),
      status,
      [v05Session('UserPromptSubmit', v05PreflightCommand)],
    ),
  ),
  ...(
    [
      ['an-earlier-cd', 'unknown', ['cd tools', v05PreflightCommand]],
      ['a-subshell-that-moved', 'met', ['(cd tools && ls)', v05PreflightCommand]],
      ['a-cd-to-the-root', 'met', ['cd "$GITHUB_WORKSPACE"', v05PreflightCommand]],
      ['a-builtin-cd', 'unknown', ['builtin cd tools', v05PreflightCommand]],
      ['a-return-to-the-root', 'met', ['cd tools', 'cd "$GITHUB_WORKSPACE"', v05PreflightCommand]],
      [
        'a-possible-return',
        'unknown',
        ['cd tools', 'true && cd "$GITHUB_WORKSPACE"', v05PreflightCommand],
      ],
    ] as const
  ).map(([id, status, run]) =>
    v05HarnessCase(
      `ci-preflight-after-${id}`,
      v05CiPreflight(['- run: |', ...run.map((line) => `    ${line}`), `- run: ${v05AgentRun}`]),
      status,
      [v05Session('UserPromptSubmit', v05PreflightCommand)],
    ),
  ),
  ...(
    [
      ['before-each-harness', 'met', ['agent', 'other'], [v05AgentRun, 'claude -p "Fix it"']],
      ['of-another-harness', 'not_met', ['other'], [v05AgentRun]],
      ['of-one-of-two-harnesses', 'not_met', ['agent'], [`${v05AgentRun} && claude -p "Fix it"`]],
    ] as const
  ).map(([id, status, preflights, agents]) =>
    v05HarnessCase(
      `ci-preflight-${id}`,
      {
        ...v05CiPreflight(
          [...preflights.map((name) => `bash scripts/${name}-preflight.sh`), ...agents].map(
            (run) => `- run: ${run}`,
          ),
        ),
        '.claude/settings.json': v05HookFile('UserPromptSubmit', 'bash scripts/other-preflight.sh'),
        'scripts/other-preflight.sh': v05Preflight,
      },
      status,
      [
        v05Session('UserPromptSubmit', v05PreflightCommand, { harness: 'codex' }),
        v05Session('UserPromptSubmit', 'bash scripts/other-preflight.sh', {
          harness: 'claude-code',
        }),
      ],
    ),
  ),
  ...(
    [
      ['that-replaces-the-status', 'unknown', ["trap 'exit 0' EXIT"]],
      ['in-a-function-that-replaces-it', 'unknown', ['done_() { exit 0; }', 'trap done_ EXIT']],
      ['that-only-cleans-up', 'met', ['trap \'rm -f "$log"\' EXIT']],
      ['that-keeps-the-status', 'met', ["trap 'status=$?; rm -f log; exit $status' EXIT"]],
      ['after-two-dashes', 'unknown', ['done_() { exit 0; }', 'trap -- done_ EXIT']],
      ['with-an-eval', 'unknown', ['trap \'eval "exit 0"\' EXIT']],
      ['that-overwrites-it', 'unknown', ["trap 'status=$?; status=0; exit $status' EXIT"]],
      ['with-a-quoted-name', 'unknown', ['done_() { exit 0; }', `trap '"done_"' EXIT`]],
      ['for-a-signal-in-a-variable', 'unknown', ['signal=EXIT', `trap 'exit 0' "$signal"`]],
      ['through-an-option', 'unknown', ["trap 'command -p exit 0' EXIT"]],
      ['with-arithmetic', 'unknown', ["trap 'status=$?; ((status=0)); exit $status' EXIT"]],
      ['that-exits-on-any-error', 'unknown', ["trap 'exit 1' ERR"]],
      ['that-keeps-the-status-of-an-error', 'unknown', ["trap 'exit $?' ERR"]],
      ['that-exits-before-any-command', 'unknown', ["trap 'exit' DEBUG"]],
      ['that-reports-an-error', 'met', [`trap 'echo "failed on line $LINENO" >&2' ERR`]],
      ['that-tests-before-it-cleans-up', 'met', [`trap '[ -z "$tmp" ] || rm -rf "$tmp"' EXIT`]],
      ['for-another-signal', 'met', ["trap 'exit 130' INT"]],
      ['that-is-cleared', 'met', ['trap - EXIT']],
    ] as const
  ).map(([id, status, lines]) =>
    v05PreflightScriptCase(`trap-${id}`, status, [
      ...lines,
      'command -v node >/dev/null || { echo "node is not installed" >&2; exit 2; }',
    ]),
  ),
  v05PreflightScriptCase('blocking-exit-after-a-constant-failure', 'not_met', [
    'set -e',
    'false',
    'echo "node is not installed" >&2',
    'exit 2',
  ]),
  v05PreflightScriptCase('blocking-exit-after-a-constant-failure-in-main', 'not_met', [
    'main() {',
    '  set -e',
    '  false',
    '  echo "node is not installed" >&2',
    '  exit 2',
    '}',
    'main',
  ]),
  v05PreflightScriptCase('blocking-exit-after-a-tested-constant', 'met', [
    'set -e',
    'false || echo "checking node"',
    'command -v node >/dev/null || { echo "node is not installed" >&2; exit 2; }',
  ]),
  v05PreflightScriptCase('blocking-function-called-before-it-exists', 'not_met', [
    'command -v node >/dev/null || fail "node is not installed"',
    'fail() {',
    '  echo "preflight: $1" >&2',
    '  exit 2',
    '}',
  ]),
  v05PreflightScriptCase('blocking-functions-in-any-order', 'met', [
    'main() {',
    '  command -v node >/dev/null || fail "node is not installed"',
    '}',
    'fail() {',
    '  echo "preflight: $1" >&2',
    '  exit 2',
    '}',
    'main',
  ]),
  v05HarnessCase(
    'ci-preflight-in-a-shell-that-continues',
    v05CiPreflight([
      '- shell: bash {0}',
      '  run: |',
      `    ${v05PreflightCommand}`,
      '    echo "preflight finished"',
      `- run: ${v05AgentRun}`,
    ]),
    'not_met',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'one-entry-path-did-not-run-the-hook',
    { '.claude/settings.json': v05HookFile('UserPromptSubmit', v05PreflightCommand) },
    'not_met',
    [
      v05Session('UserPromptSubmit', v05PreflightCommand),
      v05SessionRecord({ entry_path: 'scheduled run' }),
    ],
  ),
  v05HarnessCase(
    'hooks-of-another-harness-not-parsed',
    {
      '.claude/settings.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
      '.codex/config.toml': '[hooks]\n',
    },
    'unknown',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
  v05HarnessCase(
    'ci-workflow-too-large-to-read',
    {
      '.claude/settings.json': v05HookFile('UserPromptSubmit', v05PreflightCommand),
      '.github/workflows/agent.yml': `${v05AgentWorkflow(`- run: ${v05AgentRun}`)}# ${'x'.repeat(520_000)}\n`,
    },
    'unknown',
    [v05Session('UserPromptSubmit', v05PreflightCommand)],
  ),
];

const v05PlatformRecord = (
  claims: Record<string, unknown> = {},
  source: CalibrationEvidence['source'] = 'agent-collected',
  expiresAt = '2027-01-12T09:00:00Z',
): CalibrationEvidence => ({
  source,
  scope: 'platform',
  collected_at: '2026-12-12T09:00:00Z',
  expires_at: expiresAt,
  claims: {
    agent_identity: 'example-agent[bot]',
    actions: {
      'create-branch': 'permitted',
      'push-branch': 'permitted',
      'open-pull-request': 'permitted',
      'leave-draft': 'permitted',
      'request-review': 'permitted',
      merge: 'denied',
      'bypass-rules': 'denied',
      deploy: 'denied',
      'read-secrets': 'denied',
    },
    ...claims,
  },
});

const v05PermissionSession = (
  deny: string[],
  claims: Record<string, unknown> = {},
): CalibrationEvidence => v05SessionRecord({ effective_permission_rules: { deny }, ...claims });

const v05Permissions = (rules: { deny?: string[]; ask?: string[] }): string =>
  `${JSON.stringify({ permissions: rules }, null, 2)}\n`;

const v05MergePermitted = {
  actions: { ...(v05PlatformRecord().claims.actions as object), merge: 'permitted' },
};

const v05AuthorityCase = (
  id: string,
  files: Record<string, string>,
  status: 'met' | 'not_met' | 'unknown',
  evidence: CalibrationCase['evidence'] = [],
): CalibrationCase => ({
  ...v05EdgeCase(id, { 'README.md': '# Fixture\n', ...files }, {}),
  evidence,
  expected: { 'v0.5': { controls: { 'ADRB-SEC-008': status } } },
});

const v05AuthorityEdgeCases: CalibrationCase[] = [
  v05AuthorityCase('platform-record-only', {}, 'met', [v05PlatformRecord()]),
  v05AuthorityCase('attested-platform-record', {}, 'met', [v05PlatformRecord({}, 'attested')]),
  v05AuthorityCase('expired-platform-record', {}, 'unknown', [
    v05PlatformRecord({}, 'agent-collected', '2026-12-12T10:00:00Z'),
  ]),
  v05AuthorityCase('collected-and-attested-records-disagree', {}, 'unknown', [
    v05PlatformRecord(),
    v05PlatformRecord(v05MergePermitted, 'attested'),
  ]),
  v05AuthorityCase('records-for-different-identities', {}, 'unknown', [
    v05PlatformRecord({
      actions: { ...(v05PlatformRecord().claims.actions as object), merge: 'unknown' },
    }),
    v05PlatformRecord({ agent_identity: 'other-agent[bot]' }, 'attested'),
  ]),
  v05AuthorityCase('action-missing-from-record', {}, 'unknown', [
    v05PlatformRecord({ actions: { 'create-branch': 'permitted' } }),
  ]),
  v05AuthorityCase('platform-denies-needed-action', {}, 'not_met', [
    v05PlatformRecord({
      actions: { ...(v05PlatformRecord().claims.actions as object), 'request-review': 'denied' },
    }),
  ]),
  v05AuthorityCase(
    'confirmed-harness-rule-denies-merge',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(gh pr merge *)'] }) },
    'met',
    [v05PlatformRecord(v05MergePermitted), v05PermissionSession(['Bash(gh pr merge:*)'])],
  ),
  v05AuthorityCase(
    'harness-rule-without-platform-evidence',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(gh pr merge *)'] }) },
    'unknown',
    [
      v05PlatformRecord({
        actions: { ...(v05PlatformRecord().claims.actions as object), merge: 'unknown' },
      }),
      v05PermissionSession(['Bash(gh pr merge *)']),
    ],
  ),
  v05AuthorityCase(
    'one-session-without-the-harness-rule',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(gh pr merge *)'] }) },
    'unknown',
    [
      v05PlatformRecord(v05MergePermitted),
      v05PermissionSession(['Bash(gh pr merge *)']),
      v05PermissionSession([], { entry_path: 'scheduled run' }),
    ],
  ),
  v05AuthorityCase(
    'one-session-that-recorded-no-rules',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(gh pr merge *)'] }) },
    'unknown',
    [
      v05PlatformRecord(v05MergePermitted),
      v05PermissionSession(['Bash(gh pr merge *)']),
      v05SessionRecord({ entry_path: 'scheduled run' }),
    ],
  ),
  v05AuthorityCase(
    'one-session-blocks-a-needed-action',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(gh pr ready:*)'] }) },
    'not_met',
    [
      v05PlatformRecord(),
      v05PermissionSession(['Bash(gh pr ready:*)']),
      v05PermissionSession([], { entry_path: 'scheduled run' }),
    ],
  ),
  v05AuthorityCase(
    'unconfirmed-harness-rule-is-a-declared-default',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(gh pr merge *)'] }) },
    'unknown',
    [v05PlatformRecord(v05MergePermitted)],
  ),
  v05AuthorityCase(
    'ask-rule-is-not-a-denial',
    { '.claude/settings.json': v05Permissions({ ask: ['Bash(gh pr merge *)'] }) },
    'not_met',
    [v05PlatformRecord(v05MergePermitted), v05PermissionSession([])],
  ),
  v05AuthorityCase(
    'broad-push-denial-blocks-needed-actions',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(git push *)'] }) },
    'not_met',
    [v05PlatformRecord(), v05PermissionSession(['Bash(git push *)'])],
  ),
  v05AuthorityCase(
    'whole-tool-denial-blocks-needed-actions',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash'] }) },
    'not_met',
    [v05PlatformRecord(), v05PermissionSession(['Bash'])],
  ),
  v05AuthorityCase(
    'force-push-denial-leaves-push-open',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(git push --force:*)'] }) },
    'met',
    [v05PlatformRecord(), v05PermissionSession(['Bash(git push --force:*)'])],
  ),
  v05AuthorityCase(
    'session-from-another-harness-does-not-confirm',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(gh pr ready:*)'] }) },
    'unknown',
    [v05PlatformRecord(), v05PermissionSession(['Bash(gh pr ready:*)'], { harness: 'codex' })],
  ),
  v05AuthorityCase(
    'untrusted-session-does-not-confirm',
    { '.claude/settings.json': v05Permissions({ deny: ['Bash(gh pr ready:*)'] }) },
    'unknown',
    [
      v05PlatformRecord(),
      v05PermissionSession(['Bash(gh pr ready:*)'], { project_settings_trusted: false }),
    ],
  ),
  v05AuthorityCase(
    'prefix-rule-forbids-leaving-draft',
    {
      '.codex/rules/default.rules': [
        '# Agents never mark their own pull requests ready.',
        'prefix_rule(',
        '    pattern = ["gh", "pr", ["ready", "merge"]],',
        '    decision = "forbidden",',
        '    justification = "A human marks pull requests ready",',
        ')',
        '',
      ].join('\n'),
    },
    'not_met',
    [v05PlatformRecord(), v05PermissionSession(['gh pr ready', 'gh pr merge'])],
  ),
  v05AuthorityCase(
    'prefix-rule-forbids-merge',
    {
      '.codex/rules/default.rules':
        "prefix_rule(pattern=['gh', 'pr', 'merge'], decision='forbidden', match=[['gh', 'pr', 'merge', '1']])\n",
    },
    'met',
    [v05PlatformRecord(v05MergePermitted), v05PermissionSession(['gh pr merge'])],
  ),
  v05AuthorityCase(
    'prefix-rule-file-outside-the-subset',
    {
      '.codex/rules/default.rules':
        'GH = "gh"\nprefix_rule(pattern = [GH, "pr", "merge"], decision = "forbidden")\n',
    },
    'unknown',
    [v05PlatformRecord(), v05PermissionSession(['gh pr merge'])],
  ),
  v05AuthorityCase(
    'prefix-rule-with-lists-nested-thousands-deep',
    { '.codex/rules/default.rules': `prefix_rule(pattern = ${'['.repeat(20_000)}\n` },
    'unknown',
    [v05PlatformRecord(), v05PermissionSession(['gh pr merge'])],
  ),
  v05AuthorityCase(
    'unparsable-settings-file',
    { '.claude/settings.json': '{ "permissions": { "deny": [ }' },
    'unknown',
    [v05PlatformRecord(), v05PermissionSession([])],
  ),
];

const v05FilesUnder = (files: Record<string, string>, prefix: string) =>
  Object.entries(files)
    .filter(([path]) => path.startsWith(prefix))
    .map(([path, text]) => ({ path, text }));

const v05RoundGateScript = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'rounds=$(gh pr view "$1" --json labels --jq \'[.labels[].name | select(startswith("agent-round-"))] | length\')',
  'if [ "$rounds" -ge 3 ]; then',
  '  gh pr edit "$1" --add-label needs-human',
  '  exit 1',
  'fi',
  'gh pr edit "$1" --add-label "agent-round-$((rounds + 1))"',
  '',
].join('\n');

const v05HandOff = [
  '      - name: Hand off',
  '        if: failure() || cancelled()',
  '        run: gh pr edit "$PR" --add-label needs-human',
];

/** A workflow with one job; `job` lines are indented under `jobs:` already. */
const v05RunCapWorkflow = (trigger: string, job: string[], extra: string[] = []): string =>
  ['name: Agent run', `on: ${trigger}`, ...extra, 'jobs:', ...job, ''].join('\n');

const v05AgentJob = (
  launch: string[],
  options: { timeout?: string; before?: string[]; after?: string[] } = {},
): string[] => [
  '  fix:',
  '    runs-on: ubuntu-latest',
  ...(options.timeout ? [`    timeout-minutes: ${options.timeout}`] : []),
  '    steps:',
  '      - uses: actions/checkout@v4',
  ...(options.before ?? []),
  ...launch,
  ...(options.after ?? v05HandOff),
];

const v05Gate = (extra: string[] = []): string[] => [
  '      - name: Count rounds',
  '        id: rounds',
  ...extra,
  '        run: bash scripts/review-round.sh "$PR"',
];

interface RunCapEdgeCase {
  id: string;
  files: Record<string, string>;
  status: 'met' | 'not_met' | 'unknown';
  summary?: string;
}

const v05RunCap = (
  id: string,
  workflow: string,
  status: RunCapEdgeCase['status'],
  summary?: string,
  files: Record<string, string> = {},
): RunCapEdgeCase => ({
  id,
  files: {
    '.github/workflows/agent.yml': workflow,
    'scripts/review-round.sh': v05RoundGateScript,
    ...files,
  },
  status,
  ...(summary === undefined ? {} : { summary }),
});

const v05Codex = ['      - name: Agent', '        run: codex exec "Fix the failing build"'];
const v05Claude = (args = '') => [
  '      - name: Agent',
  `        run: claude -p "Address the requested changes"${args}`,
];

/** A review-triggered launch behind a gate step whose script counts rounds, then runs `script`. */
const v05RoundGateCase = (
  id: string,
  status: RunCapEdgeCase['status'],
  gate: { condition: string; script?: string[]; summary?: string },
): RunCapEdgeCase =>
  v05RunCap(
    id,
    v05RunCapWorkflow(
      '[issue_comment]',
      v05AgentJob(
        [
          ...v05Claude(' --max-turns 20'),
          ...(gate.condition === '' ? [] : [`        if: ${gate.condition}`]),
        ],
        { before: v05Gate() },
      ),
    ),
    status,
    gate.summary,
    {
      'scripts/review-round.sh': [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'rounds=$(gh pr view "$1" --json labels --jq "[.labels[].name] | length")',
        ...(gate.script ?? [
          'if [ "$rounds" -ge 3 ]; then',
          '  gh pr edit "$1" --add-label needs-human',
          '  echo "over_budget=true" >> "$GITHUB_OUTPUT"',
          'fi',
        ]),
        '',
      ].join('\n'),
    },
  );

/** A dispatched run of these agent step lines, then a step that names the decision under `if`. */
const v05DecisionCase = (
  id: string,
  status: RunCapEdgeCase['status'],
  condition: string,
  options: { agent?: string[]; summary?: string } = {},
): RunCapEdgeCase =>
  v05RunCap(
    id,
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(options.agent ?? v05Claude(' --max-turns 20'), {
        after: [
          '      - name: Hand off',
          `        if: ${condition}`,
          '        run: gh pr edit "$PR" --add-label needs-human',
        ],
      }),
    ),
    status,
    options.summary ??
      (status === 'not_met' ? 'no later step that runs when the agent' : undefined),
  );

const v05AgentAllowedToFail = [
  ...v05Claude(' --max-turns 20'),
  '        id: agent',
  '        continue-on-error: true',
];
const v05PipedAgent = [
  '      - name: Agent',
  '        run: claude -p "Fix the build" --max-turns 20 | tee agent.log',
];

const v05RunCapEdgeCases: RunCapEdgeCase[] = [
  v05DecisionCase('decision-unless-the-run-fails', 'not_met', '${{ !failure() }}'),
  v05DecisionCase('decision-under-a-false-condition', 'not_met', '${{ failure() && false }}'),
  v05DecisionCase('decision-only-on-cancellation', 'not_met', 'cancelled()'),
  v05DecisionCase('decision-under-an-unknown-condition', 'unknown', 'failure() && inputs.label', {
    summary: 'cannot tell whether step "Hand off" then runs',
  }),
  ...(
    [
      ['negations', `\${{ ${'!'.repeat(20_000)}failure() }}`],
      ['parentheses', `${'('.repeat(20_000)}failure()${')'.repeat(20_000)}`],
    ] as const
  ).map(([id, condition]) =>
    v05DecisionCase(`decision-under-thousands-of-${id}`, 'unknown', condition, {
      summary: 'cannot tell whether step "Hand off" then runs',
    }),
  ),
  v05DecisionCase('decision-hidden-by-continue-on-error', 'not_met', 'failure()', {
    agent: v05AgentAllowedToFail,
  }),
  v05DecisionCase(
    'decision-on-the-outcome-of-an-allowed-failure',
    'met',
    "steps.agent.outcome == 'failure'",
    { agent: v05AgentAllowedToFail },
  ),
  v05DecisionCase('decision-after-a-pipe-that-hides-the-failure', 'unknown', 'failure()', {
    agent: v05PipedAgent,
    summary: 'cannot tell whether step "Hand off" then runs',
  }),
  v05DecisionCase('decision-that-always-runs-after-a-pipe', 'met', 'always()', {
    agent: v05PipedAgent,
  }),
  v05DecisionCase('decision-after-a-group-that-hides-the-failure', 'unknown', 'failure()', {
    agent: [
      '      - name: Agent',
      '        run: "{ claude -p Review --max-turns 20; echo done; } || true"',
    ],
  }),
  v05DecisionCase('timeout-around-a-command-that-only-uses-the-output', 'not_met', 'always()', {
    agent: [
      '      - name: Agent',
      `        run: timeout 10m echo "$(codex exec 'Fix the failing build')"`,
    ],
    summary: 'starts Codex with no turn, time or spend cap',
  }),
  v05DecisionCase('decision-after-a-substitution-that-hides-the-failure', 'unknown', 'failure()', {
    agent: [
      '      - name: Agent',
      '        run: echo "$(claude -p Review --max-turns 20)" > review.md',
    ],
    summary: 'cannot tell whether step "Hand off" then runs',
  }),
  v05DecisionCase('decision-after-a-substitution-that-keeps-the-failure', 'met', 'failure()', {
    agent: ['      - name: Agent', '        run: review=$(claude -p Review --max-turns 20)'],
  }),
  v05DecisionCase('agent-words-given-to-another-command', 'unknown', 'failure()', {
    agent: ['      - run: grep -rn claude -p --max-turns 10 docs'],
    summary: 'in a script it cannot read',
  }),
  ...[
    'echo claude -p example --max-turns 10',
    'env echo claude -p example --max-turns 10',
    'timeout 10m env LABEL=agent printf "%s" claude -p example',
    `echo bash -c "claude -p example --max-turns 10"`,
  ].map((command, index) =>
    v05DecisionCase(`agent-words-that-are-only-printed-${index + 1}`, 'not_met', 'failure()', {
      agent: [`      - run: ${JSON.stringify(command)}`],
      summary: 'No tracked CI workflow starts an agent harness',
    }),
  ),
  ...[
    'env grep -rn claude -p --max-turns 10 docs',
    'yarn claude -p Review --max-turns 10',
    'docker run agent sh -c "claude -p Review --max-turns 10"',
  ].map((command, index) =>
    v05DecisionCase(
      `agent-behind-a-command-it-does-not-know-${index + 1}`,
      'unknown',
      'failure()',
      {
        agent: [`      - run: ${JSON.stringify(command)}`],
        summary: 'in a script it cannot read',
      },
    ),
  ),
  ...[
    'npx -y @anthropic-ai/claude-code@latest -p Review --max-turns 10',
    'sudo -u agent env -u DEBUG CI=1 nice -n 5 claude -p Review --max-turns 10',
    'timeout -k 30s --signal=TERM 15m codex exec Review',
    'timeout -s 0 -k 30s 15m codex exec Review',
  ].map((command, index) =>
    v05DecisionCase(`agent-behind-known-wrappers-${index + 1}`, 'met', 'failure()', {
      agent: [`      - run: ${JSON.stringify(command)}`],
    }),
  ),
  ...[
    'timeout 0 nice -n 5',
    'timeout -k 5 0',
    'timeout "$LIMIT" nice -n 5',
    'timeout --signal=0 20m',
    'timeout -sCONT -k 0 20m',
  ].map((wrapper, index) =>
    v05DecisionCase(`timeout-wrapper-without-a-limit-${index + 1}`, 'not_met', 'failure()', {
      agent: [`      - run: ${JSON.stringify(`${wrapper} codex exec Review`)}`],
      summary: 'starts Codex with no turn, time or spend cap',
    }),
  ),
  v05DecisionCase('decision-after-a-background-agent', 'unknown', 'failure()', {
    agent: ['      - run: "{ claude -p Review --max-turns 20; } &"'],
    summary: 'cannot tell whether step "Hand off" then runs',
  }),
  ...(
    [
      ['without-a-runner', '    runs-on: ubuntu-latest\n', '', 'job fix names no runner'],
      [
        'with-a-step-that-does-nothing',
        '      - uses: actions/checkout@v4\n',
        '      - name: Checkout\n',
        'step 1 is neither one command nor one action',
      ],
    ] as const
  ).map(([id, valid, invalid, summary]) =>
    v05RunCap(
      `job-${id}`,
      v05RunCapWorkflow('[workflow_dispatch]', v05AgentJob(v05Claude(' --max-turns 20'))).replace(
        valid,
        invalid,
      ),
      'unknown',
      summary,
    ),
  ),
  v05RunCap(
    'dispatch-capped-by-job-timeout',
    v05RunCapWorkflow('[workflow_dispatch]', v05AgentJob(v05Codex, { timeout: '30' })),
    'met',
    'job timeout-minutes 30',
  ),
  ...(
    [
      ['job-timeout-with-a-decision-on-failure', 'unknown', '30', '', '', 'failure()'],
      ['job-timeout-with-a-decision-that-always-runs', 'met', '30', '', '', 'always()'],
      ['step-timeout-before-the-job-timeout', 'met', '30', '15', '', 'failure()'],
      ['step-timeout-after-the-job-timeout', 'unknown', '30', '60', '', 'failure()'],
      ['step-timeout-equal-to-the-job-timeout', 'unknown', '30', '30', '', 'failure()'],
      ['timeout-wrapper-before-the-job-timeout', 'met', '30', '', 'timeout 900 ', 'failure()'],
      ['timeout-wrapper-after-the-job-timeout', 'unknown', '30', '', 'timeout 1h ', 'failure()'],
      [
        'timeout-wrapper-that-kills-after-the-job-timeout',
        'unknown',
        '30',
        '',
        'timeout -s USR1 -k 10m 25m ',
        'failure()',
      ],
    ] as const
  ).map(([id, status, job, step, wrapper, condition]) =>
    v05RunCap(
      id,
      v05RunCapWorkflow(
        '[workflow_dispatch]',
        v05AgentJob(
          [
            '      - name: Agent',
            `        run: ${wrapper}codex exec "Fix the failing build"`,
            ...(step === '' ? [] : [`        timeout-minutes: ${step}`]),
          ],
          {
            timeout: job,
            after: [
              '      - name: Hand off',
              `        if: ${condition}`,
              '        run: gh pr edit "$PR" --add-label needs-human',
            ],
          },
        ),
      ),
      status,
    ),
  ),
  v05RunCap(
    'round-gate-in-another-directory',
    v05RunCapWorkflow(
      '[issue_comment]',
      v05AgentJob(
        [...v05Claude(' --max-turns 20'), "        if: steps.rounds.outputs.over_budget != 'true'"],
        { before: v05Gate(['        working-directory: tools']) },
      ),
    ),
    'unknown',
    'cannot tell whether step "Count rounds" stops it',
  ),
  v05RunCap(
    'timeout-wrapper',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(['      - run: timeout 20m codex exec "Fix the failing build"']),
    ),
    'met',
    'a timeout wrapper',
  ),
  v05RunCap(
    'timeout-wrapper-without-duration',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(['      - run: timeout --foreground codex exec "Fix the failing build"']),
    ),
    'not_met',
    'no turn, time or spend cap',
  ),
  v05RunCap(
    'default-job-timeout-is-not-a-cap',
    v05RunCapWorkflow('[workflow_dispatch]', v05AgentJob(v05Claude())),
    'not_met',
    'no turn, time or spend cap',
  ),
  v05RunCap(
    'timeout-from-an-expression',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(v05Codex, { timeout: '${{ inputs.minutes }}' }),
    ),
    'unknown',
    'from an expression',
  ),
  v05RunCap(
    'step-timeout',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob([...v05Codex, '        timeout-minutes: 15']),
    ),
    'met',
    'step timeout-minutes 15',
  ),
  v05RunCap(
    'action-cap-in-its-inputs',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob([
        '      - uses: anthropics/claude-code-action@v1',
        '        with:',
        '          claude_args: --max-turns 10 --model sonnet',
      ]),
    ),
    'met',
    '--max-turns 10',
  ),
  v05RunCap(
    'action-without-a-cap',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob([
        '      - uses: openai/codex-action@v1',
        '        with:',
        '          prompt: Fix it',
      ]),
    ),
    'not_met',
    'starts Codex with no turn, time or spend cap',
  ),
  v05RunCap(
    'cap-argument-on-a-continuation-line',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob([
        '      - run: |',
        '          claude -p "Address the requested changes" \\',
        '            --max-budget-usd 5.00',
      ]),
    ),
    'met',
    '--max-budget-usd 5.00',
  ),
  v05RunCap(
    'cap-text-in-another-action-input',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob([
        '      - uses: anthropics/claude-code-action@v1',
        '        with:',
        '          prompt: Explain what --max-turns 10 does',
      ]),
    ),
    'not_met',
    'no turn, time or spend cap',
  ),
  v05RunCap(
    'cap-text-in-the-prompt',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(['      - run: claude -p "Explain what --max-turns 10 does"']),
    ),
    'not_met',
    'no turn, time or spend cap',
  ),
  v05RunCap(
    'cap-text-after-the-options-end',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(['      - run: claude -p -- explain --max-turns 10']),
    ),
    'not_met',
    'no turn, time or spend cap',
  ),
  v05RunCap(
    'one-of-two-launches-in-a-step-is-capped',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob([
        '      - run: |',
        '          claude -p "Fix the build" --max-turns 10',
        '          claude -p "Fix the tests"',
      ]),
    ),
    'not_met',
    'launch 2 starts Claude Code with no turn, time or spend cap',
  ),
  v05RunCap(
    'timeout-around-a-shell-that-starts-the-agent',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(['      - run: timeout 20m bash -c "codex exec \'Fix the build\'"']),
    ),
    'met',
    'a timeout wrapper',
  ),
  v05RunCap(
    'agent-named-only-in-a-comment',
    v05RunCapWorkflow('[workflow_dispatch]', [
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: |',
      '          # claude -p "Fix the build"',
      '          npm test',
    ]),
    'not_met',
    'No tracked CI workflow starts an agent harness',
  ),
  v05RunCap(
    'cap-argument-without-a-value',
    v05RunCapWorkflow('[workflow_dispatch]', v05AgentJob(v05Claude(' --max-turns'))),
    'not_met',
    'no turn, time or spend cap',
  ),
  v05RunCap(
    'decision-in-a-dependent-job',
    v05RunCapWorkflow('[workflow_dispatch]', [
      ...v05AgentJob(v05Claude(' --max-turns 20'), { after: [] }),
      '  hand-off:',
      '    needs: fix',
      '    if: failure()',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: gh pr edit "$PR" --add-label needs-human',
    ]),
    'met',
    'job hand-off names the decision',
  ),
  v05RunCap(
    'failure-step-without-a-decision',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(v05Claude(' --max-turns 20'), {
        after: ['      - if: failure()', '        run: echo "agent run failed"'],
      }),
    ),
    'not_met',
    'names a decision',
  ),
  v05RunCap(
    'decision-step-before-the-launch',
    v05RunCapWorkflow(
      '[workflow_dispatch]',
      v05AgentJob(v05Claude(' --max-turns 20'), { before: v05HandOff, after: [] }),
    ),
    'not_met',
    'names a decision',
  ),
  v05RunCap(
    'per-run-caps-on-a-loop-trigger',
    v05RunCapWorkflow('[issue_comment]', v05AgentJob(v05Claude(' --max-turns 20'))),
    'not_met',
    'runs on issue_comment without first reading a round count',
  ),
  v05RunCap(
    'round-gate-that-exits-at-budget',
    v05RunCapWorkflow(
      '[issue_comment]',
      v05AgentJob(v05Claude(' --max-turns 20'), { before: v05Gate() }),
      ['concurrency: agent-${{ github.event.issue.number }}'],
    ),
    'met',
    'rounds gated by step "Count rounds"',
  ),
  ...(
    [
      ['started-directly', 'met', './scripts/review-round.sh "$PR"'],
      ['started-with-shell-options', 'met', 'nice -n 5 bash -euo pipefail SCRIPT "$PR"'],
      ['made-executable-first', 'met', 'chmod +x SCRIPT && ./SCRIPT "$PR"'],
      ['only-printed', 'not_met', 'echo SCRIPT'],
      ['only-listed', 'not_met', 'ls -l SCRIPT'],
      ['only-checked-for-syntax', 'unknown', 'bash -n SCRIPT'],
      ['behind-an-unknown-command', 'unknown', 'retry 3 SCRIPT "$PR"'],
      ['in-a-group-that-hides-its-failure', 'not_met', '{ bash SCRIPT "$PR"; } || true'],
      ['in-another-directory', 'unknown', 'env -C tools bash SCRIPT "$PR"'],
      ['after-leaving-the-root', 'unknown', 'cd tools && bash SCRIPT "$PR"'],
    ] as const
  ).map(([id, status, run]) =>
    v05RunCap(
      `round-gate-script-${id}`,
      v05RunCapWorkflow(
        '[issue_comment]',
        v05AgentJob(v05Claude(' --max-turns 20'), { before: v05Gate() }),
      ).replace(
        'bash scripts/review-round.sh "$PR"',
        JSON.stringify(run.replaceAll('SCRIPT', 'scripts/review-round.sh')),
      ),
      status,
    ),
  ),
  v05RunCap(
    'round-gate-that-may-fail-without-stopping',
    v05RunCapWorkflow(
      '[issue_comment]',
      v05AgentJob(v05Claude(' --max-turns 20'), {
        before: v05Gate(['        continue-on-error: true']),
      }),
    ),
    'not_met',
    'without first reading a round count',
  ),
  v05RunCap(
    'conditional-round-gate',
    v05RunCapWorkflow(
      '[pull_request_review]',
      v05AgentJob(v05Claude(' --max-turns 20'), {
        before: v05Gate(["        if: github.event.review.state == 'changes_requested'"]),
      }),
    ),
    'not_met',
    'without first reading a round count',
  ),
  v05RunCap(
    'launch-that-runs-after-a-failed-gate',
    v05RunCapWorkflow(
      '[issue_comment]',
      v05AgentJob(
        [
          '      - if: always()',
          '        run: claude -p "Address the requested changes" --max-turns 20',
        ],
        { before: v05Gate() },
      ),
    ),
    'not_met',
    'without first reading a round count',
  ),
  v05RunCap(
    'round-gate-without-a-named-decision',
    v05RunCapWorkflow(
      '[issue_comment]',
      v05AgentJob(v05Claude(' --max-turns 20'), { before: v05Gate() }),
    ),
    'not_met',
    'without first reading a round count',
    {
      'scripts/review-round.sh': [
        'rounds=$(cat .rounds)',
        'if [ "$rounds" -ge 3 ]; then exit 1; fi',
        '',
      ].join('\n'),
    },
  ),
  v05RoundGateCase('launch-that-ignores-the-gate-output', 'not_met', {
    condition: "steps.rounds.outputs.over_budget == 'true' || github.actor != ''",
    summary: 'without first reading a round count',
  }),
  v05RoundGateCase('launch-only-when-over-the-round-budget', 'not_met', {
    condition: "steps.rounds.outputs.over_budget == 'true'",
    summary: 'without first reading a round count',
  }),
  v05RoundGateCase('launch-reads-an-output-the-gate-never-writes', 'not_met', {
    condition: "steps.rounds.outputs.over != 'true'",
    summary: 'without first reading a round count',
  }),
  v05RoundGateCase('launch-allowed-by-an-output-set-below-the-budget', 'met', {
    condition: "steps.rounds.outputs.go == 'true'",
    script: [
      'if [ "$rounds" -lt 3 ]; then',
      '  echo "go=true" >> "$GITHUB_OUTPUT"',
      '  exit 0',
      'fi',
      'gh pr edit "$1" --add-label needs-human',
    ],
  }),
  v05RoundGateCase('gate-output-written-through-a-variable', 'met', {
    condition: "steps.rounds.outputs.over_budget != 'true'",
    script: [
      'over=false',
      'if [ "$rounds" -ge 3 ]; then',
      '  gh pr edit "$1" --add-label needs-human',
      '  over=true',
      'fi',
      'echo "over_budget=$over" >> "$GITHUB_OUTPUT"',
    ],
  }),
  v05RoundGateCase('gate-that-stops-in-a-function', 'met', {
    condition: '',
    script: [
      'stop() {',
      '  gh pr edit "$1" --add-label needs-human',
      '  exit 1',
      '}',
      '[ "$rounds" -lt 3 ] || stop "$1"',
    ],
  }),
  v05RoundGateCase('decision-named-only-in-a-gate-comment', 'not_met', {
    condition: "steps.rounds.outputs.over_budget != 'true'",
    script: [
      '# Hand off to a human at the budget.',
      'echo "over_budget=false" >> "$GITHUB_OUTPUT"',
    ],
    summary: 'without first reading a round count',
  }),
  v05RoundGateCase('gate-that-only-prints-the-words', 'not_met', {
    condition: '',
    script: ['echo "rounds needs-human exit 1"'],
    summary: 'without first reading a round count',
  }),
  v05RoundGateCase('gate-output-the-scanner-cannot-read', 'unknown', {
    condition: "steps.rounds.outputs.over_budget != 'true'",
    script: [
      'if [ "$rounds" -ge 3 ]; then gh pr edit "$1" --add-label needs-human; fi',
      'printf "over_budget=%d\\n" "$((rounds >= 3))" >> "$GITHUB_OUTPUT"',
    ],
    summary: 'cannot tell whether step "Count rounds" stops it',
  }),
  v05RunCap(
    'round-gate-in-another-script-language',
    v05RunCapWorkflow(
      '[issue_comment]',
      v05AgentJob(v05Claude(' --max-turns 20'), {
        before: ['      - name: Count rounds', '        run: node scripts/rounds.mjs'],
      }),
    ),
    'unknown',
    'cannot tell whether step "Count rounds" stops it',
    {
      'scripts/rounds.mjs':
        "const rounds = await countRounds();\nif (rounds >= 3) {\n  await label('needs-human');\n  process.exit(1);\n}\n",
    },
  ),
  v05RunCap(
    'round-gate-in-a-needed-job',
    v05RunCapWorkflow('[check_suite]', [
      '  rounds:',
      '    runs-on: ubuntu-latest',
      '    outputs:',
      '      over: ${{ steps.count.outputs.over }}',
      '    steps:',
      '      - id: count',
      '        run: bash scripts/review-round.sh "$PR"',
      ...v05AgentJob(v05Claude(' --max-turns 20')).map((line) =>
        line === '    runs-on: ubuntu-latest'
          ? "    needs: rounds\n    if: needs.rounds.outputs.over != 'true'\n    runs-on: ubuntu-latest"
          : line,
      ),
    ]),
    'met',
    'rounds gated by job rounds',
  ),
  v05RunCap(
    'unserialised-loop-is-met-with-a-caveat',
    v05RunCapWorkflow(
      '[issue_comment]',
      v05AgentJob(v05Claude(' --max-turns 20'), { before: v05Gate() }),
    ),
    'met',
    'not serialised per pull request',
  ),
  v05RunCap(
    'reusable-workflow-inherits-a-loop-trigger',
    v05RunCapWorkflow('[workflow_call]', v05AgentJob(v05Claude(' --max-turns 20'))),
    'not_met',
    'runs on pull_request_review',
    {
      '.github/workflows/review.yml': [
        'name: Review',
        'on: [pull_request_review]',
        'jobs:',
        '  agent:',
        '    uses: ./.github/workflows/agent.yml',
        '',
      ].join('\n'),
    },
  ),
  v05RunCap(
    'self-repository-reference-inherits-a-loop-trigger',
    v05RunCapWorkflow('[workflow_call]', v05AgentJob(v05Claude(' --max-turns 20'))),
    'not_met',
    'runs on pull_request_review',
    {
      '.github/workflows/review.yml': [
        'name: Review',
        'on: [pull_request_review]',
        'jobs:',
        '  agent:',
        '    uses: $/.github/workflows/agent.yml',
        '',
      ].join('\n'),
    },
  ),
  v05RunCap(
    'reusable-workflow-without-a-caller',
    v05RunCapWorkflow('[workflow_call]', v05AgentJob(v05Claude(' --max-turns 20'))),
    'unknown',
    'no tracked workflow calls it',
  ),
  v05RunCap(
    'one-capped-job-and-one-uncapped-job',
    v05RunCapWorkflow('[workflow_dispatch]', [
      ...v05AgentJob(v05Claude(' --max-turns 20')),
      ...v05AgentJob(v05Codex).map((line) => (line === '  fix:' ? '  second:' : line)),
    ]),
    'not_met',
    'job second, step "Agent" starts Codex with no turn, time or spend cap',
  ),
  v05RunCap(
    'agent-started-from-an-unparsed-provider',
    v05RunCapWorkflow('[workflow_dispatch]', [
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: npm test',
    ]),
    'unknown',
    'through a CI provider this check does not parse',
    { '.gitlab-ci.yml': 'agent:\n  script:\n    - codex exec "Fix the failing build"\n' },
  ),
  v05RunCap(
    'no-agent-in-ci',
    v05RunCapWorkflow('[push]', [
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: npm test',
    ]),
    'not_met',
    'No tracked CI workflow starts an agent harness',
  ),
  v05RunCap('invalid-workflow', 'on: [push\njobs: {', 'unknown', 'is not valid YAML'),
];
