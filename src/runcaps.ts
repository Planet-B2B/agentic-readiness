import { parse } from 'yaml';
import { evaluateCondition, type ConditionResult, type ConditionState } from './conditions.js';
import { failureEndsStep, githubStepRun, invalidWorkflowPart } from './githubrun.js';
import type { HarnessFile, HarnessProviderFiles } from './harness.js';
import { lineLaunches, optionWords, stepLaunches, type AgentLaunch } from './launches.js';
import { asRecord, withNotes } from './records.js';
import { gateResults, gateState, unreadGate, type GateResult } from './roundgate.js';
import type { CheckStatus, RunCapHarness } from './schema.js';
import { inlinedCommands, liveCommands, parseShell, quotedWords } from './shell.js';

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
  /** Notes about CI files and scripts too large to read. */
  unread?: string[];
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

const scriptPrefix = /^(?:\.\/|\$\{?GITHUB_WORKSPACE\}?\/)/u;
const scriptExtensions = ['.sh', '.bash', '.mjs', '.cjs', '.js', '.mts', '.ts', '.py'];

export interface Workflow {
  path: string;
  on: unknown;
  triggers: Set<string>;
  jobs: Map<string, Record<string, unknown>>;
  serialised: boolean;
  /** The whole parsed workflow, for its defaults. */
  document: Record<string, unknown>;
}

interface ResolvedTriggers {
  events: Set<string>;
  unresolved: boolean;
}

interface Launch extends AgentLaunch<RunCapHarness> {
  label: string;
  /** The position of the launching step in its job. */
  stepIndex: number;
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
      if (!steps.some((step) => stepLaunches(step, harnesses).length > 0)) continue;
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
    problems: [...parsed.problems, ...(input.unread ?? []), ...unparsedProviderLaunches(input)],
    references: new Set(),
    unserialised: [],
  };
  const triggers = effectiveTriggers(parsed.workflows);
  let launches = 0;
  for (const workflow of parsed.workflows) {
    const resolved = triggers.get(workflow.path) ?? { events: new Set<string>(), unresolved: true };
    for (const [jobId, job] of workflow.jobs) {
      const steps = jobSteps(job);
      const jobLaunches = steps.flatMap((step, stepIndex) =>
        labelledLaunches(step, stepIndex, input.harnesses),
      );
      if (jobLaunches.length === 0) continue;
      launches += jobLaunches.length;
      findings.references.add(workflow.path);
      const invalid = invalidWorkflowPart(workflow.document);
      if (invalid) {
        findings.problems.push(`${workflow.path} starts an agent but cannot run: ${invalid}`);
        continue;
      }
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

/** A step's launches; each is judged by itself, because a cap on one does not stop another. */
function labelledLaunches(
  step: Record<string, unknown>,
  stepIndex: number,
  harnesses: RunCapHarness[],
): Launch[] {
  const launches = stepLaunches(step, harnesses);
  const label = stepLabel(step, stepIndex);
  return launches.map((launch, position) => ({
    ...launch,
    label: launches.length > 1 ? `${label}, launch ${position + 1}` : label,
    stepIndex,
    step,
  }));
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
  if (!launch.readable) {
    findings.problems.push(`${where} starts ${launch.harness.name} in a script it cannot read`);
  } else if (caps.found.length === 0 && !caps.expression) {
    findings.gaps.push(`${where} starts ${launch.harness.name} with no turn, time or spend cap`);
  }
  const decision = judgeDecision(context, launch, caps, input, findings);
  const gate = context.loop.length > 0 ? judgeRoundGate(context, launch, input, findings) : null;
  if (caps.found.length > 0 && decision && (context.loop.length === 0 || gate)) {
    const rounds = gate ? `, rounds gated by ${gate}` : '';
    findings.met.push(
      `${where} caps ${launch.harness.name} by ${caps.found.join(' and ')}${rounds}, and ${decision} names the decision at the cap`,
    );
  }
}

/** Records the step that names the decision at a launch's cap, or what is wrong when none does. */
function judgeDecision(
  context: JobContext,
  launch: Launch,
  caps: Caps,
  input: RunCapInput,
  findings: Findings,
): string | null {
  const where = `${context.workflow.path} job ${context.jobId}, ${launch.label}`;
  const steps = decisionSteps(context, launch, caps, input.decisionTerms);
  const found = steps.find(({ atCap }) => atCap === 'runs');
  if (found) return found.label;
  const unclear = steps.find(({ atCap }) => atCap === 'unknown');
  if (unclear) {
    findings.problems.push(
      `${where} may end at its cap without a decision, because this check cannot tell whether ${unclear.label} then runs`,
    );
    return null;
  }
  findings.gaps.push(
    `${where} has no later step that runs when the agent fails or is cancelled and names a decision`,
  );
  return null;
}

/** Records a loop-triggered launch's round gate, or what is wrong when none stops it. */
function judgeRoundGate(
  context: JobContext,
  launch: Launch,
  input: RunCapInput,
  findings: Findings,
): string | null {
  const where = `${context.workflow.path} job ${context.jobId}, ${launch.label}`;
  const gates = roundGates(context, launch, input);
  const found = gates.find(({ launch: result }) => result === 'skipped');
  const unclear = gates.find(({ launch: result }) => result === 'unknown');
  if (!found && unclear) {
    findings.problems.push(
      `${where} runs on ${context.loop.join(', ')}, and this check cannot tell whether ${unclear.label} stops it at the round budget`,
    );
    return null;
  }
  if (!found) {
    findings.gaps.push(
      `${where} runs on ${context.loop.join(', ')} without first reading a round count that stops it at a budget with a named decision`,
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

interface Caps {
  found: string[];
  /** A timeout comes from an expression this check does not evaluate. */
  expression: boolean;
  /** The step's own timeout or the launch command stops the run before a job timeout does. */
  endsStep: boolean;
}

function runCaps(job: Record<string, unknown>, launch: Launch): Caps {
  const found: string[] = [];
  let expression = false;
  for (const [owner, value] of [
    ['job', job['timeout-minutes']],
    ['step', launch.step['timeout-minutes']],
  ] as const) {
    if (typeof value === 'number' && value > 0) found.push(`${owner} timeout-minutes ${value}`);
    if (typeof value === 'string' && value.includes('${{')) expression = true;
  }
  const ownCaps = launch.readable ? argumentCapsOf(launch) : [];
  const timeLimit = launch.readable ? launch.timeLimit : null;
  if (timeLimit !== null) found.push('a timeout wrapper');
  found.push(...ownCaps);
  // A time limit that is no shorter than the job's never ends the step, because the job goes first.
  const jobLimit = positiveNumber(job['timeout-minutes']) ?? Infinity;
  const stepLimit = positiveNumber(launch.step['timeout-minutes']) ?? Infinity;
  const endsStep = ownCaps.length > 0 || Math.min(stepLimit, timeLimit ?? Infinity) < jobLimit;
  return { found, expression, endsStep };
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && value > 0 ? value : null;
}

/** The harness cap arguments a launch carries. */
function argumentCapsOf({ harness, words, index, step }: Launch): string[] {
  const caps =
    words === null
      ? actionCaps(harness, step)
      : argumentCaps(optionWords(words, index + 1), harness.cap_arguments);
  return [...new Set(caps)];
}

/** Cap arguments in the action inputs that the adapter says are passed on as arguments. */
function actionCaps(harness: RunCapHarness, step: Record<string, unknown>): string[] {
  const inputs = new Map(
    Object.entries(asRecord(step.with) ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const names = harness.launchers.flatMap(({ argument_inputs: argumentInputs }) => argumentInputs);
  return names.flatMap((name) => {
    const value = inputs.get(name.toLowerCase());
    if (typeof value !== 'string') return [];
    const uncommented = value.replaceAll(/^[\t ]*#.*$/gmu, '');
    return argumentCaps(optionWords(quotedWords(uncommented) ?? [], 0), harness.cap_arguments);
  });
}

function argumentCaps(words: string[], capArguments: string[]): string[] {
  return words.flatMap((word, position) => {
    const separator = word.indexOf('=');
    if (separator > 0 && separator < word.length - 1) {
      return capArguments.includes(word.slice(0, separator)) ? [word.replace('=', ' ')] : [];
    }
    const next = words[position + 1];
    if (!capArguments.includes(word) || !next || next.startsWith('-')) return [];
    return [`${word} ${next}`];
  });
}

interface DecisionStep {
  label: string;
  /** Whether it runs once the cap has ended the agent's run. */
  atCap: ConditionResult;
}

/** One way the job can stand after a cap ended the launch. */
interface CappedRun {
  /** What the status functions and `needs.<job>.result` report. */
  job: 'success' | 'failure' | 'cancelled';
  outcome: 'success' | 'failure' | 'cancelled';
  conclusion: 'success' | 'failure' | 'cancelled';
}

/** Later steps, and jobs that need this one, that name a decision. */
function decisionSteps(
  context: JobContext,
  launch: Launch,
  caps: Caps,
  terms: string[],
): DecisionStep[] {
  const endings = cappedRuns(context, launch, caps);
  const names = (step: Record<string, unknown>) => mentions(liveText(step), terms);
  const later = context.steps.flatMap((step, index) => {
    if (index <= launch.stepIndex || !names(step)) return [];
    const atCap = effectAtCap(endings, (run) =>
      evaluateCondition(step.if, sameJobState(run, launch.step)),
    );
    return [{ label: stepLabel(step, index), atCap }];
  });
  const dependent = [...context.workflow.jobs].flatMap(([jobId, job]) => {
    const deciding = jobSteps(job).filter(names);
    if (!jobNeeds(job).includes(context.jobId) || deciding.length === 0) return [];
    const result = `needs.${context.jobId.toLowerCase()}.result`;
    const effects = deciding.map((step) =>
      effectAtCap(endings, (run) =>
        neededEffect(job.if, step.if, {
          outcome: run.job,
          value: (path) => (path === result ? run.job : undefined),
        }),
      ),
    );
    return effects.map((atCap) => ({ label: `job ${jobId}`, atCap }));
  });
  return [...later, ...dependent];
}

/**
 * Every way each cap can leave the job. A job timeout alone ends as a failure or a cancellation,
 * and the scanner cannot tell which; a cap on the launch fails its step, unless the script or
 * `continue-on-error` hides that.
 */
function cappedRuns(context: JobContext, launch: Launch, caps: Caps): CappedRun[][] {
  const failed: CappedRun = { job: 'failure', outcome: 'failure', conclusion: 'failure' };
  const cancelled: CappedRun = { job: 'cancelled', outcome: 'cancelled', conclusion: 'cancelled' };
  if (!caps.endsStep) return [[failed, cancelled]];
  const allowed: CappedRun = { job: 'success', outcome: 'failure', conclusion: 'success' };
  const hidden: CappedRun = { job: 'success', outcome: 'success', conclusion: 'success' };
  const continueOnError = launch.step['continue-on-error'] ?? false;
  const reported = continueOnError === true ? [allowed] : [failed];
  if (typeof continueOnError !== 'boolean') reported.push(allowed);
  if (!launchFailsStep(context, launch)) reported.push(hidden);
  const jobTimeout = caps.found.some((cap) => cap.startsWith('job '));
  return jobTimeout ? [reported, [cancelled]] : [reported];
}

/** Whether the step fails when the harness stops at a cap and reports it by its exit status. */
function launchFailsStep(context: JobContext, launch: Launch): boolean {
  if (launch.words === null || 'timeout-minutes' in launch.step) return true;
  const run = githubStepRun(launch.step, context.job, context.workflow.document);
  if (!run?.script) return false;
  const commands = inlinedCommands(run.script);
  const position = commands.findIndex(({ text }) => text === launch.command);
  return failureEndsStep(commands, position, run.failFast);
}

/** Runs when it runs after any of the caps; each cap is judged over every way it can end. */
function effectAtCap(
  endings: CappedRun[][],
  effect: (run: CappedRun) => ConditionResult,
): ConditionResult {
  const effects = endings.map((runs) => agreed(runs.map(effect)));
  if (effects.includes('runs')) return 'runs';
  return effects.includes('unknown') ? 'unknown' : 'skipped';
}

function sameJobState(run: CappedRun, step: Record<string, unknown>): ConditionState {
  const reference = typeof step.id === 'string' ? `steps.${step.id.toLowerCase()}` : null;
  const values = new Map(
    reference
      ? [
          [`${reference}.outcome`, run.outcome],
          [`${reference}.conclusion`, run.conclusion],
        ]
      : [],
  );
  return { outcome: run.job, value: (path) => values.get(path) };
}

interface RoundGate {
  label: string;
  step: Record<string, unknown>;
  /** What the launch does once the gate has reached the round budget. */
  launch: ConditionResult;
}

/** Earlier unconditional steps, in this job or one it needs, that count rounds and name a decision. */
function roundGates(context: JobContext, launch: Launch, input: RunCapInput): RoundGate[] {
  const direct = (path: string) => path;
  const sameJob = context.steps.slice(0, launch.stepIndex).flatMap((step, index) => {
    const results = gateStepResults(step, context.job, context.workflow, input);
    if (!results) return [];
    const reference = typeof step.id === 'string' ? `steps.${step.id.toLowerCase()}` : null;
    const effects = results.map((result) =>
      evaluateCondition(launch.step.if, gateState(result, reference, direct)),
    );
    return [{ label: stepLabel(step, index), step, launch: agreed(effects) }];
  });
  const needed = jobNeeds(context.job).flatMap((jobId) => {
    const job = context.workflow.jobs.get(jobId) ?? {};
    return jobSteps(job).flatMap((step) => {
      const results = gateStepResults(step, job, context.workflow, input);
      if (!results) return [];
      const outputs = (name: string) => mappedOutput(job, step, name);
      const effects = results.map((result) => {
        const state = gateState(result, `needs.${jobId.toLowerCase()}`, outputs);
        return neededEffect(context.job.if, launch.step.if, state);
      });
      return [{ label: `job ${jobId}`, step, launch: agreed(effects) }];
    });
  });
  return [...sameJob, ...needed];
}

/** Whether a step runs when the job it depends on ended in this state: its own job must run too. */
function neededEffect(
  jobCondition: unknown,
  stepCondition: unknown,
  state: ConditionState,
): ConditionResult {
  const jobRuns = evaluateCondition(jobCondition, state);
  if (jobRuns === 'skipped') return 'skipped';
  const stepRuns = evaluateCondition(stepCondition, { ...state, outcome: 'success' });
  if (stepRuns === 'skipped') return 'skipped';
  return jobRuns === 'runs' && stepRuns === 'runs' ? 'runs' : 'unknown';
}

function agreed(effects: ConditionResult[]): ConditionResult {
  const [first = 'unknown', ...others] = effects;
  return others.every((effect) => effect === first) ? first : 'unknown';
}

/** The step output a job output passes on unchanged, if it comes from this step. */
function mappedOutput(
  job: Record<string, unknown>,
  step: Record<string, unknown>,
  name: string,
): string | null {
  const entry = Object.entries(asRecord(job.outputs) ?? {}).find(
    ([output]) => output.toLowerCase() === name,
  );
  if (!entry || typeof entry[1] !== 'string' || typeof step.id !== 'string') return null;
  const source = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}$/u.exec(entry[1].trim());
  if (source?.[1]?.toLowerCase() !== step.id.toLowerCase()) return null;
  return source[2]?.toLowerCase() ?? null;
}

/**
 * How a step that always runs ends once its round budget is reached, or null when it does not both
 * count rounds and act on a named decision.
 */
function gateStepResults(
  step: Record<string, unknown>,
  job: Record<string, unknown>,
  workflow: Workflow,
  input: RunCapInput,
): GateResult[] | null {
  if (step.if !== undefined) return null;
  const continueOnError = step['continue-on-error'];
  if (continueOnError !== undefined && continueOnError !== false) return null;
  const text = [
    liveText(step),
    ...stepScripts(step).map((path) => scriptText(path, input.scripts.get(path) ?? '')),
  ].join('\n');
  if (!mentions(text, input.roundTerms) || !mentions(text, input.decisionTerms)) return null;
  const run = githubStepRun(step, job, workflow.document);
  // A step that starts elsewhere does not run the tracked script its command seems to name.
  if (!run?.script || !run.atRoot) return unreadGate;
  const variables = new Map(
    Object.entries(asRecord(step.env) ?? {}).flatMap(([name, value]) =>
      typeof value === 'string' && !value.includes('${{') ? [[name, value] as const] : [],
    ),
  );
  const results = gateResults({
    script: run.script,
    failFast: run.failFast,
    variables,
    scripts: input.scripts,
    scriptPath,
    namesDecision: (candidate) => mentions(candidate, input.decisionTerms),
  });
  return results.length > 0 ? results : null;
}

/** What a step's commands and inputs say, without shell comments and code that never runs. */
function liveText(step: Record<string, unknown>): string {
  const inputs = Object.values(asRecord(step.with) ?? {}).filter(
    (value): value is string => typeof value === 'string',
  );
  const run = typeof step.run === 'string' ? shellText(step.run) : '';
  return [run, ...inputs].join('\n');
}

function scriptText(path: string, text: string): string {
  return /\.(?:ba)?sh$/iu.test(path) ? shellText(text) : text;
}

function shellText(text: string): string {
  const script = parseShell(text);
  return script
    ? liveCommands(script)
        .map((command) => command.text)
        .join('\n')
    : text;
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
      document: root,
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
    .filter(({ text }) => lineLaunches(text, input.harnesses).length > 0)
    .map(({ path }) => `${path} starts an agent through a CI provider this check does not parse`);
}
