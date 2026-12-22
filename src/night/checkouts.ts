import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CouldNotTestError } from '../errors.ts';
import { runCommand } from '../lab/process.ts';
import { shortText } from '../util/text.ts';
import { scrubbedEnv, stateSub, type NightContext } from './context.ts';
import { git } from './git.ts';
import { recordWorktree } from './worktrees.ts';

/** Runs the target's `prepare` command in a checkout (install, link, build helpers). */
export async function runPrepare(ctx: NightContext, dir: string): Promise<void> {
  const result = await runCommand(ctx.target.prepare, { cwd: dir, env: scrubbedEnv(ctx), timeoutMs: ctx.target.commandTimeoutMs });
  if (result.timedOut || result.code !== 0) {
    const detail = shortText(`${result.stderr} ${result.stdout}`.slice(-600), 400);
    throw new CouldNotTestError(`The prepare command failed in ${dir}: ${detail}`);
  }
}

/** A prepared, detached checkout of one commit. Reused when it already exists. */
export async function ensureCheckout(ctx: NightContext, sha: string): Promise<string> {
  const dir = stateSub(ctx, 'checkouts', sha.slice(0, 12));
  const marker = `${dir}.prepared`;
  if (!existsSync(path.join(dir, '.git'))) {
    await git(ctx.target.repo, ['worktree', 'prune']);
    rmSync(dir, { recursive: true, force: true });
    await git(ctx.target.repo, ['worktree', 'add', '--detach', dir, sha]);
  }
  recordWorktree(ctx, dir);
  if (!existsSync(marker)) {
    await runPrepare(ctx, dir);
    writeFileSync(marker, sha);
  }
  return dir;
}
