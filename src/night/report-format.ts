import { trimEndChar } from '../util/text.ts';

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];

/** `Four` for 4, up to twelve; larger numbers stay digits. */
export function numberWord(count: number): string {
  return WORDS[count] ?? String(count);
}

export const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

export function plural(count: number, one: string, many = `${one}s`): string {
  return count === 1 ? one : many;
}

/** `1 h 33 min`, `12 min`, `2 h`. Rounded down, never up: 8:28:53 is `8 h 28 min`. */
export function describeDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

const VERSIONS_IN_NAME = /(?:^|[^\w.])v?(\d+(?:[.-]\d+)*)[-_ ]to[-_ ]v?(\d+(?:[.-]\d+)*)/i;

/** `2.12` and `2.13` from `upgrade-2.12-to-2.13.json` or `upgrade-2-12-to-2-13`; undefined when the name holds no two versions around "to". */
export function versionsInName(name: string | undefined): { from: string; to: string } | undefined {
  const match = VERSIONS_IN_NAME.exec(name?.split(/[\\/]/).at(-1) ?? '');
  const [, from, to] = match ?? [];
  return from === undefined || to === undefined ? undefined : { from: from.replaceAll('-', '.'), to: to.replaceAll('-', '.') };
}

/** Date and clock time in one time zone: the machine's own unless one is given. */
export interface Clock {
  time(at: number): string;
  date(at: number): string;
}

export function makeClock(timeZone?: string): Clock {
  const zone: Intl.DateTimeFormatOptions = timeZone === undefined ? {} : { timeZone };
  const timeFormat = new Intl.DateTimeFormat('en-GB', { ...zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dateFormat = new Intl.DateTimeFormat('en-GB', { ...zone, weekday: 'long', day: 'numeric', month: 'long' });
  return {
    time: (at) => timeFormat.format(at),
    date: (at) => {
      const parts = Object.fromEntries(dateFormat.formatToParts(at).map((part) => [part.type, part.value]));
      return `${parts.weekday ?? ''} ${parts.day ?? ''} ${parts.month ?? ''}`.trim();
    },
  };
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text that is safe inside an element and inside a quoted attribute. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

/** The address when it is a plain `https://` address without a password; otherwise undefined. */
export function httpsUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const plain = url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === '';
  return plain ? url.href : undefined;
}

/** `https://github.com/owner/name` and a number make the address of that pull request. */
export function pullRequestUrl(repoUrl: string | undefined, number: number): string | undefined {
  const base = httpsUrl(repoUrl);
  if (base === undefined) return undefined;
  return httpsUrl(`${trimEndChar(base, '/').replace(/\.git$/, '')}/pull/${number}`);
}
