import { readFileSync } from 'node:fs';

const contract = readFileSync('.agentic/merge-rules.yaml', 'utf8');
const branch = /^branch: (\S+)$/m.exec(contract)?.[1];
const declared = (/^required_checks: \[(.*)\]$/m.exec(contract)?.[1] ?? '')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean);
const approvals = Number(/^required_approvals: (\d+)$/m.exec(contract)?.[1]);
const response = await fetch(
  `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/branches/${branch}/protection`,
  { headers: { authorization: `Bearer ${process.env.GH_TOKEN}` } },
);
if (!response.ok) {
  console.error('The live branch rules could not be read.');
  process.exit(1);
}
const live = await response.json();
const enforced = new Set(live.required_status_checks?.contexts);
const enforcedApprovals = live.required_pull_request_reviews?.required_approving_review_count ?? 0;

// Name only declared values: the live response is not written to the log.
const drift = declared
  .filter((name) => !enforced.has(name))
  .map((name) => `required check "${name}" is declared but not enforced`);
if (enforced.size + drift.length > declared.length) {
  drift.push('a required check is enforced but not declared');
}
if (approvals !== enforcedApprovals) {
  drift.push(`required approvals do not match the declared ${approvals}`);
}
if (drift.length > 0) {
  console.error(`Branch rules drift on ${branch}:\n${drift.join('\n')}`);
  process.exit(1);
}
