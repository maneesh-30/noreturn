import { shouldHideValue } from './secret-values.ts';

const HIDDEN = '[hidden]';
const MIN_SECRET_LENGTH = 4;
/** Keys whose text is the result's own fixed wording or a name the user chose. It is never rewritten. */
const FIXED_KEYS = new Set([
  'tool',
  'outcome',
  'answer',
  'phase',
  'stage',
  'stageKind',
  'id',
  'kind',
  'type',
  'role',
  'actionKind',
  'step',
  'write',
  'version',
  'tested',
  'notTested',
  'summary',
]);
const URL_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^:/\s@]*:([^@\s]+)@/i;

/**
 * Collects secret values (tokens, passwords) as the lab learns them and removes them
 * from anything that is saved or printed.
 */
export class Redactor {
  private readonly secrets = new Set<string>();

  add(value: string): void {
    if (value.length >= MIN_SECRET_LENGTH) this.secrets.add(value);
  }

  /** Learns the values whose key looks secret, and any password inside a URL value. */
  addEntries(entries: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const text = String(value);
      const password = URL_PASSWORD.exec(text)?.[1];
      if (password !== undefined) this.add(decodeURIComponent(password));
      if (shouldHideValue(key, text)) this.add(text);
    }
  }

  redact(text: string): string {
    let result = text;
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) {
      result = result.split(secret).join(HIDDEN);
    }
    return result
      .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${HIDDEN}`)
      .replace(/\b(?:gh[pousr]_|github_pat_|sq[pua]_|sk-)[A-Za-z0-9_-]{16,}/g, HIDDEN)
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]*:)[^@\s]+@/gi, `$1${HIDDEN}@`);
  }

  redactDeep<T>(value: T): T {
    return this.walk(value) as T;
  }

  private walk(value: unknown): unknown {
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map((item: unknown) => this.walk(item));
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          FIXED_KEYS.has(key) && (typeof item === 'string' || Array.isArray(item)) ? item : this.walk(item),
        ]),
      );
    }
    return value;
  }
}
