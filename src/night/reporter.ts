import type { Fact } from './state.ts';
import { dataBlock } from './json.ts';

const MAX_REPORT = 6000;
const SAFE_CLAIM = /\bsafe\b(?! to (undo|roll ?back|revert))/i;

export function reporterInput(facts: Fact[]): string {
  return ['Write the morning report from these recorded facts only.', dataBlock('recorded facts (JSON)', JSON.stringify(facts, null, 2))].join('\n\n');
}

/** The Reporter's text, or undefined when it is empty, too long or calls anything safe. */
export function acceptReport(reply: string): string | undefined {
  const text = reply.trim();
  if (text === '' || text.length > MAX_REPORT || SAFE_CLAIM.test(text)) return undefined;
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
