import { existsSync } from 'node:fs';
import path from 'node:path';
import { runCommand } from '../lab/process.ts';
import { shortText } from '../util/text.ts';
import { scrubbedEnv, stateSub, type NightContext } from './context.ts';
import { isRecord } from './json.ts';
import { readJsonSync, writeJsonSync } from './state.ts';

const FILE = 'worktrees.json';

/** The worktrees this state folder made. Nothing else is ever cleaned. */
export function recordedWorktrees(ctx: NightContext): string[] {
  const value = readJsonSync(stateSub(ctx, FILE));
  return isRecord(value) && Array.isArray(value.dirs) ? value.dirs.filter((dir): dir is string => typeof dir === 'string') : [];
}

export function recordWorktree(ctx: NightContext, dir: string): void {
  const known = recordedWorktrees(ctx);
  if (!known.includes(dir)) writeJsonSync(stateSub(ctx, FILE), { dirs: [...known, dir] });
}

function isInside(root: string, dir: string): boolean {
  const relative = path.relative(root, dir);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Runs the target's `cleanup` command in every recorded worktree that still exists and lies inside
 * this target's state folder. Returns what it did; a failing command is an event, not an error.
 */
export async function cleanupWorktrees(ctx: NightContext): Promise<{ cleaned: string[]; failed: string[] }> {
  const result = { cleaned: [] as string[], failed: [] as string[] };
  if (ctx.target.cleanup === '') return result;
  for (const dir of recordedWorktrees(ctx)) {
    if (!isInside(ctx.stateDir, dir) || !existsSync(dir)) continue;
    const run = await runCommand(ctx.target.cleanup, { cwd: dir, env: scrubbedEnv(ctx), timeoutMs: ctx.target.commandTimeoutMs });
    if (run.timedOut || run.code !== 0) {
      result.failed.push(dir);
      ctx.events.append({ job: 'cleanup', event: 'cleanup-failed', result: { dir, note: shortText(`${run.stderr} ${run.stdout}`.slice(-300), 200) } });
    } else {
      result.cleaned.push(dir);
    }
  }
  ctx.events.append({ job: 'cleanup', event: 'cleanup-done', result });
  return result;
}
