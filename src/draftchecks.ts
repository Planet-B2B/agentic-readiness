import { wildcardMatch } from './authority.js';
import { evaluateCondition, type ConditionResult } from './conditions.js';
import type { HarnessFile } from './harness.js';
import { asRecord } from './records.js';
import { jobNeeds, parseWorkflow, type Workflow } from './runcaps.js';

/**
 * Finds required checks that do not run while a pull request is a draft, the state agents open
 * pull requests in. Only GitHub Actions workflows are read.
 */
export interface DraftSkipReport {
  /** Jobs that skip drafts and produce a required check. */
  issues: string[];
  /** Jobs that skip drafts and produce no check known to be required. */
  others: string[];
  references: string[];
  problems: string[];
}

const pullRequestEvents = ['pull_request', 'pull_request_target'];
const defaultActivityTypes = ['opened', 'reopened', 'synchronize'];
/** What a pull request does while it stays a draft. */
const draftActivity = ['opened', 'synchronize'];

const draftState = 'github.event.pull_request.draft';

/** Why a job does not run on drafts, or a note that its condition could not be decided. */
type DraftSkip = { skips: string } | { undecided: string } | null;

export function draftSkippedChecks(
  files: HarnessFile[],
  requiredChecks: string[],
): DraftSkipReport {
  const report: DraftSkipReport = { issues: [], others: [], references: [], problems: [] };
  for (const file of files) {
    const parsed = parseWorkflow(file);
    if ('problem' in parsed) {
      report.problems.push(parsed.problem);
      continue;
    }
    const { workflow } = parsed;
    if (!pullRequestEvents.some((event) => workflow.triggers.has(event))) continue;
    addSkippedJobs(report, file.path, workflow, requiredChecks);
  }
  return report;
}

function addSkippedJobs(
  report: DraftSkipReport,
  path: string,
  workflow: Workflow,
  requiredChecks: string[],
): void {
  const types = activityTypes(workflow);
  const restart = types.includes('ready_for_review') ? '' : ', and leaving draft does not start it';
  for (const [jobId, job] of workflow.jobs) {
    const skip = draftSkip(workflow, jobId, types, new Set());
    if (skip === null) continue;
    if ('undecided' in skip) {
      report.problems.push(`${path} job "${jobId}" ${skip.undecided}`);
      continue;
    }
    const required = requiredChecks.filter((check) => producesCheck(jobId, job, check));
    const label = `${path} job "${jobId}" ${skip.skips}${restart}`;
    if (required.length === 0) {
      report.others.push(label);
    } else {
      report.issues.push(`required check ${required.join(', ')}: ${label}`);
      report.references.push(path);
    }
  }
}

function activityTypes(workflow: Workflow): string[] {
  const events = asRecord(workflow.on);
  const declared = pullRequestEvents.flatMap((event) => {
    if (!workflow.triggers.has(event)) return [];
    const types = asRecord(events?.[event])?.types;
    if (typeof types === 'string') return [types];
    return Array.isArray(types) ? types.map(String) : defaultActivityTypes;
  });
  return [...new Set(declared)];
}

function draftSkip(
  workflow: Workflow,
  jobId: string,
  types: string[],
  visiting: Set<string>,
): DraftSkip {
  const actions = draftActivity.filter((action) => types.includes(action));
  if (actions.length === 0) {
    return { skips: 'does not start when a pull request is opened or updated' };
  }
  const job = workflow.jobs.get(jobId);
  if (!job || visiting.has(jobId)) return null;
  const states = pullRequestEvents
    .filter((event) => workflow.triggers.has(event))
    .flatMap((event) => actions.map((action) => ({ event, action })));
  const own = conditionOnDrafts(job.if, states, null);
  if (own === 'skipped') return { skips: 'skips draft pull requests' };
  const undecided = {
    undecided: 'reads the draft state in a condition this check could not decide',
  };
  for (const needed of jobNeeds(job)) {
    const upstream = draftSkip(workflow, needed, types, new Set([...visiting, jobId]));
    if (upstream === null) continue;
    const dependent = conditionOnDrafts(job.if, states, needed);
    if (dependent === 'runs') continue;
    if (dependent === 'unknown' || 'undecided' in upstream) return undecided;
    return { skips: `needs job "${needed}", which skips draft pull requests` };
  }
  return own === 'unknown' ? undecided : null;
}

/**
 * What a condition does on every start of the workflow for a draft pull request, optionally after a
 * needed job was skipped. A start that skips the job for other pull requests too says nothing about
 * drafts, and an undecided condition counts as running when it reads nothing that drafts change.
 */
function conditionOnDrafts(
  condition: unknown,
  states: Array<{ event: string; action: string }>,
  skippedJob: string | null,
): ConditionResult {
  const neededResult = skippedJob === null ? null : `needs.${skippedJob.toLowerCase()}.result`;
  const decisive = [draftState, ...(neededResult === null ? [] : [neededResult])];
  let readsDraft = typeof condition === 'string' && /draft/iu.test(condition);
  const results = states.flatMap(({ event, action }): ConditionResult[] => {
    const evaluate = (draft: boolean) => {
      const skipped = draft && neededResult !== null;
      const values = new Map<string, string | boolean>([
        ['github.event_name', event],
        ['github.event.action', action],
        [draftState, draft],
        ...(skipped ? [[neededResult, 'skipped'] as const] : []),
      ]);
      return evaluateCondition(condition, {
        outcome: skipped ? 'skipped' : 'success',
        value: (path) => {
          // A whole object, as in `toJSON(github.event)`, contains the state too.
          readsDraft ||= decisive.some((name) => name === path || name.startsWith(`${path}.`));
          return values.get(path);
        },
      });
    };
    const onDraft = evaluate(true);
    const otherwise = evaluate(false);
    if (onDraft === 'skipped' && otherwise === 'skipped') return [];
    if (onDraft === 'unknown' && otherwise === 'unknown') return [readsDraft ? 'unknown' : 'runs'];
    return [onDraft];
  });
  if (results.length === 0 || results.includes('runs')) return 'runs';
  return results.includes('unknown') ? 'unknown' : 'skipped';
}

/** A matrix job adds its values in brackets, and a reusable workflow adds the called job's name. */
function producesCheck(jobId: string, job: Record<string, unknown>, check: string): boolean {
  const name = typeof job.name === 'string' && job.name.trim() !== '' ? job.name.trim() : jobId;
  const pattern = name.replace(/\$\{\{.*?\}\}/g, '*');
  return [pattern, `${pattern} (*)`, `${pattern} / *`].some((candidate) =>
    wildcardMatch(candidate, check),
  );
}
