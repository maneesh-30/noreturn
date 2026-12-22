import { existsSync, statfsSync } from 'node:fs';
import path from 'node:path';
import type { Target } from './target.ts';

/** Free space, in GB, of the disk that holds `dir` (or the nearest folder above it that exists). */
export function realFreeGb(dir: string): number {
  let at = path.resolve(dir);
  while (!existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const stats = statfsSync(at);
  return (Number(stats.bavail) * Number(stats.bsize)) / 1024 ** 3;
}

/**
 * The folder whose free space counts for a target: its `freeSpacePath`, else the state folder.
 * Under WSL the state folder can sit on a Linux disk that is not the real drive.
 */
export function spaceFolder(target: Target, stateDir: string): string {
  return target.freeSpacePath ?? stateDir;
}
