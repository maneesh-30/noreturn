import pg from 'pg';
import { CouldNotTestError } from '../errors.ts';
import { describeError } from '../util/text.ts';
import { assertLocalDatabase } from './localhost.ts';

const DATABASE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const PROTECTED_DATABASES = new Set(['postgres', 'template0', 'template1']);

/** Returns a problem description for a database name the lab must not drop, or undefined. */
export function databaseNameProblem(name: string): string | undefined {
  if (!DATABASE_NAME.test(name)) {
    return 'must start with a letter or underscore and use only letters, digits and underscores (63 characters at most)';
  }
  if (PROTECTED_DATABASES.has(name.toLowerCase())) {
    return 'is a system database; the lab deletes its database, so it must be a throwaway name';
  }
  return undefined;
}

/** Builds pg settings from the URL parts, so the host that was checked is the host that is used. */
export function clientConfig(rawUrl: string, database?: string): pg.ClientConfig {
  const url = new URL(rawUrl);
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port === '' ? 5432 : Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: database ?? (decodeURIComponent(url.pathname.slice(1)) || 'postgres'),
  };
}

export function databaseUrl(adminUrl: string, name: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${encodeURIComponent(name)}`;
  return url.toString();
}

export function urlPassword(rawUrl: string): string {
  return decodeURIComponent(new URL(rawUrl).password);
}

async function withClient<T>(config: pg.ClientConfig, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(config);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

function guard(adminUrl: string, name: string): void {
  assertLocalDatabase(adminUrl);
  const problem = databaseNameProblem(name);
  if (problem !== undefined) {
    throw new CouldNotTestError(`Refusing to use database "${name}": it ${problem}`);
  }
}

export async function recreateDatabase(adminUrl: string, name: string): Promise<void> {
  guard(adminUrl, name);
  try {
    await withClient(clientConfig(adminUrl), async (client) => {
      await client.query(`drop database if exists "${name}" with (force)`);
      await client.query(`create database "${name}"`);
    });
  } catch (error) {
    throw new CouldNotTestError(`Cannot create the clean database: ${describeError(error)}`);
  }
}

export async function dropDatabase(adminUrl: string, name: string): Promise<void> {
  guard(adminUrl, name);
  await withClient(clientConfig(adminUrl), async (client) => {
    await client.query(`drop database if exists "${name}" with (force)`);
  });
}

/** A check passes only when its first row's first column is exactly true. */
export async function evaluateCheck(url: string, sql: string): Promise<{ ok: boolean; error?: string }> {
  try {
    return await withClient(clientConfig(url), async (client) => {
      const result = await client.query({ text: sql, rowMode: 'array' });
      const value: unknown = (result.rows as unknown[][])[0]?.[0];
      return value === true ? { ok: true } : { ok: false, error: `returned ${JSON.stringify(value) ?? 'no rows'}` };
    });
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}
