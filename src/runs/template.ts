import { randomInt } from 'node:crypto';
import { CouldNotTestError } from '../errors.ts';
import type { SeedValue, SeedValues } from '../types.ts';

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** Built into every request: a new short value each time. A seed may not use this name. */
export const UNIQUE_KEY = 'unique';

const UNIQUE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const UNIQUE_LENGTH = 10;

/** A new random value of lower-case letters and digits. */
export function newUniqueValue(): string {
  let value = '';
  for (let i = 0; i < UNIQUE_LENGTH; i += 1) value += UNIQUE_ALPHABET.charAt(randomInt(UNIQUE_ALPHABET.length));
  return value;
}

/** The names used as {{name}} in a text, in order, without repeats. */
export function placeholderNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (match[1] !== undefined) names.add(match[1]);
  }
  return [...names];
}

/** Replaces {{key}} with the seed value. A key the seed did not give is a lab failure. */
export function fillTemplate(text: string, seed: SeedValues, format: (value: SeedValue) => string = String): string {
  return text.replace(PLACEHOLDER, (_match, key: string) => {
    if (!Object.hasOwn(seed, key)) {
      throw new CouldNotTestError(`The config uses {{${key}}} but the seed output has no "${key}" value.`);
    }
    return format(seed[key] as SeedValue);
  });
}

export function fillDeep(value: unknown, seed: SeedValues): unknown {
  if (typeof value === 'string') return fillTemplate(value, seed);
  if (Array.isArray(value)) return value.map((item: unknown) => fillDeep(item, seed));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillDeep(item, seed)]));
  }
  return value;
}

/** Seed values go into SQL as quoted literals, never as raw text. */
export function sqlLiteral(value: SeedValue): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new CouldNotTestError('A seed number used in SQL is not finite.');
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value.includes('\0')) throw new CouldNotTestError('A seed string used in SQL contains a null character.');
  return `'${value.replace(/'/g, "''")}'`;
}

export function fillSql(sql: string, seed: SeedValues): string {
  return fillTemplate(sql, seed, sqlLiteral);
}
