/**
 * Decides which environment values are secrets worth hiding. Hiding too much makes results
 * unreadable (every "database" or "true" turns into "[hidden]"), so ordinary values are kept.
 */

/** Names that are almost always a real secret. */
const STRONG_WORD =
  /token|secret|passw|pwd|api[_-]?key|credential|signature|salt|jwt|private[_-]?key|encryption/i;
/** A name that is `KEY`, or ends in `_KEY`. Kept apart from the words above so the anchor is explicit. */
const STRONG_ENDING = /(?:^|_)key$/i;
const isStrongKey = (key: string): boolean => STRONG_WORD.test(key) || STRONG_ENDING.test(key);
/** Names that only sometimes hold a secret (a setting about auth, not the credential itself). */
const WEAK_KEY = /private|auth|session|cookie/i;
/** Names that describe a setting about a secret, not the secret: AUTH_DEBUG, TOKEN_TTL, KEY_FILE. */
const SETTING_SUFFIX =
  /(^|_)(enabled|disabled|ttl|expiry|expires?|timeout|port|length|file|path|dir|mode|debug|name|provider|type|algorithm|header)$/i;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const isBoolean = (value: string): boolean => /^(true|false|yes|no|on|off|null|none|undefined)$/i.test(value);
const isNumber = (value: string): boolean => /^-?\d+(\.\d+)?$/.test(value);
const isPath = (value: string): boolean => /^(?:\.{0,2}|~|[A-Za-z]:)?[\\/][\w.\-\\/ ~:@]*$/.test(value);
const isWord = (value: string): boolean =>
  value.length <= 24 && (/^[a-z]+(?:[-_. ][a-z]+)*$/.test(value) || /^[A-Z][a-z]+$/.test(value));

function parseUrl(value: string): URL | undefined {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** A URL with no password, query or fragment: nothing in it needs hiding. */
function isPlainUrl(url: URL, localOnly: boolean): boolean {
  if (url.password !== '' || url.search !== '' || url.hash !== '') return false;
  return !localOnly || LOCAL_HOSTS.has(url.hostname.toLowerCase());
}

/**
 * True when `value`, found under the setting `key`, should be hidden everywhere in the results.
 * A password inside a URL is handled by the caller, so a URL that has one returns false here:
 * only the password is hidden, not the host.
 */
export function shouldHideValue(key: string, value: string): boolean {
  const strong = isStrongKey(key);
  if (!strong && !WEAK_KEY.test(key)) return false;
  if (SETTING_SUFFIX.test(key) || isBoolean(value)) return false;
  const url = parseUrl(value);
  if (url?.password) return false;
  if (strong) return !(url !== undefined && isPlainUrl(url, true));
  if (url !== undefined) return !isPlainUrl(url, false);
  return !(isNumber(value) || isPath(value) || isWord(value));
}
