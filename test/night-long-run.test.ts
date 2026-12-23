import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { NightContext } from '../src/night/context.ts';
import { EventLog } from '../src/night/events.ts';
import { buildTirionTask, earlierFailures, EARLIER_FAILURES_TITLE, fixManagerInput, rememberFailure } from '../src/night/fix-manager.ts';
import { changedPaths, commitAll, git, putPathsBack } from '../src/night/git.ts';
import { pathViolations } from '../src/night/paths.ts';
import { parseTarget } from '../src/night/target.ts';
import { buildFailureText, ReleaseRun } from '../src/night/release.ts';
import { JobStore } from '../src/night/state.ts';
import { readTirionResult } from '../src/night/tirion-result.ts';
import { connectionWait } from '../src/night/transient.ts';
import { Redactor } from '../src/result/redact.ts';

const tmp = (): string => mkdtempSync(path.join(tmpdir(), 'noreturn-long-run-'));

/** What `tirion --format result-json` prints, with the parts a test wants to change. */
const resultJson = (change: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schema_version: 1,
    session_id: 'sess_1',
    outcome: { status: 'completed' },
    exit_code: 0,
    exit_classification: 'success',
    turn_ids: ['turn-1'],
    final_text: 'ok',
    stop_reason: 'end_turn',
    tools: {},
    permissions: { mode: 'fail-on-ask', denied: 0 },
    usage: {},
    model_steps: 1,
    ...change,
  });

describe('reading what a Tirion run came to', () => {
  it('an exit 0 is finished, whatever the text says', () => {
    assert.equal(readTirionResult(0, resultJson(), '').status, 'finished');
    assert.equal(readTirionResult(0, 'unknown_stop', 'connection reset').status, 'finished');
  });

  it('a cut-off answer with unknown_stop early in a very long JSON is an interruption', () => {
    const stdout = resultJson({
      outcome: { status: 'incomplete', incomplete_reason: 'unknown_stop' },
      exit_classification: 'incomplete',
      stop_reason: 'unknown',
      final_text: 'x'.repeat(200_000),
      usage: { input_tokens: 424242, output_tokens: 7 },
    });
    const result = readTirionResult(1, stdout, '');
    assert.equal(result.status, 'interrupted');
    assert.equal(result.status === 'interrupted' ? result.kind : '', 'connection');
    assert.match(result.reason, /exit(ed)? with code 1.*incomplete/);
    assert.doesNotMatch(result.reason, /424242|input_tokens/, 'the usage numbers are never the reason');
  });

  it('the text on stderr counts, and a usage limit is told apart from a lost connection', () => {
    const cut = readTirionResult(1, '', 'The provider ended without an explicit completion reason.\n');
    assert.deepEqual([cut.status, cut.status === 'interrupted' ? cut.kind : ''], ['interrupted', 'connection']);
    const limit = readTirionResult(1, '', 'Usage limit reached. Try again later.');
    assert.deepEqual([limit.status, limit.status === 'interrupted' ? limit.kind : ''], ['interrupted', 'usage-limit']);
    assert.match(limit.reason, /Usage limit reached/);
  });

  it('exit 75 is a lost connection', () => {
    const result = readTirionResult(75, '', '');
    assert.deepEqual([result.status, result.status === 'interrupted' ? result.kind : ''], ['interrupted', 'connection']);
  });

  it('a real failure whose final text talks about a network stays a failure', () => {
    const stdout = resultJson({
      outcome: { status: 'failed' },
      exit_classification: 'task_failed',
      final_text: 'The test failed with connection reset and a usage limit message, and unknown_stop is a word.',
      usage: { note: 'rate limit' },
    });
    const result = readTirionResult(1, stdout, 'Error: the work could not be done');
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /failed.*task_failed.*the work could not be done/);
  });

  it('a non-zero exit where Tirion itself ended the turn is unfinished; when unclear it is failed', () => {
    const incomplete = resultJson({ outcome: { status: 'incomplete', incomplete_reason: 'recovery_exhausted' }, exit_classification: 'incomplete', final_text: 'Completion recovery stopped' });
    const result = readTirionResult(1, incomplete, '');
    assert.equal(result.status, 'unfinished');
    assert.match(result.reason, /incomplete reason recovery_exhausted/);
    assert.equal(readTirionResult(1, resultJson({ outcome: { status: 'incomplete' } }), '').status, 'unfinished');
    assert.equal(readTirionResult(1, '', 'recovery_exhausted: the check still fails').status, 'unfinished');
    for (const status of ['error', 'provider_error', 'failed', 'crashed']) {
      assert.equal(readTirionResult(1, resultJson({ outcome: { status } }), '').status, 'failed', status);
    }
    assert.equal(readTirionResult(1, resultJson({ outcome: {} }), '').status, 'failed');
    assert.equal(readTirionResult(1, 'not json', '').status, 'failed');
    // The model's own words never decide.
    assert.equal(readTirionResult(1, resultJson({ outcome: { status: 'error' }, final_text: 'recovery_exhausted' }), '').status, 'failed');
    // A cut-off is still an interruption first.
    assert.equal(readTirionResult(75, incomplete, '').status, 'interrupted');
  });

  describe('looks for the reason only where it stands', () => {
    const kindOf = (result: ReturnType<typeof readTirionResult>): string => (result.status === 'interrupted' ? result.kind : '');
    const work = 'tool: shell · grep -rn "rate limit|quota" src\nwarning: provider stream error; reconnecting\nstep 1\nstep 2\nstep 3\nstep 4\nstep 5\n';
    const recovery = resultJson({ outcome: { status: 'incomplete', incomplete_reason: 'recovery_exhausted' } });

    it('a recovery_exhausted run that only searched for rate limits in its work is unfinished', () => {
      assert.equal(readTirionResult(1, recovery, `${work}x\ny\nz\nw\nrecovery_exhausted: the check still fails`).status, 'unfinished');
      assert.equal(readTirionResult(1, recovery, `${work}one\ntwo\nthree\nfour\nfive`).status, 'unfinished', 'the JSON says it');
      assert.equal(readTirionResult(1, '', `${work}recovery_exhausted`).status, 'unfinished');
    });

    it('the same early lines with a plain failure at the end are failed', () => {
      const failed = resultJson({ outcome: { status: 'failed' }, tools: { shell: 'rate limit quota' }, permissions: { note: 'reconnecting' } });
      assert.equal(readTirionResult(1, failed, `${work}a\nb\nc\nd\nError: the work could not be done`).status, 'failed');
      assert.equal(readTirionResult(1, 'plain', `${work}a\nb\nc\nd\ne`).status, 'failed');
    });

    it('the real last lines after a dropped connection are an interruption of kind connection', () => {
      const stderr = `${work}× provider stream failed: Claude Code stopped before it answered · try again; try again\n  next: retry it in the session with \`tirion --resume sess_0123456789abcdef\``;
      const result = readTirionResult(1, '', stderr);
      assert.deepEqual([result.status, kindOf(result)], ['interrupted', 'connection']);
    });

    it('a usage limit in the last line is a usage limit, a lone tool line is nothing', () => {
      const limit = readTirionResult(1, '', `${work}Usage limit reached. Try again later.`);
      assert.deepEqual([limit.status, kindOf(limit)], ['interrupted', 'usage-limit']);
      assert.equal(readTirionResult(1, '', 'tool: shell · grep quota').status, 'failed');
      assert.equal(readTirionResult(1, '', `${work}tool: shell · grep rate limit`).status, 'failed');
      const quiet = readTirionResult(75, '', 'tool: shell · grep quota');
      assert.deepEqual([quiet.status, kindOf(quiet)], ['interrupted', 'connection']);
    });
  });

  it('reads output that is not JSON from stderr and the last 4000 characters of stdout', () => {
    assert.equal(readTirionResult(1, 'plain text, no network words', '').status, 'failed');
    assert.equal(readTirionResult(1, 'ECONNRESET while talking', '').status, 'interrupted');
    assert.equal(readTirionResult(1, `unknown_stop${'.'.repeat(5000)}`, '').status, 'failed', 'only the end of stdout is read');
    assert.equal(readTirionResult(1, `${'.'.repeat(5000)}unknown_stop`, '').status, 'interrupted');
    assert.equal(readTirionResult(1, '[1, 2]', 'socket hang up').status, 'interrupted');
    assert.match(readTirionResult(2, 'something broke', '').reason, /code 2.*something broke/);
  });
});

describe('the text for a failed build', () => {
  it('puts the error lines first, so an early file name is not lost in a long output', () => {
    const first = "src/a.ts(3,1): error TS2345: Argument of type 'x' is not assignable to 'y'.";
    const output = [first, first, ...Array.from({ length: 30 }, (_, i) => `src/f${i}.ts: Error ${i}`), 'z'.repeat(5000)].join('\n');
    const text = buildFailureText({ code: 2, stdout: output, stderr: '', timedOut: false });
    assert.match(text, /^The build command failed \(exit 2\):\nError lines:\nsrc\/a\.ts\(3,1\): error TS2345/);
    assert.equal(text.split(first).length - 1, 1, 'no repeats');
    assert.equal(text.split('\n').filter((line) => line.startsWith('src/f')).length, 14, 'at most 15 error lines');
    assert.ok(text.endsWith('z'.repeat(2500)));
    assert.equal(buildFailureText({ code: 1, stdout: '', stderr: `x error ${'e'.repeat(500)}`, timedOut: true }).split('\n')[2]?.length, 300);
    assert.doesNotMatch(buildFailureText({ code: 1, stdout: 'plain', stderr: '', timedOut: false }), /Error lines/);
  });
});

describe('maxAttempts', () => {
  const base = { repo: '.', oldRef: 'v1', newRef: 'v2', releaseBranch: 'release/x', prepare: 'true', build: 'true', allowedPaths: ['src/**'], check: { config: 'check.json' }, sonar: { projectKey: 'k' } };

  it('allows 1 to 6, defaults to 3, and refuses 0 and 7', () => {
    assert.equal(parseTarget(base, '/base').maxAttempts, 3);
    for (const value of [1, 5, 6]) assert.equal(parseTarget({ ...base, maxAttempts: value }, '/base').maxAttempts, value);
    for (const value of [0, 7]) assert.throws(() => parseTarget({ ...base, maxAttempts: value }, '/base'), /maxAttempts/);
  });

  it('remembers enough failures for six attempts', () => {
    let known: string[] = [];
    for (const failure of ['1', '2', '3', '4', '5']) known = rememberFailure(known, failure);
    assert.deepEqual(known, ['1', '2', '3', '4', '5']);
  });
});

describe('the quick check setting', () => {
  const base = { repo: '.', oldRef: 'v1', newRef: 'v2', releaseBranch: 'release/x', prepare: 'true', build: 'true', allowedPaths: ['src/**'], check: { config: 'check.json' }, sonar: { projectKey: 'k' } };
  const spec = { id: 'r', title: 'T', goal: 'G', undo: 'U', startFrom: 'previous' as const };
  const parts = { spec, managerText: 'x', allowedPaths: ['src/**'], feedback: undefined, build: 'npm run build' };

  it('is optional and checked like build', () => {
    assert.equal(parseTarget(base, '/base').quickCheck, undefined);
    assert.equal(parseTarget({ ...base, quickCheck: 'npm run typecheck' }, '/base').quickCheck, 'npm run typecheck');
    for (const bad of ['', '  ', 5, null]) assert.throws(() => parseTarget({ ...base, quickCheck: bad }, '/base'), /quickCheck must be a non-empty string/);
  });

  it('the task always keeps commands short and says not to run the build, with or without a quick check', () => {
    for (const task of [buildTirionTask(parts), buildTirionTask({ ...parts, quickCheck: 'npm run typecheck' }), buildTirionTask({ ...parts, build: undefined })]) {
      assert.match(task, /No single command may run longer than 90 seconds\. Start anything that could be slow with `timeout 90`\. A longer silence ends the session\./);
      assert.match(task, /Never run several slow checks in one command\./);
      assert.match(task, /Do not run the build command\. It takes several minutes, and NoReturn runs it for you after you finish\./);
    }
  });

  it('is named in the task only when it is given, and the text is as before without it', () => {
    const without = buildTirionTask(parts);
    assert.doesNotMatch(without, /only check to run/);
    assert.match(without, /Other type checks or linters in this repository may already fail/);
    const task = buildTirionTask({ ...parts, quickCheck: 'npm run typecheck' });
    assert.match(task, /The only check to run on your own work is exactly this command: npm run typecheck\n/);
    assert.match(task, /passes on the code you start from, so any error it shows comes from your change/);
    assert.match(task, /Do not run other type checks or linters/);
    assert.match(task, /The build command that will judge your work is: npm run build/);
  });
});

describe('the waits after a cut-off answer', () => {
  it('are 30 s, 1, 2 and 4 minutes, then 5 minutes each time', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 20].map(connectionWait), [30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
  });
});

describe('the failures of earlier attempts', () => {
  it('keeps at most 5, newest last, each at most 3000 characters, with no exact repeats', () => {
    let known: string[] = [];
    for (const failure of ['a', 'b', 'a', 'c', 'd', 'e', 'f']) known = rememberFailure(known, failure);
    assert.deepEqual(known, ['a', 'c', 'd', 'e', 'f']);
    assert.equal(rememberFailure([], 'z'.repeat(5000))[0]?.length, 3000);
    assert.deepEqual(rememberFailure(['x'.repeat(5000)], 'x'.repeat(3000)), ['x'.repeat(3000)]);
  });

  it('leaves out the newest failure, which is given in full as before', () => {
    assert.deepEqual(earlierFailures(['one', 'two', 'three'], 'three'), ['one', 'two']);
    assert.deepEqual(earlierFailures([], 'three'), []);
    assert.deepEqual(earlierFailures(['one'], undefined), ['one']);
  });

  it('reach the Fix Manager and Tirion in a block of their own, and only when there are any', () => {
    const spec = { id: 'r', title: 'T', goal: 'G', undo: 'U', startFrom: 'previous' as const };
    const parts = { spec, managerText: 'x', allowedPaths: ['src/**'], feedback: 'NEWEST' };
    const task = buildTirionTask({ ...parts, earlierFailures: ['TYPE ERROR', 'CUT OFF'] });
    assert.ok(task.indexOf('NEWEST') < task.indexOf(EARLIER_FAILURES_TITLE));
    assert.match(task, /failures of earlier attempts; the new work must not bring them back:\nTYPE ERROR\n\n---\n\nCUT OFF/);
    assert.doesNotMatch(buildTirionTask(parts), /earlier attempts/);
    const input = fixManagerInput(spec, 3, 'NEWEST', ['TYPE ERROR']);
    assert.match(input, /<<<DATA failures of earlier attempts; the new work must not bring them back\nTYPE ERROR\nDATA>>>/);
    assert.doesNotMatch(fixManagerInput(spec, 2, 'NEWEST'), /earlier attempts/);
  });

  it('are kept in the checkpoint, and a checkpoint from before the change still loads', () => {
    const dir = tmp();
    const ctx = { jobs: new JobStore(dir), events: new EventLog(dir, new Redactor()) } as unknown as NightContext;
    const spec = { id: 'r', title: 'T', goal: 'G', undo: 'U', startFrom: 'previous' as const };
    const run = new ReleaseRun(ctx, 1, spec, { oldSha: 'o', newSha: 'n' }) as unknown as { fail(text: string): unknown };
    // A checkpoint written before `failures` existed.
    ctx.jobs.set('release-1', 'checkpoint', { attempts: 1, state: 'solved', feedback: 'OLD FAILURE' });
    run.fail('TYPE ERROR');
    run.fail('CUT OFF');
    const checkpoint = ctx.jobs.get<{ feedback: string; failures: string[] }>('release-1', 'checkpoint');
    assert.deepEqual(checkpoint?.failures, ['OLD FAILURE', 'TYPE ERROR', 'CUT OFF']);
    assert.equal(checkpoint?.feedback, 'CUT OFF');
  });
});

describe('paths that are not allowed are put back', () => {
  const allowed = ['src/**'];

  /** Writes a file (or removes it when `text` is undefined) inside the repo. */
  function put(repo: string, name: string, text: string | undefined): void {
    const file = path.join(repo, name);
    if (text === undefined) rmSync(file);
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }

  /** A base commit, then one commit of "Tirion's work" with allowed and not allowed changes of every kind. */
  async function repoWithWork(): Promise<{ repo: string; base: string; solved: string }> {
    const repo = tmp();
    await git(repo, ['init', '-q', '-b', 'main']);
    const base: Record<string, string> = {
      'src/a.ts': 'a\n',
      'src/keep.ts': 'keep file with enough text to be a rename\nsecond line\nthird line\n',
      'docs/change.md': 'one\n',
      'docs/del.md': 'to be deleted\n',
      'docs/old-name.md': 'a file that is renamed with enough text\nsecond line\nthird line\n',
      'docs/z.md': 'moves into src with enough text in the file\nsecond line\nthird line\n',
    };
    for (const [name, text] of Object.entries(base)) put(repo, name, text);
    const baseSha = await commitAll(repo, 'base');
    put(repo, 'src/a.ts', 'a changed\n');
    put(repo, 'docs/added.md', 'added\n');
    put(repo, 'docs/change.md', 'two\n');
    put(repo, 'docs/del.md', undefined);
    for (const [from, to] of [['docs/old-name.md', 'docs/new-name.md'], ['src/keep.ts', 'docs/moved.ts'], ['docs/z.md', 'src/z.ts']] as const) {
      await git(repo, ['mv', from, to]);
    }
    const solved = await commitAll(repo, 'work');
    return { repo, base: baseSha, solved };
  }

  it('an added, a changed, a deleted and a renamed file go back; the allowed work stays in one commit', async () => {
    const { repo, base, solved } = await repoWithWork();
    const bad = pathViolations(await changedPaths(repo, base, solved), allowed).map((v) => v.path);
    assert.deepEqual(bad, ['docs/added.md', 'docs/change.md', 'docs/del.md', 'docs/moved.ts', 'docs/new-name.md', 'docs/old-name.md', 'docs/z.md']);
    const corrected = await putPathsBack(repo, base, bad, 'noreturn: T');
    // What would be pushed holds only allowed paths: the allowed side of each rename is kept.
    const left = await changedPaths(repo, base, corrected);
    assert.deepEqual(left, ['src/a.ts', 'src/keep.ts', 'src/z.ts']);
    assert.deepEqual(pathViolations(left, allowed), []);
    assert.equal(await git(repo, ['rev-list', '--count', `${base}..${corrected}`]), '1');
    assert.equal(await git(repo, ['rev-parse', `${corrected}^`]), base);
    assert.equal(await git(repo, ['rev-parse', 'HEAD']), corrected);
    for (const name of ['docs/change.md', 'docs/del.md', 'docs/old-name.md', 'docs/z.md']) {
      assert.equal(readFileSync(path.join(repo, name), 'utf8'), await git(repo, ['show', `${base}:${name}`]) + '\n', name);
    }
    for (const name of ['docs/added.md', 'docs/new-name.md', 'docs/moved.ts']) assert.ok(!existsSync(path.join(repo, name)), `${name} is gone`);
    assert.equal(await git(repo, ['status', '--porcelain']), '');
  });

  it('when nothing allowed is left, the commit is the base itself', async () => {
    const repo = tmp();
    await git(repo, ['init', '-q', '-b', 'main']);
    put(repo, 'src/a.ts', 'a\n');
    put(repo, 'docs/x.md', 'x\n');
    const base = await commitAll(repo, 'base');
    put(repo, 'docs/x.md', 'changed\n');
    put(repo, 'docs/new.md', 'new\n');
    const solved = await commitAll(repo, 'work');
    const bad = await changedPaths(repo, base, solved);
    assert.equal(await putPathsBack(repo, base, bad, 'noreturn: T'), base);
    assert.deepEqual(await changedPaths(repo, base, 'HEAD'), []);
  });

  it('takes a path literally: a pattern in a name puts back only that name', async () => {
    const repo = tmp();
    await git(repo, ['init', '-q', '-b', 'main']);
    put(repo, 'src/a.ts', 'a\n');
    const base = await commitAll(repo, 'base');
    put(repo, 'docs/star*.md', 'x\n');
    put(repo, 'docs/other.md', 'y\n');
    put(repo, 'src/a.ts', 'changed\n');
    await commitAll(repo, 'work');
    const corrected = await putPathsBack(repo, base, ['docs/star*.md'], 'noreturn: T');
    assert.deepEqual(await changedPaths(repo, base, corrected), ['docs/other.md', 'src/a.ts']);
  });
});
