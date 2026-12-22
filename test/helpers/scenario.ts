import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { after, before } from 'node:test';
import pg from 'pg';
import { clientConfig } from '../../src/lab/database.ts';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCheck } from '../../src/commands/check.ts';
import type { ResultFile } from '../../src/result/build.ts';
import { freePort, startPostgres, type TestPostgres } from './postgres.ts';

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures');
export const TOKEN = 'tok-secret-9f2c41';
export const DB_NAME = 'noreturn_lab_test';

const auth = { authorization: 'Bearer {{token}}' };

/** Actions the fixture apps understand. */
export const actions = {
  list: { name: 'list documents', method: 'GET', path: '/documents', headers: auth, kind: 'read' },
  one: { name: 'open seeded document', method: 'GET', path: '/documents/{{docId}}', headers: auth, kind: 'read' },
  bug: { name: 'load report', method: 'GET', path: '/bug', headers: auth, kind: 'read' },
  create: {
    name: 'create document',
    method: 'POST',
    path: '/documents',
    headers: auth,
    body: { title: 'From a test' },
    kind: 'write',
    expectStatus: 201,
  },
  /** A write only the old version runs, and that the old fixture accepts once per title. */
  createOnce: {
    name: 'create once',
    method: 'POST',
    path: '/documents',
    headers: auth,
    body: { title: 'Old once' },
    kind: 'write',
    expectStatus: 201,
    versions: ['old'],
  },
  finish: {
    name: 'finish document',
    method: 'POST',
    path: '/documents/{{docId}}/finish',
    headers: auth,
    kind: 'write',
    versions: ['new'],
  },
};

export interface ScenarioInput {
  oldEnv?: Record<string, string>;
  newEnv?: Record<string, string>;
  actions: unknown[];
  mustHold?: unknown[];
  old?: Record<string, unknown>;
  new?: Record<string, unknown>;
  seed?: Record<string, unknown>;
  database?: Record<string, unknown>;
}

export interface ScenarioRun {
  exitCode: number;
  result: ResultFile;
  lines: string[];
  outDir: string;
  dir: string;
  configPath: string;
}

function envText(extra: Record<string, string> | undefined): string {
  const all = { API_TOKEN: TOKEN, ...extra };
  return `${Object.entries(all)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`;
}

export async function writeScenario(pg: TestPostgres, input: ScenarioInput): Promise<{ dir: string; configPath: string; outDir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'noreturn-scenario-'));
  await writeFile(path.join(dir, 'old.env'), envText(input.oldEnv));
  await writeFile(path.join(dir, 'new.env'), envText(input.newEnv));
  const version = async (name: 'old' | 'new', extra: Record<string, unknown> | undefined): Promise<Record<string, unknown>> => ({
    folder: path.join(FIXTURES, `${name}-app`),
    start: 'node server.mjs',
    migrate: 'node migrate.mjs',
    port: await freePort(),
    healthPath: '/health',
    envFile: `${name}.env`,
    startTimeoutMs: 15_000,
    ...extra,
  });
  const oldSettings = await version('old', input.old);
  let newSettings = await version('new', input.new);
  while (newSettings.port === oldSettings.port) newSettings = await version('new', input.new);
  const config = {
    old: oldSettings,
    new: newSettings,
    database: { adminUrl: pg.adminUrl, name: DB_NAME, ...input.database },
    seed: { command: 'node seed.mjs', ...input.seed },
    actions: input.actions,
    mustHold: input.mustHold ?? [],
  };
  const configPath = path.join(dir, 'noreturn.config.json');
  await writeFile(configPath, JSON.stringify(config, null, 2));
  return { dir, configPath, outDir: path.join(dir, 'out') };
}

export async function runScenario(pg: TestPostgres, input: ScenarioInput): Promise<ScenarioRun> {
  const { dir, configPath, outDir } = await writeScenario(pg, input);
  const lines: string[] = [];
  const exitCode = await runCheck({ configPath, outDir, outRoot: dir, log: (line) => lines.push(line) });
  const result = JSON.parse(await readFile(path.join(outDir, 'result.json'), 'utf8')) as ResultFile;
  return { exitCode, result, lines, outDir, dir, configPath };
}

/**
 * Every scenario file calls this once at its top level, so each file starts its own Postgres on
 * its own free port and can run next to the other files.
 */
export function useScenarioPostgres(): {
  pg: () => TestPostgres;
  databaseExists: () => Promise<boolean>;
} {
  let postgres: TestPostgres | undefined;
  const current = (): TestPostgres => {
    if (postgres === undefined) throw new Error('The test Postgres is not running yet.');
    return postgres;
  };
  before(
    async () => {
      postgres = await startPostgres();
    },
    { timeout: 120_000 },
  );
  after(async () => {
    await postgres?.stop();
  });
  return {
    pg: current,
    databaseExists: async () => {
      const client = new pg.Client(clientConfig(current().adminUrl));
      await client.connect();
      try {
        const result = await client.query('select 1 from pg_database where datname = $1', [DB_NAME]);
        return result.rowCount === 1;
      } finally {
        await client.end();
      }
    },
  };
}

export async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'noreturn-test-'));
  await mkdir(dir, { recursive: true });
  return dir;
}
