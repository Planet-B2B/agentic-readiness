import type * as FileSystem from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { draftSkippedChecks } from '../src/draftchecks.js';
import { repositoryFileReader } from '../src/evidence.js';
import { evaluateFindings, type FileReader } from '../src/findings.js';
import { guidanceOverLimit, importTargets, proseOnlyPointers } from '../src/guidance.js';
import type {
  FindingRule,
  GuidanceEntry,
  GuidanceLimit,
  PackageLauncher,
  ToolServerFile,
} from '../src/schema.js';
import { parseShell } from '../src/shell.js';
import { parseToml } from '../src/toml.js';
import { inspectToolServers } from '../src/toolservers.js';

const unreadable = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof FileSystem>();
  const readFile = (path: string, encoding: 'utf8') => {
    const code = unreadable.get(path);
    if (code === undefined) return original.readFile(path, encoding);
    return Promise.reject(Object.assign(new Error(`${code}: ${path}`), { code }));
  };
  return { ...original, readFile };
});

const guidance = (files: Record<string, string>) =>
  Object.entries(files).map(([path, text]) => ({ path, text, bytes: Buffer.byteLength(text) }));

describe('draft-skipped required checks', () => {
  const workflow = (body: string) => [{ path: '.github/workflows/ci.yml', text: body }];
  const jobs = (body: string, on = 'on: [pull_request]') =>
    workflow(`name: CI\n${on}\njobs:\n${body}`);

  it.each([
    ['a negated draft flag', 'if: ${{ !github.event.pull_request.draft }}'],
    ['a comparison with false', 'if: github.event.pull_request.draft == false'],
    ['a comparison with true', 'if: github.event.pull_request.draft != true'],
    [
      'one part of a longer condition',
      "if: github.actor != 'bot' && !github.event.pull_request.draft",
    ],
  ])('reports a job that skips drafts through %s', (_name, condition) => {
    const files = jobs(`  lint:\n    ${condition}\n    steps: [{ run: npm run lint }]\n`);
    const report = draftSkippedChecks(files, ['lint']);
    expect(report.issues).toEqual([
      'required check lint: .github/workflows/ci.yml job "lint" skips draft pull requests, and leaving draft does not start it',
    ]);
    expect(report.references).toEqual(['.github/workflows/ci.yml']);
  });

  it.each([
    [
      'an alternative that holds for every pull request',
      "github.event_name == 'pull_request' || !github.event.pull_request.draft",
      'runs',
    ],
    [
      'an exception for other events only',
      "github.event_name != 'pull_request' || !github.event.pull_request.draft",
      'skips',
    ],
    [
      'a label that lets drafts in',
      "contains(github.event.pull_request.labels.*.name, 'ci') || !github.event.pull_request.draft",
      'undecided',
    ],
    [
      'a comparison it cannot decide',
      "github.event.pull_request.draft == fromJSON('false')",
      'undecided',
    ],
    ['the whole event', "${{ !contains(toJSON(github.event), 'draft-only') }}", 'undecided'],
    ['nothing about drafts', 'github.actor != vars.BOT_NAME', 'runs'],
  ])('reads a draft condition with %s', (_name, condition, expected) => {
    const files = jobs(`  lint:\n    if: ${condition}\n    steps: [{ run: npm run lint }]\n`);
    const report = draftSkippedChecks(files, ['lint']);
    expect(report.issues).toHaveLength(expected === 'skips' ? 1 : 0);
    expect(report.problems).toHaveLength(expected === 'undecided' ? 1 : 0);
  });

  it('judges a job by the pull request event that can start it', () => {
    const condition = "github.event_name == 'pull_request' && !github.event.pull_request.draft";
    const files = jobs(
      `  lint:\n    if: ${condition}\n    steps: [{ run: npm run lint }]\n`,
      'on: [pull_request, pull_request_target]',
    );
    expect(draftSkippedChecks(files, ['lint']).issues).toHaveLength(1);
  });

  it('pairs each pull request event only with its own activity types', () => {
    const condition =
      "github.event_name == 'pull_request' && github.event.action == 'synchronize' || !github.event.pull_request.draft";
    const files = jobs(
      `  lint:\n    if: ${condition}\n    steps: [{ run: npm run lint }]\n`,
      'on:\n  pull_request: { types: [opened] }\n  pull_request_target: { types: [synchronize] }',
    );
    expect(draftSkippedChecks(files, ['lint']).issues).toHaveLength(1);
  });

  it('reports a job that runs when a pull request opens but skips later draft commits', () => {
    const condition = "github.event.action == 'opened' || github.event.pull_request.draft == false";
    const files = jobs(`  lint:\n    if: ${condition}\n    steps: [{ run: npm run lint }]\n`);
    expect(draftSkippedChecks(files, ['lint']).issues).toHaveLength(1);
  });

  it('does not report a job that no pull request starts', () => {
    const files = jobs(
      "  publish:\n    if: github.event_name == 'push'\n    steps: [{ run: npm publish }]\n",
      'on: [push, pull_request]',
    );
    expect(draftSkippedChecks(files, ['publish'])).toMatchObject({ issues: [], problems: [] });
  });

  it('does not report jobs that run on drafts, or only on drafts', () => {
    const files = jobs(
      [
        '  lint:',
        '    steps: [{ run: npm run lint }]',
        '  hint:',
        '    if: github.event.pull_request.draft == true',
        '    steps: [{ run: echo draft }]',
        '',
      ].join('\n'),
    );
    expect(draftSkippedChecks(files, ['lint', 'hint'])).toMatchObject({ issues: [], others: [] });
  });

  it('follows needs to a skipped job unless the dependent job always runs', () => {
    const files = jobs(
      [
        '  setup:',
        '    if: ${{ !github.event.pull_request.draft }}',
        '    steps: [{ run: npm ci }]',
        '  test:',
        '    needs: setup',
        '    steps: [{ run: npm test }]',
        '  summary:',
        '    needs: [setup, test]',
        '    if: ${{ always() }}',
        '    steps: [{ run: npm run summary }]',
        '',
      ].join('\n'),
      'on:\n  pull_request:\n    types: [opened, synchronize, ready_for_review]',
    );
    const report = draftSkippedChecks(files, ['test', 'summary']);
    expect(report.issues).toEqual([
      'required check test: .github/workflows/ci.yml job "test" needs job "setup", which skips draft pull requests',
    ]);
    expect(report.others).toHaveLength(1);
  });

  it('reports a workflow that starts only when a pull request leaves draft', () => {
    const files = jobs(
      '  review:\n    steps: [{ run: npm run review }]\n',
      'on:\n  pull_request:\n    types: [ready_for_review]',
    );
    expect(draftSkippedChecks(files, ['review']).issues).toEqual([
      'required check review: .github/workflows/ci.yml job "review" does not start when a pull request is opened or updated',
    ]);
  });

  it('matches matrix and reusable workflow check names', () => {
    const files = jobs(
      [
        '  test:',
        '    name: Test ${{ matrix.node }}',
        '    if: ${{ !github.event.pull_request.draft }}',
        '    steps: [{ run: npm test }]',
        '  shared:',
        '    if: ${{ !github.event.pull_request.draft }}',
        '    uses: ./.github/workflows/shared.yml',
        '',
      ].join('\n'),
    );
    const { issues } = draftSkippedChecks(files, ['Test 22', 'shared / verify', 'tests']);
    expect(issues.map((issue) => issue.split(':')[0])).toEqual([
      'required check Test 22',
      'required check shared / verify',
    ]);
  });

  it('ignores workflows that never run on pull requests', () => {
    const files = jobs(
      '  deploy:\n    if: ${{ !github.event.pull_request.draft }}\n    steps: [{ run: ./deploy }]\n',
      'on: [push]',
    );
    expect(draftSkippedChecks(files, ['deploy']).issues).toEqual([]);
  });
});

describe('guidance load limits', () => {
  const limit: GuidanceLimit = {
    id: 'example',
    name: 'Example harness',
    contract_source: 'https://example.invalid/docs',
    contract_reviewed: '2026-12-25',
    file_names: ['AGENTS.override.md', 'AGENTS.md'],
    max_bytes: 100,
    limit_setting: { path: '.example/config.toml', format: 'toml', key: 'max_bytes' },
  };

  it('counts the chain from the root to a nested directory together', () => {
    const files = guidance({
      'AGENTS.md': 'a'.repeat(60),
      'packages/api/AGENTS.md': 'b'.repeat(50),
      'packages/web/AGENTS.md': 'c'.repeat(30),
    });
    expect(guidanceOverLimit([limit], files, new Map()).issues).toEqual([
      'AGENTS.md + packages/api/AGENTS.md total 110 bytes, and Example harness loads at most 100',
    ]);
  });

  it('reads only the override where a directory has both files', () => {
    const files = guidance({ 'AGENTS.md': 'a'.repeat(200), 'AGENTS.override.md': 'short' });
    expect(guidanceOverLimit([limit], files, new Map()).issues).toEqual([]);
  });

  it('reports the shortest chain once instead of every deeper one', () => {
    const files = guidance({ 'AGENTS.md': 'a'.repeat(101), 'docs/AGENTS.md': 'b' });
    expect(guidanceOverLimit([limit], files, new Map()).references).toEqual(['AGENTS.md']);
  });

  it('honours a tracked limit setting and says when it could not be read', () => {
    const files = guidance({ 'AGENTS.md': 'a'.repeat(150) });
    const raised = new Map([['.example/config.toml', 'max_bytes = 200\n']]);
    expect(guidanceOverLimit([limit], files, raised).issues).toEqual([]);
    const broken = new Map([['.example/config.toml', 'max_bytes = = 200\n']]);
    expect(guidanceOverLimit([limit], files, broken)).toMatchObject({
      issues: [expect.stringContaining('at most 100')],
      problems: [expect.stringContaining('.example/config.toml was not read')],
    });
  });
});

describe('prose-only guidance pointers', () => {
  const entry: GuidanceEntry = {
    id: 'example',
    name: 'Example harness',
    contract_source: 'https://example.invalid/docs',
    contract_reviewed: '2026-12-25',
    entry_files: ['ENTRY.md', '.example/ENTRY.md'],
    import_syntax: 'at-path',
    max_import_depth: 2,
  };
  const issues = (files: Record<string, string>) =>
    proseOnlyPointers([entry], ['AGENTS.md'], guidance({ 'AGENTS.md': '# Guide', ...files }))
      .issues;

  it.each([
    ['a direct import', { 'ENTRY.md': '@AGENTS.md\n' }],
    ['an import relative to the entry file', { '.example/ENTRY.md': 'See @../AGENTS.md.\n' }],
    [
      'an import through another file',
      { 'ENTRY.md': '@more.md, AGENTS.md', 'more.md': '@AGENTS.md' },
    ],
    ['no mention at all', { 'ENTRY.md': 'Run the checks first.' }],
    ['a mention of a different file', { 'ENTRY.md': 'Read docs/MY-AGENTS.md first.' }],
  ])('accepts %s', (_name, files) => {
    expect(issues(files as Record<string, string>)).toEqual([]);
  });

  it.each([
    ['a prose mention', { 'ENTRY.md': 'Read AGENTS.md first.' }],
    ['an import inside a code span', { 'ENTRY.md': 'Import `@AGENTS.md` yourself.' }],
    ['an import inside a fenced block', { 'ENTRY.md': '```\n@AGENTS.md\n```\n' }],
    ['a commented-out import', { 'ENTRY.md': '<!-- @AGENTS.md -->\nRead AGENTS.md.' }],
    [
      'an import deeper than the harness follows',
      { 'ENTRY.md': 'AGENTS.md via @a.md', 'a.md': '@b.md', 'b.md': '@AGENTS.md' },
    ],
  ])('reports %s', (_name, files) => {
    expect(issues(files as Record<string, string>)).toEqual([
      'ENTRY.md names AGENTS.md without importing it, so Example harness does not load it',
    ]);
  });

  it('reports a nested entry file that names guidance from a directory above', () => {
    const nested = { 'packages/api/ENTRY.md': 'Read ../../AGENTS.md first.' };
    expect(issues(nested)).toEqual([
      'packages/api/ENTRY.md names AGENTS.md without importing it, so Example harness does not load it',
    ]);
    expect(issues({ ...nested, 'ENTRY.md': '@AGENTS.md' })).toEqual([]);
  });

  it('reads a bare name as the nearest file with that name', () => {
    const files = {
      'packages/api/ENTRY.md': 'Read AGENTS.md first.',
      'packages/api/AGENTS.md': '# API guide',
    };
    expect(issues(files)).toEqual([
      'packages/api/ENTRY.md names packages/api/AGENTS.md without importing it, so Example harness does not load it',
    ]);
  });

  it('reads escaped spaces and ignores absolute and home paths and e-mail addresses', () => {
    expect(
      importTargets('@docs/My\\ Guide.md, @/etc/hosts @~/private.md owner@example.invalid'),
    ).toEqual(['docs/My Guide.md']);
  });
});

describe('tool-server definitions', () => {
  const launchers: PackageLauncher[] = [
    {
      executable: 'npx',
      subcommands: [],
      package_options: ['-p', '--package'],
      extra_package_options: [],
      options_with_values: ['--registry'],
      ecosystem: 'npm',
    },
    {
      executable: 'uv',
      subcommands: ['tool', 'run'],
      package_options: ['--from'],
      extra_package_options: ['--with'],
      options_with_values: ['--python'],
      ecosystem: 'python',
    },
    {
      executable: 'docker',
      subcommands: ['run'],
      package_options: [],
      extra_package_options: [],
      options_with_values: ['-e', '--name'],
      ecosystem: 'container',
    },
  ];
  const definition: ToolServerFile = {
    pattern: '.mcp.json',
    format: 'json',
    servers_key: 'mcpServers',
  };
  const inspectServers = (servers: unknown) =>
    inspectToolServers(
      [{ path: '.mcp.json', text: JSON.stringify({ mcpServers: servers }), definition }],
      launchers,
    );
  const inspectServer = (server: Record<string, unknown>) => inspectServers({ tracker: server });
  const inspect = (server: Record<string, unknown>) =>
    inspectServer(server).issues.map((issue) => issue.replace('.mcp.json server "tracker" ', ''));
  const digest = `sha256:${'a'.repeat(64)}`;

  it.each([
    ['npm without a version', 'npx', ['-y', '@example/server']],
    ['npm with a range', 'npx', ['@example/server@^1.2.0']],
    ['npm with a tag', 'npx', ['--registry', 'https://example.invalid', 'server@latest']],
    ['npm through an option', 'npx', ['-y', '--package=server', 'start-server']],
    ['npm through a shell', 'sh', ['-c', 'exec npx -y server']],
    ['npm through cmd', 'cmd', ['/c', 'npx.cmd', 'server']],
    ['npm through env options', 'env', ['-u', 'DEBUG', 'CI=1', 'npx', 'server@latest']],
    ['npm through other wrappers', 'nice', ['-n', '5', 'timeout', '1h', 'npx', 'server']],
    ['npm later in a shell command', 'bash', ['-lc', 'cd tools && npx server']],
    ['python without a version', 'uv', ['tool', 'run', '--python', '3.12', 'server']],
    ['python with a range', 'uv', ['tool', 'run', '--from', 'server>=1.0', 'start']],
    ['a plugin beside the server', 'uv', ['tool', 'run', '--with', 'plugin', 'server==1.4.0']],
    ['one of several plugins', 'uv', ['tool', 'run', '--with=a==1.0,b', 'server==1.4.0']],
    ['a server beside a plugin', 'uv', ['tool', 'run', '--with', 'plugin==2.0', 'server']],
    ['a container without a tag', 'docker', ['run', '-i', '-e', 'MODE', 'example/server']],
    ['a container with a moving tag', '/usr/bin/docker', ['run', 'example/server:1']],
    ['a branch of a repository', 'npx', ['github:example/server#main']],
  ])('reports %s', (_name, command, args) => {
    expect(inspect({ command, args })).toEqual([
      expect.stringMatching(/^runs an unpinned package/),
    ]);
  });

  it.each([
    ['an exact npm version', 'npx', ['-y', '@example/server@1.2.3']],
    ['an exact version in an option', 'npx', ['-p', 'server@1.2.3', 'start-server']],
    ['an exact python version', 'uv', ['tool', 'run', '--from', 'server==1.4.0', 'start']],
    [
      'an exact plugin version',
      'uv',
      ['tool', 'run', '--with', 'plugin==2.0', '--from', 'server==1.4.0', 'start'],
    ],
    ['a container digest', 'docker', ['run', '--name', 'server', `example/server@${digest}`]],
    ['a full container version', 'docker', ['run', 'example/server:1.2.3']],
    ['a commit', 'npx', [`github:example/server#${'b'.repeat(40)}`]],
    ['a local path', 'npx', ['./tools/server']],
    ['a program that is no launcher', 'node', ['server.js']],
    ['another subcommand of a launcher', 'docker', ['compose', 'up']],
  ])('accepts %s', (_name, command, args) => {
    expect(inspect({ command, args })).toEqual([]);
  });

  it.each([
    ['an environment value', { env: { API_TOKEN: 'abcdefgh1234' } }, 'env.API_TOKEN'],
    ['a header', { headers: { Authorization: 'Bearer abcdefgh1234' } }, 'headers.Authorization'],
    [
      'a nested address',
      { env: { DATABASE: 'postgres://app:abcdefgh1234@db.example.invalid/app' } },
      'env.DATABASE',
    ],
    ['an option', { command: 'server', args: ['--api-key', 'abcdefgh1234'] }, '--api-key'],
    ['an inline option', { command: 'server', args: ['--token=abcdefgh1234'] }, '--token'],
    [
      'a shell command',
      { command: 'sh', args: ['-c', 'exec server --token abcdefgh1234'] },
      '--token',
    ],
    [
      'a shell assignment',
      { command: 'env', args: ['bash', '-lc', 'API_TOKEN=abcdefgh1234 server'] },
      'API_TOKEN',
    ],
    [
      'a value that starts like a hint',
      { env: { API_TOKEN: 'myStrongPassword123' } },
      'env.API_TOKEN',
    ],
    ['an assignment', { command: 'env', args: ['DB_PASSWORD=abcdefgh1234', 'x'] }, 'DB_PASSWORD'],
    ['a URL parameter', { url: 'https://example.invalid/mcp?api_key=abcdefgh1234' }, 'url'],
    ['a URL password', { url: 'https://user:abcdefgh1234@example.invalid/mcp' }, 'url'],
  ])('reports an inline secret in %s without its value', (_name, server, key) => {
    const found = inspect(server);
    expect(found).toEqual([`carries an inline secret in ${key}`]);
    expect(found.join()).not.toMatch(/abcdefgh1234|myStrongPassword123/);
  });

  it.each([
    ['a variable reference', { env: { API_TOKEN: '${API_TOKEN}' } }],
    ['a reference with a default', { headers: { Authorization: 'Bearer ${API_TOKEN:-none}' } }],
    ['an input prompt', { env: { API_TOKEN: '${input:api-token}' } }],
    ['a template value', { env: { API_TOKEN: '<your-token>' } }],
    ['a hint with dashes', { env: { API_TOKEN: 'your-github-token' } }],
    ['a hint in one word', { env: { API_TOKEN: 'changeme' } }],
    ['a hint in camel case', { env: { API_TOKEN: 'yourApiKeyHere' } }],
    ['a variable name', { bearer_token_env_var: 'EXAMPLE_API_TOKEN' }],
    [
      'a setting that is no secret',
      { env: { TOKEN_FILE: '/run/secrets/token', MAX_TOKENS: '40960000' } },
    ],
  ])('accepts %s', (_name, server) => {
    expect(inspect(server)).toEqual([]);
  });

  it.each([
    ['an unknown option of a wrapper', 'env', ['--frob', 'npx', 'server']],
    ['a command line in one option', 'env', ['-S', 'npx server']],
    ['a shell command it cannot read', 'sh', ['-c', 'npx "server']],
  ])('says that it cannot follow %s', (_name, command, args) => {
    expect(inspectServer({ command, args })).toMatchObject({
      issues: [],
      problems: ['.mcp.json server "tracker" hides the command it runs'],
    });
  });

  it.each([
    ['one text for all arguments', { command: 'npx', args: 'server@latest' }],
    ['a number among the arguments', { command: 'npx', args: ['-y', 7] }],
    ['a command that is no text', { command: { run: 'npx server' } }],
    ['no table at all', 'npx server@latest'],
  ])('says that it cannot read a server with %s', (_name, server) => {
    expect(inspectServers({ tracker: server })).toMatchObject({
      servers: 1,
      problems: ['.mcp.json server "tracker" is defined in a form this check does not read'],
    });
  });

  it('says that it cannot read servers that are no table', () => {
    expect(inspectServers([{ command: 'npx', args: ['server@latest'] }])).toEqual({
      servers: 0,
      issues: [],
      problems: ['.mcp.json lists its servers in a form this check does not read'],
    });
  });

  it('reports a file it cannot read instead of calling it clear', () => {
    const report = inspectToolServers(
      [{ path: '.mcp.json', text: '{ "mcpServers": ', definition }],
      launchers,
    );
    expect(report).toEqual({
      servers: 0,
      issues: [],
      problems: ['.mcp.json is not valid JSON'],
    });
  });
});

describe('finding results', () => {
  const rule = (overrides: Partial<FindingRule>): FindingRule => ({
    id: 'example-finding',
    type: 'draft_skipped_check',
    title: 'Example',
    risk: 'Example risk.',
    remediation: 'Example remediation.',
    canonical_guidance: [],
    declarations: ['.agentic/merge-rules.yaml'],
    ci_files: ['.github/workflows/*.yml'],
    guidance_limits: [],
    guidance_entries: [],
    tool_server_files: [],
    package_launchers: [],
    ...overrides,
  });
  const reader = (files: Record<string, string>): FileReader => {
    const read = (paths: string[]) =>
      Promise.resolve({
        unread: [],
        files: Object.entries(files)
          .filter(([path]) =>
            paths.some(
              (pattern) => pattern === path || (pattern.includes('*.yml') && path.endsWith('.yml')),
            ),
          )
          .map(([path, text]) => ({ path, text })),
      });
    return { matching: read, exactly: read };
  };
  const skipping =
    'on: [pull_request]\njobs:\n  lint:\n    if: ${{ !github.event.pull_request.draft }}\n    steps: [{ run: npm run lint }]\n';

  it('says that it cannot tell when no required check is known', async () => {
    const [finding] = await evaluateFindings(
      [rule({})],
      reader({ '.github/workflows/ci.yml': skipping }),
      [],
    );
    expect(finding).toMatchObject({
      status: 'unknown',
      details: [expect.stringContaining('No required checks are declared or recorded')],
    });
  });

  it('is not clear while a contract that may name another check cannot be parsed', async () => {
    const declarations = ['.agentic/merge-rules.yaml', '.agentic/release-rules.yaml'];
    const [finding] = await evaluateFindings(
      [rule({ declarations })],
      reader({
        '.agentic/merge-rules.yaml':
          'branch: main\nrequired_checks: [verify]\nrequired_approvals: 1\n',
        '.agentic/release-rules.yaml': 'branch: release\nrequired_checks: lint\n',
        '.github/workflows/ci.yml': skipping,
      }),
      [],
    );
    expect(finding).toMatchObject({
      status: 'unknown',
      details: [expect.stringContaining('.agentic/release-rules.yaml lists no required checks')],
    });
  });

  it('uses required checks from an active platform record', async () => {
    const [finding] = await evaluateFindings(
      [rule({})],
      reader({ '.github/workflows/ci.yml': skipping }),
      [{ branch: 'main', required_checks: ['lint'], required_approvals: 1 }],
    );
    expect(finding).toMatchObject({
      status: 'present',
      references: ['.github/workflows/ci.yml'],
    });
  });

  it('counts oversized guidance by its size and never calls an unread file clear', async () => {
    const unread = (path: string): FileReader => {
      const read = (patterns: string[]) =>
        Promise.resolve({
          files: [],
          unread: patterns.some((pattern) => pattern.endsWith(path.split('/').at(-1) ?? ''))
            ? [{ path, bytes: 600_000 }]
            : [],
        });
      return { matching: read, exactly: read };
    };
    const guidanceRule = rule({
      type: 'guidance_load_limit',
      guidance_limits: [
        {
          id: 'example',
          name: 'Example harness',
          contract_source: 'https://example.invalid/docs',
          contract_reviewed: '2026-12-25',
          file_names: ['AGENTS.md'],
          max_bytes: 32_768,
        },
      ],
    });
    const [oversized] = await evaluateFindings([guidanceRule], unread('AGENTS.md'), []);
    expect(oversized).toMatchObject({ status: 'present', references: ['AGENTS.md'] });
    const declarations = ['.agentic/merge-rules.yaml'];
    const [undecided] = await evaluateFindings(
      [rule({ declarations })],
      unread('.agentic/merge-rules.yaml'),
      [],
    );
    expect(undecided).toMatchObject({
      status: 'unknown',
      details: [expect.stringContaining('past the scanner')],
    });
  });

  it('is not clear while a tracked file fails to read', async () => {
    const root = resolve('tests/fixtures/mature-v0.5');
    const context = {
      metadata: { root },
      includedPaths: null,
      excludedPaths: new Set<string>(),
    } as unknown as Parameters<typeof repositoryFileReader>[0];
    const definition = { pattern: 'AGENTS.md', format: 'json', servers_key: 'mcpServers' } as const;
    const servers = rule({ type: 'tool_server_definitions', tool_server_files: [definition] });
    const observed = async (code: string) => {
      unreadable.set(resolve(root, 'AGENTS.md'), code);
      const [finding] = await evaluateFindings([servers], repositoryFileReader({ ...context }), []);
      unreadable.clear();
      return finding;
    };
    expect(await observed('EACCES')).toMatchObject({
      status: 'unknown',
      details: ['AGENTS.md could not be read, so it was not checked'],
    });
    // A file that is gone by the time it is read is not there to check.
    expect(await observed('ENOENT')).toMatchObject({ status: 'absent' });
  });

  it('is absent when nothing was found and everything was read', async () => {
    const [finding] = await evaluateFindings([rule({})], reader({}), []);
    expect(finding).toMatchObject({ status: 'absent', details: [], references: [] });
  });
});

describe('TOML settings', () => {
  it('reads tables, dotted and quoted keys, arrays and strings', () => {
    const text = [
      '# settings',
      'mode = "workspace-write" # comment',
      "path = 'C:\\tools'",
      'limits.bytes = 65_536',
      '[servers."docs server"]',
      'args = ["-y", "server@1.2.3", ] # trailing comma',
      'env = { TOKEN = "a\\u0062c", ON = true }',
      '[[hooks]]',
      'name = """',
      'first \\',
      '  line"""',
      '[[hooks]]',
      'since = 2026-12-25',
    ].join('\n');
    expect(JSON.parse(JSON.stringify(parseToml(text)))).toEqual({
      mode: 'workspace-write',
      path: 'C:\\tools',
      limits: { bytes: 65536 },
      servers: {
        'docs server': { args: ['-y', 'server@1.2.3'], env: { TOKEN: 'abc', ON: true } },
      },
      hooks: [{ name: 'first line' }, { since: '2026-12-25' }],
    });
  });

  it.each([
    'key = "open',
    'key = 1 2',
    'key = "a"\nkey = "b"',
    'key = 1\n[key.child]\nx = 1',
    '[servers.docs]\nurl = "a"\n[servers.docs]\ntoken = "b"',
    'servers.docs.url = "a"\n[servers.docs]\ntoken = "b"',
    'servers = { docs = 1 }\n[servers.other]\nx = 1',
    '[[hooks]]\nname = "a"\n[hooks]\nname = "b"',
    'key = nope',
    'key = 1__2',
    'key = 65__536',
    'key = _1',
    'key = 1_',
    'key = 012',
    'key = 1.',
    'key = 0xZZ',
    'key = 123garbage',
    'key = 2026-13-01',
    'key = 2026-12-25T25:00:00Z',
    'key = 12:61',
    '= 1',
    'key = [1',
    'key = "\\q"',
    `key = ${'['.repeat(40)}`,
  ])('refuses %j instead of guessing', (text) => {
    expect(() => parseToml(text)).toThrow();
  });

  it('reads every number and date form', () => {
    const numbers = '[0, -17, +1_000, 0xDEAD_beef, 0o17, 0b10, 1.5, -2e3, 6.02_2e-1]';
    const dates = '[2026-12-25, 07:32:00, 2026-12-25T07:32:00.5Z, 2026-12-25 07:32:00+01:00]';
    expect(parseToml(`numbers = ${numbers}\ndates = ${dates}`)).toMatchObject({
      numbers: [0, -17, 1000, 0xdeadbeef, 15, 2, 1.5, -2000, 0.6022],
      dates: ['2026-12-25', '07:32:00', '2026-12-25T07:32:00.5Z', '2026-12-25 07:32:00+01:00'],
    });
  });

  it('lets a header define a table that another header only passed through', () => {
    const text = '[servers.docs]\nurl = "a"\n[servers]\nmode = "strict"\n[servers.api]\nurl = "b"';
    expect(JSON.parse(JSON.stringify(parseToml(text)))).toEqual({
      servers: { docs: { url: 'a' }, mode: 'strict', api: { url: 'b' } },
    });
  });

  it('keeps a prototype key as plain data', () => {
    const settings = parseToml('[__proto__]\npolluted = true');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(settings)).toEqual(['__proto__']);
  });
});

describe('shell scripts', () => {
  it('reads a very long script in one pass', () => {
    const lines = Array.from({ length: 60_000 }, (_, index) => `echo "line ${index}"`);
    const commands = parseShell(lines.join('\n'))?.commands ?? [];
    expect(commands).toHaveLength(lines.length);
    expect(commands.at(-1)?.line).toBe(lines.length - 1);
  });

  it.each([
    ['groups', '{ ', 'exit 2', '; }'],
    ['subshells', '( ', 'exit 2', ' )'],
    ['substitutions', '$(', 'echo', ')'],
  ])('gives up on %s nested thousands deep', (_name, open, body, close) => {
    expect(parseShell(open.repeat(20_000) + body + close.repeat(20_000))).toBeNull();
  });
});
