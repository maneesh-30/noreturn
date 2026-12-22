import { readFileSync } from 'node:fs';
import { describeError, shortText, sleep } from '../util/text.ts';
import { isRecord } from './json.ts';
import { growingWait } from './transient.ts';
import type { FakeSonarSettings, SonarCloudSettings, SonarSettings } from './target.ts';

export type GateStatus = 'OK' | 'WARN' | 'ERROR' | 'NONE' | 'TIMEOUT' | 'FETCH_ERROR';

export interface GateResult {
  status: GateStatus;
  /** True only for status OK. */
  passed: boolean;
  detail: string;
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

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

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
    try {
      const query = new URLSearchParams({ projectKey: settings.projectKey, pullRequest: String(pr.pullRequest) });
      const response = await get(`/api/qualitygates/project_status?${query.toString()}`);
      if (!response.ok) return httpProblem(response.status);
      const body = await response.json();
      const project = isRecord(body) && isRecord(body.projectStatus) ? body.projectStatus : {};
      status = typeof project.status === 'string' ? project.status : 'NONE';
    } catch (error) {
      return unreadable(error);
    }
    if (status === 'OK') return { done: { status: 'OK', passed: true, detail: `The quality gate is OK for commit ${pr.sha.slice(0, 10)}.` } };
    if (status === 'ERROR' || status === 'WARN') {
      return { done: { status, passed: false, detail: `The quality gate is ${status}.` } };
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

/** For tests: `{ "statuses": ["ERROR", "OK"], "issues": [...] }`. The last status repeats. */
export function createFakeSonarGate(settings: FakeSonarSettings): SonarGate {
  const script = JSON.parse(readFileSync(settings.script, 'utf8')) as { statuses?: GateStatus[]; issues?: SonarIssue[] };
  const statuses = script.statuses ?? ['OK'];
  let calls = 0;
  return {
    gate() {
      const status = statuses[Math.min(calls, statuses.length - 1)] ?? 'NONE';
      calls += 1;
      return Promise.resolve({ status, passed: status === 'OK', detail: `fake gate ${status}` });
    },
    openIssues() {
      return Promise.resolve(script.issues ?? []);
    },
  };
}

export function createSonarGate(settings: SonarSettings): SonarGate {
  return settings.kind === 'fake' ? createFakeSonarGate(settings) : createSonarCloudGate(settings);
}
