import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadBenchmark } from '../src/load.js';
import { assess } from '../src/score.js';

const v04Root = resolve(import.meta.dirname, '..', 'benchmark', 'v0.4');

const packageJson = JSON.stringify({
  scripts: { test: 'vitest run', lint: 'eslint .' },
});

async function gitFixture(files: Record<string, string>): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), 'adrb-ci-reasons-'));
  execFileSync('git', ['-C', repository, 'init', '--quiet']);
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

async function ciSummaries(files: Record<string, string>): Promise<{
  environment: { status: string; summary: string };
  testing: { status: string; summary: string };
}> {
  const repository = await gitFixture(files);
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

describe('0.4.1 ci_command exclusion reasons (reporting only)', () => {
  it('names a cache-guarded install without changing the result', async () => {
    const { environment, testing } = await ciSummaries({
      'package.json': packageJson,
      'package-lock.json': '{}',
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - id: nm-cache',
        '        uses: actions/cache@v4',
        '        with:',
        '          path: node_modules',
        "          key: nm-${{ hashFiles('package-lock.json') }}",
        '      - name: Install',
        "        if: steps.nm-cache.outputs.cache-hit != 'true'",
        '        run: npm ci',
        '      - run: npm test',
        '      - run: npm run lint',
      ].join('\n'),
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
    const workflow = (defaults: string[]) =>
      [
        'on: [pull_request]',
        ...defaults,
        'jobs:',
        '  verify:',
        '    runs-on: pool=${{ github.run_id }}/cpu=2',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm ci',
        '      - run: npm test',
        '      - run: npm run lint',
      ].join('\n');
    const dynamic = await ciSummaries({
      'package.json': packageJson,
      'package-lock.json': '{}',
      '.github/workflows/verify.yml': workflow([]),
    });
    expect(dynamic.environment.status).toBe('not_met');
    expect(dynamic.environment.summary).toContain('3 recognized candidate(s) excluded');
    expect(dynamic.environment.summary).toContain('runner label is dynamic');
    expect(dynamic.environment.summary).toContain('defaults.run.shell: bash');
    expect(dynamic.testing.summary).toContain('runner label is dynamic');

    const explicitShell = await ciSummaries({
      'package.json': packageJson,
      'package-lock.json': '{}',
      '.github/workflows/verify.yml': workflow(['defaults:', '  run:', '    shell: bash']),
    });
    expect(explicitShell.environment.status).toBe('met');
    expect(explicitShell.testing.status).toBe('met');
  });

  it('names package scripts that CI invokes but package.json does not define', async () => {
    const { testing } = await ciSummaries({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .' } }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm test',
        '      - run: npm run test:ci',
        '      - run: npm run build -w packages/app',
        '      - run: npm run lint',
      ].join('\n'),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).toContain(
      'package script(s) invoked in CI but not found in the root package.json, so their commands could not be inspected: test, test:ci',
    );
  });

  it('explains fan-out jobs that satisfy the classes only in aggregate', async () => {
    const job = (name: string, command: string) => [
      `  ${name}:`,
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      `      - run: ${command}`,
    ];
    const { environment } = await ciSummaries({
      'package.json': packageJson,
      'package-lock.json': '{}',
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        ...job('install', 'npm ci'),
        ...job('test', 'npm test'),
        ...job('lint', 'npm run lint'),
      ].join('\n'),
    });
    expect(environment.status).toBe('not_met');
    expect(environment.summary).toContain(
      'recognized command classes are split across separate jobs (aggregate 3/3)',
    );
  });

  it('names workflows that do not run on every pull-request update', async () => {
    const { testing } = await ciSummaries({
      'package.json': packageJson,
      '.github/workflows/verify.yml': [
        'on:',
        '  pull_request:',
        '    paths: [src/**]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm test',
        '      - run: npm run lint',
      ].join('\n'),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).toContain('workflow does not run on every pull-request update');
    expect(testing.summary).toContain('.github/workflows/verify.yml: workflow');
  });

  it('does not list steps that would not match the control', async () => {
    const { testing } = await ciSummaries({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint .' } }),
      '.github/workflows/verify.yml': [
        'on: [pull_request]',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run lint',
        '      - name: Upload report',
        '        if: failure()',
        '        run: echo uploading',
      ].join('\n'),
    });
    expect(testing.status).toBe('not_met');
    expect(testing.summary).not.toContain('Upload report');
    expect(testing.summary).not.toContain('Not counted');
  });
});
