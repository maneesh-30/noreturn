import { CouldNotTestError } from '../errors.ts';
import { UNIQUE_KEY } from '../runs/template.ts';
import type { SeedValues } from '../types.ts';

/** The seed command prints one JSON line. Other output lines are ignored; the last JSON object wins. */
export function parseSeedOutput(stdout: string): SeedValues {
  const candidates = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'));
  const last = candidates.at(-1);
  if (last === undefined) {
    throw new CouldNotTestError('The seed command did not print a JSON line.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(last);
  } catch {
    throw new CouldNotTestError('The last JSON-looking line of the seed output is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CouldNotTestError('The seed JSON line must be an object.');
  }
  const values: SeedValues = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new CouldNotTestError(`Seed value "${key}" must be a string, number or boolean.`);
    }
    if (key === UNIQUE_KEY) {
      throw new CouldNotTestError(`The seed printed a "${UNIQUE_KEY}" value, but {{${UNIQUE_KEY}}} is reserved for a new value in every request. Use another name.`);
    }
    values[key] = value;
  }
  return values;
}
