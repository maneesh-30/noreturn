import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import type { NightContext } from '../src/night/context.ts';
import { EventLog } from '../src/night/events.ts';
import { buildTirionTask } from '../src/night/fix-manager.ts';
import { Heartbeat } from '../src/night/heartbeat.ts';
import { extractJson, fencedBlock, slug } from '../src/night/json.ts';
import { mapperInput, sqlProblem, validateProposals } from '../src/night/mapper.ts';
import { realFreeGb, spaceFolder } from '../src/night/disk.ts';
import { normalizePath } from '../src/night/paths.ts';
import { findTool } from '../src/night/plan-only.ts';
import { parsePlan, plannerInput } from '../src/night/planner.ts';
import { combineExitCodes, runNight, targetNames } from '../src/night/run.ts';
import { branchPrefixOf, claimBranchPrefix, parseTarget } from '../src/night/target.ts';
import { newUniqueValue, placeholderNames } from '../src/runs/template.ts';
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

const sampleTemplate = (): Record<string, unknown> => {
  const version = { folder: '.', start: 'node s.mjs', migrate: 'node m.mjs', healthPath: '/health', envFile: 'x.env' };
  return {
    old: { ...version, port: 4001 },
    new: { ...version, port: 4002 },
    database: { adminUrl: 'postgres://u:p@localhost:5432/postgres', name: 'noreturn_unit' },
    seed: { command: 'node seed.mjs' },
    actions: [{ name: 'list', method: 'GET', path: '/x', kind: 'read' }],
    mustHold: [],
  };
};

describe('{{unique}} for the Mapper', () => {
  const signUp = { name: 'sign up', method: 'POST', path: '/signup', body: { email: '{{unique}}@example.test' }, kind: 'write' };

  it('keeps a request that uses {{unique}} without the seed giving it', () => {
    const result = validateProposals(sampleTemplate(), '/base', ['docId'], { actions: [signUp], mustHold: [] });
    assert.deepEqual(result.rejected, []);
    assert.equal(result.accepted.actions.length, 1);
  });

  it('still refuses an unknown name, and refuses {{unique}} in a check with a clear reason', () => {
    const result = validateProposals(sampleTemplate(), '/base', [], {
      actions: [{ ...signUp, name: 'other', path: '/x/{{nothing}}' }],
      mustHold: [{ name: 'no request here', sql: "select count(*) = 0 from users where email = {{unique}}" }],
    });
    assert.equal(result.accepted.actions.length + result.accepted.mustHold.length, 0);
    assert.match(result.rejected[0]?.reason ?? '', /\{\{nothing\}\}/);
    assert.match(result.rejected[1]?.reason ?? '', /\{\{unique\}\}.*no request/);
  });

  it('tells the Mapper in its prompt and in its input', () => {
    const prompt = readFileSync(path.resolve(import.meta.dirname, '../prompts/mapper.md'), 'utf8');
    assert.match(prompt, /\{\{unique\}\}/);
    assert.match(prompt, /has to be new each time/);
    assert.match(prompt, /Never use `\{\{unique\}\}` in a must-hold check/);
    assert.match(mapperInput({ actionNames: [], checkNames: [], seedKeys: [], stat: '', diff: '' }), /\{\{unique\}\} is a new value in every request/);
  });

  it('gives lower-case letters and digits, a new one each time', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const value = newUniqueValue();
      assert.match(value, /^[a-z0-9]{10}$/);
      seen.add(value);
    }
    assert.equal(seen.size, 200);
    assert.deepEqual(placeholderNames('{{unique}} and {{ unique }} and {{id}}'), ['unique', 'id']);
  });
});

describe('Tirion is told to keep every command in the foreground', () => {
  it('has the rule in the task text, with and without a failure to repeat', () => {
    const spec = { id: 'r', title: 'T', goal: 'G', undo: 'U', startFrom: 'previous' as const };
    for (const feedback of [undefined, 'EXACT FAILURE']) {
      const task = buildTirionTask({ spec, managerText: 'x', allowedPaths: ['src/**'], feedback });
      assert.match(task, /Run every command in the foreground and wait for it to finish\. Never start a background command\./);
    }
  });
});

describe('branch prefix, optional token and the disk to measure', () => {
  it('reads branchPrefix and freeSpacePath, and defaults to the target name', () => {
    const plain = parseTarget(minimalTarget(), '/base');
    assert.equal(plain.branchPrefix, undefined);
    assert.equal(branchPrefixOf(plain, 'web'), 'noreturn/web');
    assert.equal(plain.freeSpacePath, undefined);
    const set = parseTarget({ ...minimalTarget(), branchPrefix: 'nightly/web/', freeSpacePath: '/mnt/c/work' }, '/base');
    assert.equal(set.branchPrefix, 'nightly/web');
    assert.equal(branchPrefixOf(set, 'web'), 'nightly/web');
    assert.equal(set.freeSpacePath, '/mnt/c/work');
    assert.equal(parseTarget({ ...minimalTarget(), freeSpacePath: 'drive' }, '/base').freeSpacePath, path.resolve('/base', 'drive'));
    for (const bad of ['', '/', 'a b', 'a..b', 'a//b', '-x', 5]) {
      assert.throws(() => parseTarget({ ...minimalTarget(), branchPrefix: bad }, '/base'), /branchPrefix/, String(bad));
    }
  });

  it('measures the disk of freeSpacePath when set, else the state folder', () => {
    const plain = parseTarget(minimalTarget(), '/base');
    assert.equal(spaceFolder(plain, '/state'), '/state');
    assert.equal(spaceFolder({ ...plain, freeSpacePath: '/mnt/c' }, '/state'), '/mnt/c');
    assert.ok(realFreeGb(tmp()) > 0);
  });

  it('two targets with the same prefix on one repo clash; other combinations do not', () => {
    const claims = new Map<string, string>();
    const one = parseTarget({ ...minimalTarget(), branchPrefix: 'noreturn/shared' }, '/base');
    const same = parseTarget({ ...minimalTarget(), branchPrefix: 'noreturn/shared' }, '/base');
    assert.equal(claimBranchPrefix(claims, one, 'a'), undefined);
    assert.equal(claimBranchPrefix(claims, one, 'a'), undefined, 'the same target may claim again');
    assert.match(claimBranchPrefix(claims, same, 'b') ?? '', /Target "b" uses the branch prefix "noreturn\/shared".*"a" already uses/);
    // Default prefixes are per target name, so they never clash.
    assert.equal(claimBranchPrefix(claims, parseTarget(minimalTarget(), '/base'), 'c'), undefined);
    assert.equal(claimBranchPrefix(claims, parseTarget(minimalTarget(), '/base'), 'd'), undefined);
    // Another repo may use the same prefix.
    assert.equal(claimBranchPrefix(claims, parseTarget({ ...minimalTarget(), repo: 'other', branchPrefix: 'noreturn/shared' }, '/base'), 'e'), undefined);
  });
});

describe('--plan-only', () => {
  function gitRepo(remoteAddress = '/somewhere/remote.git'): string {
    const repo = tmp();
    const git = (...args: string[]): void => {
      execFileSync(gitBinary(), ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
    };
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', remoteAddress);
    writeFileSync(path.join(repo, 'a.txt'), '1');
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    git('tag', 'v1');
    writeFileSync(path.join(repo, 'a.txt'), '2');
    git('commit', '-q', '-am', 'two');
    git('tag', 'v2');
    return repo;
  }

  function targetFile(repo: string, extra: Record<string, unknown>): string {
    const dir = tmp();
    writeFileSync(path.join(dir, 'check.json'), '{}');
    const file = path.join(dir, 'target.json');
    writeFileSync(
      file,
      JSON.stringify({
        repo,
        oldRef: 'v1',
        newRef: 'v2',
        releaseBranch: 'release/x',
        prepare: 'true',
        build: 'true',
        allowedPaths: ['src/**'],
        check: { config: 'check.json' },
        tirion: { command: process.execPath },
        gh: { command: process.execPath, args: [path.resolve(import.meta.dirname, 'fixtures/night/fake-gh.mjs'), path.join(dir, 'gh.json')] },
        provider: { kind: 'claude-cli', command: process.execPath },
        sonar: { projectKey: 'k' },
        publish: true,
        ...extra,
      }),
    );
    return file;
  }

  async function plan(files: string[]): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    const code = await runNight({ targetPaths: files, planOnly: true, log: (line) => lines.push(line) });
    return { code, text: lines.join('\n') };
  }

  it('does not call a missing SONAR_TOKEN a problem', async () => {
    const saved = process.env.SONAR_TOKEN;
    delete process.env.SONAR_TOKEN;
    try {
      const { code, text } = await plan([targetFile(gitRepo(), {})]);
      assert.match(text, /ok\s+SonarQube token: SONAR_TOKEN is not set; fine for a public project/);
      assert.doesNotMatch(text, /PROBLEM.*SonarQube/);
      assert.doesNotMatch(text, /PROBLEM.*SONAR_TOKEN/);
      assert.equal(code, 0, text);
      process.env.SONAR_TOKEN = 'x';
      assert.match((await plan([targetFile(gitRepo(), {})])).text, /SONAR_TOKEN is set/);
    } finally {
      if (saved === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = saved;
    }
  });

  it('measures freeSpacePath and shows the branch prefix', async () => {
    const drive = tmp();
    const { text } = await plan([targetFile(gitRepo(), { freeSpacePath: drive, minFreeGb: 1_000_000 })]);
    assert.match(text, new RegExp(`PROBLEM\\s+free disk at ${drive.replaceAll('/', '\\/')}: [0-9.]+ GB \\(this target needs 1000000 GB\\)`));
    assert.match(text, /branches: noreturn\/target\/r<N>-\.\.\./);
  });

  it('prints the repository that pull requests go to', async () => {
    const hosted = await plan([targetFile(gitRepo('git@github.com:owner/name.git'), {})]);
    assert.match(hosted.text, /ok\s+pull requests go to github\.com\/owner\/name \(remote origin\)/);
    assert.equal(hosted.code, 0, hosted.text);
    const local = await plan([targetFile(gitRepo(), {})]);
    assert.match(local.text, /ok\s+pull requests: remote origin is a local path/);
    const odd = await plan([targetFile(gitRepo('https://user:ghp_secret@github.com/justowner'), {})]);
    assert.match(odd.text, /PROBLEM\s+pull requests: .*remote "origin"/);
    assert.doesNotMatch(odd.text, /ghp_secret|justowner/);
    assert.equal(odd.code, 2);
    const off = await plan([targetFile(gitRepo('git@github.com:owner/name.git'), { publish: false })]);
    assert.doesNotMatch(off.text, /pull requests go to/);
  });

  it('lists two targets with one prefix on one repo as a problem', async () => {
    const repo = gitRepo();
    const { code, text } = await plan([targetFile(repo, { branchPrefix: 'noreturn/shared' }), targetFile(repo, { branchPrefix: 'noreturn/shared' })]);
    assert.equal(code, 2);
    assert.match(text, /PROBLEM\s+Target "target-2" uses the branch prefix "noreturn\/shared"/);
    const fine = await plan([targetFile(repo, {}), targetFile(repo, {})]);
    assert.doesNotMatch(fine.text, /branch prefix/);
  });
});
