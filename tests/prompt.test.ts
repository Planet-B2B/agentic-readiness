import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('recommended assessment prompt', () => {
  it('preserves the selected commit and persists artifacts outside temporary worktrees', async () => {
    const prompt = await readFile(resolve(import.meta.dirname, '..', 'AGENT_PROMPT.md'), 'utf8');
    const normalizedPrompt = prompt.replace(/\s+/g, ' ');

    expect(normalizedPrompt).toContain('a dirty checkout does not change that selection');
    expect(normalizedPrompt).toContain('preserve HEAD by default');
    expect(normalizedPrompt).toContain('Use the fetched upstream commit only when I asked');
    expect(normalizedPrompt).toContain('durable artifact directory outside any temporary worktree');
    expect(prompt).toContain('--output <artifact-dir>/agent-evidence.yaml');
    expect(prompt).toContain('--request-output <artifact-dir>/evidence-request.md');
    expect(prompt).toContain('--agent-evidence <artifact-dir>/agent-evidence.yaml');
    expect(normalizedPrompt).toContain('npm package version is 0.5.0');
    expect(normalizedPrompt).toContain('ADRB benchmark version 0.5.0');
  });

  it('pins one published version everywhere and asks for records and trend methods', async () => {
    const root = resolve(import.meta.dirname, '..');
    const prompt = await readFile(resolve(root, 'AGENT_PROMPT.md'), 'utf8');
    const readme = await readFile(resolve(root, 'README.md'), 'utf8');
    const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as {
      version: string;
    };
    const pins = [...`${prompt}${readme}`.matchAll(/agentic-scorecard@([\d.]*\d)/g)];

    expect(new Set(pins.map((match) => match[1]))).toEqual(new Set([version]));
    for (const record of ['sessions', 'authority', 'merge_rules', 'containment', 'method']) {
      expect(prompt).toContain(`\`${record}\``);
    }
  });
});
