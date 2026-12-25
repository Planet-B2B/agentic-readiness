import { posix } from 'node:path';

import { parseSettings } from './containment.js';
import type { GuidanceEntry, GuidanceLimit } from './schema.js';

/** Report-only checks of how much tracked guidance a harness really loads. */

export interface GuidanceFile {
  path: string;
  text: string;
  bytes: number;
}

export interface GuidanceObservation {
  issues: string[];
  references: string[];
  problems: string[];
}

/**
 * A harness that joins guidance from the repository root down to the working directory applies its
 * limit to that whole chain, so nested files count together with the ones above them.
 */
export function guidanceOverLimit(
  limits: GuidanceLimit[],
  files: GuidanceFile[],
  settings: Map<string, string>,
): GuidanceObservation {
  const observation: GuidanceObservation = { issues: [], references: [], problems: [] };
  for (const limit of limits) {
    const { maximum, problem } = effectiveLimit(limit, settings);
    if (problem) observation.problems.push(problem);
    const byDirectory = new Map<string, GuidanceFile>();
    for (const name of [...limit.file_names].reverse()) {
      for (const file of files.filter(({ path }) => posix.basename(path) === name)) {
        byDirectory.set(posix.dirname(file.path), file);
      }
    }
    const chains = [...byDirectory.keys()]
      .map((directory) =>
        ancestorDirectories(directory).flatMap((ancestor) => byDirectory.get(ancestor) ?? []),
      )
      .map((chain) => ({ chain, bytes: chain.reduce((total, { bytes }) => total + bytes, 0) }))
      .filter(({ bytes }) => bytes > maximum);
    // A shorter chain that is already over the limit explains every deeper one.
    const shortest = chains.filter(
      ({ chain }) =>
        !chains.some(
          (other) =>
            other.chain.length < chain.length && other.chain.every((file) => chain.includes(file)),
        ),
    );
    for (const { chain, bytes } of shortest) {
      const paths = chain.map(({ path }) => path);
      observation.issues.push(
        `${paths.join(' + ')} total ${bytes} bytes, and ${limit.name} loads at most ${maximum}`,
      );
      observation.references.push(...paths);
    }
  }
  return observation;
}

function effectiveLimit(
  limit: GuidanceLimit,
  settings: Map<string, string>,
): { maximum: number; problem: string | null } {
  const setting = limit.limit_setting;
  const text = setting ? settings.get(setting.path) : undefined;
  if (!setting || text === undefined) return { maximum: limit.max_bytes, problem: null };
  const parsed = parseSettings(text, setting.format);
  if (!parsed) {
    return {
      maximum: limit.max_bytes,
      problem: `${setting.path} was not read, so the ${limit.name} default limit was used`,
    };
  }
  const configured = parsed[setting.key];
  const valid = typeof configured === 'number' && Number.isInteger(configured) && configured >= 0;
  return { maximum: valid ? configured : limit.max_bytes, problem: null };
}

function ancestorDirectories(directory: string): string[] {
  if (directory === '.') return ['.'];
  const parts = directory.split('/');
  return ['.', ...parts.map((_, index) => parts.slice(0, index + 1).join('/'))];
}

/**
 * A harness entry file that names canonical guidance without importing it leaves that guidance
 * unloaded until the agent decides to open it.
 */
export function proseOnlyPointers(
  entries: GuidanceEntry[],
  canonicalGuidance: string[],
  files: GuidanceFile[],
): GuidanceObservation {
  const observation: GuidanceObservation = { issues: [], references: [], problems: [] };
  const byPath = new Map(files.map((file) => [file.path, file]));
  const directories = [...new Set(files.map(({ path }) => posix.dirname(path)))].sort(
    (left, right) => left.localeCompare(right),
  );
  for (const entry of entries) {
    for (const directory of directories) {
      const canonical = canonicalGuidance
        .map((path) => posix.join(directory, path))
        .filter((path) => byPath.has(path));
      const present = entry.entry_files.flatMap(
        (path) => byPath.get(posix.join(directory, path)) ?? [],
      );
      const loaded = new Set(
        present.flatMap((file) => [...importedPaths(file, byPath, entry.max_import_depth)]),
      );
      for (const file of present) {
        const unloaded = canonical.filter(
          (path) => path !== file.path && !loaded.has(path) && namesPath(file, path),
        );
        for (const path of unloaded) {
          observation.issues.push(
            `${file.path} names ${path} without importing it, so ${entry.name} does not load it`,
          );
          observation.references.push(file.path);
        }
      }
    }
  }
  return observation;
}

/** Looks for the path as written from the entry file or from the repository root. */
function namesPath(file: GuidanceFile, target: string): boolean {
  const relative = posix.relative(posix.dirname(file.path), target);
  return [relative, target].some((name) => {
    let index = file.text.indexOf(name);
    while (index >= 0) {
      const before = file.text.slice(0, index).replace(/\.\/$/, '');
      if (!/[\w./-]$/.test(before)) return true;
      index = file.text.indexOf(name, index + 1);
    }
    return false;
  });
}

/** The repository paths a file imports directly, whether or not they exist. */
export function importedFilePaths(file: Pick<GuidanceFile, 'path' | 'text'>): string[] {
  return importTargets(file.text)
    .map((target) => posix.normalize(posix.join(posix.dirname(file.path), target)))
    .filter((path) => !path.startsWith('../'));
}

/** Follows `@path` imports the way the harness does, up to its documented depth. */
function importedPaths(
  start: GuidanceFile,
  files: Map<string, GuidanceFile>,
  maxDepth: number,
): Set<string> {
  const seen = new Set<string>();
  let current = [start];
  for (let depth = 0; depth < maxDepth && current.length > 0; depth += 1) {
    const next: GuidanceFile[] = [];
    for (const file of current) {
      for (const path of importedFilePaths(file)) {
        if (seen.has(path)) continue;
        seen.add(path);
        const imported = files.get(path);
        if (imported) next.push(imported);
      }
    }
    current = next;
  }
  return seen;
}

/** `@path` references outside code spans, fenced blocks and comments. */
export function importTargets(text: string): string[] {
  const visible = withoutComments(withoutFences(text)).replace(/(`+)[^`]+\1/g, ' ');
  return [...visible.matchAll(/(?:^|\s)@((?:\\ |[^\s\\])+)/g)]
    .map((match) => withoutTrailingPunctuation((match[1] ?? '').replaceAll(String.raw`\ `, ' ')))
    .filter((target) => target !== '' && !target.startsWith('/') && !target.startsWith('~'));
}

function withoutComments(text: string): string {
  const kept: string[] = [];
  let position = 0;
  while (position < text.length) {
    const start = text.indexOf('<!--', position);
    const end = start < 0 ? -1 : text.indexOf('-->', start + 4);
    if (end < 0) break;
    kept.push(text.slice(position, start));
    position = end + 3;
  }
  return [...kept, text.slice(position)].join(' ');
}

function withoutTrailingPunctuation(target: string): string {
  let end = target.length;
  while (end > 0 && '),.:;'.includes(target.charAt(end - 1))) end -= 1;
  return target.slice(0, end);
}

function withoutFences(text: string): string {
  let fence: string | null = null;
  const kept: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (marker?.startsWith(fence)) fence = null;
    } else if (marker) {
      fence = marker;
    } else {
      kept.push(line);
    }
  }
  return kept.join('\n');
}
