import { CouldNotTestError } from '../errors.ts';
import { runCommand } from '../lab/process.ts';
import { shortText, sleep as realSleep } from '../util/text.ts';
import { RetryableError } from './errors.ts';
import { isRecord } from './json.ts';
import { pushRepository } from './remote-repo.ts';
import { growingWait, isTransientText, retryTransient } from './transient.ts';
import type { Target } from './target.ts';

export interface PullRequest {
  number: number;
  url: string;
}

/** Right after a push GitHub's API can lag and not see the branch yet. Only `pr create` treats these texts as lag. (The same texts also appear when gh asks the wrong repository, so every call names `--repo`.) */
const BRANCH_NOT_SEEN = /sha can.t be blank|ref must be a branch/i;
const ALREADY_EXISTS = /already exists/i;
/** Waits for lag, so that the default tries cover at least two minutes: 135 seconds. */
const LAG_WAITS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];

interface GhFailure {
  /** The shortened text for people. */
  message: string;
  /** The whole stderr or stdout, which decisions are made on. */
  full: string;
  timedOut: boolean;
}

interface GhResult {
  stdout: string;
  failure?: GhFailure;
}

/** A dropped connection is waited out; any other failure is final for this step. */
function failureError(failure: GhFailure): CouldNotTestError {
  return isRetryableFailure(failure) ? new RetryableError(failure.message) : new CouldNotTestError(failure.message);
}

function isRetryableFailure(failure: GhFailure): boolean {
  return failure.timedOut || isTransientText(failure.full);
}

/** The wait before the next try when GitHub lags: the growing wait, but never below the fixed list. */
function lagWait(baseMs: number, tries: number): number {
  const fixed = LAG_WAITS_MS[Math.min(tries, LAG_WAITS_MS.length - 1)] ?? 0;
  return Math.max(growingWait(baseMs, tries), fixed);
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
  let repoLookup: Promise<string[]> | undefined;

  /** `--repo HOST/OWNER/NAME` for the repository the remote pushes to; nothing for a local path. Looked up once; a failed lookup is tried again. */
  function repoArgs(): Promise<string[]> {
    repoLookup ??= pushRepository(target).then(
      (found) => (found.kind === 'hosted' ? ['--repo', found.repo] : []),
      (error: unknown) => {
        repoLookup = undefined;
        throw error;
      },
    );
    return repoLookup;
  }

  async function run(args: string[]): Promise<GhResult> {
    const repo = await repoArgs();
    const result = await runCommand(target.gh.command, {
      args: [...target.gh.args, ...args.slice(0, 2), ...repo, ...args.slice(2)],
      cwd: target.repo,
      env,
      timeoutMs: 120_000,
    });
    if (result.timedOut || result.code !== 0) {
      const full = result.stderr || result.stdout;
      const message = `gh ${args.slice(0, 2).join(' ')} failed: ${shortText(full, 300)}`;
      return { stdout: result.stdout, failure: { message, full, timedOut: result.timedOut } };
    }
    return { stdout: result.stdout };
  }

  async function ghOnce(args: string[]): Promise<string> {
    const result = await run(args);
    if (result.failure !== undefined) throw failureError(result.failure);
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

  /** After a create `gh pr list` can lag too: look again with a growing wait, then try the release again later. */
  async function findAfterCreate(branch: string): Promise<PullRequest> {
    for (let tries = 0; ; tries += 1) {
      const found = await find(branch);
      if (found !== undefined) return found;
      if (tries + 1 >= target.retry.maxTries) {
        throw new RetryableError('gh created a pull request but it cannot be found yet');
      }
      await sleep(lagWait(target.retry.baseMs, tries));
    }
  }

  async function create(input: { branch: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const args = ['pr', 'create', '--head', input.branch, '--base', input.base, '--title', input.title, '--body', input.body];
    for (let tries = 0; ; tries += 1) {
      // An earlier try may have worked after all.
      if (tries > 0) {
        const existing = await find(input.branch);
        if (existing !== undefined) return existing;
      }
      const { failure } = await run(args);
      if (failure === undefined || ALREADY_EXISTS.test(failure.full)) return findAfterCreate(input.branch);
      const lag = BRANCH_NOT_SEEN.test(failure.full);
      if (!lag && !isRetryableFailure(failure)) throw failureError(failure);
      if (tries + 1 >= target.retry.maxTries) throw new RetryableError(failure.message);
      await sleep(lag ? lagWait(target.retry.baseMs, tries) : growingWait(target.retry.baseMs, tries));
    }
  }

  return { find, create };
}
