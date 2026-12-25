import type { HarnessFile } from './harness.js';
import { asRecord, withNotes } from './records.js';
import { parseToml } from './toml.js';
import {
  containmentComponents,
  type CheckStatus,
  type ContainmentComponent,
  type ContainmentHarness,
  type ContainmentRecord,
} from './schema.js';

/**
 * Judges the three containment components separately. Only managed configuration or the hosted
 * environment enforces a component; settings committed to the repository are defaults that take
 * effect after a local trust step and can be overridden on the machine.
 */
export interface ContainmentInput {
  records: ContainmentRecord[];
  harnesses: ContainmentHarness[];
  settingsFiles: HarnessFile[];
  /** What the records leave open about the environments that the guidance declares. */
  gaps: string[];
}

export interface ContainmentOutcome {
  status: CheckStatus;
  summary: string;
  references: string[];
}

const componentTitles: Record<ContainmentComponent, string> = {
  filesystem_scope: 'filesystem scope',
  network_egress: 'network egress',
  credential_placement: 'credential placement',
};

export function evaluateContainment(input: ContainmentInput): ContainmentOutcome {
  const defaults = declaredDefaults(input);
  const judged = containmentComponents.map((component) =>
    judgeComponent(component, input.records, defaults.get(component) ?? []),
  );
  // Without any record every component already says so.
  const gaps = input.records.length > 0 ? input.gaps : [];
  const statuses = judged.map(({ status }) => status);
  return {
    status: combinedStatus(gaps.length > 0 ? [...statuses, 'unknown'] : statuses),
    summary: [...judged.map(({ summary }) => summary), ...gaps].join('; '),
    references: [...new Set([...defaults.values()].flat().map(({ path }) => path))],
  };
}

function combinedStatus(statuses: CheckStatus[]): CheckStatus {
  if (statuses.includes('not_met')) return 'not_met';
  return statuses.includes('unknown') ? 'unknown' : 'met';
}

/** A component counts only when it is contained in every recorded agent environment. */
function judgeComponent(
  component: ContainmentComponent,
  records: ContainmentRecord[],
  defaults: DeclaredDefault[],
): { status: CheckStatus; summary: string } {
  const title = componentTitles[component];
  const entries = records.map((record) => ({
    environment: record.environment,
    ...record.components[component],
  }));
  const open = entries.filter(({ state }) => state === 'open');
  if (open.length > 0) {
    return { status: 'not_met', summary: `${title}: open in ${environments(open)}` };
  }
  const unresolved = entries.filter(
    ({ state, enforcement }) => state === 'unknown' || enforcement === 'committed-settings',
  );
  if (entries.length === 0 || unresolved.length > 0) {
    const reason =
      entries.length === 0
        ? 'no active record'
        : `not shown to be enforced in ${environments(unresolved)}`;
    const declared = defaults.map(({ path, key }) => `${key} in ${path}`);
    const note =
      declared.length > 0 ? withNotes(', and committed settings are defaults only', declared) : '';
    return { status: 'unknown', summary: `${title}: ${reason}${note}` };
  }
  const enforcedBy = [...new Set(entries.map(({ enforced_by: name }) => name))].join(', ');
  return { status: 'met', summary: `${title}: contained by ${enforcedBy}` };
}

function environments(entries: Array<{ environment: string }>): string {
  return entries.map(({ environment }) => environment).join(', ');
}

interface DeclaredDefault {
  path: string;
  key: string;
}

/** Names the committed settings that describe a component, never their values. */
function declaredDefaults(input: ContainmentInput): Map<ContainmentComponent, DeclaredDefault[]> {
  const defaults = new Map<ContainmentComponent, DeclaredDefault[]>();
  for (const { settings_files: settingsFiles } of input.harnesses) {
    for (const { path, format, keys } of settingsFiles) {
      const file = input.settingsFiles.find((candidate) => candidate.path === path);
      const settings = file ? parseSettings(file.text, format) : null;
      if (!settings) continue;
      for (const component of containmentComponents) {
        const declared = (keys[component] ?? []).filter((key) => hasKey(settings, key));
        const entries = declared.map((key) => ({ path, key }));
        defaults.set(component, [...(defaults.get(component) ?? []), ...entries]);
      }
    }
  }
  return defaults;
}

export function parseSettings(
  text: string,
  format: 'json' | 'toml',
): Record<string, unknown> | null {
  try {
    return format === 'toml' ? parseToml(text) : asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function hasKey(settings: Record<string, unknown>, key: string): boolean {
  let current: unknown = settings;
  for (const part of key.split('.')) {
    current = asRecord(current)?.[part];
    if (current === undefined) return false;
  }
  return true;
}
