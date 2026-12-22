import path from 'node:path';
import { ConfigError } from '../errors.ts';
import { databaseNameProblem } from '../lab/database.ts';
import { localDatabaseProblem } from '../lab/localhost.ts';
import type {
  ActionConfig,
  CheckConfig,
  Config,
  DatabaseConfig,
  FormPart,
  VersionConfig,
  VersionName,
} from '../types.ts';
import { placeholderNames, UNIQUE_KEY } from '../runs/template.ts';
import { asObject, noUnknownKeys, readInt, readPath, readString, type Issues, type Raw } from './read.ts';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];
const VERSION_KEYS = ['folder', 'start', 'migrate', 'port', 'healthPath', 'envFile', 'startTimeoutMs'];
const ACTION_KEYS = ['name', 'method', 'path', 'headers', 'body', 'form', 'kind', 'versions', 'expectStatus'];
const FORM_PART_KEYS = ['name', 'value', 'file', 'contentType'];

function parseVersion(raw: unknown, name: VersionName, baseDir: string, issues: Issues): VersionConfig | undefined {
  const where = name;
  const obj = asObject(raw, where, issues);
  if (obj === undefined) return undefined;
  noUnknownKeys(obj, VERSION_KEYS, where, issues);
  const folder = readString(obj, 'folder', where, issues);
  const start = readString(obj, 'start', where, issues);
  const migrate = readString(obj, 'migrate', where, issues);
  const port = readInt(obj, 'port', where, issues, { min: 1, max: 65535 });
  const healthPath = readPath(obj, 'healthPath', where, issues);
  const envFile = readString(obj, 'envFile', where, issues);
  const startTimeoutMs = readInt(obj, 'startTimeoutMs', where, issues, { min: 1000, max: 600_000, fallback: 60_000 });
  if (
    folder === undefined ||
    start === undefined ||
    migrate === undefined ||
    port === undefined ||
    healthPath === undefined ||
    envFile === undefined ||
    startTimeoutMs === undefined
  ) {
    return undefined;
  }
  return {
    folder: path.resolve(baseDir, folder),
    start,
    migrate,
    port,
    healthPath,
    envFile: path.resolve(baseDir, envFile),
    startTimeoutMs,
  };
}

function parseDatabase(raw: unknown, issues: Issues): DatabaseConfig | undefined {
  const obj = asObject(raw, 'database', issues);
  if (obj === undefined) return undefined;
  noUnknownKeys(obj, ['adminUrl', 'name'], 'database', issues);
  const adminUrl = readString(obj, 'adminUrl', 'database', issues);
  const name = readString(obj, 'name', 'database', issues);
  if (adminUrl !== undefined) {
    const problem = localDatabaseProblem(adminUrl);
    if (problem !== undefined) issues.push(`database.adminUrl ${problem}`);
  }
  if (name !== undefined) {
    const problem = databaseNameProblem(name);
    if (problem !== undefined) issues.push(`database.name ${problem}`);
  }
  return adminUrl === undefined || name === undefined ? undefined : { adminUrl, name };
}

function parseHeaders(raw: unknown, where: string, issues: Issues): Record<string, string> {
  if (raw === undefined) return {};
  const obj = asObject(raw, `${where}.headers`, issues);
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj ?? {})) {
    if (typeof value === 'string') headers[key] = value;
    else issues.push(`${where}.headers.${key} must be a string`);
  }
  return headers;
}

function parseVersions(raw: unknown, where: string, issues: Issues): VersionName[] {
  if (raw === undefined) return ['old', 'new'];
  const valid = Array.isArray(raw) && raw.length > 0 && raw.every((item) => item === 'old' || item === 'new');
  if (!valid) {
    issues.push(`${where}.versions must be a list with "old", "new" or both`);
    return ['old', 'new'];
  }
  return [...new Set(raw as VersionName[])];
}

function parseFormPart(raw: unknown, where: string, baseDir: string, issues: Issues): FormPart | undefined {
  const obj = asObject(raw, where, issues);
  if (obj === undefined) return undefined;
  noUnknownKeys(obj, FORM_PART_KEYS, where, issues);
  const name = readString(obj, 'name', where, issues);
  const hasValue = obj.value !== undefined;
  const hasFile = obj.file !== undefined;
  if (hasValue === hasFile) {
    issues.push(`${where} needs exactly one of value or file`);
    return undefined;
  }
  if (hasValue) {
    const value = obj.value;
    if (obj.contentType !== undefined) issues.push(`${where}.contentType only applies to a file part`);
    if (typeof value !== 'string' && (typeof value !== 'object' || value === null)) {
      issues.push(`${where}.value must be text or a JSON object`);
      return undefined;
    }
    return name === undefined ? undefined : { name, value };
  }
  const configured = readString(obj, 'file', where, issues);
  let contentType: string | undefined;
  if (obj.contentType !== undefined) contentType = readString(obj, 'contentType', where, issues);
  if (name === undefined || configured === undefined) return undefined;
  const part: FormPart = { name, file: path.resolve(baseDir, configured), configured };
  if (contentType !== undefined) part.contentType = contentType;
  return part;
}

function parseForm(raw: unknown, where: string, baseDir: string, issues: Issues): FormPart[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    issues.push(`${where}.form must be a list of parts with at least one part`);
    return undefined;
  }
  const parts = raw.map((item: unknown, index) => parseFormPart(item, `${where}.form[${index}]`, baseDir, issues));
  return parts.every((part) => part !== undefined) ? parts : undefined;
}

function parseAction(raw: unknown, index: number, baseDir: string, issues: Issues): ActionConfig | undefined {
  const where = `actions[${index}]`;
  const obj = asObject(raw, where, issues);
  if (obj === undefined) return undefined;
  noUnknownKeys(obj, ACTION_KEYS, where, issues);
  const name = readString(obj, 'name', where, issues);
  const method = readString(obj, 'method', where, issues)?.toUpperCase();
  const requestPath = readPath(obj, 'path', where, issues);
  const kind = obj.kind;
  if (method !== undefined && !METHODS.includes(method)) {
    issues.push(`${where}.method must be one of ${METHODS.join(', ')}`);
  }
  if (kind !== 'read' && kind !== 'write') issues.push(`${where}.kind must be "read" or "write"`);
  const headers = parseHeaders(obj.headers, where, issues);
  const versions = parseVersions(obj.versions, where, issues);
  const expectStatus =
    obj.expectStatus === undefined ? undefined : readInt(obj, 'expectStatus', where, issues, { min: 100, max: 599 });
  if (name === undefined || method === undefined || requestPath === undefined) return undefined;
  if (!METHODS.includes(method) || (kind !== 'read' && kind !== 'write')) return undefined;
  const action: ActionConfig = { name, method, path: requestPath, headers, kind, versions };
  if (obj.body !== undefined) action.body = obj.body;
  if (obj.form !== undefined) {
    if (obj.body !== undefined) issues.push(`${where} cannot have both form and body; use one`);
    if (Object.keys(headers).some((header) => header.toLowerCase() === 'content-type')) {
      issues.push(`${where}.headers must not set content-type for a form; it is set with the form boundary`);
    }
    const form = parseForm(obj.form, where, baseDir, issues);
    if (form === undefined) return undefined;
    action.form = form;
  }
  if (expectStatus !== undefined) action.expectStatus = expectStatus;
  return action;
}

function parseCheck(raw: unknown, index: number, issues: Issues): CheckConfig | undefined {
  const where = `mustHold[${index}]`;
  const obj = asObject(raw, where, issues);
  if (obj === undefined) return undefined;
  noUnknownKeys(obj, ['name', 'sql'], where, issues);
  const name = readString(obj, 'name', where, issues);
  const sql = readString(obj, 'sql', where, issues);
  if (sql !== undefined && placeholderNames(sql).includes(UNIQUE_KEY)) {
    issues.push(`${where}.sql uses {{${UNIQUE_KEY}}}, which only a request has: a check has no request to give it a value`);
  }
  return name === undefined || sql === undefined ? undefined : { name, sql };
}

function parseList<T extends { name: string }>(
  raw: unknown,
  key: string,
  issues: Issues,
  parseOne: (item: unknown, index: number, issues: Issues) => T | undefined,
  required: boolean,
): T[] {
  if (raw === undefined && !required) return [];
  if (!Array.isArray(raw) || (required && raw.length === 0)) {
    issues.push(`${key} must be a list${required ? ' with at least one item' : ''}`);
    return [];
  }
  const items: T[] = [];
  raw.forEach((item: unknown, index) => {
    const parsed = parseOne(item, index, issues);
    if (parsed === undefined) return;
    if (items.some((other) => other.name === parsed.name)) {
      issues.push(`${key}[${index}].name "${parsed.name}" is used twice`);
    }
    items.push(parsed);
  });
  return items;
}

function parseSeed(raw: unknown, issues: Issues): { command: string } | undefined {
  const obj = asObject(raw, 'seed', issues);
  if (obj === undefined) return undefined;
  noUnknownKeys(obj, ['command'], 'seed', issues);
  const command = readString(obj, 'command', 'seed', issues);
  return command === undefined ? undefined : { command };
}

/** Checks a parsed JSON value and returns the settings, or throws a ConfigError listing every problem. */
export function parseConfig(raw: unknown, baseDir: string): Config {
  const issues: Issues = [];
  const root: Raw | undefined = asObject(raw, 'config', issues);
  if (root === undefined) throw new ConfigError(issues);
  noUnknownKeys(root, ['old', 'new', 'database', 'seed', 'actions', 'mustHold'], '', issues);
  const oldVersion = parseVersion(root.old, 'old', baseDir, issues);
  const newVersion = parseVersion(root.new, 'new', baseDir, issues);
  const database = parseDatabase(root.database, issues);
  const seed = parseSeed(root.seed, issues);
  const actions = parseList(
    root.actions,
    'actions',
    issues,
    (item, index, found) => parseAction(item, index, baseDir, found),
    true,
  );
  const mustHold = parseList(root.mustHold, 'mustHold', issues, parseCheck, false);
  if (oldVersion !== undefined && newVersion !== undefined && oldVersion.port === newVersion.port) {
    issues.push('old.port and new.port must differ, because both versions run together');
  }
  if (issues.length > 0 || !oldVersion || !newVersion || !database || !seed) throw new ConfigError(issues);
  return { old: oldVersion, new: newVersion, database, seed, actions, mustHold };
}
