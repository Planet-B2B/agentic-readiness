import { asRecord } from './records.js';
import {
  parseShell,
  runsUnconditionally,
  type ShellBlock,
  type ShellCommand,
  type ShellScript,
} from './shell.js';

/** How a GitHub Actions `run` step executes: its shell, whether failures stop it, and where it runs. */

export interface GitHubRunDefaults {
  shell: unknown;
  valid: boolean;
  workingDirectory: unknown;
}

export function githubRunDefaults(value: unknown): GitHubRunDefaults {
  if (value === undefined) return { shell: undefined, valid: true, workingDirectory: undefined };
  const defaults = asRecord(value);
  if (!defaults) return { shell: undefined, valid: false, workingDirectory: undefined };
  if (defaults.run === undefined) {
    return { shell: undefined, valid: true, workingDirectory: undefined };
  }
  const run = asRecord(defaults.run);
  return run
    ? { shell: run.shell, valid: true, workingDirectory: run['working-directory'] }
    : { shell: undefined, valid: false, workingDirectory: undefined };
}

export function mergeGithubRunDefaults(
  workflow: GitHubRunDefaults,
  job: GitHubRunDefaults,
): GitHubRunDefaults {
  return {
    valid: workflow.valid && job.valid,
    shell: job.shell ?? workflow.shell,
    workingDirectory: job.workingDirectory ?? workflow.workingDirectory,
  };
}

export function githubShellSemantics(
  value: unknown,
  runner: unknown,
): { failFast: boolean; supported: boolean } {
  if (value === undefined) {
    return githubRunnerUsesFailFastDefaultShell(runner)
      ? { failFast: true, supported: true }
      : { failFast: false, supported: false };
  }
  if (typeof value !== 'string') return { failFast: false, supported: false };
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (['bash', 'sh'].includes(normalized)) return { failFast: true, supported: true };
  if (['bash {0}', 'sh {0}'].includes(normalized)) {
    return { failFast: false, supported: true };
  }
  return { failFast: false, supported: false };
}

function githubRunnerUsesFailFastDefaultShell(value: unknown): boolean {
  const labels = (Array.isArray(value) ? value : [value]).filter(
    (label): label is string => typeof label === 'string',
  );
  if (labels.length === 0 || labels.some((label) => label.includes('${{'))) return false;
  const normalized = labels.map((label) => label.trim().toLowerCase());
  if (normalized.some((label) => label.includes('windows'))) return false;
  return normalized.some((label) =>
    ['ubuntu', 'linux', 'macos'].some((operatingSystem) => label.includes(operatingSystem)),
  );
}

export function githubWorkingDirectoryIsRoot(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '');
  return ['.', './', '${{github.workspace}}', '$github_workspace', '${github_workspace}'].includes(
    normalized,
  );
}

/** Why GitHub would refuse to run a workflow, or null when its jobs and steps have a valid shape. */
export function invalidWorkflowPart(workflow: Record<string, unknown>): string | null {
  for (const [jobId, value] of Object.entries(asRecord(workflow.jobs) ?? {})) {
    const job = asRecord(value);
    if (!job) return `job ${jobId} is not a mapping`;
    if (typeof job.uses === 'string') continue;
    if (!namesRunner(job['runs-on'])) return `job ${jobId} names no runner`;
    if (!Array.isArray(job.steps) || job.steps.length === 0) return `job ${jobId} has no steps`;
    const invalid = job.steps.findIndex((step) => !isValidStep(asRecord(step)));
    if (invalid >= 0)
      return `job ${jobId}, step ${invalid + 1} is neither one command nor one action`;
  }
  return null;
}

function namesRunner(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0 && value.every(namesRunner);
  const runner = asRecord(value);
  return runner !== null && (namesRunner(runner.group) || namesRunner(runner.labels));
}

function isValidStep(step: Record<string, unknown> | null): boolean {
  if (!step) return false;
  const kinds = [step.run, step.uses].filter((value) => value !== undefined);
  return kinds.length === 1 && typeof kinds[0] === 'string' && kinds[0].trim() !== '';
}

export interface GithubStepRun {
  /** Null when the shell or its syntax is not one the scanner reads. */
  script: ShellScript | null;
  /** Whether the shell stops at the first failing command. */
  failFast: boolean;
  /** Whether it runs at the repository root. */
  atRoot: boolean;
}

/** How one step's `run` executes under the job's and workflow's defaults; null without a `run`. */
export function githubStepRun(
  step: Record<string, unknown>,
  job: Record<string, unknown>,
  workflow: Record<string, unknown>,
): GithubStepRun | null {
  if (typeof step.run !== 'string') return null;
  const defaults = mergeGithubRunDefaults(
    githubRunDefaults(workflow.defaults),
    githubRunDefaults(job.defaults),
  );
  const shell = githubShellSemantics(step.shell ?? defaults.shell, job['runs-on']);
  const readable = shell.supported && defaults.valid;
  return {
    script: readable ? parseShell(step.run) : null,
    failFast: shell.failFast,
    atRoot: githubWorkingDirectoryIsRoot(step['working-directory'] ?? defaults.workingDirectory),
  };
}

/** Whether a script surely stops at the first failing command once it reaches this position. */
export function failFastAt(commands: ShellCommand[], position: number, initial: boolean): boolean {
  const target = commands[position]?.blocks ?? [];
  let failFast = initial;
  for (const command of commands.slice(0, position)) {
    const setting = failFastSetting(command);
    if (setting === null) continue;
    const apart = blocksApart(command, target);
    if (apart.some(({ kind }) => kind === 'subshell')) continue;
    const certain = apart.length === 0 && runsUnconditionally(command);
    failFast = certain ? setting : failFast && setting;
  }
  return failFast;
}

/**
 * The blocks around a command that do not hold the target as well. A function's body runs in the
 * calling shell, so its block sets nothing apart.
 */
function blocksApart({ blocks }: ShellCommand, target: ShellBlock[]): ShellBlock[] {
  return blocks.filter(
    ({ id, kind }) => kind !== 'function' && target.every((block) => block.id !== id),
  );
}

/** Ways to name the directory a step starts in. */
const rootDirectories = new Set([
  '.',
  './',
  '$GITHUB_WORKSPACE',
  '${GITHUB_WORKSPACE}',
  '${{ github.workspace }}',
  '$(git rev-parse --show-toplevel)',
]);

/** Whether the script may have left the directory it started in before it reaches this position. */
export function leftDirectory(commands: ShellCommand[], position: number): boolean {
  const target = commands[position]?.blocks ?? [];
  let moved = false;
  for (const command of commands.slice(0, position)) {
    const wrapped = ['builtin', 'command'].includes(command.words[0] ?? '');
    const [name = '', directory = ''] = command.words.slice(wrapped ? 1 : 0);
    if (!['cd', 'pushd', 'popd'].includes(name)) continue;
    const apart = blocksApart(command, target);
    // A subshell that has ended takes its directory with it.
    if (apart.some(({ kind }) => kind === 'subshell')) continue;
    if (!rootDirectories.has(directory)) moved = true;
    // `.` is wherever the script already is.
    else if (!/^\.\/?$/u.test(directory) && apart.length === 0 && runsUnconditionally(command)) {
      moved = false;
    }
  }
  return moved;
}

/** What a `set` command does to fail-fast mode, or null when it leaves the mode alone. */
function failFastSetting({ words }: ShellCommand): boolean | null {
  if (words[0] !== 'set') return null;
  let setting: boolean | null = null;
  for (const [index, option] of words.entries()) {
    const names = words[index + 1] === 'errexit' && /^[-+][a-z]*o$/u.test(option);
    if (names || /^[-+][a-z]*e/u.test(option)) setting = option.startsWith('-');
  }
  return setting;
}

/** Whether the script fails when this command runs and fails, wherever it stands in the script. */
export function failureEndsStep(
  commands: ShellCommand[],
  position: number,
  failFast: boolean,
): boolean {
  const command = commands[position];
  if (!command || command.negated || command.condition || command.after !== ';') return false;
  // `{ launch; } || true` hides the failure.
  if (command.continued) return false;
  // Nothing waits for a background list, so its failure is lost.
  if (command.blocks.some(({ followedBy }) => followedBy === '&')) return false;
  return position === commands.length - 1 || failFastAt(commands, position, failFast);
}

/** Whether this command always runs and the script fails when it does. */
export function commandFailsStep(
  commands: ShellCommand[],
  position: number,
  failFast: boolean,
): boolean {
  const command = commands[position];
  if (!command || !runsUnconditionally(command)) return false;
  // An inlined function runs in the calling shell; any other block may skip it or hide its failure.
  if (command.blocks.some(({ kind }) => kind !== 'function')) return false;
  return failureEndsStep(commands, position, failFast);
}
