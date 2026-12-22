import type { Finding } from '../judge/verdict.ts';
import type { ResultFile } from './build.ts';

const MAX_LISTED = 10;

function describeFinding(finding: Finding): string {
  const who = finding.version === undefined ? '' : ` (${finding.version})`;
  const status = finding.status === undefined || finding.status === 0 ? '' : ` status ${finding.status}`;
  const error = finding.error === undefined ? '' : `: ${finding.error}`;
  return `${finding.name}${who} ${finding.phase} [${finding.stage}]${status}${error}`;
}

function listSome(title: string, lines: string[]): string[] {
  if (lines.length === 0) return [];
  const shown = lines.slice(0, MAX_LISTED).map((line) => `  - ${line}`);
  const more = lines.length > MAX_LISTED ? [`  ... and ${lines.length - MAX_LISTED} more in result.json`] : [];
  return [title, ...shown, ...more];
}

/** A short text report for the terminal. The full detail is in result.json. */
export function formatReport(result: ResultFile, file: string | undefined): string[] {
  const lines = [`Answer: ${result.answer ?? 'could-not-test'}`, result.summary];
  if (result.error !== undefined) lines.push(result.error);
  if (result.pointOfNoReturn !== undefined) {
    lines.push(`Point of no return: ${result.pointOfNoReturn.step}. ${result.pointOfNoReturn.description}`);
  }
  lines.push(...listSome('Failures:', result.findings.map(describeFinding)));
  lines.push(
    ...listSome(
      'Ordinary bugs (also fail when the version runs alone):',
      result.ordinaryBugs.map((bug) => `${bug.name}${bug.version ? ` (${bug.version})` : ''}${bug.error ? `: ${bug.error}` : ''}`),
    ),
  );
  lines.push(...listSome('Not tested:', result.notTested));
  lines.push(...result.warnings.map((warning) => `Warning: ${warning}`));
  if (file !== undefined) lines.push(`Result: ${file}`);
  return lines;
}
