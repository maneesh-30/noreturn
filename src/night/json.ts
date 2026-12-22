/** Wraps text that came from the target repo or a model, so prompts can mark it as data. */
export function dataBlock(label: string, text: string, max = 20_000): string {
  const clean = text.replaceAll('<<<', '<<').replaceAll('>>>', '>>').slice(0, max);
  return `<<<DATA ${label}\n${clean}\nDATA>>>`;
}

/** Finds one JSON value in a model reply: the whole reply, a fenced block, or the outermost braces. */
export function extractJson(text: string): unknown {
  const attempts: string[] = [text.trim()];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1] !== undefined) attempts.push(fenced[1].trim());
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
  const cleaned = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 40) || 'release';
}
