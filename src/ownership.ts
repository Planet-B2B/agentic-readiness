import { basename } from 'node:path';

import { wildcardMatch } from './authority.js';

/** A tracked ownership file with its original letter case. */
export interface OwnershipFile {
  path: string;
  text: string;
}

/** Which of the covered paths the ownership map assigns to an accountable owner. */
export interface OwnershipCoverage {
  /** The files whose rules decided the result. */
  sources: string[];
  unowned: string[];
  /** Maps too large to read that could change the answer. */
  undecided: string[];
}

const namedOwnerRolePattern = /^(.{2,80})\s+(?:team|owners?|reviewers?|maintainers?)$/i;
const ownerRoleAssignmentPattern = /^(?:owner|reviewer|maintainer|team)\s*[:=-]\s*(.{2,80})$/i;
const repositoryWideOwnershipTargets = new Set([
  'all files',
  'default',
  'entire repository',
  'global',
  'repo',
  'repository',
  'root',
]);
const namedOwnershipTargetPrefixes = new Set(['area', 'component', 'module', 'path', 'scope']);
const placeholderOwnerValues = new Set([
  'tbd',
  'to be assigned',
  'to be determined',
  'not assigned',
  'unassigned',
  'n/a',
  'na',
  'not applicable',
  'none',
  'no owner',
  'no owners',
  'no designated owner',
  'no designated owners',
  'without owner',
  'without owners',
  'without a owner',
  'without an owner',
  'without a owners',
  'without an owners',
  'nobody',
  'unknown',
  'pending',
  'vacant',
]);
const maintainerListNames = new Set(['owners', 'owners.md', 'maintainers', 'maintainers.md']);
/** Names that identify nobody when they are the whole handle or the organisation part of one. */
const genericOwnerNames = new Set([
  'handle',
  'org',
  'org-name',
  'organisation',
  'organization',
  'orgname',
  'owner',
  'team',
  'team-name',
  'user',
  'user-name',
  'username',
]);
const placeholderHandleNames = new Set([
  'change-me',
  'changeme',
  'fixme',
  'nobody',
  'none',
  'placeholder',
  'replace-me',
  'tba',
  'tbd',
  'todo',
  'unassigned',
]);
/** Domains reserved for documentation, so nobody receives mail there. */
const reservedEmailDomains = new Set(['example.com', 'example.net', 'example.org']);

/** Counts structurally identifiable owner assignments, whatever paths they cover. */
export function ownershipEntries(path: string, text: string): number {
  const name = basename(path).toLowerCase();
  const lines = text.split(/\r?\n/).map((line) => line.trim());

  if (name === 'codeowners') {
    return lines
      .filter((line) => !line.startsWith('#'))
      .filter((line) => {
        const fields = line.split(/\s+/);
        const inlineComment = fields.findIndex(
          (field, index) => index > 0 && field.startsWith('#'),
        );
        const ownerFields = fields.slice(1, inlineComment < 0 ? undefined : inlineComment);
        return (
          ownerFields.length > 0 &&
          isCodeownersTarget(fields[0] ?? '') &&
          ownerFields.every((field) => isOwnerHandle(field) || isExactEmailContact(field))
        );
      }).length;
  }

  if (maintainerListNames.has(name)) {
    return conventionalOwnershipEntries(activeOwnershipLines(lines));
  }

  const contentLines = activeOwnershipLines(lines);
  return markdownOwnershipRows(contentLines) + explicitOwnershipMappings(contentLines);
}

function conventionalOwnershipEntries(lines: string[]): number {
  const listEntries = lines.filter(isConventionalOwnerListEntry).length;
  return listEntries + markdownOwnershipRows(lines) + explicitOwnershipMappings(lines);
}

function activeOwnershipLines(lines: string[]): string[] {
  const active: string[] = [];
  let inactiveHeadingLevel: number | null = null;
  for (const line of lines) {
    const section = ownershipSectionState(line, inactiveHeadingLevel);
    if (section.handled) {
      inactiveHeadingLevel = section.inactiveHeadingLevel;
      active.push('');
      continue;
    }
    if (inactiveHeadingLevel === null) active.push(line);
  }
  return active;
}

interface OwnershipSectionState {
  handled: boolean;
  inactiveHeadingLevel: number | null;
}

function ownershipSectionState(
  line: string,
  inactiveHeadingLevel: number | null,
): OwnershipSectionState {
  const heading = markdownHeading(line);
  if (heading) {
    if (inactiveHeadingLevel !== null && heading.level > inactiveHeadingLevel) {
      return { handled: true, inactiveHeadingLevel };
    }
    return {
      handled: true,
      inactiveHeadingLevel: inactiveOwnershipTitle(heading.title) ? heading.level : null,
    };
  }
  const plainHeading = plainOwnershipHeading(line);
  if (!plainHeading) return { handled: false, inactiveHeadingLevel };
  if (inactiveHeadingLevel !== null && inactiveHeadingLevel <= 6) {
    return { handled: true, inactiveHeadingLevel };
  }
  return {
    handled: true,
    inactiveHeadingLevel: inactiveOwnershipTitle(plainHeading) ? 7 : null,
  };
}

function inactiveOwnershipTitle(value: string): boolean {
  return /\b(?:former|inactive|past|retired)\b/i.test(value);
}

function plainOwnershipHeading(line: string): string | null {
  if (!line.endsWith(':') || line.includes('@')) return null;
  const title = line.slice(0, -1).trim();
  return /^[a-z][a-z0-9 &/_-]{1,80}$/i.test(title) ? title : null;
}

function markdownHeading(line: string): { level: number; title: string } | null {
  let level = 0;
  while (level < 6 && line[level] === '#') level += 1;
  if (level === 0 || !/\s/.test(line[level] ?? '')) return null;
  const title = line.slice(level).trim();
  return title.length > 0 ? { level, title } : null;
}

function markdownOwnershipRows(lines: string[]): number {
  let entries = 0;
  for (let index = 0; index < lines.length - 2; index += 1) {
    const columns = ownershipTableColumns(lines[index] ?? '', lines[index + 1] ?? '');
    if (!columns) continue;
    entries += countOwnershipTableRows(lines, index + 2, columns);
  }
  return entries;
}

interface OwnershipTableColumns {
  count: number;
  owner: number;
  scope: number;
}

function ownershipTableColumns(
  headerLine: string,
  separatorLine: string,
): OwnershipTableColumns | null {
  const header = markdownCells(headerLine);
  const separator = markdownCells(separatorLine);
  if (header.length < 2 || separator.length !== header.length) return null;
  if (!separator.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  const scope = header.findIndex((cell) =>
    /\b(path|component|module|area|scope|repository)\b/i.test(cell),
  );
  const owner = header.findIndex((cell) => /\b(owner|reviewer|maintainer|team)\b/i.test(cell));
  return scope < 0 || owner < 0 ? null : { count: header.length, owner, scope };
}

function countOwnershipTableRows(
  lines: string[],
  start: number,
  columns: OwnershipTableColumns,
): number {
  let entries = 0;
  for (let index = start; index < lines.length; index += 1) {
    const row = markdownCells(lines[index] ?? '');
    if (row.length !== columns.count) break;
    const scope = row[columns.scope] ?? '';
    const owner = row[columns.owner] ?? '';
    if (isOwnershipTableTarget(scope) && isOwnerReference(owner)) entries += 1;
  }
  return entries;
}

function isOwnershipTableTarget(value: string): boolean {
  const target = value.trim();
  if (isOwnershipTarget(target)) return true;
  const firstSpace = target.indexOf(' ');
  const prefix = firstSpace > 0 ? target.slice(0, firstSpace).toLowerCase() : '';
  if (namedOwnershipTargetPrefixes.has(prefix)) return false;
  if (/^(?:\.{0,2}\/|\/)/.test(target) || /[/*]/.test(target)) return false;
  return (
    !isPlaceholderOwner(target) &&
    target.length >= 2 &&
    target.length <= 100 &&
    /^[a-z0-9][a-z0-9 _-]*$/i.test(target)
  );
}

function markdownCells(line: string): string[] {
  if (!line.includes('|')) return [];
  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function explicitOwnershipMappings(lines: string[]): number {
  return lines.filter((line) => {
    const mapping = parseOwnershipMapping(line);
    if (!mapping) return false;
    const { owner, target } = mapping;
    return isOwnershipTarget(target) && isOwnerReference(owner);
  }).length;
}

function isOwnershipTarget(value: string): boolean {
  const target = value.trim();
  if (repositoryWideOwnershipTargets.has(target.toLowerCase())) return true;
  const firstSpace = target.indexOf(' ');
  if (firstSpace > 0) {
    const prefix = target.slice(0, firstSpace).toLowerCase();
    if (namedOwnershipTargetPrefixes.has(prefix)) {
      const namedScope = target.slice(firstSpace + 1);
      return !isPlaceholderOwner(namedScope) && /[a-z0-9_-]/i.test(namedScope);
    }
  }
  if (/^(?:\.{0,2}\/|\/)/.test(target) || /[/*]/.test(target)) {
    return /[a-z0-9_-]/i.test(target.replace(/^\.{0,2}\//, ''));
  }
  return /^[a-z0-9_.-]+\.[a-z0-9]{1,10}$/i.test(target);
}

function isCodeownersTarget(value: string): boolean {
  const target = value.trim();
  if (['*', '**', '/*', '/**'].includes(target)) return true;
  return (
    target.length > 0 &&
    target.length <= 200 &&
    !target.startsWith('!') &&
    !target.includes('@') &&
    /^[^\s]+$/.test(target) &&
    /[a-z0-9_]/i.test(target)
  );
}

function parseOwnershipMapping(line: string): { owner: string; target: string } | null {
  const normalized = line.replace(/^[-*]\s*/, '').trim();
  const separators = ['=>', '->', ':'];
  const separator = separators
    .map((value) => ({ index: normalized.indexOf(value), value }))
    .filter(({ index }) => index > 0)
    .sort((left, right) => left.index - right.index)[0];
  if (!separator) return null;
  const target = normalized.slice(0, separator.index).trim();
  const owner = normalized.slice(separator.index + separator.value.length).trim();
  if (target.length === 0 || target.length > 100 || owner.length === 0 || owner.length > 120) {
    return null;
  }
  return { owner, target };
}

function isOwnerReference(value: string): boolean {
  const normalized = value
    .replace(/^[-*]\s*/, '')
    .replace(/[*_`]/g, '')
    .trim();
  if (isPlaceholderOwner(normalized) || hasNegativeOwnerAssignment(normalized)) return false;
  if (isDirectOwnerContact(normalized)) return true;
  const namedRole = namedOwnerRolePattern.exec(normalized);
  if (namedRole) return isNamedOwnerIdentity(namedRole[1] ?? '');
  const roleAssignment = ownerRoleAssignmentPattern.exec(normalized);
  return roleAssignment ? isNamedOwnerIdentity(roleAssignment[1] ?? '') : false;
}

function isConventionalOwnerListEntry(value: string): boolean {
  const normalized = value.replace(/^[-*]\s*/, '').trim();
  return !hasNegativeOwnerAssignment(normalized) && isDirectOwnerContact(normalized);
}

function isDirectOwnerContact(value: string): boolean {
  const namedEmail = /^([^<>]+)<([^<>\s]+)>$/.exec(value.trim());
  if (namedEmail) {
    return isNamedOwnerIdentity(namedEmail[1] ?? '') && isExactEmailContact(namedEmail[2] ?? '');
  }
  const contacts = value
    .replace(/\band\b/gi, ' ')
    .split(/[\s,&]+/)
    .filter(Boolean);
  return (
    contacts.length > 0 &&
    contacts.every((contact) => isOwnerHandle(contact) || isExactEmailContact(contact))
  );
}

function isOwnerHandle(value: string): boolean {
  return /^@[a-z0-9][a-z0-9_/-]*$/i.test(value);
}

function isExactEmailContact(value: string): boolean {
  if (/\s/.test(value)) return false;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const domain = value.slice(at + 1);
  const dot = domain.indexOf('.');
  return dot > 0 && dot < domain.length - 1 && !domain.endsWith('.');
}

function isNamedOwnerIdentity(value: string): boolean {
  const normalized = value.trim();
  return (
    !isPlaceholderOwner(normalized) &&
    !hasNegativeOwnerAssignment(normalized) &&
    /^[a-z0-9][a-z0-9 ._/-]{1,79}$/i.test(normalized)
  );
}

function hasNegativeOwnerAssignment(value: string): boolean {
  const inactiveRole = /\b(?:former|inactive|retired|unassigned|vacant|deprecated)\b/i.test(value);
  const absentRole =
    /\b(?:no|without)\s+(?:designated\s+)?(?:owner|maintainer|reviewer|team)s?\b/i.test(value);
  return inactiveRole || absentRole;
}

function isPlaceholderOwner(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return (
    placeholderOwnerValues.has(normalized) ||
    (normalized.length > 0 && normalized.replaceAll('-', '').length === 0)
  );
}

// ---------------------------------------------------------------------------------------------
// Path coverage (v0.5)

interface OwnershipRule {
  pattern: string;
  owned: boolean;
}

/** Decides whether one ownership file assigns a path to at least one named owner. */
type PathOwnership = (path: string) => boolean;

/**
 * Resolves every path under the map's effective matching rules. Code-owner files are the rules a
 * platform reads, so when any of them declares a rule they decide alone, and a path must be owned
 * in each one because which file is effective depends on the platform. Without them, any ownership
 * document may own the path.
 */
export function ownershipCoverage(
  files: OwnershipFile[],
  paths: string[],
  unread: string[] = [],
): OwnershipCoverage {
  const unreadCodeowners = unread.filter(isCodeownersFile);
  const codeowners = files
    .filter(({ path }) => isCodeownersFile(path))
    .map((file) => ({ path: file.path, owns: codeownersOwnership(file.text) }))
    .flatMap(({ path, owns }) => (owns ? [{ path, owns }] : []));
  if (codeowners.length > 0) {
    const unowned = paths.filter((path) => !codeowners.every(({ owns }) => owns(path)));
    return {
      sources: codeowners.map(({ path }) => path),
      unowned,
      // Another map can only take ownership away here, so a path without an owner stays without one.
      undecided: unowned.length > 0 ? [] : unreadCodeowners,
    };
  }
  const documents = files
    .filter(({ path }) => !isCodeownersFile(path))
    .map((file) => ({ path: file.path, owns: documentOwnership(file) }))
    .flatMap(({ path, owns }) => (owns ? [{ path, owns }] : []));
  const unowned = paths.filter((path) => !documents.some(({ owns }) => owns(path)));
  const unreadDocuments = unowned.length > 0 ? unread.filter((path) => textFile.test(path)) : [];
  return {
    sources: documents.map(({ path }) => path),
    unowned,
    undecided: unreadCodeowners.length > 0 ? unreadCodeowners : unreadDocuments,
  };
}

/** Files that can hold an ownership document; an image or archive beside them cannot. */
const textFile = /(?:^|\/)[^./]+$|\.(?:json|mdx?|txt|ya?ml)$/iu;

function isCodeownersFile(path: string): boolean {
  return basename(path).toLowerCase() === 'codeowners';
}

/**
 * The last matching rule decides, and a rule without a usable owner removes ownership. Where the
 * file uses named sections, each section decides separately and one owning section is enough.
 */
function codeownersOwnership(text: string): PathOwnership | null {
  const sections = new Map<string, OwnershipRule[]>();
  let section = '';
  let defaultOwners: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const header = codeownersSection(line);
    if (header) {
      section = header.name;
      defaultOwners = header.owners;
      continue;
    }
    const [target = '', ...owners] = codeownersFields(line);
    const excluded = target.startsWith('!');
    const effectiveOwners = owners.length > 0 ? owners : defaultOwners;
    const rules = sections.get(section) ?? [];
    sections.set(section, rules);
    rules.push({
      pattern: excluded ? target.slice(1) : target,
      owned: !excluded && hasAccountableOwner(effectiveOwners),
    });
  }
  if (sections.size === 0) return null;
  return (path) =>
    [...sections.values()].some((rules) => {
      const deciding = rules.filter(({ pattern }) => ownsPath(pattern, path)).at(-1);
      return deciding?.owned ?? false;
    });
}

/** Reads `[Name]`, `^[Name]` and `[Name][2]` section headers with their default owners. */
function codeownersSection(line: string): { name: string; owners: string[] } | null {
  const open = line.startsWith('^[') ? 1 : 0;
  if (line[open] !== '[') return null;
  const close = line.indexOf(']', open);
  if (close <= open + 1) return null;
  const rest = line.slice(close + 1).replace(/^\[\d{1,3}\]/, '');
  if (rest !== '' && !/^\s/.test(rest)) return null;
  return {
    name: line
      .slice(open + 1, close)
      .trim()
      .toLowerCase(),
    owners: codeownersFields(rest.trim()),
  };
}

/** Splits a rule on unescaped whitespace and drops a trailing comment. */
function codeownersFields(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  const push = () => {
    if (field !== '') fields.push(field);
    field = '';
  };
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? '';
    if (character === '\\' && index + 1 < line.length) {
      index += 1;
      field += line[index] ?? '';
    } else if (/\s/.test(character)) {
      push();
    } else if (character === '#' && field === '') {
      break;
    } else {
      field += character;
    }
  }
  push();
  return fields;
}

/** One malformed owner makes a platform reject the rule, so it leaves the path without an owner. */
function hasAccountableOwner(owners: string[]): boolean {
  return (
    owners.every((owner) => isOwnerHandle(owner) || isExactEmailContact(owner)) &&
    owners.some((owner) => !isPlaceholderContact(owner))
  );
}

/**
 * An ownership document owns a path when a row or mapping that covers it names an owner, or when
 * the file lists repository maintainers, unless another entry covering it is left unassigned.
 */
function documentOwnership(file: OwnershipFile): PathOwnership | null {
  const lines = activeOwnershipLines(file.text.split(/\r?\n/).map((line) => line.trim()));
  const rules = [...documentTableRules(lines), ...documentMappingRules(lines)];
  if (isMaintainerList(file.path)) {
    const maintainers = lines.filter(
      (line) =>
        isConventionalOwnerListEntry(line) && !contactFields(line).every(isPlaceholderContact),
    );
    if (maintainers.length > 0) rules.push({ pattern: '*', owned: true });
  }
  if (rules.length === 0) return null;
  return (path) => {
    const covering = rules.filter(({ pattern }) => ownsPath(pattern, path));
    return covering.length > 0 && covering.every(({ owned }) => owned);
  };
}

function isMaintainerList(path: string): boolean {
  return maintainerListNames.has(basename(path).toLowerCase());
}

function documentTableRules(lines: string[]): OwnershipRule[] {
  const rules: OwnershipRule[] = [];
  for (let index = 0; index < lines.length - 2; index += 1) {
    const columns = ownershipTableColumns(lines[index] ?? '', lines[index + 1] ?? '');
    if (!columns) continue;
    for (const line of lines.slice(index + 2)) {
      const row = markdownCells(line);
      if (row.length !== columns.count) break;
      rules.push(...documentRules(row[columns.scope] ?? '', row[columns.owner] ?? ''));
    }
  }
  return rules;
}

function documentMappingRules(lines: string[]): OwnershipRule[] {
  return lines.flatMap((line) => {
    const mapping = parseOwnershipMapping(line);
    return mapping ? documentRules(mapping.target, mapping.owner) : [];
  });
}

/** Prose that only looks like a mapping is neither an owner nor an unassigned entry. */
function documentRules(target: string, owner: string): OwnershipRule[] {
  const reference = owner.replaceAll('`', '').trim();
  const unassigned =
    isPlaceholderOwner(reference) ||
    hasNegativeOwnerAssignment(reference) ||
    (isDirectOwnerContact(reference) && contactFields(reference).every(isPlaceholderContact));
  if (!unassigned && !isOwnerReference(reference)) return [];
  return target
    .replaceAll('`', '')
    .split(',')
    .flatMap((entry) => {
      const pattern = documentPattern(entry.trim());
      return pattern ? [{ pattern, owned: !unassigned }] : [];
    });
}

function documentPattern(target: string): string | null {
  if (repositoryWideOwnershipTargets.has(target.toLowerCase())) return '*';
  const [prefix = '', ...rest] = target.split(/\s+/);
  const path = prefix.toLowerCase() === 'path' && rest.length === 1 ? (rest[0] ?? '') : target;
  if (path === '' || /\s/.test(path)) return null;
  return path.startsWith('./') ? path.slice(1) : path;
}

function contactFields(value: string): string[] {
  return value.split(/[\s,&<>]+/).filter((field) => field.includes('@'));
}

/** Template owners such as `@your-team` name nobody who can be held accountable. */
function isPlaceholderContact(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized.startsWith('@')) {
    const [name = '', domain = ''] = normalized.split('@');
    return reservedEmailDomains.has(domain) || isPlaceholderName(name);
  }
  const names = normalized.slice(1).split('/');
  return genericOwnerNames.has(names[0] ?? '') || names.some(isPlaceholderName);
}

function isPlaceholderName(value: string): boolean {
  return (
    placeholderHandleNames.has(value) ||
    /^(?:my|your)[-_]?(?:[-_]|name$|org$|organi[sz]ation$|team$|user$|username$)/.test(value)
  );
}

/**
 * Applies the ownership pattern syntax that hosting platforms share: a pattern with a leading or
 * inner slash starts at the repository root, others match at any depth, a match on a directory
 * covers its contents, and a final `*` stays within one directory.
 */
export function ownsPath(pattern: string, path: string): boolean {
  if (pattern === '*' || pattern === '**' || pattern === '/**') return true;
  const directoryOnly = pattern.endsWith('/');
  const trimmed = directoryOnly ? pattern.slice(0, -1) : pattern;
  const rooted = trimmed.includes('/');
  const segments = trimmed.split('/').filter((segment, index) => segment !== '' || index > 0);
  if (segments.length === 0 || segments.includes('')) return false;
  const coversContents = directoryOnly || segments.at(-1) !== '*';
  return segmentsMatch(rooted ? segments : ['**', ...segments], path.split('/'), {
    coversContents,
    directoryOnly,
  });
}

function segmentsMatch(
  pattern: string[],
  path: string[],
  { coversContents, directoryOnly }: { coversContents: boolean; directoryOnly: boolean },
): boolean {
  // Positions in the pattern that can still match after consuming each path segment.
  let positions = new Set(globstarClosure(pattern, 0));
  for (const [depth, segment] of path.entries()) {
    if (positions.has(pattern.length) && depth > 0 && coversContents) return true;
    positions = new Set(
      [...positions].flatMap((position) => positionsAfter(pattern, position, segment)),
    );
  }
  if (pattern.at(-1) === '**' && positions.has(pattern.length - 1)) return true;
  return positions.has(pattern.length) && !directoryOnly;
}

/** The positions reachable once the pattern segment at `position` consumed this path segment. */
function positionsAfter(pattern: string[], position: number, segment: string): number[] {
  const expected = pattern[position];
  if (expected === undefined) return [];
  if (expected === '**') return globstarClosure(pattern, position);
  return wildcardMatch(expected, segment) ? globstarClosure(pattern, position + 1) : [];
}

/** `**` may match no segment, so the positions after it are reachable at once. */
function globstarClosure(pattern: string[], position: number): number[] {
  const reachable = [position];
  let current = position;
  while (pattern[current] === '**' && current < pattern.length - 1) {
    current += 1;
    reachable.push(current);
  }
  return reachable;
}
