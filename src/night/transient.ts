/**
 * Failures that come from the connection or the provider, not from the work itself. Such a failure
 * is waited out and tried again; it never uses up an attempt and never counts as a failed release.
 */
const TRANSIENT = new RegExp(
  [
    'usage limit',
    'limit reached',
    'rate limit',
    'too many requests',
    'quota',
    'out of (?:extra )?usage',
    'provider stream failed',
    'stopped before it answered',
    'reconnect',
    'connection error',
    'unable to connect',
    'connection (?:reset|refused|closed|timed out)',
    'did not answer within',
    'overloaded',
    'socket hang up',
    'temporar(?:y|ily) unavailable',
    'could not resolve host',
    'remote end hung up',
    'early eof',
    'rpc failed',
    'dial tcp',
    'tls handshake',
    'no such host',
    'HTTP (?:429|500|502|503|504)',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EPIPE',
  ].join('|'),
  'i',
);

export function isTransientText(text: string): boolean {
  return TRANSIENT.test(text);
}

/** 1x, 2x, 4x, 8x the base, then 12x: a growing wait that does not grow without end. */
export function growingWait(baseMs: number, waitsSoFar: number): number {
  return Math.min(baseMs * 2 ** Math.min(waitsSoFar, 10), baseMs * 12);
}

/** Runs `work` again after a growing wait while it fails with a transient error. */
export async function retryTransient<T>(
  work: () => Promise<T>,
  options: { baseMs: number; maxTries: number; sleep: (ms: number) => Promise<void>; isTransient: (error: unknown) => boolean },
): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await work();
    } catch (error) {
      if (tries + 1 >= options.maxTries || !options.isTransient(error)) throw error;
      await options.sleep(growingWait(options.baseMs, tries));
    }
  }
}
