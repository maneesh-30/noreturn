import { UNIQUE_KEY } from '../runs/template.ts';
import { parseConfig } from '../config/parse.ts';
import { ConfigError } from '../errors.ts';
import { dataBlock, extractJson, isRecord } from './json.ts';
import type { Mapped } from './check-runner.ts';
import { rateLimitedRequests, RATE_LIMIT_REASON } from '../judge/rate-limit.ts';
import type { ResultFile } from '../result/build.ts';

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

/** `POST /sign-up`: what makes two actions the same request. Undefined when the action has no method or path. */
export function requestKeyOf(action: unknown): string | undefined {
  if (!isRecord(action) || typeof action.method !== 'string' || typeof action.path !== 'string') return undefined;
  return `${action.method.trim().toUpperCase()} ${action.path.trim()}`;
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
  // An app may limit a request (3 sign-ups per 3 hours): a repeated request would be answered with 429.
  const known = new Map<string, string>();
  for (const action of baseActions) {
    const key = requestKeyOf(action);
    if (key !== undefined && !known.has(key)) known.set(key, nameOf(action));
  }
  const attempt = (kind: Rejection['kind'], proposal: unknown): void => {
    const key = kind === 'action' ? requestKeyOf(proposal) : undefined;
    const repeated = key === undefined ? undefined : known.get(key);
    if (key !== undefined && repeated !== undefined) {
      rejected.push({ kind, name: nameOf(proposal), reason: `it repeats the action "${repeated}" (same method and path: ${key}); a repeated request can meet the app's own rate limit` });
      return;
    }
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
    if (key !== undefined) known.set(key, nameOf(proposal));
  };
  for (const proposal of proposals.actions) attempt('action', proposal);
  for (const proposal of proposals.mustHold) attempt('check', proposal);
  return { accepted, rejected };
}

/**
 * After the Mapper's proposals were tried with each version alone: drops the ones that failed, and the ones
 * that met the app's own rate limit (a 429 says nothing about the code). Adds the reasons to `rejected`.
 */
export function keepTried(
  proposals: Mapped,
  result: Pick<ResultFile, 'ordinaryBugs' | 'requests'>,
  rejected: Rejection[],
): Mapped {
  const failing = new Set(result.ordinaryBugs.map((bug) => bug.name));
  const limited = new Set(rateLimitedRequests(result.requests).map((request) => request.action));
  const keep = (kind: Rejection['kind'], list: unknown[]): unknown[] =>
    list.filter((item) => {
      const name = nameOf(item);
      if (kind === 'action' && limited.has(name)) {
        rejected.push({ kind, name, reason: `${RATE_LIMIT_REASON} when it was tried` });
        return false;
      }
      if (!failing.has(name)) return true;
      rejected.push({ kind, name, reason: 'it failed when a version ran alone' });
      return false;
    });
  return { actions: keep('action', proposals.actions), mustHold: keep('check', proposals.mustHold) };
}

export function mapperInput(parts: {
  actionNames: string[];
  /** `METHOD path` of every configured action. */
  actionRequests?: string[];
  checkNames: string[];
  seedKeys: string[];
  stat: string;
  diff: string;
}): string {
  return [
    'Propose extra requests and must-hold checks for this old -> new change.',
    `Existing action names: ${JSON.stringify(parts.actionNames)}`,
    `Existing requests (method and path): ${JSON.stringify(parts.actionRequests ?? [])}`,
    'Do not propose an action that repeats an existing one (same method and path). The app may limit how often a request is allowed, for example sign-ups, and would answer 429. Such a proposal is thrown away.',
    `Existing check names: ${JSON.stringify(parts.checkNames)}`,
    `seed values you may use as {{name}}: ${JSON.stringify(parts.seedKeys)}`,
    `built in, for requests only: {{${UNIQUE_KEY}}} is a new value in every request`,
    dataBlock('changed files (git diff --stat)', parts.stat),
    dataBlock('code and schema differences', parts.diff),
  ].join('\n\n');
}
