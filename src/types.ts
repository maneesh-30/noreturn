export type VersionName = 'old' | 'new';
export type ActionKind = 'read' | 'write';
export type Answer = 'no-break-found' | 'works-but-no-going-back' | 'will-break';

export type SeedValue = string | number | boolean;
export type SeedValues = Record<string, SeedValue>;

export interface VersionConfig {
  folder: string;
  start: string;
  migrate: string;
  port: number;
  healthPath: string;
  envFile: string;
  startTimeoutMs: number;
}

export interface DatabaseConfig {
  adminUrl: string;
  name: string;
}

/** One part of a multipart/form-data request: text, JSON written as an object, or a file. */
export type FormPart =
  | { name: string; value: string | object }
  | {
      name: string;
      /** Absolute path, resolved against the config file. */
      file: string;
      /** The path as written in the config, for messages. */
      configured: string;
      contentType?: string;
    };

export interface ActionConfig {
  name: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
  form?: FormPart[];
  kind: ActionKind;
  versions: VersionName[];
  expectStatus?: number;
}

export interface CheckConfig {
  name: string;
  sql: string;
}

export interface Config {
  old: VersionConfig;
  new: VersionConfig;
  database: DatabaseConfig;
  seed: { command: string };
  actions: ActionConfig[];
  mustHold: CheckConfig[];
}

export type StageKind = 'old-alone' | 'new-alone' | 'old-on-updated-db' | 'mixed' | 'back';

export interface StageInfo {
  id: string;
  kind: StageKind;
  /** The write action the new version ran before this stage (mixed and back only). */
  write?: string;
}

export interface RequestRecord {
  stage: string;
  stageKind: StageKind;
  write?: string;
  version: VersionName;
  action: string;
  actionKind: ActionKind;
  /**
   * `step` is the write the new version ran to start a scenario, `start` is a version that
   * did not come up, and `probe` is every other request.
   */
  role: 'probe' | 'step' | 'start';
  method: string;
  path: string;
  /** 0 means no HTTP answer (connection refused, timeout, version did not start). */
  status: number;
  ok: boolean;
  error?: string;
}

export interface CheckRecord {
  stage: string;
  stageKind: StageKind;
  write?: string;
  name: string;
  ok: boolean;
  error?: string;
}

export interface RunData {
  stages: StageInfo[];
  /** Write actions whose scenario ran to the end, in config order. */
  writes: string[];
  requests: RequestRecord[];
  checks: CheckRecord[];
  /** Things the plan knows it did not test. */
  notes: string[];
  /** The names (never the values) the seed command printed, so proposals can be checked against them. */
  seedKeys: string[];
}

export function emptyRunData(): RunData {
  return { stages: [], writes: [], requests: [], checks: [], notes: [], seedKeys: [] };
}
