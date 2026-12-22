import { UNIQUE_KEY } from '../runs/template.ts';
import { parseConfig } from '../config/parse.ts';
import { ConfigError } from '../errors.ts';
import { dataBlock, extractJson, isRecord } from './json.ts';
import type { Mapped } from './check-runner.ts';

const MAX_PROPOSALS = 10;
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
const WRITE_WORDS = /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|vacuum|call|do|set|reset|listen|notify|lock)\b/i;

export interface Rejection {
  kind: 'action' | 'check';
  name: string;
  reason: string;
}

/** A mapper check must be one read-only select. Returns the problem, or undefined. */
export function sqlProblem(sql: string): string | undefined {
  const trimmed = sql.trim();
  const text = trimmed.endsWith(';') ? trimmed.slice(0, -1).trimEnd() : trimmed;
  if (!/^(select|with)\b/i.test(text)) return 'must start with select or with';
  if (text.includes(';')) return 'must be one statement';
  if (/--|\/\*/.test(text)) return 'must not contain comments';
  if (WRITE_WORDS.test(text.replace(/'(?:[^']|'')*'/g, "''"))) return 'must be read-only';
  return undefined;
}

function unknownPlaceholders(value: unknown, seedKeys: string[]): string[] {
  const missing = new Set<string>();
  for (const match of JSON.stringify(value).matchAll(PLACEHOLDER)) {
    const key = match[1];
    // `unique` is built in: every request that is sent gets a new value.
    if (key !== undefined && key !== UNIQUE_KEY && !seedKeys.includes(key)) missing.add(key);
  }
  return [...missing];
}

export function parseProposals(reply: string): Mapped {
  const json = extractJson(reply);
  if (!isRecord(json)) throw new Error('the Mapper reply must be a JSON object');
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value.slice(0, MAX_PROPOSALS) : []);
  return { actions: list(json.actions), mustHold: list(json.mustHold) };
}

export interface Validation {
  accepted: Mapped;
  rejected: Rejection[];
}

function nameOf(value: unknown): string {
  return isRecord(value) && typeof value.name === 'string' ? value.name : '(no name)';
}

/**
 * Keeps a proposal only when the config parser accepts the whole config with it added and its
 * placeholders name real seed values. Whether it passes on a version alone is decided by running it.
 */
export function validateProposals(
  template: Record<string, unknown>,
  baseDir: string,
  seedKeys: string[],
  proposals: Mapped,
): Validation {
  const accepted: Mapped = { actions: [], mustHold: [] };
  const rejected: Rejection[] = [];
  const baseActions = Array.isArray(template.actions) ? (template.actions as unknown[]) : [];
  const baseChecks = Array.isArray(template.mustHold) ? (template.mustHold as unknown[]) : [];
  const attempt = (kind: Rejection['kind'], proposal: unknown): void => {
    const missing = unknownPlaceholders(proposal, seedKeys);
    if (missing.length > 0) {
      rejected.push({ kind, name: nameOf(proposal), reason: `uses {{${missing.join('}}, {{')}}} which the seed does not give` });
      return;
    }
    if (kind === 'check') {
      const sql = isRecord(proposal) && typeof proposal.sql === 'string' ? proposal.sql : '';
      const problem = sqlProblem(sql);
      if (problem !== undefined) {
        rejected.push({ kind, name: nameOf(proposal), reason: `the SQL ${problem}` });
        return;
      }
    }
    const candidate = {
      ...template,
      actions: [...baseActions, ...accepted.actions, ...(kind === 'action' ? [proposal] : [])],
      mustHold: [...baseChecks, ...accepted.mustHold, ...(kind === 'check' ? [proposal] : [])],
    };
    try {
      parseConfig(candidate, baseDir);
    } catch (error) {
      const reason = error instanceof ConfigError ? error.issues.join('; ') : String(error);
      rejected.push({ kind, name: nameOf(proposal), reason: `the config parser refused it: ${reason.slice(0, 300)}` });
      return;
    }
    (kind === 'action' ? accepted.actions : accepted.mustHold).push(proposal);
  };
  for (const proposal of proposals.actions) attempt('action', proposal);
  for (const proposal of proposals.mustHold) attempt('check', proposal);
  return { accepted, rejected };
}

export function mapperInput(parts: { actionNames: string[]; checkNames: string[]; seedKeys: string[]; stat: string; diff: string }): string {
  return [
    'Propose extra requests and must-hold checks for this old -> new change.',
    `Existing action names: ${JSON.stringify(parts.actionNames)}`,
    `Existing check names: ${JSON.stringify(parts.checkNames)}`,
    `seed values you may use as {{name}}: ${JSON.stringify(parts.seedKeys)}`,
    `built in, for requests only: {{${UNIQUE_KEY}}} is a new value in every request`,
    dataBlock('changed files (git diff --stat)', parts.stat),
    dataBlock('code and schema differences', parts.diff),
  ].join('\n\n');
}
