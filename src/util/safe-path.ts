import path from 'node:path';
import { CouldNotTestError } from '../errors.ts';

/**
 * Resolves a folder given on the command line and refuses one outside `root` (the current working
 * folder). `..` and absolute paths that leave it are errors, not silently rewritten.
 */
export function resolveInside(root: string, value: string, label: string): string {
  const base = path.resolve(root);
  const resolved = path.resolve(base, value);
  const relative = path.relative(base, resolved);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (outside) {
    throw new CouldNotTestError(
      `${label} "${value}" is outside the current folder (${base}). Choose a folder inside it, or run the command from a folder that contains it.`,
    );
  }
  return resolved;
}
