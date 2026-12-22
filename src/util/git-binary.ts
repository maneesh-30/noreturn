import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Where git lives. The program is started by its full path, so no `PATH` lookup (which could
 * reach a writable folder) decides what runs. `NORETURN_GIT` may name another absolute path.
 */
const SYSTEM_PLACES = ['/usr/bin/git', '/usr/local/bin/git', '/bin/git', '/opt/homebrew/bin/git', '/usr/lib/git-core/git'];

let found: string | undefined;

export function gitBinary(): string {
  if (found !== undefined) return found;
  const chosen = process.env.NORETURN_GIT;
  const candidates = chosen !== undefined && path.isAbsolute(chosen) ? [chosen, ...SYSTEM_PLACES] : SYSTEM_PLACES;
  const place = candidates.find((candidate) => existsSync(candidate));
  if (place === undefined) throw new Error('git was not found in a system folder. Set NORETURN_GIT to its full path.');
  found = place;
  return place;
}
