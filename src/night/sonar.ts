import { readFileSync } from 'node:fs';
import { describeError, shortText, sleep } from '../util/text.ts';
import { isRecord } from './json.ts';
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

  return {
    async gate(pr) {
      const query = new URLSearchParams({ projectKey: settings.projectKey, pullRequest: String(pr.pullRequest) });
      const deadline = now() + settings.timeoutMs;
      for (;;) {
        let status: string;
        try {
          const response = await get(`/api/qualitygates/project_status?${query.toString()}`);
          if (!response.ok) {
            return { status: 'FETCH_ERROR', passed: false, detail: `SonarQube answered HTTP ${response.status}` };
          }
          const body = await response.json();
          const project = isRecord(body) && isRecord(body.projectStatus) ? body.projectStatus : {};
          status = typeof project.status === 'string' ? project.status : 'NONE';
        } catch (error) {
          return { status: 'FETCH_ERROR', passed: false, detail: `SonarQube could not be read: ${describeError(error)}` };
        }
        if (status === 'OK') return { status: 'OK', passed: true, detail: 'The quality gate is OK.' };
        if (status === 'ERROR' || status === 'WARN') {
          return { status, passed: false, detail: `The quality gate is ${status}.` };
        }
        // NONE: the analysis is not there yet. Keep asking until the deadline; never treat it as a pass.
        if (now() + settings.pollIntervalMs >= deadline) {
          return { status: 'TIMEOUT', passed: false, detail: 'SonarQube had no gate result before the timeout (status NONE).' };
        }
        await sleepFn(settings.pollIntervalMs);
      }
    },
    async openIssues(pr) {
      const query = new URLSearchParams({
        componentKeys: settings.projectKey,
        pullRequest: String(pr.pullRequest),
        resolved: 'false',
        ps: '30',
      });
      try {
        const response = await get(`/api/issues/search?${query.toString()}`);
        if (!response.ok) return [];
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
        return [];
      }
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
