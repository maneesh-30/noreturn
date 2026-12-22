import { CouldNotTestError } from '../errors.ts';
import { runCommand } from '../lab/process.ts';
import { shortText, sleep as realSleep } from '../util/text.ts';
import { RetryableError } from './errors.ts';
import { isRecord } from './json.ts';
import { isTransientText, retryTransient } from './transient.ts';
import type { Target } from './target.ts';

export interface PullRequest {
  number: number;
  url: string;
}

/** The pull requests of the target repo. A fake stands in for it in tests. */
export interface PullRequests {
  find(branch: string): Promise<PullRequest | undefined>;
  create(input: { branch: string; base: string; title: string; body: string }): Promise<PullRequest>;
}

export function createGhPullRequests(
  target: Target,
  env: NodeJS.ProcessEnv,
  sleep: (ms: number) => Promise<void> = realSleep,
): PullRequests {
  async function ghOnce(args: string[]): Promise<string> {
    const result = await runCommand(target.gh.command, {
      args: [...target.gh.args, ...args],
      cwd: target.repo,
      env,
      timeoutMs: 120_000,
    });
    if (result.timedOut || result.code !== 0) {
      const message = `gh ${args.slice(0, 2).join(' ')} failed: ${shortText(result.stderr || result.stdout, 300)}`;
      // A dropped connection is waited out; any other failure is final for this step.
      throw result.timedOut || isTransientText(message) ? new RetryableError(message) : new CouldNotTestError(message);
    }
    return result.stdout;
  }

  /** A single failed request is tried again with a growing wait before giving up. */
  function gh(args: string[]): Promise<string> {
    return retryTransient(() => ghOnce(args), {
      baseMs: target.retry.baseMs,
      maxTries: target.retry.maxTries,
      sleep,
      isTransient: (error) => error instanceof RetryableError,
    });
  }

  async function find(branch: string): Promise<PullRequest | undefined> {
    const out = await gh(['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,url', '--limit', '5']);
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new CouldNotTestError('gh pr list did not print JSON');
    }
    const first: unknown = Array.isArray(parsed) ? parsed[0] : undefined;
    if (isRecord(first) && typeof first.number === 'number' && typeof first.url === 'string') {
      return { number: first.number, url: first.url };
    }
    return undefined;
  }

  return {
    find,
    async create(input) {
      await gh(['pr', 'create', '--head', input.branch, '--base', input.base, '--title', input.title, '--body', input.body]);
      const created = await find(input.branch);
      if (created === undefined) throw new CouldNotTestError('gh created a pull request but it cannot be found');
      return created;
    },
  };
}
