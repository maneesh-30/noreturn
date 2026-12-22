import { readFile } from 'node:fs/promises';
import { CouldNotTestError } from '../errors.ts';
import { describeError } from '../util/text.ts';

const isSpace = (char: string | undefined): boolean => char !== undefined && char.trim() === '';
const isNameStart = (char: string): boolean => (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z') || char === '_';
const isNameChar = (char: string): boolean => isNameStart(char) || (char >= '0' && char <= '9');

function skipSpaces(line: string, from: number): number {
  let at = from;
  while (isSpace(line[at])) at += 1;
  return at;
}

/** Reads `NAME = value` starting at `from`. Plain string handling: the cost is linear in the line. */
function parseAssignment(line: string, from: number): { name: string; value: string } | undefined {
  const first = line[from];
  if (first === undefined || !isNameStart(first)) return undefined;
  let end = from + 1;
  while (end < line.length && isNameChar(line.charAt(end))) end += 1;
  const equals = skipSpaces(line, end);
  if (line[equals] !== '=') return undefined;
  return { name: line.slice(from, end), value: line.slice(skipSpaces(line, equals + 1)) };
}

/** `NAME=value` or `export NAME=value`. A line that is neither gives undefined. */
function parseLine(line: string): { name: string; value: string } | undefined {
  if (line.startsWith('export') && isSpace(line[6])) {
    const exported = parseAssignment(line, skipSpaces(line, 6));
    if (exported !== undefined) return exported;
  }
  return parseAssignment(line, 0);
}

/** An unquoted value ends at the first `#` that follows white space; the white space before it goes too. */
function stripComment(raw: string): string {
  for (let at = 1; at < raw.length; at += 1) {
    if (raw[at] === '#' && isSpace(raw[at - 1])) {
      let end = at - 1;
      while (end > 0 && isSpace(raw[end - 1])) end -= 1;
      return raw.slice(0, end);
    }
  }
  return raw;
}

function unquote(raw: string): string {
  const quoted =
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")));
  return quoted ? raw.slice(1, -1) : stripComment(raw);
}

export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const parsed = parseLine(line);
    if (parsed !== undefined) env[parsed.name] = unquote(parsed.value);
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
