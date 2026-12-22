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

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
