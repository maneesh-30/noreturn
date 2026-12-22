import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ModelProvider } from '@future-agi/omega-core';
import { runCheck } from '../src/commands/check.ts';
import { parseEnvFile } from '../src/lab/env-file.ts';
import { AgentRunner } from '../src/night/agent-runner.ts';
import { EventLog } from '../src/night/events.ts';
import { jobWork } from '../src/night/jobs.ts';
import { runNight } from '../src/night/run.ts';
import { growingWait, isTransientText, retryTransient } from '../src/night/transient.ts';
import { Redactor } from '../src/result/redact.ts';
import { writeResult, type ResultFile } from '../src/result/build.ts';
import { shouldHideValue } from '../src/result/secret-values.ts';
import { resolveInside } from '../src/util/safe-path.ts';
import { main } from '../src/cli.ts';

const tmp = (): string => mkdtempSync(path.join(tmpdir(), 'noreturn-hard-'));

describe('env files', () => {
  it('reads names, export, quotes and comments', () => {
    const env = parseEnvFile(
      [
        'A=1',
        'export B = two words',
        "C='quoted # not a comment'",
        'D="also # quoted"',
        'E=value # a comment',
        'F=#not-a-comment',
        'G=  spaced   ',
        '# whole line comment',
        '',
        'not a line',
        '1BAD=x',
        'export=exported-name',
        'export  H=1',
        'I=a#b',
        'J=\r',
      ].join('\r\n'),
    );
    assert.deepEqual(env, {
      A: '1',
      B: 'two words',
      C: 'quoted # not a comment',
      D: 'also # quoted',
      E: 'value',
      F: '#not-a-comment',
      G: 'spaced',
      export: 'exported-name',
      H: '1',
      I: 'a#b',
      J: '',
    });
  });

  it('handles a very long line in linear time', () => {
    const started = Date.now();
    const long = 200_000;
    const env = parseEnvFile(
      [
        `A=${'x '.repeat(long)}`,
        `B=${' '.repeat(long)}end`,
        `export${' '.repeat(long)}C${' '.repeat(long)}=${' '.repeat(long)}v${' '.repeat(long)}# c`,
        `${'a'.repeat(long)}`,
        `D${' '.repeat(long)}`,
        `export${' '.repeat(long)}`,
        `E=y${' '.repeat(long)}#${'#'.repeat(long)}`,
      ].join('\n'),
    );
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
    assert.equal(env.A?.length, long * 2 - 1);
    assert.equal(env.B, 'end');
    assert.equal(env.C, 'v');
    assert.equal(env.E, 'y');
    assert.deepEqual(Object.keys(env), ['A', 'B', 'C', 'E']);
  });
});

describe('secret key names', () => {
  it('a name that is, or ends in, KEY is strong; one that only contains key letters is not', () => {
    assert.equal(shouldHideValue('KEY', 'a1b2c3d4e5'), true);
    assert.equal(shouldHideValue('SIGNING_KEY', 'a1b2c3d4e5'), true);
    assert.equal(shouldHideValue('KEYBOARD_LAYOUT', 'a1b2c3d4e5'), false);
    assert.equal(shouldHideValue('MONKEY', 'a1b2c3d4e5'), false);
    assert.equal(shouldHideValue('API_TOKEN', 'a1b2c3d4e5'), true);
  });
});

describe('--out and --state stay inside the current folder', () => {
  it('resolves a folder inside, and refuses ../ and an absolute path outside', () => {
    const root = tmp();
    assert.equal(resolveInside(root, 'out', '--out'), path.join(root, 'out'));
    assert.equal(resolveInside(root, './a/../b', '--out'), path.join(root, 'b'));
    assert.equal(resolveInside(root, '.', '--out'), root);
    assert.equal(resolveInside(root, path.join(root, 'deep', 'er'), '--out'), path.join(root, 'deep', 'er'));
    assert.throws(() => resolveInside(root, '../elsewhere', '--out'), /--out "\.\.\/elsewhere" is outside the current folder/);
    assert.throws(() => resolveInside(root, '..', '--state'), /--state/);
    assert.throws(() => resolveInside(root, 'a/../../x', '--out'), /outside/);
    assert.throws(() => resolveInside(root, tmp(), '--out'), /outside the current folder/);
    assert.throws(() => resolveInside(root, '/etc', '--out'), /outside/);
    // A sibling whose name starts with the same letters is still outside.
    assert.throws(() => resolveInside(root, `${root}-sibling`, '--out'), /outside/);
  });

  it('writeResult refuses before it makes a folder or a file', async () => {
    const root = tmp();
    const outside = path.join(tmp(), 'never');
    const result = { answer: null } as unknown as ResultFile;
    await assert.rejects(() => writeResult(root, outside, result, new Redactor()), /--out/);
    await assert.rejects(() => writeResult(root, '../x', result, new Redactor()), /--out/);
    const file = await writeResult(root, 'ok/er', result, new Redactor());
    assert.equal(file, path.join(root, 'ok', 'er', 'result.json'));
    assert.equal((JSON.parse(readFileSync(file, 'utf8')) as ResultFile).answer, null);
    assert.throws(() => readFileSync(path.join(outside, 'result.json')));
  });

  it('check refuses a bad --out with exit 2 before anything runs', async () => {
    const root = tmp();
    const lines: string[] = [];
    const code = await runCheck({ configPath: path.join(root, 'none.json'), outDir: '../out', outRoot: root, log: (l) => lines.push(l) });
    assert.equal(code, 2);
    assert.match(lines.join('\n'), /--out "\.\.\/out" is outside the current folder/);
  });

  it('night refuses a bad --state with exit 2 and makes nothing', async () => {
    const root = tmp();
    const lines: string[] = [];
    const outside = path.join(tmp(), 'state');
    for (const state of ['../state', outside]) {
      const code = await runNight({ targetPaths: [path.join(root, 'target.json')], stateDir: state, stateRoot: root, log: (l) => lines.push(l) });
      assert.equal(code, 2);
    }
    assert.match(lines.join('\n'), /--state "\.\.\/state" is outside the current folder/);
    assert.throws(() => readFileSync(path.join(outside, 'lock.json')));
  });

  it('the command line applies the rule to the real current folder', async () => {
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    assert.equal(await main(['check', '--config', 'missing.json', '--out', '../outside-the-repo'], io), 2);
    assert.equal(await main(['night', '--target', 'missing.json', '--state', path.join(tmp(), 's')], io), 2);
    assert.match(out.join('\n'), /--out "\.\.\/outside-the-repo" is outside the current folder/);
    assert.match(out.join('\n'), /--state .* is outside the current folder/);
  });
});

describe('transient failures', () => {
  it('recognises usage limits and dropped connections, and nothing else', () => {
    for (const text of [
      'provider stream failed: Claude Code stopped before it answered',
      'gave up after 5 reconnect attempts',
      'Claude AI usage limit reached|1700000000',
      'API Error: Connection error.',
      'fatal: unable to access: Could not resolve host: github.com',
      'dial tcp: lookup api.github.com: no such host',
      'read ECONNRESET',
      'HTTP 503',
    ]) {
      assert.equal(isTransientText(text), true, text);
    }
    for (const text of ['The build command failed (exit 1)', 'TypeError: x is not a function', 'No file was changed', '']) {
      assert.equal(isTransientText(text), false, text);
    }
  });

  it('waits longer each time, up to twelve times the base', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 20].map((n) => growingWait(10, n)), [10, 20, 40, 80, 120, 120]);
  });

  it('retries a transient error with growing waits, and gives up on the last try or a different error', async () => {
    const waits: number[] = [];
    const sleep = (ms: number): Promise<void> => {
      waits.push(ms);
      return Promise.resolve();
    };
    const isTransient = (error: unknown): boolean => error instanceof Error && error.message === 'flaky';
    let calls = 0;
    const value = await retryTransient(
      () => {
        calls += 1;
        return calls < 3 ? Promise.reject(new Error('flaky')) : Promise.resolve('done');
      },
      { baseMs: 5, maxTries: 4, sleep, isTransient },
    );
    assert.deepEqual([value, calls, waits], ['done', 3, [5, 10]]);
    await assert.rejects(() => retryTransient(() => Promise.reject(new Error('flaky')), { baseMs: 1, maxTries: 2, sleep, isTransient }), /flaky/);
    calls = 0;
    await assert.rejects(
      () =>
        retryTransient(
          () => {
            calls += 1;
            return Promise.reject(new Error('real'));
          },
          { baseMs: 1, maxTries: 5, sleep, isTransient },
        ),
      /real/,
    );
    assert.equal(calls, 1);
  });

  it('an agent that loses its connection waits, longer each time, and asks again', async () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    let calls = 0;
    const provider: ModelProvider = {
      id: 'flaky',
      supports: ['text'],
      generate() {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error('API Error: Connection error.'));
        if (calls === 2) return Promise.reject(new Error('You have reached your usage limit'));
        return Promise.resolve({ content: 'finally' });
      },
    };
    const waits: number[] = [];
    const runner = new AgentRunner({
      provider,
      events: new EventLog(dir, new Redactor()),
      waitMs: 7,
      maxWaits: 5,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    assert.equal(await runner.run('reporter', 'report', 'facts'), 'finally');
    assert.deepEqual(waits, [7, 14]);
    // An ordinary failure is not waited out.
    const broken = new AgentRunner({
      provider: { ...provider, generate: () => Promise.reject(new Error('the reply was malformed')) },
      events: new EventLog(dir, new Redactor()),
      waitMs: 1,
      maxWaits: 5,
      sleep: () => Promise.reject(new Error('must not wait')),
    });
    await assert.rejects(() => broken.run('reporter', 'report', 'facts'), /malformed/);
  });

  it('a retry job has its own key, so it is never taken for the finished one', () => {
    assert.equal(jobWork('release', 2).idempotencyKey, 'release-2');
    assert.equal(jobWork('release', 2, { retries: 1 }).idempotencyKey, 'release-2~try1');
    assert.equal(jobWork('release', 2, { tag: 's1', retries: 2 }).idempotencyKey, 'release-2~s1~try2');
    assert.equal(jobWork('report', undefined, { tag: 's1' }).idempotencyKey, 'report~s1');
    assert.deepEqual(jobWork('release', 2, { tag: 's1', retries: 2, notBefore: 5 }).payload, { index: 2, tag: 's1', retries: 2 });
    assert.equal(jobWork('map').notBefore, undefined);
  });
});
