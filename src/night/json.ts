import { trimEndChar } from '../util/text.ts';

/** Wraps text that came from the target repo or a model, so prompts can mark it as data. */
export function dataBlock(label: string, text: string, max = 20_000): string {
  const clean = text.replaceAll('<<<', '<<').replaceAll('>>>', '>>').slice(0, max);
  return `<<<DATA ${label}\n${clean}\nDATA>>>`;
}

/** The text of the first ``` fence, without its `json` label. Plain string handling. */
export function fencedBlock(text: string): string | undefined {
  const open = text.indexOf('```');
  if (open < 0) return undefined;
  let from = open + 3;
  if (text.slice(from, from + 4).toLowerCase() === 'json') from += 4;
  const close = text.indexOf('```', from);
  return close < 0 ? undefined : text.slice(from, close).trim();
}

/** Finds one JSON value in a model reply: the whole reply, a fenced block, or the outermost braces. */
export function extractJson(text: string): unknown {
  const attempts: string[] = [text.trim()];
  const fenced = fencedBlock(text);
  if (fenced !== undefined) attempts.push(fenced);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) attempts.push(text.slice(start, end + 1));
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // try the next form
    }
  }
  throw new Error('the reply holds no valid JSON');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function slug(text: string): string {
  let cleaned = '';
  for (const char of text.toLowerCase()) {
    const keep = (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9');
    if (keep) cleaned += char;
    else if (cleaned !== '' && !cleaned.endsWith('-')) cleaned += '-';
  }
  return trimEndChar(cleaned, '-').slice(0, 40) || 'release';
}
