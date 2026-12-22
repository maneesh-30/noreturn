export function shortText(value: string, max = 200): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One short line for any thrown value, including Node's empty-message AggregateError. */
export function describeError(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length > 0) {
    return describeError(error.errors[0]);
  }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    const base = error.message || code || error.name;
    const named = code && !base.includes(code) ? `${code}: ${base}` : base;
    const detail = error.cause instanceof Error ? `${named}: ${describeError(error.cause)}` : named;
    return shortText(detail);
  }
  return shortText(String(error));
}

/** Removes every `char` from the end of the text. Plain string handling, linear in the text. */
export function trimEndChar(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === char) end -= 1;
  return text.slice(0, end);
}

/** Removes every `char` from the start and the end of the text. */
export function trimChar(text: string, char: string): string {
  let start = 0;
  while (start < text.length && text.charAt(start) === char) start += 1;
  return trimEndChar(text.slice(start), char);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
