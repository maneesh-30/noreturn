import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { asObject, noUnknownKeys, readInt, readString, type Issues, type Raw } from '../config/read.ts';
import { ConfigError } from '../errors.ts';
import { describeError, trimEndChar } from '../util/text.ts';

export interface ClaudeProviderSettings {
  kind: 'claude-cli';
  command: string;
  args: string[];
  model?: string;
  timeoutMs: number;
}

export interface ScriptedProviderSettings {
  kind: 'scripted';
  script: string;
}

export type ProviderSettings = ClaudeProviderSettings | ScriptedProviderSettings;

export interface SonarCloudSettings {
  kind: 'sonarcloud';
  projectKey: string;
  tokenEnv: string;
  baseUrl: string;
  pollIntervalMs: number;
  timeoutMs: number;
}

export interface FakeSonarSettings {
  kind: 'fake';
  script: string;
}

export type SonarSettings = SonarCloudSettings | FakeSonarSettings;

export interface Target {
  repo: string;
  oldRef: string;
  newRef: string;
  releaseBranch: string;
  remote: string;
  prepare: string;
  build: string;
  /** Optional. A quick check Tirion may run on its own work, from the root of the checkout. It never accepts a release. */
  quickCheck?: string;
  allowedPaths: string[];
  checkConfig: string;
  mapPaths: string[];
  mapMaxChars: number;
  tirion: { command: string; args: string[]; env: Record<string, string>; timeoutSeconds: number };
  gh: { command: string; args: string[] };
  provider: ProviderSettings;
  sonar: SonarSettings;
  publish: boolean;
  /** Open one GitHub issue with the whole morning report when the run ends. Needs `publish`. */
  reportIssue: boolean;
  maxAttempts: number;
  maxReleases: number;
  usageLimit: { waitMs: number; maxWaits: number };
  /** Single `gh` and git requests: a growing wait between tries. */
  retry: { baseMs: number; maxTries: number };
  /** How many times a release blocked by a network problem is tried again in one run. */
  blockedRetries: number;
  commandTimeoutMs: number;
  /** A command run in each worktree this target made, once the target is finished. Empty: none. */
  cleanup: string;
  /** Below this much free disk a new target is not started. 0: no limit. */
  minFreeGb: number;
  /** Every branch the loop makes starts with this. Undefined: `noreturn/<target name>`. */
  branchPrefix?: string;
  /** The folder whose free space `minFreeGb` measures. Undefined: the state folder. Needed under WSL, where the Linux disk is not the real one. */
  freeSpacePath?: string;
}

/**
 * Two targets on one repo may not share a branch prefix: they would meet in each other's branches
 * and pull requests. Returns the problem, or undefined and records the claim. A name may claim again.
 */
export function claimBranchPrefix(claims: Map<string, string>, target: Target, name: string): string | undefined {
  const prefix = branchPrefixOf(target, name);
  const key = `${target.repo}\0${prefix}`;
  const holder = claims.get(key);
  if (holder !== undefined && holder !== name) {
    return `Target "${name}" uses the branch prefix "${prefix}" on ${target.repo}, which target "${holder}" already uses. Give one of them another branchPrefix.`;
  }
  claims.set(key, name);
  return undefined;
}

/** The prefix of every branch this target's loop makes. */
export function branchPrefixOf(target: Target, name: string): string {
  return target.branchPrefix ?? `noreturn/${name}`;
}

const TOP_KEYS = [
  'repo', 'oldRef', 'newRef', 'releaseBranch', 'remote', 'prepare', 'build', 'quickCheck', 'allowedPaths', 'check',
  'map', 'tirion', 'gh', 'provider', 'sonar', 'publish', 'reportIssue', 'maxAttempts', 'maxReleases', 'usageLimit',
  'commandTimeoutMs', 'retry', 'blockedRetries', 'cleanup', 'minFreeGb', 'branchPrefix', 'freeSpacePath',
];
const REF = /^[A-Za-z0-9_][A-Za-z0-9._/@^~-]*$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

function optString(obj: Raw, key: string, where: string, issues: Issues, fallback: string): string {
  return obj[key] === undefined ? fallback : (readString(obj, key, where, issues) ?? fallback);
}

function stringList(obj: Raw, key: string, where: string, issues: Issues, required: boolean): string[] {
  const value = obj[key];
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || (required && value.length === 0) || !value.every((v) => typeof v === 'string' && v !== '')) {
    issues.push(`${where}.${key} must be a list of non-empty strings${required ? ' with at least one item' : ''}`);
    return [];
  }
  return value as string[];
}

function stringMap(obj: Raw, key: string, where: string, issues: Issues): Record<string, string> {
  const value = obj[key];
  if (value === undefined) return {};
  const map = asObject(value, `${where}.${key}`, issues) ?? {};
  const out: Record<string, string> = {};
  for (const [name, item] of Object.entries(map)) {
    if (typeof item === 'string') out[name] = item;
    else issues.push(`${where}.${key}.${name} must be a string`);
  }
  return out;
}

function section(root: Raw, key: string, keys: string[], issues: Issues): Raw {
  if (root[key] === undefined) return {};
  const obj = asObject(root[key], key, issues) ?? {};
  noUnknownKeys(obj, keys, key, issues);
  return obj;
}

function parseProvider(root: Raw, baseDir: string, issues: Issues): ProviderSettings {
  const obj = section(root, 'provider', ['kind', 'command', 'args', 'model', 'timeoutMs', 'script'], issues);
  if (obj.kind === 'scripted') {
    const script = readString(obj, 'script', 'provider', issues) ?? '';
    return { kind: 'scripted', script: path.resolve(baseDir, script) };
  }
  if (obj.kind !== undefined && obj.kind !== 'claude-cli') issues.push('provider.kind must be "claude-cli" or "scripted"');
  const settings: ClaudeProviderSettings = {
    kind: 'claude-cli',
    command: optString(obj, 'command', 'provider', issues, 'claude'),
    args: stringList(obj, 'args', 'provider', issues, false),
    timeoutMs: readInt(obj, 'timeoutMs', 'provider', issues, { min: 1000, max: 3_600_000, fallback: 300_000 }) ?? 300_000,
  };
  if (obj.model !== undefined) settings.model = readString(obj, 'model', 'provider', issues) ?? '';
  return settings;
}

/** `http://localhost` or `http://127.0.0.1`, with an optional port or path. Plain string handling. */
function isLocalHttp(url: string): boolean {
  for (const host of ['http://localhost', 'http://127.0.0.1']) {
    if (!url.startsWith(host)) continue;
    const next = url.charAt(host.length);
    if (next === '' || next === ':' || next === '/') return true;
  }
  return false;
}

function parseSonar(root: Raw, baseDir: string, issues: Issues): SonarSettings {
  const obj = section(root, 'sonar', ['kind', 'projectKey', 'tokenEnv', 'baseUrl', 'pollIntervalMs', 'timeoutMs', 'script'], issues);
  if (obj.kind === 'fake') {
    return { kind: 'fake', script: path.resolve(baseDir, readString(obj, 'script', 'sonar', issues) ?? '') };
  }
  if (obj.kind !== undefined && obj.kind !== 'sonarcloud') issues.push('sonar.kind must be "sonarcloud" or "fake"');
  let baseUrl = optString(obj, 'baseUrl', 'sonar', issues, 'https://sonarcloud.io');
  baseUrl = trimEndChar(baseUrl, '/');
  if (!baseUrl.startsWith('https://') && !isLocalHttp(baseUrl)) {
    issues.push('sonar.baseUrl must be an https URL');
  }
  return {
    kind: 'sonarcloud',
    projectKey: readString(obj, 'projectKey', 'sonar', issues) ?? '',
    tokenEnv: optString(obj, 'tokenEnv', 'sonar', issues, 'SONAR_TOKEN'),
    baseUrl,
    pollIntervalMs: readInt(obj, 'pollIntervalMs', 'sonar', issues, { min: 10, max: 600_000, fallback: 10_000 }) ?? 10_000,
    timeoutMs: readInt(obj, 'timeoutMs', 'sonar', issues, { min: 100, max: 7_200_000, fallback: 900_000 }) ?? 900_000,
  };
}

/** Checks a parsed target file. Relative paths are relative to the file. */
export function parseTarget(raw: unknown, baseDir: string): Target {
  const issues: Issues = [];
  const root = asObject(raw, 'target', issues);
  if (root === undefined) throw new ConfigError(issues);
  noUnknownKeys(root, TOP_KEYS, '', issues);
  const str = (key: string): string => readString(root, key, 'target', issues) ?? '';
  const oldRef = str('oldRef');
  const newRef = str('newRef');
  const releaseBranch = str('releaseBranch');
  for (const [key, value] of [['oldRef', oldRef], ['newRef', newRef]] as const) {
    if (value !== '' && !REF.test(value)) issues.push(`${key} is not a plain git ref`);
  }
  if (releaseBranch !== '' && !BRANCH.test(releaseBranch)) issues.push('releaseBranch is not a plain branch name');
  const check = section(root, 'check', ['config'], issues);
  const map = section(root, 'map', ['paths', 'maxChars'], issues);
  const tirion = section(root, 'tirion', ['command', 'args', 'env', 'timeoutSeconds'], issues);
  const gh = section(root, 'gh', ['command', 'args'], issues);
  const usage = section(root, 'usageLimit', ['waitMs', 'maxWaits'], issues);
  const retry = section(root, 'retry', ['baseMs', 'maxTries'], issues);
  const remote = optString(root, 'remote', 'target', issues, 'origin');
  if (!BRANCH.test(remote)) issues.push('remote is not a plain remote name');
  if (root.publish !== undefined && typeof root.publish !== 'boolean') issues.push('publish must be true or false');
  if (root.reportIssue !== undefined && typeof root.reportIssue !== 'boolean') issues.push('reportIssue must be true or false');
  else if (root.reportIssue === true && root.publish !== true) issues.push('reportIssue works only with "publish": true: the issue goes to the repository of the pull requests');
  const target: Target = {
    repo: path.resolve(baseDir, str('repo')),
    oldRef,
    newRef,
    releaseBranch,
    remote,
    prepare: str('prepare'),
    build: str('build'),
    allowedPaths: stringList(root, 'allowedPaths', 'target', issues, true),
    checkConfig: path.resolve(baseDir, readString(check, 'config', 'check', issues) ?? ''),
    mapPaths: stringList(map, 'paths', 'map', issues, false),
    mapMaxChars: readInt(map, 'maxChars', 'map', issues, { min: 1000, max: 200_000, fallback: 20_000 }) ?? 20_000,
    tirion: {
      command: optString(tirion, 'command', 'tirion', issues, 'tirion'),
      args: stringList(tirion, 'args', 'tirion', issues, false),
      env: stringMap(tirion, 'env', 'tirion', issues),
      timeoutSeconds: readInt(tirion, 'timeoutSeconds', 'tirion', issues, { min: 10, max: 14_400, fallback: 1800 }) ?? 1800,
    },
    gh: { command: optString(gh, 'command', 'gh', issues, 'gh'), args: stringList(gh, 'args', 'gh', issues, false) },
    provider: parseProvider(root, baseDir, issues),
    sonar: parseSonar(root, baseDir, issues),
    publish: root.publish === true,
    reportIssue: root.reportIssue === true,
    maxAttempts: readInt(root, 'maxAttempts', 'target', issues, { min: 1, max: 6, fallback: 3 }) ?? 3,
    maxReleases: readInt(root, 'maxReleases', 'target', issues, { min: 1, max: 20, fallback: 6 }) ?? 6,
    usageLimit: {
      waitMs: readInt(usage, 'waitMs', 'usageLimit', issues, { min: 1, max: 86_400_000, fallback: 300_000 }) ?? 300_000,
      maxWaits: readInt(usage, 'maxWaits', 'usageLimit', issues, { min: 0, max: 1000, fallback: 100 }) ?? 100,
    },
    retry: {
      baseMs: readInt(retry, 'baseMs', 'retry', issues, { min: 1, max: 600_000, fallback: 2000 }) ?? 2000,
      maxTries: readInt(retry, 'maxTries', 'retry', issues, { min: 1, max: 20, fallback: 6 }) ?? 6,
    },
    blockedRetries: readInt(root, 'blockedRetries', 'target', issues, { min: 0, max: 100, fallback: 8 }) ?? 8,
    commandTimeoutMs: readInt(root, 'commandTimeoutMs', 'target', issues, { min: 1000, max: 7_200_000, fallback: 1_800_000 }) ?? 1_800_000,
    cleanup: root.cleanup === undefined ? '' : str('cleanup'),
    minFreeGb: readInt(root, 'minFreeGb', 'target', issues, { min: 0, max: 1_000_000, fallback: 0 }) ?? 0,
  };
  if (root.quickCheck !== undefined) target.quickCheck = str('quickCheck');
  if (root.branchPrefix !== undefined) {
    const prefix = trimEndChar(str('branchPrefix'), '/');
    if (prefix === '' || !BRANCH.test(prefix) || prefix.includes('..') || prefix.includes('//')) {
      issues.push('branchPrefix is not a plain branch name');
    } else {
      target.branchPrefix = prefix;
    }
  }
  if (root.freeSpacePath !== undefined) target.freeSpacePath = path.resolve(baseDir, str('freeSpacePath'));
  if (issues.length > 0) throw new ConfigError(issues);
  return target;
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

export async function loadTarget(file: string): Promise<Target> {
  const full = path.resolve(file);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(full, 'utf8'));
  } catch (error) {
    throw new ConfigError([`cannot read ${full} as JSON: ${describeError(error)}`]);
  }
  const target = parseTarget(raw, path.dirname(full));
  const issues: string[] = [];
  if (!(await isDirectory(target.repo))) issues.push(`repo "${target.repo}" is not a folder`);
  // .git is a folder in a normal clone and a file in a worktree.
  if (!(await stat(path.join(target.repo, '.git')).then(() => true, () => false))) {
    issues.push(`repo "${target.repo}" is not a git repository`);
  }
  if (issues.length > 0) throw new ConfigError(issues);
  return target;
}
