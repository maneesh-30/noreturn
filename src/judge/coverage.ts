import type { RunData } from '../types.ts';
import { describeRateLimited } from './rate-limit.ts';

/** Plain statements about what was run, and what was not. Never a claim of safety. */
export function describeTested(data: RunData): string[] {
  const probes = data.requests.filter((request) => request.role !== 'start');
  const actions = new Set(probes.map((request) => request.action));
  const checks = new Set(data.checks.map((check) => check.name));
  const lines = [
    `Stages run: ${data.stages.map((stage) => stage.id).join(', ') || 'none'}.`,
    `${probes.length} request(s) sent for ${actions.size} action(s).`,
    `${data.checks.length} must-hold check run(s) for ${checks.size} check(s).`,
  ];
  if (data.writes.length > 0) {
    lines.push(`New-version writes tried, one at a time: ${data.writes.join(', ')}.`);
  }
  return lines;
}

export function describeNotTested(data: RunData): string[] {
  return [
    'Anything not covered by a configured action or must-hold check.',
    'Combinations of writes: each new-version write was tried on its own.',
    'Concurrent requests, load, timing and background jobs.',
    'Data other than the seed values and what the actions wrote.',
    ...data.notes,
    ...describeRateLimited(data.requests),
  ];
}
