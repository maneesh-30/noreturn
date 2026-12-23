import type { Fact } from './state.ts';
import { dataBlock } from './json.ts';

const MAX_REPORT = 6000;
const SAFE_CLAIM = /\bsafe\b(?! to (undo|roll ?back|revert))/i;
const SAFE_WORD = /\bsafe\b/i;
const WHITE_SPACE = /(\s+)/;

export const NOT_TESTED = [
  'Anything outside the configured requests, the Mapper\'s kept proposals and the must-hold checks.',
  'Concurrent traffic, load and timing.',
  'The real production data and the real deployment steps.',
  'Releases were tried one at a time against the lab database, not against production.',
];

/** A whitespace-free token that holds the word and is a name, not a sentence: a branch such as `safe/2.12-to-2.13` or an id such as `safe-release-1`. */
function isNameToken(token: string): boolean {
  return SAFE_WORD.test(token) && /\S[/\\]\S|\d/.test(token);
}

/** The text without the names that hold the word (branches, ids) and without quoted copies of a recorded fact. */
export function withoutNames(text: string, facts: Fact[]): string {
  const recorded = facts.map((fact) => `${fact.key} ${fact.status} ${fact.detail}`).join('\n');
  const unquoted = text.replace(/(["`])([^"`\n]{1,80})\1/g, (whole, _quote: string, inner: string) => (/\S\s+\S/.test(inner) && recorded.includes(inner) ? '' : whole));
  return unquoted
    .split(WHITE_SPACE)
    .map((part) => (isNameToken(part) ? '' : part))
    .join('');
}

export function reporterInput(facts: Fact[]): string {
  return ['Write the morning report from these recorded facts only.', dataBlock('recorded facts (JSON)', JSON.stringify(facts, null, 2))].join('\n\n');
}

/** The Reporter's text, or undefined when it is empty, too long or calls anything safe. */
export function acceptReport(reply: string, facts: Fact[] = []): string | undefined {
  const text = reply.trim();
  if (text === '' || text.length > MAX_REPORT || SAFE_CLAIM.test(withoutNames(text, facts))) return undefined;
  return text;
}

/** Plain text built only from the facts, for when the Reporter cannot be used. */
export function fallbackReport(facts: Fact[]): string {
  if (facts.length === 0) return 'Nothing was recorded.';
  return facts.map((fact) => `- ${fact.key}: ${fact.status}. ${fact.detail}`).join('\n');
}

/** A report, or with `level` 2 one target's section of the combined report. */
export function renderReport(summary: string, facts: Fact[], notTested: string[], heading = 'NoReturn morning report', level = 1): string {
  const rows = facts.map((fact) => `| ${fact.time} | ${fact.key} | ${fact.status} | ${fact.detail.replace(/\|/g, '/').replace(/\s+/g, ' ')} |`);
  const mark = '#'.repeat(level);
  const sub = '#'.repeat(level + 1);
  return [
    `${mark} ${heading}`,
    '',
    summary,
    '',
    `${sub} Recorded facts`,
    '',
    '| Time | Step | Result | Detail |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    `${sub} Not tested`,
    '',
    ...notTested.map((line) => `- ${line}`),
    '',
  ].join('\n');
}
