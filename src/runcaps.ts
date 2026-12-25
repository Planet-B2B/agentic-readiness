import { parse } from 'yaml';
import {
  actionLaunch,
  asRecord,
  launchMatch,
  withNotes,
  type HarnessFile,
  type HarnessProviderFiles,
} from './harness.js';
import type { CheckStatus, RunCapHarness } from './schema.js';

/**
 * Read-only structural analysis for the `run-caps` facet of `harness_config`. It parses tracked CI
 * workflows, finds the steps that start an agent harness, and checks that each run is capped, that a
 * run stopped at its cap ends in a named decision, and that a run started by review activity reads a
 * round count first and stops at a budget. Nothing is executed; unsupported shapes fail closed.
 */

export interface RunCapInput {
  harnesses: RunCapHarness[];
  providers: HarnessProviderFiles[];
  /** Tracked scripts that workflow steps run, by repository path. */
  scripts: Map<string, string>;
  roundTerms: string[];
  decisionTerms: string[];
}

export interface RunCapResult {
  status: CheckStatus;
  summary: string;
  references: string[];
  enforcement?: 'harness-enforced';
}

/**
 * GitHub events that review or check activity on a pull request raises. An agent started by one of
 * them can run again on every round, so each such run needs a round gate as well as a cap.
 */
const loopEvents = new Set([
  'check_run',
  'check_suite',
  'issue_comment',
  'pull_request_review',
  'pull_request_review_comment',
  'workflow_run',
]);

const conditionalRun = /\b(?:always|cancelled|failure)\(\)/u;
const nonZeroExit = /\bexit[\s(]+[1-9]/u;
const durationToken = /^\d+(?:\.\d+)?[smhd]?$/u;
const scriptPrefix = /^(?:\.\/|\$\{?GITHUB_WORKSPACE\}?\/)/u;
const scriptExtensions = ['.sh', '.bash', '.mjs', '.cjs', '.js', '.mts', '.ts', '.py'];

export interface Workflow {
  path: string;
  on: unknown;
  triggers: Set<string>;
  jobs: Map<string, Record<string, unknown>>;
  serialised: boolean;
}

interface ResolvedTriggers {
  events: Set<string>;
  unresolved: boolean;
}

interface Launch {
  harness: RunCapHarness;
  label: string;
  index: number;
  step: Record<string, unknown>;
}

interface JobContext {
  workflow: Workflow;
  jobId: string;
  job: Record<string, unknown>;
  steps: Record<string, unknown>[];
  loop: string[];
}

interface Findings {
  met: string[];
  gaps: string[];
  problems: string[];
  references: Set<string>;
  unserialised: string[];
}

/** The tracked scripts the workflow steps around an agent launch run, so they can be read first. */
export function runCapScriptPaths(
  providers: HarnessProviderFiles[],
  harnesses: RunCapHarness[],
): string[] {
  const paths = new Set<string>();
  for (const workflow of githubWorkflows(providers).workflows) {
    for (const [, job] of workflow.jobs) {
      const steps = jobSteps(job);
      if (!steps.some((step) => stepLaunch(step, harnesses))) continue;
      for (const step of [...steps, ...neededSteps(workflow, job)]) {
        stepScripts(step).forEach((path) => paths.add(path));
      }
    }
  }
  return [...paths];
}

/** Judges RES-005's repository side: every CI agent run capped, decided at its cap, round-gated. */
export function evaluateRunCaps(input: RunCapInput): RunCapResult {
  const parsed = githubWorkflows(input.providers);
  const findings: Findings = {
    met: [],
    gaps: [],
    problems: [...parsed.problems, ...unparsedProviderLaunches(input)],
    references: new Set(),
    unserialised: [],
  };
  const triggers = effectiveTriggers(parsed.workflows);
  let launches = 0;
  for (const workflow of parsed.workflows) {
    const resolved = triggers.get(workflow.path) ?? { events: new Set<string>(), unresolved: true };
    for (const [jobId, job] of workflow.jobs) {
      const steps = jobSteps(job);
      const jobLaunches = steps.flatMap((step, index) => {
        const harness = stepLaunch(step, input.harnesses);
        return harness ? [{ harness, label: stepLabel(step, index), index, step }] : [];
      });
      if (jobLaunches.length === 0) continue;
      launches += jobLaunches.length;
      findings.references.add(workflow.path);
      if (resolved.unresolved) {
        findings.problems.push(
          `${workflow.path} is a reusable workflow that starts an agent, and no tracked workflow calls it, so the events that start it are unknown`,
        );
        continue;
      }
      const context: JobContext = {
        workflow,
        jobId,
        job,
        steps,
        loop: [...resolved.events]
          .filter((event) => loopEvents.has(event))
          .sort((left, right) => left.localeCompare(right)),
      };
      for (const launch of jobLaunches) judgeLaunch(context, launch, input, findings);
    }
  }
  return runCapOutcome(launches, findings);
}

function runCapOutcome(launches: number, findings: Findings): RunCapResult {
  const references = [...findings.references];
  if (launches === 0 && findings.problems.length > 0) {
    return {
      status: 'unknown',
      summary: withNotes(
        'No agent harness launch was found in the CI configuration this check could read',
        findings.problems,
      ),
      references,
    };
  }
  if (launches === 0) {
    return {
      status: 'not_met',
      summary:
        'No tracked CI workflow starts an agent harness, so the repository shows no run caps; platform evidence can show caps on agent runs started elsewhere',
      references,
    };
  }
  if (findings.gaps.length > 0 || findings.problems.length > 0) {
    return {
      status: findings.gaps.length > 0 ? 'not_met' : 'unknown',
      summary: withNotes('Not every CI agent run is capped, decided at its cap and round-gated', [
        ...findings.gaps,
        ...findings.problems,
      ]),
      references,
      enforcement: 'harness-enforced',
    };
  }
  const caveat =
    findings.unserialised.length > 0
      ? `. Runs are not serialised per pull request in ${findings.unserialised.join(', ')}, so two rounds can read the same count`
      : '';
  return {
    status: 'met',
    summary: `${withNotes('Every CI agent run is capped and ends in a named decision', findings.met)}${caveat}`,
    references,
    enforcement: 'harness-enforced',
  };
}

function judgeLaunch(
  context: JobContext,
  launch: Launch,
  input: RunCapInput,
  findings: Findings,
): void {
  const where = `${context.workflow.path} job ${context.jobId}, ${launch.label}`;
  const caps = runCaps(context.job, launch);
  if (caps.expression) {
    findings.problems.push(
      `${where} sets timeout-minutes from an expression this check does not evaluate`,
    );
  }
  if (caps.found.length === 0 && !caps.expression) {
    findings.gaps.push(`${where} starts ${launch.harness.name} with no turn, time or spend cap`);
  }
  const decision = decisionAtCap(context, launch.index, input.decisionTerms);
  if (!decision) {
    findings.gaps.push(
      `${where} has no later step that runs when the agent fails or is cancelled and names a decision`,
    );
  }
  const gate = context.loop.length > 0 ? judgeRoundGate(context, launch, input, findings) : null;
  if (caps.found.length > 0 && decision && (context.loop.length === 0 || gate)) {
    const rounds = gate ? `, rounds gated by ${gate}` : '';
    findings.met.push(
      `${where} caps ${launch.harness.name} by ${caps.found.join(' and ')}${rounds}, and ${decision} names the decision at the cap`,
    );
  }
}

/** Records a loop-triggered launch's round gate, or the gap when it has none. */
function judgeRoundGate(
  context: JobContext,
  launch: Launch,
  input: RunCapInput,
  findings: Findings,
): string | null {
  const found = roundGate(context, launch, input);
  if (!found) {
    findings.gaps.push(
      `${context.workflow.path} job ${context.jobId}, ${launch.label} runs on ${context.loop.join(', ')} without first reading a round count that stops it at a budget with a named decision`,
    );
    return null;
  }
  for (const path of stepScripts(found.step)) {
    if (input.scripts.has(path)) findings.references.add(path);
  }
  if (!context.workflow.serialised && !('concurrency' in context.job)) {
    findings.unserialised.push(context.workflow.path);
  }
  return found.label;
}

function runCaps(
  job: Record<string, unknown>,
  launch: Launch,
): { found: string[]; expression: boolean } {
  const found: string[] = [];
  let expression = false;
  for (const [owner, value] of [
    ['job', job['timeout-minutes']],
    ['step', launch.step['timeout-minutes']],
  ] as const) {
    if (typeof value === 'number' && value > 0) found.push(`${owner} timeout-minutes ${value}`);
    if (typeof value === 'string' && value.includes('${{')) expression = true;
  }
  found.push(...commandCaps(launch));
  return { found, expression };
}

/** Caps the launch command itself carries: a `timeout` wrapper or a harness cap argument. */
function commandCaps(launch: Launch): string[] {
  const caps: string[] = [];
  const capArguments = launch.harness.cap_arguments;
  if (actionLaunch(launch.step, [launch.harness])) {
    const inputs = asRecord(launch.step.with) ?? {};
    for (const value of Object.values(inputs)) {
      if (typeof value !== 'string') continue;
      caps.push(...argumentCaps(value.trim().split(/\s+/u), 0, capArguments));
    }
    return [...new Set(caps)];
  }
  if (typeof launch.step.run !== 'string') return caps;
  for (const line of joinedLines(launch.step.run)) {
    const match = launchMatch(line, [launch.harness]);
    if (!match) continue;
    const wrapper = match.tokens
      .slice(0, match.index)
      .findIndex((token) => (token.split('/').pop() ?? token) === 'timeout');
    if (
      wrapper >= 0 &&
      match.tokens.slice(wrapper + 1, match.index).some((token) => durationToken.test(token))
    ) {
      caps.push('a timeout wrapper');
    }
    caps.push(...argumentCaps(match.tokens, match.index + 1, capArguments));
  }
  return [...new Set(caps)];
}

function argumentCaps(tokens: string[], from: number, capArguments: string[]): string[] {
  const caps: string[] = [];
  tokens.slice(from).forEach((token, offset) => {
    for (const argument of capArguments) {
      const next = tokens[from + offset + 1];
      if (token.startsWith(`${argument}=`) && token.length > argument.length + 1) {
        caps.push(token.replace('=', ' '));
      } else if (token === argument && next !== undefined && !next.startsWith('-')) {
        caps.push(`${argument} ${next}`);
      }
    }
  });
  return caps;
}

/** A later step, or a job that needs this one, that runs on failure or cancellation and names a decision. */
function decisionAtCap(context: JobContext, launchIndex: number, terms: string[]): string | null {
  const step = context.steps
    .slice(launchIndex + 1)
    .find((candidate) => runsOnFailure(candidate.if) && mentions(stepText(candidate), terms));
  if (step) return stepLabel(step, context.steps.indexOf(step));
  for (const [jobId, job] of context.workflow.jobs) {
    if (!jobNeeds(job).includes(context.jobId) || !runsOnFailure(job.if)) continue;
    if (jobSteps(job).some((candidate) => mentions(stepText(candidate), terms))) {
      return `job ${jobId}`;
    }
  }
  return null;
}

function runsOnFailure(condition: unknown): boolean {
  return typeof condition === 'string' && conditionalRun.test(condition);
}

/** An unconditional earlier step, in this job or one it needs, that counts rounds and stops the launch. */
function roundGate(
  context: JobContext,
  launch: Launch,
  input: RunCapInput,
): { label: string; step: Record<string, unknown> } | null {
  const launchCondition = typeof launch.step.if === 'string' ? launch.step.if : '';
  const sameJob = context.steps
    .slice(0, launch.index)
    .find(
      (step) =>
        isRoundGate(step, input) &&
        stopsLaunch(
          step,
          launchCondition,
          typeof step.id === 'string' ? `steps.${step.id}.` : null,
          input,
        ),
    );
  if (sameJob) return { label: stepLabel(sameJob, context.steps.indexOf(sameJob)), step: sameJob };
  const jobCondition = typeof context.job.if === 'string' ? context.job.if : '';
  for (const needed of jobNeeds(context.job)) {
    const gate = jobSteps(context.workflow.jobs.get(needed) ?? {}).find((step) =>
      isRoundGate(step, input),
    );
    if (gate && stopsLaunch(gate, jobCondition, `needs.${needed}.`, input)) {
      return { label: `job ${needed}`, step: gate };
    }
  }
  return null;
}

/** A step that always runs and whose text, or the script it runs, counts rounds and names a decision. */
function isRoundGate(step: Record<string, unknown>, input: RunCapInput): boolean {
  if (step.if !== undefined) return false;
  const continueOnError = step['continue-on-error'];
  if (continueOnError !== undefined && continueOnError !== false) return false;
  const text = gateText(step, input.scripts);
  return mentions(text, input.roundTerms) && mentions(text, input.decisionTerms);
}

/**
 * A gate stops the launch when the launch's condition reads the gate's result, or when the gate
 * exits non-zero and the launch has no condition that runs it after a failure.
 */
function stopsLaunch(
  gate: Record<string, unknown>,
  condition: string,
  reference: string | null,
  input: RunCapInput,
): boolean {
  if (reference !== null && condition.includes(reference)) return true;
  return exitsNonZero(gate, input.scripts) && !conditionalRun.test(condition);
}

function exitsNonZero(step: Record<string, unknown>, scripts: Map<string, string>): boolean {
  return nonZeroExit.test(gateText(step, scripts));
}

function gateText(step: Record<string, unknown>, scripts: Map<string, string>): string {
  const own = stepText(step);
  const called = stepScripts(step).flatMap((path) => {
    const text = scripts.get(path);
    return text === undefined ? [] : [text];
  });
  return [own, ...called].join('\n');
}

function stepText(step: Record<string, unknown>): string {
  const inputs = Object.values(asRecord(step.with) ?? {}).filter(
    (value): value is string => typeof value === 'string',
  );
  return [typeof step.run === 'string' ? step.run : '', ...inputs].join('\n');
}

function stepScripts(step: Record<string, unknown>): string[] {
  if (typeof step.run !== 'string') return [];
  const paths = step.run
    .split(/\s+/u)
    .map((token) => token.replace(/^['"]|['"]$/g, ''))
    .flatMap((token) => {
      const path = scriptPath(token);
      return path ? [path] : [];
    });
  return [...new Set(paths)];
}

/** A repository-relative script path a command names, or null for anything else. */
function scriptPath(token: string): string | null {
  const path = token.replace(scriptPrefix, '');
  if (!/^[\w./-]+$/u.test(path)) return null;
  if (!scriptExtensions.some((extension) => path.endsWith(extension))) return null;
  const segments = path.split('/');
  return segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ? null
    : path;
}

function mentions(text: string, terms: string[]): boolean {
  return terms.some((term) => termExpression(term).test(text));
}

function termExpression(term: string): RegExp {
  const parts = term
    .trim()
    .split(/\s+/u)
    .map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
  const separator = String.raw`[\s_-]+`;
  return new RegExp(String.raw`\b${parts.join(separator)}\b`, 'iu');
}

function stepLaunch(
  step: Record<string, unknown>,
  harnesses: RunCapHarness[],
): RunCapHarness | null {
  const action = actionLaunch(step, harnesses);
  if (action) return action;
  if (typeof step.run !== 'string') return null;
  for (const line of joinedLines(step.run)) {
    const match = launchMatch(line, harnesses);
    if (match) return match.harness;
  }
  return null;
}

/** Shell lines with backslash continuations joined, so a cap argument on a later line still counts. */
function joinedLines(run: string): string[] {
  return run.replace(/\\\r?\n/gu, ' ').split(/\r?\n/u);
}

function stepLabel(step: Record<string, unknown>, index: number): string {
  return typeof step.name === 'string' ? `step "${step.name.trim()}"` : `step ${index + 1}`;
}

function jobSteps(job: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(job.steps)) return [];
  return job.steps.flatMap((step) => {
    const record = asRecord(step);
    return record ? [record] : [];
  });
}

export function jobNeeds(job: Record<string, unknown>): string[] {
  if (typeof job.needs === 'string') return [job.needs];
  if (Array.isArray(job.needs)) {
    return job.needs.filter((need): need is string => typeof need === 'string');
  }
  return [];
}

function neededSteps(workflow: Workflow, job: Record<string, unknown>): Record<string, unknown>[] {
  return jobNeeds(job).flatMap((needed) => {
    const neededJob = workflow.jobs.get(needed);
    return neededJob ? jobSteps(neededJob) : [];
  });
}

function githubWorkflows(providers: HarnessProviderFiles[]): {
  workflows: Workflow[];
  problems: string[];
} {
  const workflows: Workflow[] = [];
  const problems: string[] = [];
  for (const file of providers.find(({ id }) => id === 'github-actions')?.files ?? []) {
    const parsed = parseWorkflow(file);
    if ('problem' in parsed) problems.push(parsed.problem);
    else workflows.push(parsed.workflow);
  }
  return { workflows, problems };
}

export function parseWorkflow(file: HarnessFile): { workflow: Workflow } | { problem: string } {
  let document: unknown;
  try {
    document = parse(file.text, { maxAliasCount: 50 });
  } catch {
    return { problem: `${file.path} is not valid YAML` };
  }
  const root = asRecord(document) ?? {};
  const jobs = new Map<string, Record<string, unknown>>();
  for (const [jobId, job] of Object.entries(asRecord(root.jobs) ?? {})) {
    const record = asRecord(job);
    if (record) jobs.set(jobId, record);
  }
  return {
    workflow: {
      path: file.path,
      on: root.on,
      triggers: workflowTriggers(root.on),
      jobs,
      serialised: root.concurrency !== undefined,
    },
  };
}

function workflowTriggers(value: unknown): Set<string> {
  if (typeof value === 'string') return new Set([value]);
  if (Array.isArray(value)) {
    return new Set(value.filter((event): event is string => typeof event === 'string'));
  }
  return new Set(Object.keys(asRecord(value) ?? {}));
}

/**
 * The events that start each workflow. A reusable workflow inherits the events of the tracked
 * workflows that call it; one that no tracked workflow calls is unresolved.
 */
function effectiveTriggers(workflows: Workflow[]): Map<string, ResolvedTriggers> {
  const resolved = new Map<string, ResolvedTriggers>();
  const resolve = (workflow: Workflow, visiting: Set<string>): ResolvedTriggers => {
    const known = resolved.get(workflow.path);
    if (known) return known;
    const events = new Set([...workflow.triggers].filter((event) => event !== 'workflow_call'));
    let unresolved = false;
    if (workflow.triggers.has('workflow_call')) {
      const callers = workflows.filter(
        (caller) =>
          caller.path !== workflow.path &&
          !visiting.has(caller.path) &&
          [...caller.jobs.values()].some(
            ({ uses }) =>
              typeof uses === 'string' &&
              uses.replace(/^[.$]\//u, '').split('@')[0] === workflow.path,
          ),
      );
      if (callers.length === 0 && events.size === 0) unresolved = true;
      for (const caller of callers) {
        const inherited: ResolvedTriggers = resolve(caller, new Set([...visiting, workflow.path]));
        inherited.events.forEach((event) => events.add(event));
        unresolved ||= inherited.unresolved;
      }
    }
    const entry: ResolvedTriggers = { events, unresolved };
    resolved.set(workflow.path, entry);
    return entry;
  };
  workflows.forEach((workflow) => resolve(workflow, new Set([workflow.path])));
  return resolved;
}

function unparsedProviderLaunches(input: RunCapInput): string[] {
  return input.providers
    .filter(({ id }) => id !== 'github-actions')
    .flatMap(({ files }) => files)
    .filter(({ text }) => joinedLines(text).some((line) => launchMatch(line, input.harnesses)))
    .map(({ path }) => `${path} starts an agent through a CI provider this check does not parse`);
}
