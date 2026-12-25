import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { loadBenchmark } from '../src/load.js';
import { attestationNotes, evidenceRequest, recordKinds } from '../src/request.js';
import {
  AgentEvidenceFileV05Schema,
  AttestationFileV05Schema,
  type AssessmentReport,
  type Control,
} from '../src/schema.js';

const benchmarkRoot = (version: string) => resolve(import.meta.dirname, '..', 'benchmark', version);
const dates = {
  collectedAt: new Date('2026-12-25T12:00:00Z'),
  expiresAt: new Date('2027-01-24T12:00:00Z'),
};
const target = {
  repository: 'https://example.invalid/acme/repository.git',
  git_head: 'a'.repeat(40),
};

/** Only the fields the request reads. */
function baseline(controls: Control[], statuses: Record<string, string> = {}) {
  return {
    controls: controls.map(({ id }) => ({ id, status: statuses[id] ?? 'unknown' })),
  } as unknown as Pick<AssessmentReport, 'controls'>;
}

const section = (request: string, id: string) =>
  request.split('\n## ').find((part) => part.startsWith(id)) ?? '';

describe('evidence request', () => {
  it('asks for the record behind every control a status claim cannot decide', async () => {
    const { benchmark, controls } = await loadBenchmark(benchmarkRoot('v0.5'));
    const request = evidenceRequest(benchmark, controls, baseline(controls), target, dates);
    expect(section(request, 'ADRB-SEC-007')).toContain('one `containment` record');
    expect(section(request, 'ADRB-SEC-008')).toContain('Add the `authority` record');
    expect(section(request, 'ADRB-GOV-003')).toContain('`merge_rules` record');
    expect(section(request, 'ADRB-ENV-006')).toContain('`sessions` record');
    expect(section(request, 'ADRB-TST-004')).toContain('A `met` claim needs a `method`');
    expect(section(request, 'ADRB-GOV-006')).not.toContain('- Record:');
  });

  it('gives record examples the bundle accepts once the placeholders are replaced', async () => {
    const { benchmark, controls } = await loadBenchmark(benchmarkRoot('v0.5'));
    const request = evidenceRequest(benchmark, controls, baseline(controls), target, dates);
    const example = /```yaml\n([\s\S]*?)```/.exec(request)?.[1] ?? '';
    const bundle = AgentEvidenceFileV05Schema.parse({
      schema_version: '0.5.0',
      benchmark_version: '0.5.0',
      target,
      collector: { name: 'example', version: '1.0.0' },
      claims: {},
      ...(parse(example) as Record<string, unknown>),
    });
    expect(Object.keys(bundle.authority?.actions ?? {})).toEqual(
      benchmark.authority_actions?.map(({ id }) => id),
    );
    expect(bundle.containment).toHaveLength(1);
    expect(bundle.merge_rules).toHaveLength(1);
    expect(bundle.sessions).toHaveLength(1);
  });

  it('leaves out settled controls and records that could not change a failed result', async () => {
    const { benchmark, controls } = await loadBenchmark(benchmarkRoot('v0.5'));
    const settled = Object.fromEntries(controls.map(({ id }) => [id, 'met']));
    const request = evidenceRequest(
      benchmark,
      controls,
      baseline(controls, { ...settled, 'ADRB-SEC-007': 'not_met', 'ADRB-GOV-006': 'not_met' }),
      target,
      dates,
    );
    expect(request.match(/^## .*/gm)).toEqual([expect.stringMatching(/^## ADRB-GOV-006/)]);
  });

  it('keeps the v0.4 request free of v0.5 records', async () => {
    const { benchmark, controls } = await loadBenchmark(benchmarkRoot('v0.4'));
    const request = evidenceRequest(benchmark, controls, baseline(controls), target, dates);
    expect(controls.flatMap(recordKinds)).toEqual([]);
    expect(request).not.toMatch(/^- (?:Record|Method):|Record formats/m);
    expect(attestationNotes(benchmark, controls, dates)).toBe('');
  });

  it('adds commented record examples an accountable owner can complete', async () => {
    const { benchmark, controls } = await loadBenchmark(benchmarkRoot('v0.5'));
    const notes = attestationNotes(benchmark, controls, dates);
    const lines = notes.trimEnd().split('\n');
    expect(lines.every((line) => line.startsWith('# '))).toBe(true);
    const yaml = lines
      .map((line) => line.slice(2))
      .slice(1 + lines.findIndex((line) => line.startsWith('# Some controls')))
      .join('\n');
    const records = parse(yaml) as Record<string, unknown>;
    expect(Object.keys(records).sort()).toEqual(['authority', 'containment', 'merge_rules']);
    expect(() =>
      AttestationFileV05Schema.parse({
        benchmark_version: '0.5.0',
        target: { repository: target.repository },
        attestations: {},
        ...records,
      }),
    ).not.toThrow();
  });
});
