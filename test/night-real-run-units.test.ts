import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import type { NightContext } from '../src/night/context.ts';
import { EventLog } from '../src/night/events.ts';
import { buildTirionTask } from '../src/night/fix-manager.ts';
import { Heartbeat } from '../src/night/heartbeat.ts';
import { extractJson, fencedBlock, slug } from '../src/night/json.ts';
import { sqlProblem } from '../src/night/mapper.ts';
import { normalizePath } from '../src/night/paths.ts';
import { findTool } from '../src/night/plan-only.ts';
import { parsePlan, plannerInput } from '../src/night/planner.ts';
import { combineExitCodes, targetNames } from '../src/night/run.ts';
import { parseTarget } from '../src/night/target.ts';
import { cleanupWorktrees, recordedWorktrees, recordWorktree } from '../src/night/worktrees.ts';
import { Redactor } from '../src/result/redact.ts';
import { gitBinary } from '../src/util/git-binary.ts';
import { trimChar, trimEndChar } from '../src/util/text.ts';

const tmp = (): string => mkdtempSync(path.join(tmpdir(), 'noreturn-real-run-'));

const release = (id: string, startFrom: unknown): Record<string, unknown> => ({ id, title: 'T', goal: 'G', undo: 'U', startFrom });
const plan = (...releases: Record<string, unknown>[]): string => JSON.stringify({ releases });

describe('every planned release says where it starts', () => {
  it('accepts previous releases followed by one last "new" release', () => {
    const parsed = parsePlan(plan(release('a', 'previous'), release('b', 'previous'), release('c', 'new')), 5);
    assert.deepEqual(parsed.map((r) => r.startFrom), ['previous', 'previous', 'new']);
    assert.equal(parsePlan(plan(release('only', 'new')), 5)[0]?.startFrom, 'new');
  });

  it('refuses a plan whose last release is not "new"', () => {
    assert.throws(() => parsePlan(plan(release('a', 'previous')), 5), /last release must start from the real new version/);
    assert.throws(() => parsePlan(plan(release('a', 'new'), release('b', 'previous')), 5), /last release must start/);
  });

  it('refuses a "new" release that is not the last one', () => {
    assert.throws(() => parsePlan(plan(release('a', 'new'), release('b', 'new')), 5), /only the last release may be "new"/);
    assert.throws(() => parsePlan(plan(release('a', 'new'), release('b', 'previous'), release('c', 'new')), 5), /only the last release may be "new"/);
  });

  it('refuses a missing or unknown startFrom, and lists every problem', () => {
    assert.throws(() => parsePlan(plan(release('a', undefined), release('b', 'new')), 5), /releases\[0\]\.startFrom must be "previous" or "new"/);
    assert.throws(() => parsePlan(plan(release('a', 'latest'), release('b', 'new')), 5), /startFrom must be/);
    assert.throws(() => parsePlan(plan({ id: 'a', title: 'T', goal: 'G', undo: 'U' }), 5), /startFrom/);
  });

  it('tells the Planner about startFrom and gives it the schema differences', () => {
    const input = plannerInput({ baseline: { answer: 'will-break' }, stat: 'a | 1', diff: '+alter table x add column y' });
    assert.match(input, /"startFrom": "previous" or "new"/);
    assert.match(input, /schema and migration differences/);
    assert.match(input, /add column y/);
    assert.doesNotMatch(plannerInput({ baseline: {}, stat: '' }), /schema and migration differences/);
  });
});

describe('what Tirion is told about the real new version', () => {
  const base = { managerText: 'x', allowedPaths: ['src/**'], feedback: undefined };
  const context = { oldSha: 'a'.repeat(40), newSha: 'b'.repeat(40) };

  it('tells it how to read the new version and what the first release starts from', () => {
    const spec = { id: 'r', title: 'Title', goal: 'Goal', undo: 'U', startFrom: 'previous' as const };
    const task = buildTirionTask({ ...base, spec, context });
    assert.match(task, new RegExp(`git show ${context.newSha}:<path>`));
    assert.match(task, new RegExp(`git diff ${context.oldSha} ${context.newSha} -- <path>`));
    assert.match(task, /release before this one is the old version itself/);
    assert.match(task, /starts from the release before it/);
    assert.doesNotMatch(task, /already holds the real new version/);
  });

  it('tells it which release came before and what it did, and that a "new" release holds the merged code', () => {
    const spec = { id: 'r', title: 'Title', goal: 'Goal', undo: 'U', startFrom: 'new' as const };
    const previous = { title: 'Tolerate it', goal: 'Read unknown statuses.', sha: 'c'.repeat(40) };
    const task = buildTirionTask({ ...base, spec, context: { ...context, previous } });
    assert.match(task, /release before this one is "Tolerate it"/);
    assert.match(task, /Read unknown statuses\./);
    assert.match(task, /already holds the real new version/);
    assert.match(task, /cannot be edited/);
    assert.match(task, /Never change tests, CI settings, Sonar settings/);
  });
});

describe('plain string handling instead of slow regular expressions', () => {
  const started = (): number => Date.now();

  it('finds a fenced JSON block, and survives a very long reply', () => {
    assert.deepEqual(extractJson('Here:\n```json\n{"a": 1}\n```\nbye'), { a: 1 });
    assert.deepEqual(extractJson('```JSON {"a": 2} ```'), { a: 2 });
    assert.deepEqual(extractJson('```\n{"a": 3}\n```'), { a: 3 });
    assert.equal(fencedBlock('no fence here'), undefined);
    assert.equal(fencedBlock('```json never closed'), undefined);
    const begin = started();
    const hostile = `\`\`\`json${' \t'.repeat(200_000)}`;
    assert.equal(fencedBlock(hostile), undefined);
    assert.throws(() => extractJson(hostile));
    assert.ok(started() - begin < 2000, 'a long line takes no longer than a short one');
  });

  it('makes a branch-safe slug', () => {
    assert.equal(slug('  Tolerate: the ARCHIVED status!! '), 'tolerate-the-archived-status');
    assert.equal(slug('---a---b---'), 'a-b');
    assert.equal(slug('***'), 'release');
    assert.equal(slug('x'.repeat(100)).length, 40);
    const begin = started();
    assert.equal(slug(`${'-'.repeat(300_000)}a${'-'.repeat(300_000)}`), 'a');
    assert.ok(started() - begin < 2000);
  });

  it('trims characters from the ends', () => {
    assert.equal(trimEndChar('https://x///', '/'), 'https://x');
    assert.equal(trimEndChar('///', '/'), '');
    assert.equal(trimChar('--a-b--', '-'), 'a-b');
    assert.equal(trimEndChar('/'.repeat(500_000), '/'), '');
  });

  it('reads the SonarQube address without a regular expression', () => {
    const sonar = (baseUrl: string) => parseTarget({ ...minimalTarget(), sonar: { projectKey: 'k', baseUrl } }, '/base').sonar;
    const clean = sonar('https://sonar.example.com///');
    assert.equal(clean.kind === 'sonarcloud' ? clean.baseUrl : '', 'https://sonar.example.com');
    for (const local of ['http://localhost', 'http://localhost:9000', 'http://127.0.0.1/', 'http://127.0.0.1:9/x']) {
      assert.doesNotThrow(() => sonar(local), local);
    }
    for (const bad of ['http://localhost.evil.com', 'http://127.0.0.10', 'http://example.com', 'ftp://localhost']) {
      assert.throws(() => sonar(bad), /must be an https URL/, bad);
    }
    const begin = started();
    assert.throws(() => sonar(`http://example.com${'/'.repeat(300_000)}`), /https/);
    assert.ok(started() - begin < 2000);
  });

  it('reads a trailing semicolon and leading "./" without a regular expression', () => {
    assert.equal(sqlProblem('select 1;  \n'), undefined);
    assert.equal(sqlProblem('select 1;; '), 'must be one statement');
    assert.equal(sqlProblem(`select 1${' '.repeat(300_000)};`), undefined);
    assert.equal(normalizePath('./././src/a.ts'), 'src/a.ts');
    assert.equal(normalizePath('src\\a.ts'), 'src/a.ts');
    assert.equal(normalizePath('../a'), '../a');
  });
});

function minimalTarget(): Record<string, unknown> {
  return {
    repo: '.',
    oldRef: 'v1',
    newRef: 'v2',
    releaseBranch: 'release/x',
    prepare: 'true',
    build: 'true',
    allowedPaths: ['src/**'],
    check: { config: 'check.json' },
    sonar: { projectKey: 'k' },
  };
}

describe('git and other tools are started by their full path', () => {
  it('finds git in a system folder and never by a PATH lookup', () => {
    const git = gitBinary();
    assert.ok(path.isAbsolute(git));
    assert.ok(existsSync(git));
  });

  it('finds a tool by its own path or on PATH, and says when it is missing', () => {
    assert.equal(findTool(process.execPath), process.execPath);
    assert.equal(findTool(path.join(tmp(), 'nothing-here')), undefined);
    assert.equal(findTool('definitely-not-a-real-program-name'), undefined);
    assert.ok(findTool('node') !== undefined);
  });
});

describe('several targets, one night', () => {
  it('gives every target file a stable folder name, even when two files share a name', () => {
    assert.deepEqual(targetNames(['/a/Web App.json', '/b/api.json', '/c/api.json', '/d/api.json']), ['web-app', 'api', 'api-2', 'api-3']);
    assert.deepEqual(targetNames(['x/target.json']), ['target']);
  });

  it('puts a person first, then a test that could not run', () => {
    assert.equal(combineExitCodes([0, 0]), 0);
    assert.equal(combineExitCodes([0, 2]), 2);
    assert.equal(combineExitCodes([2, 1, 0]), 1);
    assert.equal(combineExitCodes([]), 0);
  });

  it('reads cleanup and minFreeGb from the target file', () => {
    const plain = parseTarget(minimalTarget(), '/base');
    assert.equal(plain.cleanup, '');
    assert.equal(plain.minFreeGb, 0);
    const set = parseTarget({ ...minimalTarget(), cleanup: 'rm -rf node_modules', minFreeGb: 12 }, '/base');
    assert.equal(set.cleanup, 'rm -rf node_modules');
    assert.equal(set.minFreeGb, 12);
    assert.throws(() => parseTarget({ ...minimalTarget(), minFreeGb: -1 }, '/base'), /minFreeGb/);
    assert.throws(() => parseTarget({ ...minimalTarget(), minFreeGb: 'lots' }, '/base'), /minFreeGb/);
    assert.throws(() => parseTarget({ ...minimalTarget(), cleanup: '' }, '/base'), /cleanup/);
  });

  it('marks each event with its target, in one shared file', () => {
    const dir = tmp();
    const log = new EventLog(dir, new Redactor());
    log.append({ job: 'start', event: 'process-start' });
    log.scoped('web').append({ job: 'map', event: 'job-started' });
    const lines = readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(lines.map((l) => l.target), [null, 'web']);
  });

  it('writes a heartbeat with the current target, job and how long it has run', () => {
    const dir = tmp();
    const heartbeat = new Heartbeat(new EventLog(dir, new Redactor()), 300_000, 1_000);
    heartbeat.beat(2_000);
    heartbeat.current = { target: 'web', job: 'release-2', since: 5_000 };
    heartbeat.beat(65_000);
    const lines = readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { event: string; target: string; job: string; result: Record<string, unknown> });
    assert.deepEqual(lines.map((l) => l.event), ['heartbeat', 'heartbeat']);
    assert.equal(lines[0]?.job, 'idle');
    assert.equal(lines[1]?.target, 'web');
    assert.equal(lines[1]?.job, 'release-2');
    assert.equal(lines[1]?.result.jobRunningMs, 60_000);
    assert.equal(lines[1]?.result.processRunningMs, 64_000);
  });
});

describe('cleanup touches only worktrees this state folder recorded', () => {
  function context(stateDir: string, cleanup: string): NightContext {
    const events = new EventLog(stateDir, new Redactor());
    return {
      target: { cleanup, commandTimeoutMs: 10_000, tirion: { env: {} }, sonar: { kind: 'fake' } },
      name: 'web',
      stateDir,
      events,
    } as unknown as NightContext;
  }

  it('runs the command in each recorded worktree and nowhere else', async () => {
    const stateDir = tmp();
    const mine = path.join(stateDir, 'checkouts', 'abc');
    const alsoMine = path.join(stateDir, 'worktrees', 'r1');
    const stranger = path.join(stateDir, 'unrecorded');
    const outside = tmp();
    for (const dir of [mine, alsoMine, stranger, outside]) mkdirSync(dir, { recursive: true });
    const ctx = context(stateDir, 'touch cleaned.txt');
    recordWorktree(ctx, mine);
    recordWorktree(ctx, mine);
    recordWorktree(ctx, alsoMine);
    recordWorktree(ctx, path.join(stateDir, 'gone'));
    // A recorded folder outside the state folder is never touched, even when it was written into the record.
    recordWorktree(ctx, outside);
    assert.equal(recordedWorktrees(ctx).length, 4);

    const result = await cleanupWorktrees(ctx);
    assert.deepEqual(result.cleaned.sort(), [alsoMine, mine].sort());
    assert.deepEqual(result.failed, []);
    assert.ok(existsSync(path.join(mine, 'cleaned.txt')));
    assert.ok(existsSync(path.join(alsoMine, 'cleaned.txt')));
    assert.ok(!existsSync(path.join(stranger, 'cleaned.txt')));
    assert.ok(!existsSync(path.join(outside, 'cleaned.txt')));
  });

  it('reports a failing command and does nothing when no cleanup is set', async () => {
    const stateDir = tmp();
    const dir = path.join(stateDir, 'checkouts', 'x');
    mkdirSync(dir, { recursive: true });
    const failing = context(stateDir, 'exit 3');
    recordWorktree(failing, dir);
    assert.deepEqual(await cleanupWorktrees(failing), { cleaned: [], failed: [dir] });
    assert.deepEqual(await cleanupWorktrees(context(stateDir, '')), { cleaned: [], failed: [] });
    const events = readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8');
    assert.match(events, /cleanup-failed/);
  });
});

describe('the command line takes several targets and a plan-only switch', () => {
  const io = (): { out: string[]; io: { out: (l: string) => void; err: (l: string) => void } } => {
    const out: string[] = [];
    return { out, io: { out: (l) => out.push(l), err: (l) => out.push(l) } };
  };

  it('needs a target, and a state folder unless it only plans', async () => {
    const a = io();
    assert.equal(await main(['night', '--state', 's'], a.io), 2);
    assert.equal(await main(['night', '--target', 'a.json', '--target', 'b.json'], a.io), 2);
    assert.match(a.out.join('\n'), /Both --target and --state are required/);
    assert.match(a.out.join('\n'), /--plan-only/);
  });

  it('plan-only reports a target file it cannot use, and creates nothing', async () => {
    const root = tmp();
    const a = io();
    const state = path.join(process.cwd(), `never-made-${path.basename(root)}`);
    const code = await main(['night', '--target', path.join(root, 'missing.json'), '--target', path.join(root, 'other.json'), '--plan-only', '--state', state], a.io);
    assert.equal(code, 2);
    assert.ok(!existsSync(state), 'plan-only makes no state folder');
    const text = a.out.join('\n');
    assert.match(text, /Plan only: nothing is changed/);
    assert.equal(text.split('PROBLEM').length - 1 >= 2, true, 'each bad file is listed');
  });
});
