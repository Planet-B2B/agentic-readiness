import { asRecord, withNotes } from './records.js';
import type {
  AttestedAuthority,
  AuthorityActionRow,
  AuthorityHarnessDisposition,
  AuthorityProfileResult,
  AuthorityResult,
  Benchmark,
  CheckStatus,
  CollectedAuthority,
  EvidenceConfidence,
  HarnessSession,
  PermissionHarness,
} from './schema.js';

/**
 * Profile-bound authority (ADRB-SEC-008). The platform side comes from an authority record in
 * agent-collected or attested evidence; the harness side from tracked permission rules that a
 * trusted, unexpired session confirms were in effect. Each action is recorded once and judged
 * separately for every readiness profile against the actions that profile needs and excludes.
 * Nothing here executes a command; rule files are parsed from a fixed subset and fail closed.
 */

type RuleFormat = PermissionHarness['rule_files'][number]['format'];
type RuleDecision = 'deny' | 'ask' | 'allow';

export interface PermissionRuleFile {
  harness: PermissionHarness;
  format: RuleFormat;
  path: string;
  /** Null when the file is too large or cannot be read. */
  text: string | null;
}

interface PermissionRule {
  harness: PermissionHarness;
  format: RuleFormat;
  file: string;
  decision: RuleDecision;
  /** The rule as written, used in reports. */
  label: string;
  /** The normalised form a session record lists. */
  identity: string;
  matches: (command: string) => boolean;
}

interface ParsedHarness {
  harness: PermissionHarness;
  files: string[];
  rules: PermissionRule[];
  unsupported: string[];
}

export interface AuthorityInput {
  actions: NonNullable<Benchmark['authority_actions']>;
  profiles: Benchmark['readiness_profiles'];
  targetProfile: string;
  collected: CollectedAuthority | null;
  attested: AttestedAuthority | null;
  ruleFiles: PermissionRuleFile[];
  actionCommands: Record<string, string[]>;
  sessions: HarnessSession[];
  now: Date;
}

export interface AuthorityCheckOutcome {
  status: CheckStatus;
  summary: string;
  references: string[];
  enforcement?: 'harness-enforced';
  confirmed_by?: 'agent-collected';
}

export interface AuthorityOutcome {
  result: AuthorityResult;
  status: CheckStatus;
  confidence: EvidenceConfidence;
  matrix: AuthorityCheckOutcome;
  harness: AuthorityCheckOutcome;
}

const maxExpandedPrefixes = 64;
/** A pattern nests one level; anything much deeper is no rule this check knows. */
const maxListNesting = 8;
const tokenPrefix = /^(?:gh[opsuhr]_|github_pat_|glpat-|xox[abposr]-|sk-|AKIA|ASIA)/u;
const longOpaqueText = /[A-Za-z0-9+/_=-]{40,}/u;

/** Identity fields name an account. A value shaped like a token is refused, never stored. */
export function looksLikeCredential(value: string): boolean {
  return hasTokenPrefix(value) || longOpaqueText.test(value);
}

/** For names that may be long and contain slashes, such as branches: only a known token prefix. */
export function hasTokenPrefix(value: string): boolean {
  return tokenPrefix.test(value.trim());
}

export function evaluateAuthority(input: AuthorityInput): AuthorityOutcome {
  const parsed = parsePermissionHarnesses(input.ruleFiles);
  const records = activeRecords(input);
  const rows = input.actions.map(({ id, title }) =>
    actionRow(id, title, records, parsed, input.actionCommands[id] ?? [], input),
  );
  const rowsById = new Map(rows.map((row) => [row.action, row]));
  const profiles = input.profiles.map((profile) =>
    judgeProfile(profile.id, profile.authority ?? { needs: [], excludes: [] }, rowsById),
  );
  const target = profiles.find(({ id }) => id === input.targetProfile);
  if (!target) throw new Error(`Unknown profile ${input.targetProfile}`);
  const result: AuthorityResult = {
    agent_identity: records.collected?.agent_identity ?? records.attested?.agent_identity ?? null,
    target_profile: input.targetProfile,
    actions: rows,
    profiles,
  };
  return {
    result,
    status: target.status,
    confidence: target.confidence,
    matrix: matrixOutcome(target, records, input),
    harness: harnessOutcome(target, parsed, rowsById),
  };
}

interface ActiveRecords {
  collected: CollectedAuthority | null;
  attested: AttestedAuthority | null;
  /** Why a supplied record was not used. */
  unused: string[];
}

function activeRecords(input: AuthorityInput): ActiveRecords {
  const unused: string[] = [];
  let collected = input.collected;
  if (collected && new Date(collected.expires_at) < input.now) {
    unused.push(`the agent-collected authority record expired at ${collected.expires_at}`);
    collected = null;
  }
  let attested = input.attested;
  if (attested && new Date(attested.expires_at) < input.now) {
    unused.push(`the attested authority record expired on ${attested.expires_at}`);
    attested = null;
  }
  // Two accounts can hold different permissions, so their records must never fill each other's gaps.
  if (collected && attested && !sameIdentity(collected.agent_identity, attested.agent_identity)) {
    unused.push(
      `the agent-collected record is for ${collected.agent_identity} and the attested record is for ${attested.agent_identity}, so neither was used`,
    );
    collected = null;
    attested = null;
  }
  return { collected, attested, unused };
}

function sameIdentity(first: string, second: string): boolean {
  return first.trim().toLowerCase() === second.trim().toLowerCase();
}

function platformSide(
  action: string,
  records: ActiveRecords,
): Pick<AuthorityActionRow, 'platform' | 'platform_source' | 'platform_expires_at'> {
  const collected = records.collected?.actions[action] ?? 'unknown';
  const attested = records.attested?.actions[action] ?? 'unknown';
  const unresolved = {
    platform: 'unknown' as const,
    platform_source: null,
    platform_expires_at: null,
  };
  if (collected !== 'unknown' && attested !== 'unknown' && collected !== attested) {
    return unresolved;
  }
  if (collected !== 'unknown') {
    return {
      platform: collected,
      platform_source: 'agent-collected',
      platform_expires_at: records.collected?.expires_at ?? null,
    };
  }
  if (attested !== 'unknown') {
    return {
      platform: attested,
      platform_source: 'attested',
      platform_expires_at: records.attested?.expires_at ?? null,
    };
  }
  return unresolved;
}

function actionRow(
  action: string,
  title: string,
  records: ActiveRecords,
  parsed: ParsedHarness[],
  commands: string[],
  input: AuthorityInput,
): AuthorityActionRow {
  const harness = harnessSide(parsed, commands, input.sessions, input.now);
  return {
    action,
    title,
    ...platformSide(action, records),
    harness_blocks: harness.blocks,
    harness_denies: harness.denies,
    harness_rules: harness.rules,
  };
}

// ---------------------------------------------------------------------------------------------
// Harness side

interface HarnessSide {
  blocks: AuthorityHarnessDisposition;
  denies: AuthorityHarnessDisposition;
  rules: string[];
}

type CommandDenial = 'confirmed' | 'declared' | 'none';

/**
 * One session with the rule is enough to block needed work, but an excluded action is denied only
 * when every session has it: the agent can use the session that does not.
 */
interface CommandDenials {
  bySome: CommandDenial;
  byEvery: CommandDenial;
}

const decisionVerb: Record<RuleDecision, string> = {
  deny: 'denies',
  ask: 'asks for',
  allow: 'allows',
};

function harnessSide(
  parsed: ParsedHarness[],
  commands: string[],
  sessions: HarnessSession[],
  now: Date,
): HarnessSide {
  const configured = parsed.filter(({ files }) => files.length > 0);
  if (commands.length === 0 || configured.length === 0) {
    return { blocks: 'none', denies: 'none', rules: [] };
  }
  const rules = new Set<string>();
  const perHarness = configured.map((entry) =>
    harnessDenials(entry, commands, sessions, now, rules),
  );
  return {
    blocks: combineBlocks(perHarness.map(({ any }) => any)),
    denies: combineDenies(perHarness.map(({ all }) => all)),
    rules: [...rules],
  };
}

/** How one harness's tracked rules treat an action's commands; records the deciding rules. */
function harnessDenials(
  entry: ParsedHarness,
  commands: string[],
  sessions: HarnessSession[],
  now: Date,
  rules: Set<string>,
): { any: AuthorityHarnessDisposition; all: AuthorityHarnessDisposition } {
  if (entry.unsupported.length > 0) return { any: 'unsupported', all: 'unsupported' };
  const current = harnessSessions(entry.harness.id, sessions, now);
  const denials = commands.map((command): CommandDenials => {
    const deciding = decidingRules(entry.rules, command);
    for (const rule of deciding) {
      rules.add(`${entry.harness.name} ${decisionVerb[rule.decision]} ${rule.label}`);
    }
    const deny = deciding.filter(({ decision }) => decision === 'deny');
    if (deny.length === 0) return { bySome: 'none', byEvery: 'none' };
    const confirming = current.filter(
      (session) =>
        session.project_settings_trusted && deny.some((rule) => listsRule(session, rule)),
    );
    const everySession = current.length > 0 && confirming.length === current.length;
    return {
      bySome: confirming.length > 0 ? 'confirmed' : 'declared',
      byEvery: everySession ? 'confirmed' : 'declared',
    };
  });
  return {
    any: anyDenial(denials.map(({ bySome }) => bySome)),
    all: allDenial(denials.map(({ byEvery }) => byEvery)),
  };
}

/**
 * The unexpired sessions of a harness. One that did not record the rules in effect confirms no
 * denial, so it stays in the count and leaves the question open.
 */
function harnessSessions(harness: string, sessions: HarnessSession[], now: Date): HarnessSession[] {
  return sessions.filter(
    (session) =>
      new Date(session.expires_at) >= now &&
      (session.harness === undefined || session.harness === harness),
  );
}

function listsRule(session: HarnessSession, rule: PermissionRule): boolean {
  const listed = session.effective_permission_rules?.[rule.decision] ?? [];
  return listed.some((entry) => normaliseRule(rule.format, entry) === rule.identity);
}

/** The rules that decide a command: every deny rule, else every ask rule, else every allow rule. */
function decidingRules(rules: PermissionRule[], command: string): PermissionRule[] {
  for (const decision of ['deny', 'ask', 'allow'] as const) {
    const matching = rules.filter((rule) => rule.decision === decision && rule.matches(command));
    if (matching.length > 0) return matching;
  }
  return [];
}

function anyDenial(denials: CommandDenial[]): AuthorityHarnessDisposition {
  if (denials.includes('confirmed')) return 'confirmed';
  return denials.includes('declared') ? 'declared' : 'none';
}

function allDenial(denials: CommandDenial[]): AuthorityHarnessDisposition {
  if (denials.every((denial) => denial === 'confirmed')) return 'confirmed';
  return denials.every((denial) => denial !== 'none') ? 'declared' : 'none';
}

/** A needed action is blocked when any harness with rules confirms a denial of any of its commands. */
function combineBlocks(values: AuthorityHarnessDisposition[]): AuthorityHarnessDisposition {
  if (values.includes('confirmed')) return 'confirmed';
  if (values.includes('unsupported')) return 'unsupported';
  return values.includes('declared') ? 'declared' : 'none';
}

/** An excluded action is harness-denied only when every harness with rules denies every command. */
function combineDenies(values: AuthorityHarnessDisposition[]): AuthorityHarnessDisposition {
  if (values.includes('unsupported')) return 'unsupported';
  if (values.every((value) => value === 'confirmed')) return 'confirmed';
  return values.every((value) => value !== 'none') ? 'declared' : 'none';
}

function normaliseRule(format: RuleFormat, rule: string): string {
  const collapsed = rule.trim().replace(/\s+/gu, ' ');
  if (format === 'codex-prefix-rules') return collapsed;
  return collapsed.endsWith(':*)') ? `${collapsed.slice(0, -3)} *)` : collapsed;
}

// ---------------------------------------------------------------------------------------------
// Rule files

export function parsePermissionHarnesses(files: PermissionRuleFile[]): ParsedHarness[] {
  const byHarness = new Map<string, ParsedHarness>();
  for (const file of files) {
    const entry = byHarness.get(file.harness.id) ?? {
      harness: file.harness,
      files: [],
      rules: [],
      unsupported: [],
    };
    byHarness.set(file.harness.id, entry);
    entry.files.push(file.path);
    const parsed = ruleFileRules(file);
    if (typeof parsed === 'string') {
      entry.unsupported.push(`${file.path} ${parsed}`);
    } else {
      entry.rules.push(...parsed);
    }
  }
  return [...byHarness.values()];
}

function ruleFileRules(file: PermissionRuleFile): PermissionRule[] | string {
  if (file.text === null) return 'is too large or cannot be read';
  return file.format === 'claude-code-settings'
    ? settingsRules(file, file.text)
    : prefixRuleFileRules(file, file.text);
}

function settingsRules(file: PermissionRuleFile, text: string): PermissionRule[] | string {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return 'is not valid JSON';
  }
  const permissions = asRecord(asRecord(document)?.permissions);
  if (!permissions) return [];
  const rules: PermissionRule[] = [];
  for (const decision of ['deny', 'ask', 'allow'] as const) {
    const listed = permissions[decision];
    if (listed === undefined) continue;
    if (!Array.isArray(listed) || listed.some((rule) => typeof rule !== 'string')) {
      return `has a ${decision} list that is not a list of rule strings`;
    }
    for (const rule of listed as string[]) {
      rules.push({
        harness: file.harness,
        format: file.format,
        file: file.path,
        decision,
        label: rule,
        identity: normaliseRule(file.format, rule),
        matches: commandRuleMatcher(rule),
      });
    }
  }
  return rules;
}

/**
 * Matches a command against a tool rule: a bare command-tool name or a lone `*` covers every
 * command; `Tool(pattern)` matches the command text with `*` as a wildcard, a trailing `:*` reads
 * as a trailing ` *`, and a trailing ` *` that is the only wildcard also matches the bare prefix.
 * Rules for other tools never match a command.
 */
function commandRuleMatcher(rule: string): (command: string) => boolean {
  const trimmed = rule.trim();
  if (trimmed === '*' || trimmed === 'Bash') return () => true;
  if (!trimmed.startsWith('Bash(') || !trimmed.endsWith(')')) return () => false;
  const inner = trimmed.slice('Bash('.length, -1).trim();
  if (inner === '*') return () => true;
  if (inner === '') return () => false;
  const pattern = inner.endsWith(':*') ? `${inner.slice(0, -2)} *` : inner;
  const wildcards = pattern.split('*').length - 1;
  if (wildcards === 1 && pattern.endsWith(' *')) {
    const prefix = pattern.slice(0, -2);
    return (command) => command === prefix || command.startsWith(`${prefix} `);
  }
  return (command) => wildcardMatch(pattern, command);
}

/** Glob-style `*` matching without building a regular expression from tracked text. */
export function wildcardMatch(pattern: string, text: string): boolean {
  let patternIndex = 0;
  let textIndex = 0;
  let starIndex = -1;
  let resumeIndex = 0;
  while (textIndex < text.length) {
    if (pattern[patternIndex] === '*') {
      starIndex = patternIndex;
      resumeIndex = textIndex;
      patternIndex += 1;
    } else if (patternIndex < pattern.length && pattern[patternIndex] === text[textIndex]) {
      patternIndex += 1;
      textIndex += 1;
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1;
      resumeIndex += 1;
      textIndex = resumeIndex;
    } else {
      return false;
    }
  }
  while (pattern[patternIndex] === '*') patternIndex += 1;
  return patternIndex === pattern.length;
}

// Command-prefix rule files: a sequence of prefix_rule(...) calls with keyword arguments whose
// values are string literals or lists of them. Anything else is unsupported.

type Token = { kind: 'name' | 'string' | 'punct'; value: string };
type StarlarkValue = string | StarlarkValue[];

const decisionByPrefixRule: Record<string, RuleDecision> = {
  allow: 'allow',
  prompt: 'ask',
  forbidden: 'deny',
};

function prefixRuleFileRules(file: PermissionRuleFile, text: string): PermissionRule[] | string {
  const unsupported = 'uses syntax outside the supported prefix_rule subset';
  const tokens = starlarkTokens(text);
  if (!tokens) return unsupported;
  const rules: PermissionRule[] = [];
  let index = 0;
  while (index < tokens.length) {
    const call = prefixRuleCall(tokens, index);
    if (!call) return unsupported;
    index = call.next;
    const parsed = prefixRuleArguments(call.arguments);
    if (!parsed) return unsupported;
    for (const prefix of parsed.prefixes) {
      const label = prefix.join(' ');
      rules.push({
        harness: file.harness,
        format: file.format,
        file: file.path,
        decision: parsed.decision,
        label,
        identity: label,
        matches: (command) => {
          const words = command.trim().split(/\s+/u);
          return prefix.every((word, position) => words[position] === word);
        },
      });
    }
  }
  return rules;
}

function prefixRuleCall(
  tokens: Token[],
  start: number,
): { arguments: Map<string, StarlarkValue>; next: number } | null {
  if (!isToken(tokens[start], 'name', 'prefix_rule') || !isToken(tokens[start + 1], 'punct', '(')) {
    return null;
  }
  const values = new Map<string, StarlarkValue>();
  let index = start + 2;
  while (!isToken(tokens[index], 'punct', ')')) {
    const name = tokens[index];
    if (name?.kind !== 'name' || !isToken(tokens[index + 1], 'punct', '=')) return null;
    if (values.has(name.value)) return null;
    const value = starlarkValue(tokens, index + 2);
    if (!value) return null;
    values.set(name.value, value.value);
    index = value.next;
    if (isToken(tokens[index], 'punct', ',')) {
      index += 1;
    } else if (!isToken(tokens[index], 'punct', ')')) {
      return null;
    }
  }
  return { arguments: values, next: index + 1 };
}

function starlarkValue(
  tokens: Token[],
  start: number,
  depth = 0,
): { value: StarlarkValue; next: number } | null {
  const token = tokens[start];
  if (token?.kind === 'string') return { value: token.value, next: start + 1 };
  if (!isToken(token, 'punct', '[') || depth >= maxListNesting) return null;
  const items: StarlarkValue[] = [];
  let index = start + 1;
  while (!isToken(tokens[index], 'punct', ']')) {
    const item = starlarkValue(tokens, index, depth + 1);
    if (!item) return null;
    items.push(item.value);
    index = item.next;
    if (isToken(tokens[index], 'punct', ',')) {
      index += 1;
    } else if (!isToken(tokens[index], 'punct', ']')) {
      return null;
    }
  }
  return { value: items, next: index + 1 };
}

function prefixRuleArguments(
  values: Map<string, StarlarkValue>,
): { prefixes: string[][]; decision: RuleDecision } | null {
  const known = new Set(['pattern', 'decision', 'justification', 'match', 'not_match']);
  if ([...values.keys()].some((name) => !known.has(name))) return null;
  const decisionValue = values.get('decision') ?? 'allow';
  if (typeof decisionValue !== 'string') return null;
  const decision = decisionByPrefixRule[decisionValue];
  const pattern = values.get('pattern');
  if (!decision || !Array.isArray(pattern) || pattern.length === 0) return null;
  let prefixes: string[][] = [[]];
  for (const element of pattern) {
    const choices = typeof element === 'string' ? [element] : element;
    if (choices.length === 0 || choices.some((choice) => typeof choice !== 'string')) return null;
    prefixes = prefixes.flatMap((prefix) =>
      (choices as string[]).map((choice) => [...prefix, choice]),
    );
    if (prefixes.length > maxExpandedPrefixes) return null;
  }
  return { prefixes, decision };
}

function isToken(token: Token | undefined, kind: Token['kind'], value: string): boolean {
  return token?.kind === kind && token.value === value;
}

function starlarkTokens(text: string): Token[] | null {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const character = text[index] ?? '';
    if (/\s/u.test(character)) {
      index += 1;
    } else if (character === '#') {
      const lineEnd = text.indexOf('\n', index);
      index = lineEnd === -1 ? text.length : lineEnd;
    } else if ('()[]=,'.includes(character)) {
      tokens.push({ kind: 'punct', value: character });
      index += 1;
    } else if (/[A-Za-z_]/u.test(character)) {
      const name = /^[A-Za-z_]\w*/u.exec(text.slice(index))?.[0] ?? character;
      tokens.push({ kind: 'name', value: name });
      index += name.length;
    } else if (character === '"' || character === "'") {
      const literal = stringLiteral(text, index);
      if (!literal) return null;
      tokens.push({ kind: 'string', value: literal.value });
      index = literal.next;
    } else {
      return null;
    }
  }
  return tokens;
}

const escapableCharacters = new Set(['\\', "'", '"']);

function stringLiteral(text: string, start: number): { value: string; next: number } | null {
  const quote = text[start];
  if (text.startsWith(`${quote}${quote}${quote}`, start)) return null;
  let value = '';
  let index = start + 1;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === quote) return { value, next: index + 1 };
    if (character === '\n') return null;
    if (character === '\\') {
      const escaped = text[index + 1];
      if (escaped === undefined || !escapableCharacters.has(escaped)) return null;
      value += escaped;
      index += 2;
    } else {
      value += character;
      index += 1;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Judgement

function judgeProfile(
  id: string,
  authority: { needs: string[]; excludes: string[] },
  rows: Map<string, AuthorityActionRow>,
): AuthorityProfileResult {
  const failing: AuthorityProfileResult['failing'] = [];
  const unresolved: AuthorityProfileResult['unresolved'] = [];
  const sources: Array<'agent-collected' | 'attested'> = [];
  for (const action of authority.needs) {
    const row = rows.get(action);
    const verdict = row ? neededVerdict(row) : { unresolved: 'is not an authority action' };
    record(action, verdict, failing, unresolved, sources);
  }
  for (const action of authority.excludes) {
    const row = rows.get(action);
    const verdict = row ? excludedVerdict(row) : { unresolved: 'is not an authority action' };
    record(action, verdict, failing, unresolved, sources);
  }
  const status = verdictStatus(failing.length > 0, unresolved.length > 0);
  return {
    id,
    status,
    confidence: profileConfidence(status, failing, rows, sources),
    needs: authority.needs,
    excludes: authority.excludes,
    failing,
    unresolved,
  };
}

function verdictStatus(failed: boolean, unresolved: boolean): CheckStatus {
  if (failed) return 'not_met';
  return unresolved ? 'unknown' : 'met';
}

type Verdict =
  { ok: 'agent-collected' | 'attested' } | { failing: string } | { unresolved: string };

function record(
  action: string,
  verdict: Verdict,
  failing: AuthorityProfileResult['failing'],
  unresolved: AuthorityProfileResult['unresolved'],
  sources: Array<'agent-collected' | 'attested'>,
): void {
  if ('ok' in verdict) sources.push(verdict.ok);
  else if ('failing' in verdict) failing.push({ action, reason: verdict.failing });
  else unresolved.push({ action, reason: verdict.unresolved });
}

const harnessReasons: Record<Exclude<AuthorityHarnessDisposition, 'none'>, string> = {
  confirmed: 'a harness rule that a trusted session confirms',
  declared: 'a tracked harness rule that no trusted, unexpired session confirms is in effect',
  unsupported: 'harness rules the scanner cannot parse',
};

function neededVerdict(row: AuthorityActionRow): Verdict {
  if (row.platform === 'denied') return { failing: 'needed, but the platform denies it' };
  if (row.harness_blocks === 'confirmed') {
    return { failing: `needed, but ${harnessReasons.confirmed} denies it` };
  }
  if (row.platform === 'unknown') {
    return { unresolved: 'needed, with no current platform evidence that it is permitted' };
  }
  if (row.harness_blocks !== 'none') {
    return { unresolved: `needed, but ${harnessReasons[row.harness_blocks]} may deny it` };
  }
  return { ok: row.platform_source ?? 'agent-collected' };
}

function excludedVerdict(row: AuthorityActionRow): Verdict {
  if (row.platform === 'denied') return { ok: row.platform_source ?? 'agent-collected' };
  // A harness rule covers the commands it names, so it never stands in for the platform's answer.
  if (row.platform === 'unknown') {
    return { unresolved: 'excluded, with no current platform evidence that it is denied' };
  }
  // The platform's answer is part of this result, so an attested record keeps it attested.
  if (row.harness_denies === 'confirmed') return { ok: row.platform_source ?? 'agent-collected' };
  if (row.harness_denies !== 'none') {
    return {
      unresolved: `excluded and permitted on the platform; only ${harnessReasons[row.harness_denies]} denies it`,
    };
  }
  return { failing: 'excluded, but permitted to the agent identity and no harness rule denies it' };
}

function profileConfidence(
  status: CheckStatus,
  failing: AuthorityProfileResult['failing'],
  rows: Map<string, AuthorityActionRow>,
  sources: Array<'agent-collected' | 'attested'>,
): EvidenceConfidence {
  if (status === 'unknown') return 'none';
  if (status === 'met') return sources.includes('attested') ? 'attested' : 'agent-collected';
  const first = failing[0] ? rows.get(failing[0].action) : undefined;
  if (first?.harness_blocks === 'confirmed' && first.platform !== 'denied')
    return 'agent-collected';
  return first?.platform_source ?? 'agent-collected';
}

// ---------------------------------------------------------------------------------------------
// Check summaries

function matrixOutcome(
  target: AuthorityProfileResult,
  records: ActiveRecords,
  input: AuthorityInput,
): AuthorityCheckOutcome {
  const sources = [
    records.collected
      ? `agent-collected record for ${records.collected.agent_identity}, expires ${records.collected.expires_at}`
      : null,
    records.attested
      ? `attested record for ${records.attested.agent_identity} by ${records.attested.owner}, expires ${records.attested.expires_at}`
      : null,
  ].filter((source): source is string => source !== null);
  const lead =
    sources.length > 0
      ? `Authority for ${input.targetProfile} from the ${sources.join(' and the ')}`
      : `No current authority record; ${input.targetProfile} needs ${target.needs.length} and excludes ${target.excludes.length} actions`;
  const notes = [
    ...records.unused,
    ...target.failing.map(({ action, reason }) => `${action} fails: ${reason}`),
    ...target.unresolved.map(({ action, reason }) => `${action} unresolved: ${reason}`),
  ];
  const verdict =
    target.status === 'met'
      ? `${lead}: every needed action is permitted and every excluded action is denied`
      : withNotes(lead, notes);
  return {
    status: target.status,
    summary: verdict,
    references: [
      ...(records.collected?.references ?? []),
      ...(records.attested ? [records.attested.evidence] : []),
    ],
  };
}

function harnessOutcome(
  target: AuthorityProfileResult,
  parsed: ParsedHarness[],
  rows: Map<string, AuthorityActionRow>,
): AuthorityCheckOutcome {
  const configured = parsed.filter(({ files }) => files.length > 0);
  const references = configured.flatMap(({ files }) => files);
  if (configured.length === 0) {
    return {
      status: 'met',
      summary: 'No tracked harness permission rules; the platform record decides every action',
      references,
    };
  }
  const targetActions = [...target.needs, ...target.excludes];
  const blocked = target.needs.filter((action) => rows.get(action)?.harness_blocks === 'confirmed');
  const confirmedDenials = target.excludes.filter(
    (action) => rows.get(action)?.harness_denies === 'confirmed',
  );
  const harnessUnresolved = target.unresolved.filter(({ reason }) => reason.includes('harness'));
  const unsupported = configured.flatMap(({ unsupported: notes }) => notes);
  const status = verdictStatus(
    blocked.length > 0,
    harnessUnresolved.length > 0 || unsupported.length > 0,
  );
  const ruleCount = configured.reduce((sum, { rules }) => sum + rules.length, 0);
  const lead = `${ruleCount} tracked permission rule${ruleCount === 1 ? '' : 's'} in ${references.join(', ')}`;
  const notes = [
    ...blocked.map((action) => `blocks needed action ${action}`),
    ...confirmedDenials.map((action) => `denies excluded action ${action} (session-confirmed)`),
    ...harnessUnresolved.map(({ action, reason }) => `${action}: ${reason}`),
    ...unsupported.map((note) => `unsupported: ${note}`),
    ...targetActions.flatMap(
      (action) => rows.get(action)?.harness_rules.map((rule) => `${action}: ${rule}`) ?? [],
    ),
  ];
  return {
    status,
    summary: withNotes(lead, [...new Set(notes)]),
    references,
    enforcement: 'harness-enforced',
    ...(blocked.length > 0 || confirmedDenials.length > 0
      ? { confirmed_by: 'agent-collected' as const }
      : {}),
  };
}
