/** Small readers that collect every problem in a config instead of stopping at the first. */
export type Issues = string[];
export type Raw = Record<string, unknown>;

export function asObject(value: unknown, path: string, issues: Issues): Raw | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Raw;
  issues.push(`${path} must be an object`);
  return undefined;
}

export function noUnknownKeys(obj: Raw, allowed: readonly string[], path: string, issues: Issues): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issues.push(`${path === '' ? '' : `${path}.`}${key} is not a known setting (allowed: ${allowed.join(', ')})`);
    }
  }
}

export function readString(obj: Raw, key: string, path: string, issues: Issues): string | undefined {
  const value = obj[key];
  if (typeof value === 'string' && value.trim() !== '') return value;
  issues.push(`${path}.${key} must be a non-empty string`);
  return undefined;
}

export function readInt(
  obj: Raw,
  key: string,
  path: string,
  issues: Issues,
  range: { min: number; max: number; fallback?: number },
): number | undefined {
  const value = obj[key];
  if (value === undefined && range.fallback !== undefined) return range.fallback;
  if (typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max) {
    return value;
  }
  issues.push(`${path}.${key} must be a whole number from ${range.min} to ${range.max}`);
  return undefined;
}

export function readPath(obj: Raw, key: string, path: string, issues: Issues, startsWithSlash = true): string | undefined {
  const value = readString(obj, key, path, issues);
  if (value !== undefined && startsWithSlash && !value.startsWith('/')) {
    issues.push(`${path}.${key} must start with "/"`);
    return undefined;
  }
  return value;
}
