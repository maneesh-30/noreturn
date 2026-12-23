import { execFileSync } from 'node:child_process';
import { gitBinary } from '../../src/util/git-binary.ts';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runNight, type NightDeps } from '../../src/night/run.ts';
import { freePort, type TestPostgres } from './postgres.ts';

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures');
const NIGHT = path.join(FIXTURES, 'night');
const NODE_MODULES = path.resolve(import.meta.dirname, '../../node_modules');
export const TOKEN = 'night-token-77aa31';

export const STRICT_LINE = "    if (process.env.LIST_STRICT === '1' && unknown(rows)) throw new Error('unknown document status');\n";

/** One edit script for the fake Tirion. */
export interface TirionAttempt {
  ops?: unknown[];
  killParent?: boolean;
  exit?: number;
  /** Tirion applies its edits, then ends its own turn as incomplete (`recovery_exhausted`, exit 1). */
  unfinished?: boolean;
  /** Tirion stops with this message and changes nothing, like a lost connection. */
  transient?: string;
}

/** The good fix: the old version stops failing on a status it does not know. */
export const goodFix: TirionAttempt = {
  ops: [{ replace: { path: 'server.mjs', search: STRICT_LINE, replace: '' } }],
};

/** A bad fix: a required column with no default, which the previous release cannot live with. */
export const badFix: TirionAttempt = {
  ops: [{ copy: { from: path.join(NIGHT, 'bad-migrate.mjs'), to: 'migrate.mjs' } }],
};

/** Undoes the bad fix and applies the good one. */
export const repairedFix: TirionAttempt = {
  ops: [{ copy: { from: path.join(FIXTURES, 'old-app', 'migrate.mjs'), to: 'migrate.mjs' } }, ...(goodFix.ops ?? [])],
};

/** Tirion changes nothing: the real new version already works with the release before it. */
export const noChange: TirionAttempt = { ops: [] };

/** A safe release: tolerate the new status, and add the column the new version will add (so the new migration clashes). */
export const safeFixWithColumn: TirionAttempt = {
  ops: [...(goodFix.ops ?? []), { copy: { from: path.join(NIGHT, 'safe-migrate.mjs'), to: 'migrate.mjs' } }],
};

/** What the last release does about that clash: the new migration may run when the column is already there. */
export const adaptNewMigration: TirionAttempt = {
  ops: [{ replace: { path: 'migrate.mjs', search: 'add column note text', replace: 'add column if not exists note text' } }],
};

export interface NightSetup {
  /** Another fixture whose repo, remote and `gh` state this one shares. */
  sameRepoAs?: NightFixture;
  releaseBranch?: string;
  /** Extra settings for the target file, such as `branchPrefix`. */
  targetExtra?: Record<string, unknown>;
  /** The attempts of every release that has no entry in `byRelease`. */
  attempts: TirionAttempt[];
  /** Attempts of one release, by its id. The default plan's last release changes nothing. */
  byRelease?: Record<string, TirionAttempt[]>;
  sonar?: { statuses: string[]; issues?: unknown[]; conditions?: unknown[] };
  publish?: boolean;
  maxAttempts?: number;
  planner?: unknown[];
  mapper?: unknown;
  allowedPaths?: string[];
  /** The next calls to the fake `gh` fail like a dropped connection. */
  ghFailures?: number;
  blockedRetries?: number;
}

export interface NightFixture {
  root: string;
  repo: string;
  remote: string;
  targetPath: string;
  stateDir: string;
  /** The target's own folder under the state folder: its facts, checks and queue. */
  targetState: string;
  ghState: string;
  tirionDir: string;
  oldSha: string;
  newSha: string;
  releaseBranch: string;
}

const gitIn = (cwd: string, args: string[]): string =>
  execFileSync(gitBinary(), ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

export const git = gitIn;

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function copyApp(app: 'old-app' | 'new-app', repo: string): void {
  for (const name of ['server.mjs', 'migrate.mjs', 'seed.mjs']) {
    const from = path.join(FIXTURES, app, name);
    if (existsSync(from)) cpSync(from, path.join(repo, name));
  }
}

const MAPPER_REPLY = {
  actions: [
    {
      name: 'open seeded document',
      method: 'GET',
      path: '/documents/{{docId}}',
      headers: { authorization: 'Bearer {{token}}' },
      kind: 'read',
    },
    { name: 'uses a value the seed lacks', method: 'GET', path: '/x/{{nothing}}', kind: 'read' },
  ],
  mustHold: [
    { name: 'a document exists', sql: 'select count(*) >= 1 from documents' },
    { name: 'tries to delete', sql: 'delete from documents' },
  ],
};

/** A safe release that tolerates the new status, then the release that starts from the real new version. */
export const PLAN_REPLY = {
  releases: [
    {
      id: 'tolerate-archived',
      title: 'Tolerate the archived status',
      goal: 'Listing documents must keep working when a document has a status this version does not know.',
      undo: 'The release before it keeps working with the same data.',
      startFrom: 'previous',
    },
    {
      id: 'adopt-new-version',
      title: 'Adopt the new version',
      goal: 'The real new version works together with the release before it.',
      undo: 'The release before it keeps working with the same data.',
      startFrom: 'new',
    },
  ],
};

/** A git repo with an old and a new commit made from the two fixture apps, a bare remote, and every config file. */
export function createNightFixture(pg: TestPostgres, ports: { old: number; new: number }, setup: NightSetup): NightFixture {
  const root = mkdtempSync(path.join(tmpdir(), 'noreturn-night-'));
  // `sameRepoAs`: a second target on the very same repo, remote and fake `gh` state.
  const repo = setup.sameRepoAs?.repo ?? path.join(root, 'repo');
  const remote = setup.sameRepoAs?.remote ?? path.join(root, 'remote.git');
  if (setup.sameRepoAs === undefined) {
    mkdirSync(repo);
    gitIn(repo, ['init', '-q', '-b', 'main']);
    writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
    copyApp('old-app', repo);
    gitIn(repo, ['add', '-A']);
    gitIn(repo, ['commit', '-q', '-m', 'old version']);
    gitIn(repo, ['tag', 'v-old']);
    copyApp('new-app', repo);
    gitIn(repo, ['add', '-A']);
    gitIn(repo, ['commit', '-q', '-m', 'new version']);
    gitIn(repo, ['tag', 'v-new']);
    gitIn(root, ['init', '-q', '--bare', remote]);
    gitIn(repo, ['remote', 'add', 'origin', remote]);
    gitIn(repo, ['push', '-q', 'origin', 'main']);
  }

  const tirionDir = path.join(root, 'tirion');
  const ghState = setup.sameRepoAs?.ghState ?? path.join(root, 'gh.json');
  const auth = { authorization: 'Bearer {{token}}' };
  writeFileSync(path.join(root, 'old.env'), `API_TOKEN=${TOKEN}\nLIST_STRICT=1\n`);
  writeFileSync(path.join(root, 'new.env'), `API_TOKEN=${TOKEN}\nFINISH_STATUS=archived\n`);
  const version = (name: 'old' | 'new') => ({
    folder: '.',
    start: 'node server.mjs',
    migrate: 'node migrate.mjs',
    port: ports[name],
    healthPath: '/health',
    envFile: `${name}.env`,
    startTimeoutMs: 15_000,
  });
  writeJson(path.join(root, 'check.config.json'), {
    old: version('old'),
    new: version('new'),
    database: { adminUrl: pg.adminUrl, name: 'noreturn_night_test' },
    seed: { command: 'node seed.mjs' },
    actions: [
      { name: 'list documents', method: 'GET', path: '/documents', headers: auth, kind: 'read' },
      { name: 'create document', method: 'POST', path: '/documents', headers: auth, body: { title: 'Night' }, kind: 'write', expectStatus: 201 },
      { name: 'finish document', method: 'POST', path: '/documents/{{docId}}/finish', headers: auth, kind: 'write', versions: ['new'] },
    ],
    mustHold: [],
  });
  writeJson(path.join(root, 'provider.json'), {
    mapper: [setup.mapper ?? MAPPER_REPLY],
    planner: setup.planner ?? [PLAN_REPLY],
    'fix-manager': [{ task: 'Make the list endpoint tolerate unknown statuses.' }],
    reporter: ['Release one was handled. See the facts below for what was tested.'],
  });
  writeJson(path.join(root, 'tirion.json'), { attempts: setup.attempts, byRelease: setup.byRelease ?? { 'adopt-new-version': [noChange] } });
  writeJson(path.join(root, 'sonar.json'), setup.sonar ?? { statuses: ['OK'] });
  const target = {
    repo,
    oldRef: 'v-old',
    newRef: 'v-new',
    releaseBranch: setup.releaseBranch ?? 'release/night',
    remote: 'origin',
    prepare: `ln -sfn "${NODE_MODULES}" node_modules`,
    build: 'node --check server.mjs && node --check migrate.mjs',
    allowedPaths: setup.allowedPaths ?? ['server.mjs', 'migrate.mjs', 'seed.mjs'],
    check: { config: 'check.config.json' },
    map: { paths: ['server.mjs', 'migrate.mjs'], maxChars: 5000 },
    tirion: {
      command: process.execPath,
      args: [path.join(NIGHT, 'fake-tirion.mjs')],
      env: { FAKE_TIRION_DIR: tirionDir, FAKE_TIRION_SCRIPT: path.join(root, 'tirion.json') },
      timeoutSeconds: 60,
    },
    gh: { command: process.execPath, args: [path.join(NIGHT, 'fake-gh.mjs'), ghState] },
    provider: { kind: 'scripted', script: 'provider.json' },
    sonar: { kind: 'fake', script: 'sonar.json' },
    publish: setup.publish ?? true,
    maxAttempts: setup.maxAttempts ?? 3,
    maxReleases: 3,
    usageLimit: { waitMs: 1, maxWaits: 3 },
    retry: { baseMs: 1, maxTries: 2 },
    blockedRetries: setup.blockedRetries ?? 3,
    ...setup.targetExtra,
  };
  if (setup.ghFailures !== undefined) writeJson(ghState, { prs: [], failures: setup.ghFailures });
  const targetPath = path.join(root, 'target.json');
  writeJson(targetPath, target);
  return {
    root,
    repo,
    remote,
    targetPath,
    stateDir: path.join(root, 'state'),
    targetState: path.join(root, 'state', 'targets', 'target'),
    ghState,
    tirionDir,
    oldSha: gitIn(repo, ['rev-parse', 'v-old']),
    newSha: gitIn(repo, ['rev-parse', 'v-new']),
    releaseBranch: setup.releaseBranch ?? 'release/night',
  };
}

export async function newPorts(): Promise<{ old: number; new: number }> {
  const first = await freePort();
  let second = await freePort();
  while (second === first) second = await freePort();
  return { old: first, new: second };
}

export async function runInProcess(fixture: NightFixture, deps: NightDeps = {}): Promise<{ exitCode: number; lines: string[] }> {
  const lines: string[] = [];
  const exitCode = await runNight(
    {
      targetPaths: [fixture.targetPath],
      stateDir: fixture.stateDir,
      stateRoot: fixture.root,
      log: (line) => lines.push(line),
    },
    deps,
  );
  return { exitCode, lines };
}

/** Several fixtures, one after the other, as one night: targets in the order given. */
export async function runManyInProcess(
  fixtures: NightFixture[],
  options: { stateDir: string; stateRoot: string },
  deps: NightDeps = {},
): Promise<{ exitCode: number; lines: string[] }> {
  const lines: string[] = [];
  const exitCode = await runNight(
    { targetPaths: fixtures.map((fixture) => fixture.targetPath), stateDir: options.stateDir, stateRoot: options.stateRoot, log: (line) => lines.push(line) },
    deps,
  );
  return { exitCode, lines };
}

export function readEvents(fixture: NightFixture): { job: string; agent: string | null; event: string; result: unknown }[] {
  const file = path.join(fixture.stateDir, 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { job: string; agent: string | null; event: string; result: unknown });
}

export function readFacts(fixture: NightFixture): { key: string; status: string; detail: string }[] {
  return JSON.parse(readFileSync(path.join(fixture.targetState, 'facts.json'), 'utf8')) as { key: string; status: string; detail: string }[];
}

export function tirionPrompts(fixture: NightFixture): { attempt: number; prompt: string }[] {
  const file = path.join(fixture.tirionDir, 'prompts.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { attempt: number; prompt: string });
}

export interface FakePullRequest {
  number: number;
  head: string;
  base: string;
  body: string;
}

export function pullRequests(fixture: NightFixture): FakePullRequest[] {
  if (!existsSync(fixture.ghState)) return [];
  return (JSON.parse(readFileSync(fixture.ghState, 'utf8')) as { prs: FakePullRequest[] }).prs;
}

export function releaseHead(fixture: NightFixture): string {
  return gitIn(fixture.repo, ['rev-parse', `refs/heads/${fixture.releaseBranch}`]);
}

export function isAncestor(fixture: NightFixture, ancestor: string, descendant: string): boolean {
  try {
    gitIn(fixture.repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

export function commitsAhead(fixture: NightFixture): number {
  return Number(gitIn(fixture.repo, ['rev-list', '--count', `${fixture.oldSha}..${fixture.releaseBranch}`]));
}
