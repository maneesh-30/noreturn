import { shortText } from '../util/text.ts';
import { isRecord } from './json.ts';

const MAX_LINE = 200;

// ---- an error answer of the app ----

const MESSAGE_START = /"message"\s*:\s*"/;

/** The `message` text of JSON that was cut short, as far as it goes. */
function cutMessage(text: string): string | undefined {
  const start = MESSAGE_START.exec(text);
  if (start === null) return undefined;
  const rest = text.slice(start.index + start[0].length);
  let end = 0;
  while (end < rest.length && rest.charAt(end) !== '"') end += rest.charAt(end) === '\\' ? 2 : 1;
  const raw = rest.slice(0, end).replace(/…$/, '').replace(/\\$/, '');
  try {
    const value: unknown = JSON.parse(`"${raw}"`);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function messageOf(text: string): string | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) && typeof value.message === 'string' ? value.message : undefined;
  } catch {
    return text.trimStart().startsWith('{') ? cutMessage(text) : undefined;
  }
}

function lastLine(text: string): string | undefined {
  return text
    .split('\n')
    .map((line) => line.trim())
    .findLast((line) => line !== '');
}

/** The short text of an error answer: from a JSON error only the last non-empty line of its `message`; any other text as it is. */
export function appError(text: string): string {
  const message = messageOf(text);
  return shortText((message === undefined ? undefined : lastLine(message)) ?? text, MAX_LINE);
}

// ---- a failed build ----

const BUILD_PREFIX = /The build command failed \([^)]*\):\s*(?:Error lines:\s*)?/;
const REAL_ERROR = /(?:[^\s()]+\(\d+,\d+\): )?error TS\d+: |\b\w*Error(?: \[\w+\])?: |\bFAIL |error\[E\d+\]: |[✖✗] |\bnot ok \d+ /;
const NEXT_LINE = /\s(?:npm (?:error|ERR!|warn|notice)\b|(?:[^\s()]+\(\d+,\d+\): )?error TS\d+: |>\s\S+@[\d.]+\s)/;
const NPM_BEFORE = /\bnpm (?:error|ERR!|warn) $/;
const WORKTREE_PREFIX = /^.*[\\/](?:release-worktree|worktrees[\\/][^\\/]+|checkouts[\\/][^\\/]+)[\\/]/;
const SEPARATORS = /[\\/]/;

/** A word of a path into the state folder loses that part: inside a worktree only the path of the file stays. */
function withoutStatePath(word: string): string {
  if (!/[\\/]targets[\\/]/.test(word)) return word;
  const inside = word.replace(WORKTREE_PREFIX, '');
  return inside === word ? (word.split(SEPARATORS).at(-1) ?? word) : inside;
}

/**
 * The first line of a failed build's text that holds a real compiler or test error, or undefined. npm's own lines do
 * not count. The text may be flat (the log keeps it as one line), so a line also ends where the next error or npm line starts.
 */
export function buildErrorLine(evidence: string): string | undefined {
  for (const chunk of evidence.replace(BUILD_PREFIX, '').split('\n')) {
    const found = REAL_ERROR.exec(chunk);
    if (found === null || NPM_BEFORE.test(chunk.slice(0, found.index))) continue;
    const from = found.index + found[0].length;
    const next = chunk.slice(from).search(NEXT_LINE);
    const line = chunk.slice(found.index, next < 0 ? undefined : from + next);
    return shortText(line.split(/\s+/).map(withoutStatePath).join(' '), MAX_LINE);
  }
  return undefined;
}
