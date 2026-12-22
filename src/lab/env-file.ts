import { readFile } from 'node:fs/promises';
import { CouldNotTestError } from '../errors.ts';
import { describeError } from '../util/text.ts';

const LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function unquote(raw: string): string {
  const quoted =
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")));
  return quoted ? raw.slice(1, -1) : raw.replace(/\s+#.*$/, '');
}

export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = LINE.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      env[match[1]] = unquote(match[2]);
    }
  }
  return env;
}

export async function loadEnvFile(file: string, label: string): Promise<Record<string, string>> {
  try {
    return parseEnvFile(await readFile(file, 'utf8'));
  } catch (error) {
    throw new CouldNotTestError(`Cannot read the ${label} env file ${file}: ${describeError(error)}`);
  }
}
