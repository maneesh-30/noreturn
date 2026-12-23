import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CouldNotTestError } from '../errors.ts';
import { gitBinary } from '../util/git-binary.ts';
import { describeError, shortText } from '../util/text.ts';
import { RetryableError } from './errors.ts';
import { isTransientText } from './transient.ts';

const execFileAsync = promisify(execFile);

/** Hooks from the target repo are switched off: its files are data, not code we run. */
const BASE_ARGS = ['-c', 'user.name=noreturn', '-c', 'user.email=noreturn@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

function run(cwd: string, args: string[]): Promise<{ stdout: string }> {
  return execFileAsync(gitBinary(), [...BASE_ARGS, ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    return (await run(cwd, args)).stdout.trim();
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const detail = typeof stderr === 'string' && stderr.trim() !== '' ? stderr : describeError(error);
    const message = `git ${args.slice(0, 2).join(' ')} failed: ${shortText(detail, 300)}`;
    throw isTransientText(message) ? new RetryableError(message) : new CouldNotTestError(message);
  }
}

/** True when the command exits 0. Any other result, including a missing ref, is false. */
export async function gitSucceeds(cwd: string, args: string[]): Promise<boolean> {
  try {
    await run(cwd, args);
    return true;
  } catch {
    return false;
  }
}

export async function resolveCommit(repo: string, ref: string): Promise<string> {
  return git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  return gitSucceeds(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
}

/** Stages and commits everything that is not ignored. Returns the commit that is HEAD afterwards. */
export async function commitAll(worktree: string, message: string): Promise<string> {
  await git(worktree, ['add', '-A']);
  if (!(await gitSucceeds(worktree, ['diff', '--cached', '--quiet']))) {
    await git(worktree, ['commit', '-q', '-m', message]);
  }
  return git(worktree, ['rev-parse', 'HEAD']);
}

export async function changedPaths(worktree: string, base: string, head: string): Promise<string[]> {
  const out = (await run(worktree, ['diff', '--name-only', '--no-renames', '-z', base, head])).stdout;
  return out.split('\0').filter((line) => line !== '');
}

async function isBlobIn(worktree: string, rev: string, file: string): Promise<boolean> {
  try {
    return (await git(worktree, ['cat-file', '-t', `${rev}:${file}`])) === 'blob';
  } catch {
    return false;
  }
}

/**
 * Puts every path back to exactly what it is in `base` (added files are removed, deleted files come
 * back), then makes the one commit on top of `base` again. Returns the commit that is HEAD afterwards.
 * Paths are literal: no pattern is expanded. Removals go first, so a file that took the place of a folder
 * (or the other way round) cannot be in the way of a restore.
 */
export async function putPathsBack(worktree: string, base: string, paths: string[], message: string): Promise<string> {
  const known: string[] = [];
  const added: string[] = [];
  for (const file of paths) (await isBlobIn(worktree, base, file) ? known : added).push(file);
  for (const file of added) await git(worktree, ['--literal-pathspecs', 'rm', '-q', '-f', '-r', '--ignore-unmatch', '--', file]);
  for (const file of known) await git(worktree, ['--literal-pathspecs', 'checkout', base, '--', file]);
  await git(worktree, ['reset', '--soft', base]);
  return commitAll(worktree, message);
}

export async function isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  return gitSucceeds(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
}

/** The commit the remote has for a branch, or undefined when it has none. */
export async function remoteHead(repo: string, remote: string, branch: string): Promise<string | undefined> {
  const out = await git(repo, ['ls-remote', '--heads', remote, `refs/heads/${branch}`]);
  const sha = out.trim().split(/[ \t]/, 1)[0];
  return sha === undefined || sha === '' ? undefined : sha;
}
