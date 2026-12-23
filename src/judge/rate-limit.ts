import type { RequestRecord } from '../types.ts';

/** The reason given for every request that the app's own rate limit answered. */
export const RATE_LIMIT_REASON = "the app's own rate limit answered (429)";

/** A 429 that the config did not expect. It says nothing about the code: the request was not tested. */
export const isRateLimited = (request: Pick<RequestRecord, 'status' | 'ok'>): boolean => request.status === 429 && !request.ok;

/** The requests of a run that the app's rate limit answered. */
export const rateLimitedRequests = (requests: RequestRecord[]): RequestRecord[] => requests.filter(isRateLimited);

/** True when a check ended as "could not test" only because requests met the app's rate limit. */
export const isRateLimitStop = (result: { outcome: string; error?: string }): boolean =>
  result.outcome === 'could-not-test' && (result.error ?? '').includes(RATE_LIMIT_REASON);

/** One line per action, version and stage: what was not tested because of a 429. */
export function describeRateLimited(requests: RequestRecord[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const request of rateLimitedRequests(requests)) {
    const line = `Action "${request.action}" (${request.version}) in stage ${request.stage}: ${RATE_LIMIT_REASON}.`;
    if (!seen.has(line)) lines.push(line);
    seen.add(line);
  }
  return lines;
}

/** One clear line that names the affected actions, or undefined when nothing was answered with 429. */
export function rateLimitWarning(requests: RequestRecord[]): string | undefined {
  const names = [...new Set(rateLimitedRequests(requests).map((request) => request.action))];
  if (names.length === 0) return undefined;
  return `Not tested: ${names.join(', ')}: ${RATE_LIMIT_REASON}. This is not a pass and not a break.`;
}
