import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadBenchmark } from '../src/load.js';
import { assess } from '../src/score.js';
import { gitFixture } from './support/git-fixture.js';

const v04Root = resolve(import.meta.dirname, '..', 'benchmark', 'v0.4');

const nodeProject = {
  'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }),
  'package-lock.json': '{}',
};

interface WorkflowOptions {
  header?: string[];
  runner?: string;
  jobs?: Record<string, string[]>;
}

/** Builds a GitHub Actions workflow whose jobs each start with a checkout. */
function workflow(steps: string[], options: WorkflowOptions = {}): string {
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

async function ciEvidence(
  files: Record<string, string>,
): Promise<Record<'environment' | 'testing', { status: string; summary: string }>> {
  const repository = await gitFixture(files, 'adrb-ci-reasons-');
  try {
    const { benchmark, controls } = await loadBenchmark(v04Root);
    const report = await assess(repository, benchmark, controls, 'pr-creation');
    const pick = (id: string) => {
      const control = report.controls.find((candidate) => candidate.id === id);
      const evidence = control?.evidence.find(({ type }) => type === 'ci_command');
      return { status: control?.status ?? 'missing', summary: evidence?.summary ?? '' };
    };
    return { environment: pick('ADRB-ENV-003'), testing: pick('ADRB-TST-003') };
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
}

const verifySteps = ['- run: npm ci', '- run: npm test', '- run: npm run lint'];

describe('0.4.1 ci_command exclusion reasons (reporting only)', () => {
  it('names a cache-guarded install without changing the result', async () => {
    const { environment, testing } = await ciEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': workflow([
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
    const dynamic = await ciEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': workflow(verifySteps, { runner }),
    });
    expect(dynamic.environment.status).toBe('not_met');
    expect(dynamic.environment.summary).toContain('3 recognized candidate(s) excluded');
    expect(dynamic.environment.summary).toContain('runner label is dynamic');
    expect(dynamic.environment.summary).toContain('defaults.run.shell: bash');
    expect(dynamic.testing.summary).toContain('runner label is dynamic');

    const explicitShell = await ciEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': workflow(verifySteps, {
        runner,
        header: ['on: [pull_request]', 'defaults:', '  run:', '    shell: bash'],
      }),
    });
    expect(explicitShell.environment.status).toBe('met');
    expect(explicitShell.testing.status).toBe('met');
  });

  it('names package scripts that CI invokes but package.json does not define', async () => {
    const { testing } = await ciEvidence({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .' } }),
      '.github/workflows/verify.yml': workflow([
        '- run: npm test',
        '- run: npm run test:ci',
        '- run: npm run build -w packages/app',
        '- run: npm run lint',
      ]),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).toContain(
      'package script(s) invoked in CI but not found in the root package.json, so their commands could not be inspected: test, test:ci',
    );
  });

  it('explains fan-out jobs that satisfy the classes only in aggregate', async () => {
    const { environment } = await ciEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': workflow([], {
        jobs: {
          install: ['- run: npm ci'],
          test: ['- run: npm test'],
          lint: ['- run: npm run lint'],
        },
      }),
    });
    expect(environment.status).toBe('not_met');
    expect(environment.summary).toContain(
      'recognized command classes are split across separate jobs (aggregate 3/3)',
    );
  });

  it('names workflows that do not run on every pull-request update', async () => {
    const { testing } = await ciEvidence({
      ...nodeProject,
      '.github/workflows/verify.yml': workflow(verifySteps, {
        header: ['on:', '  pull_request:', '    paths: [src/**]'],
      }),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).toContain('workflow does not run on every pull-request update');
    expect(testing.summary).toContain('.github/workflows/verify.yml: workflow');
  });

  it('does not list steps that would not match the control', async () => {
    const { testing } = await ciEvidence({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .' } }),
      '.github/workflows/verify.yml': workflow([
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
