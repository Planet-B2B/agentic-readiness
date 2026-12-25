import { readFileSync } from 'node:fs';

const byName = (left, right) => left.localeCompare(right);
const contract = readFileSync('.agentic/merge-rules.yaml', 'utf8');
const branch = /^branch: (\S+)$/m.exec(contract)?.[1];
const declared = (/^required_checks: \[(.*)\]$/m.exec(contract)?.[1] ?? '')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean)
  .sort(byName);
const approvals = Number(/^required_approvals: (\d+)$/m.exec(contract)?.[1]);
const response = await fetch(
  `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/branches/${branch}/protection`,
  { headers: { authorization: `Bearer ${process.env.GH_TOKEN}` } },
);
if (!response.ok) {
  console.error(`Branch rules could not be read: HTTP ${response.status}`);
  process.exit(1);
}
const live = await response.json();
const enforced = [...(live.required_status_checks?.contexts ?? [])].sort(byName);
const enforcedApprovals = live.required_pull_request_reviews?.required_approving_review_count ?? 0;
const drift = [];
if (declared.join() !== enforced.join()) {
  drift.push(`required checks: declared ${declared.join(', ')}, enforced ${enforced.join(', ')}`);
}
if (approvals !== enforcedApprovals) {
  drift.push(`required approvals: declared ${approvals}, enforced ${enforcedApprovals}`);
}
if (drift.length > 0) {
  console.error(`Branch rules drift on ${branch}:\n${drift.join('\n')}`);
  process.exit(1);
}
