import { readFileSync } from 'node:fs';
import { describeError, shortText, sleep } from '../util/text.ts';
import { isRecord } from './json.ts';
import { growingWait } from './transient.ts';
import type { FakeSonarSettings, SonarCloudSettings, SonarSettings } from './target.ts';

export type GateStatus = 'OK' | 'WARN' | 'ERROR' | 'NONE' | 'TIMEOUT' | 'FETCH_ERROR';

/** One quality gate condition that is not OK, as SonarQube reports it. */
export interface GateCondition {
  status: string;
  metricKey: string;
  comparator: string;
  errorThreshold: string;
  actualValue: string;
}

export interface DuplicatedFile {
  path: string;
  lines: number;
}

export interface GateResult {
  status: GateStatus;
  /** True only for status OK. */
  passed: boolean;
  detail: string;
  /** The conditions that are not OK. Set only when the gate failed. */
  conditions?: GateCondition[];
  /** Files with new duplicated lines, when a failed condition is about new duplication. */
  duplicatedFiles?: DuplicatedFile[];
}

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  component: string;
  line?: number;
  message: string;
}

export interface PullRequestRef {
  pullRequest: number;
  branch: string;
  /** The commit we pushed. The gate is used only once SonarQube has analysed exactly this commit. */
  sha: string;
}

/** Reads only. Nothing here changes the gate, its exclusions or an issue. */
export interface SonarGate {
  gate(pr: PullRequestRef): Promise<GateResult>;
  openIssues(pr: PullRequestRef): Promise<SonarIssue[]>;
}

export type FetchFn = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface SonarCloudOptions {
  fetchFn?: FetchFn;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  token?: string;
}

const ISSUE_TRIES = 3;
const MAX_DUPLICATED_FILES = 20;
const DUPLICATION_PREFIX = 'new_duplicated';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const scalar = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');

/** `projectStatus.conditions[]` without the ones that are OK. */
function failedConditions(project: Record<string, unknown>): GateCondition[] {
  const list: unknown = project.conditions;
  if (!Array.isArray(list)) return [];
  return list
    .filter(isRecord)
    .filter((item) => item.status !== 'OK')
    .map((item) => ({
      status: text(item.status),
      metricKey: text(item.metricKey),
      comparator: text(item.comparator),
      errorThreshold: scalar(item.errorThreshold),
      actualValue: scalar(item.actualValue),
    }));
}

/** The value of a measure of the pull request: `periods[].value`, or the older `period.value`. */
function measureValue(measure: Record<string, unknown>): number {
  const periods: unknown = measure.periods;
  const first: unknown = Array.isArray(periods) ? (periods as unknown[])[0] : measure.period;
  const value = isRecord(first) ? Number(first.value) : Number.NaN;
  return Number.isFinite(value) ? value : 0;
}

function duplicatedLines(component: Record<string, unknown>): number {
  const measures: unknown = component.measures;
  if (!Array.isArray(measures)) return 0;
  const wanted = (measures as unknown[]).filter(isRecord).find((item) => item.metric === 'new_duplicated_lines');
  return wanted === undefined ? 0 : measureValue(wanted);
}

/** The files of a `component_tree` answer whose new duplicated lines are above 0, most first, at most 20. */
function duplicatedFilesOf(body: unknown): DuplicatedFile[] {
  const list: unknown = isRecord(body) ? body.components : undefined;
  if (!Array.isArray(list)) return [];
  return (list as unknown[])
    .filter(isRecord)
    .map((item) => ({ path: text(item.path), lines: duplicatedLines(item) }))
    .filter((file) => file.path !== '' && file.lines > 0)
    .sort((a, b) => b.lines - a.lines)
    .slice(0, MAX_DUPLICATED_FILES);
}

const isDuplication = (conditions: GateCondition[]): boolean => conditions.some((item) => item.metricKey.startsWith(DUPLICATION_PREFIX));

const COMPARATOR_WORDS: Record<string, string> = { GT: 'fails when above', LT: 'fails when below', EQ: 'fails when equal', NE: 'fails when different' };

function conditionLine(item: GateCondition): string {
  const rule = COMPARATOR_WORDS[item.comparator];
  return `- ${item.metricKey}: actual ${item.actualValue}, limit ${item.errorThreshold}${rule === undefined ? '' : ` (${rule})`}`;
}

function issueLines(issues: SonarIssue[], hasConditions: boolean): string {
  if (issues.length === 0) return hasConditions ? 'No open issue was read; the failed conditions above are the reason.' : 'No open issues could be read.';
  return issues
    .map((issue) => `- [${issue.severity}] ${issue.rule} ${issue.component}${issue.line === undefined ? '' : `:${issue.line}`}: ${issue.message}`)
    .join('\n');
}

/** What Tirion is told when the gate failed: each failed condition, the files with new duplication, the open issues. */
export function gateFailureText(result: GateResult, issues: SonarIssue[]): string {
  const conditions = result.conditions ?? [];
  const files = result.duplicatedFiles ?? [];
  return [
    `The SonarQube quality gate is ${result.status} for the pull request.`,
    ...(conditions.length === 0 ? [] : ['Failed conditions:', ...conditions.map(conditionLine)]),
    ...(files.length === 0 ? [] : ['Files with new duplicated lines:', ...files.map((file) => `- ${file.path} (${file.lines} new duplicated lines)`)]),
    'Open issues:',
    issueLines(issues, conditions.length > 0),
  ].join('\n');
}

export function createSonarCloudGate(settings: SonarCloudSettings, options: SonarCloudOptions = {}): SonarGate {
  const fetchFn: FetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  const sleepFn = options.sleepFn ?? sleep;
  const now = options.now ?? Date.now;
  const token = options.token ?? process.env[settings.tokenEnv];

  function get(pathAndQuery: string): ReturnType<FetchFn> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token !== undefined && token !== '') headers.authorization = `Bearer ${token}`;
    return fetchFn(`${settings.baseUrl}${pathAndQuery}`, { headers, signal: AbortSignal.timeout(30_000) });
  }

  /** The files with new duplicated lines. When the request fails the gate's answer is used without them. */
  async function readDuplicatedFiles(pr: PullRequestRef): Promise<DuplicatedFile[]> {
    const query = new URLSearchParams({
      component: settings.projectKey,
      pullRequest: String(pr.pullRequest),
      metricKeys: 'new_duplicated_lines',
      qualifiers: 'FIL',
      ps: '100',
    });
    try {
      const response = await get(`/api/measures/component_tree?${query.toString()}`);
      return response.ok ? duplicatedFilesOf(await response.json()) : [];
    } catch {
      return [];
    }
  }

  type Step = { done: GateResult } | { done?: undefined; failed: boolean; note: string };

  /** One look at SonarQube. A failed request is waited out; only a clear answer for our commit ends it. */
  async function gateStep(pr: PullRequestRef): Promise<Step> {
    const unreadable = (error: unknown): Step => ({ failed: true, note: `SonarQube could not be read: ${describeError(error)}` });
    const httpProblem = (status: number): Step =>
      status === 429 || status >= 500
        ? { failed: true, note: `SonarQube answered HTTP ${status}` }
        : { done: { status: 'FETCH_ERROR', passed: false, detail: `SonarQube answered HTTP ${status}` } };
    // 1. Which commit has SonarQube analysed for this pull request? An older attempt's result is never used.
    let analysed: string | undefined;
    try {
      const response = await get(`/api/project_pull_requests/list?${new URLSearchParams({ project: settings.projectKey }).toString()}`);
      if (!response.ok) return httpProblem(response.status);
      const body = await response.json();
      const list: unknown = isRecord(body) ? body.pullRequests : undefined;
      const entry = Array.isArray(list) ? (list as unknown[]).find((item) => isRecord(item) && text(item.key) === String(pr.pullRequest)) : undefined;
      const commit: unknown = isRecord(entry) ? entry.commit : undefined;
      analysed = isRecord(commit) ? text(commit.sha) : undefined;
    } catch (error) {
      return unreadable(error);
    }
    if (analysed === undefined || analysed.toLowerCase() !== pr.sha.toLowerCase()) {
      const seen = analysed === undefined || analysed === '' ? 'no analysis yet' : `still showing commit ${analysed.slice(0, 10)}`;
      return { failed: false, note: `waiting for the analysis of ${pr.sha.slice(0, 10)}: ${seen}` };
    }
    // 2. The gate of that analysis.
    let status: string;
    let conditions: GateCondition[];
    try {
      const query = new URLSearchParams({ projectKey: settings.projectKey, pullRequest: String(pr.pullRequest) });
      const response = await get(`/api/qualitygates/project_status?${query.toString()}`);
      if (!response.ok) return httpProblem(response.status);
      const body = await response.json();
      const project = isRecord(body) && isRecord(body.projectStatus) ? body.projectStatus : {};
      status = typeof project.status === 'string' ? project.status : 'NONE';
      conditions = failedConditions(project);
    } catch (error) {
      return unreadable(error);
    }
    if (status === 'OK') return { done: { status: 'OK', passed: true, detail: `The quality gate is OK for commit ${pr.sha.slice(0, 10)}.` } };
    if (status === 'ERROR' || status === 'WARN') {
      const duplicated = isDuplication(conditions) ? await readDuplicatedFiles(pr) : [];
      return {
        done: {
          status,
          passed: false,
          detail: `The quality gate is ${status}.`,
          ...(conditions.length === 0 ? {} : { conditions }),
          ...(duplicated.length === 0 ? {} : { duplicatedFiles: duplicated }),
        },
      };
    }
    return { failed: false, note: `the gate status is ${status}` };
  }

  return {
    async gate(pr) {
      const deadline = now() + settings.timeoutMs;
      let failures = 0;
      for (;;) {
        const step = await gateStep(pr);
        if (step.done !== undefined) return step.done;
        failures = step.failed ? failures + 1 : 0;
        const wait = step.failed ? growingWait(settings.pollIntervalMs, failures - 1) : settings.pollIntervalMs;
        if (now() + wait >= deadline) {
          return step.failed
            ? { status: 'FETCH_ERROR', passed: false, detail: step.note }
            : { status: 'TIMEOUT', passed: false, detail: `SonarQube had no result for commit ${pr.sha.slice(0, 10)} before the timeout: ${step.note}` };
        }
        await sleepFn(wait);
      }
    },
    async openIssues(pr) {
      const query = new URLSearchParams({
        componentKeys: settings.projectKey,
        pullRequest: String(pr.pullRequest),
        resolved: 'false',
        ps: '30',
      });
      // A single failed request is tried again, with a growing wait, before giving up on the issues.
      for (let tries = 0; tries < ISSUE_TRIES; tries += 1) {
        try {
          const response = await get(`/api/issues/search?${query.toString()}`);
          if (!response.ok) {
            if (response.status === 429 || response.status >= 500) throw new Error(`HTTP ${response.status}`);
            return [];
          }
          const body = await response.json();
          const list: unknown = isRecord(body) ? body.issues : undefined;
          if (!Array.isArray(list)) return [];
          return list.filter(isRecord).map((issue) => ({
            key: text(issue.key),
            rule: text(issue.rule),
            severity: text(issue.severity),
            component: text(issue.component),
            ...(typeof issue.line === 'number' ? { line: issue.line } : {}),
            message: shortText(text(issue.message), 300),
          }));
        } catch {
          if (tries + 1 < ISSUE_TRIES) await sleepFn(growingWait(settings.pollIntervalMs, tries));
        }
      }
      return [];
    },
  };
}

/** For tests: `{ "statuses": ["ERROR", "OK"], "issues": [...], "conditions": [...] }`. The last status repeats. */
export function createFakeSonarGate(settings: FakeSonarSettings): SonarGate {
  const script = JSON.parse(readFileSync(settings.script, 'utf8')) as {
    statuses?: GateStatus[];
    issues?: SonarIssue[];
    conditions?: GateCondition[];
  };
  const statuses = script.statuses ?? ['OK'];
  let calls = 0;
  return {
    gate() {
      const status = statuses[Math.min(calls, statuses.length - 1)] ?? 'NONE';
      calls += 1;
      const conditions = status === 'OK' || script.conditions === undefined ? {} : { conditions: script.conditions };
      return Promise.resolve({ status, passed: status === 'OK', detail: `fake gate ${status}`, ...conditions });
    },
    openIssues() {
      return Promise.resolve(script.issues ?? []);
    },
  };
}

export function createSonarGate(settings: SonarSettings): SonarGate {
  return settings.kind === 'fake' ? createFakeSonarGate(settings) : createSonarCloudGate(settings);
}
