import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { judge } from '../src/judge/judge.ts';
import { isRateLimitStop, RATE_LIMIT_REASON } from '../src/judge/rate-limit.ts';
import { keepTried, mapperInput, validateProposals } from '../src/night/mapper.ts';
import { CouldNotTestError } from '../src/errors.ts';
import { RetryableError } from '../src/night/errors.ts';
import { checkFailureText } from '../src/night/release.ts';
import { buildResult, type ResultFile } from '../src/result/build.ts';
import { formatReport } from '../src/result/report.ts';
import { emptyRunData, type RequestRecord, type RunData, type StageKind } from '../src/types.ts';

const request = (stageKind: StageKind, action: string, status: number, change: Partial<RequestRecord> = {}): RequestRecord => ({
  stage: stageKind,
  stageKind,
  version: stageKind.startsWith('new') ? 'new' : 'old',
  action,
  actionKind: 'read',
  role: 'probe',
  method: 'POST',
  path: `/${action}`,
  status,
  ok: status >= 200 && status < 300,
  ...change,
});

/** Both versions alone, then the updated database, the mixed stage and the way back. */
function run(rows: Record<string, [string, number][]>): RunData {
  const data = emptyRunData();
  for (const [kind, list] of Object.entries(rows)) {
    data.stages.push({ id: kind, kind: kind as StageKind });
    for (const [action, status] of list) data.requests.push(request(kind as StageKind, action, status));
  }
  return data;
}

const ALONE_OK = { 'old-alone': [['list', 200], ['sign up', 200]], 'new-alone': [['list', 200], ['sign up', 200]] } as Record<string, [string, number][]>;

describe('a 429 is not tested: never a break, never a pass', () => {
  it('429 only: not a finding, not an ordinary bug, listed as not tested, and the check is not completed', () => {
    const data = run({ ...ALONE_OK, mixed: [['list', 200], ['sign up', 429]], back: [['list', 200], ['sign up', 429]] });
    const verdict = judge(data);
    assert.deepEqual(verdict.findings, []);
    assert.deepEqual(verdict.ordinaryBugs, []);
    assert.ok(verdict.incomplete?.includes('sign up'));
    assert.equal(verdict.warnings.length, 1);
    assert.match(verdict.warnings[0] ?? '', /sign up.*rate limit answered \(429\)/);
    const lines = verdict.notTested.filter((line) => line.includes(RATE_LIMIT_REASON));
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? '', /Action "sign up" \(old\) in stage mixed/);
    // The result file says "could not test", exit 2, and no answer: never green.
    const result = buildResult({ data, verdict, warnings: [], now: new Date(0) });
    assert.deepEqual([result.outcome, result.exitCode, result.answer], ['could-not-test', 2, null]);
    assert.ok(isRateLimitStop(result));
    assert.equal(result.findings.length, 0);
    assert.equal(result.warnings.length, 1);
    assert.ok(formatReport(result, undefined).some((line) => line.includes('Warning: Not tested: sign up')));
  });

  it('a 429 in an alone stage is not an ordinary bug either', () => {
    const data = run({ 'old-alone': [['sign up', 429]], 'new-alone': [['sign up', 200]], mixed: [['sign up', 200]] });
    const verdict = judge(data);
    assert.deepEqual(verdict.ordinaryBugs, []);
    assert.notEqual(verdict.incomplete, undefined);
  });

  it('429 together with a real failure: the real failure is reported as today, the 429 is not a finding', () => {
    const data = run({
      ...ALONE_OK,
      'old-on-updated-db': [['list', 200]],
      mixed: [['list', 500], ['sign up', 429]],
      back: [['list', 200], ['sign up', 429]],
    });
    const verdict = judge(data);
    assert.equal(verdict.answer, 'will-break');
    assert.equal(verdict.incomplete, undefined);
    assert.deepEqual(verdict.findings.map((finding) => [finding.name, finding.status]), [['list', 500]]);
    assert.equal(verdict.warnings.length, 1);
    assert.ok(verdict.notTested.some((line) => line.includes(RATE_LIMIT_REASON)));
    const result = buildResult({ data, verdict, warnings: [], now: new Date(0) });
    assert.deepEqual([result.outcome, result.exitCode, result.answer], ['tested', 1, 'will-break']);
  });

  it('a required action that is answered only with 429 never gives no-break-found', () => {
    const data = run({ ...ALONE_OK, mixed: [['list', 200], ['sign up', 429]] });
    const verdict = judge(data);
    assert.notEqual(verdict.incomplete, undefined);
    assert.equal(buildResult({ data, verdict, warnings: [], now: new Date(0) }).exitCode, 2);
  });

  it('other statuses behave as before, and an expected 429 is an ordinary answer', () => {
    assert.equal(judge(run({ ...ALONE_OK, mixed: [['list', 200], ['sign up', 200]] })).answer, 'no-break-found');
    const failing = judge(run({ ...ALONE_OK, mixed: [['list', 200], ['sign up', 503]] }));
    assert.equal(failing.answer, 'will-break');
    assert.equal(failing.warnings.length, 0);
    // The config expected 429 (`ok` is true): it is not a limit that got in the way.
    const expected = run({ 'old-alone': [['limit', 429]], mixed: [['limit', 429]] });
    for (const item of expected.requests) item.ok = true;
    const verdict = judge(expected);
    assert.equal(verdict.answer, 'no-break-found');
    assert.equal(verdict.incomplete, undefined);
  });
});

describe('Tirion is never asked to fix a 429', () => {
  const result = (change: Record<string, unknown>): ResultFile => ({ outcome: 'tested', ...change }) as unknown as ResultFile;

  it('a check that only met the limit is blocked and tried again later, not failed', () => {
    const stopped = result({ outcome: 'could-not-test', error: `The check could not be completed: sign up was answered with 429 (${RATE_LIMIT_REASON}).` });
    assert.throws(
      () => checkFailureText({ exitCode: 2, result: stopped, lines: [] }),
      (error: unknown) => error instanceof RetryableError && error instanceof CouldNotTestError && error.message.includes('429'),
    );
  });

  it('a real failure is a failed attempt, and the lines about 429 are left out of its text', () => {
    const lines = ['Answer: will-break', 'Failures:', '  - list (new) while-both-run [mixed] status 500', 'Not tested:', `  - Action "sign up" (old) in stage mixed: ${RATE_LIMIT_REASON}.`, `Warning: Not tested: sign up: ${RATE_LIMIT_REASON}. This is not a pass and not a break.`];
    const text = checkFailureText({ exitCode: 1, result: result({ answer: 'will-break' }), lines });
    assert.match(text, /list \(new\) while-both-run \[mixed\] status 500/);
    assert.doesNotMatch(text, /429|rate limit|sign up/);
  });
});

describe('the Mapper avoids a repeated request', () => {
  const version = { folder: '.', start: 'node s.mjs', migrate: 'node m.mjs', healthPath: '/health', envFile: 'x.env' };
  const template = {
    old: { ...version, port: 4001 },
    new: { ...version, port: 4002 },
    database: { adminUrl: 'postgres://u:p@localhost:5432/postgres', name: 'noreturn_unit' },
    seed: { command: 'node seed.mjs' },
    actions: [{ name: 'sign up', method: 'POST', path: '/signup', body: { email: '{{unique}}@example.test' }, kind: 'write' }],
    mustHold: [],
  };

  it('drops a proposal with the same method and path as a configured action, and says why', () => {
    const repeat = { name: 'sign up again', method: 'post', path: '/signup', kind: 'write' };
    const other = { name: 'list', method: 'GET', path: '/signup', kind: 'read' };
    const twin = { name: 'list twin', method: 'GET', path: '/signup', kind: 'read' };
    const result = validateProposals(template, '/base', [], { actions: [repeat, other, twin], mustHold: [] });
    assert.deepEqual(result.accepted.actions, [other]);
    assert.equal(result.rejected.length, 2);
    assert.match(result.rejected[0]?.reason ?? '', /repeats the action "sign up" \(same method and path: POST \/signup\).*rate limit/);
    assert.match(result.rejected[1]?.reason ?? '', /repeats the action "list"/);
  });

  it('drops a proposal that meets the limit when it is tried, even when the run stopped because of it', () => {
    const limited = request('old-alone', 'extra sign up', 429);
    const fine = request('old-alone', 'extra list', 200);
    const rejected: { kind: string; name: string; reason: string }[] = [];
    const kept = keepTried(
      { actions: [{ name: 'extra sign up' }, { name: 'extra list' }, { name: 'extra bad' }], mustHold: [{ name: 'a check' }] },
      { ordinaryBugs: [{ type: 'action', name: 'extra bad', stage: 'old-alone', status: 500 }], requests: [limited, fine] },
      rejected as never,
    );
    assert.deepEqual(kept, { actions: [{ name: 'extra list' }], mustHold: [{ name: 'a check' }] });
    assert.deepEqual(rejected.map((item) => item.name), ['extra sign up', 'extra bad']);
    assert.match(rejected[0]?.reason ?? '', /rate limit answered \(429\) when it was tried/);
    assert.equal(rejected[1]?.reason, 'it failed when a version ran alone');
    // The run that stopped because of the limit is told apart from a lab that could not run.
    assert.equal(isRateLimitStop({ outcome: 'could-not-test', error: `The check could not be completed: x (${RATE_LIMIT_REASON}).` }), true);
    assert.equal(isRateLimitStop({ outcome: 'could-not-test', error: 'The seed command did not print a JSON line.' }), false);
    assert.equal(isRateLimitStop({ outcome: 'tested' }), false);
  });

  it('tells the Mapper in its input and in its prompt', () => {
    const input = mapperInput({ actionNames: ['sign up'], actionRequests: ['POST /signup'], checkNames: [], seedKeys: [], stat: '', diff: '' });
    assert.match(input, /Existing requests \(method and path\): \["POST \/signup"\]/);
    assert.match(input, /Do not propose an action that repeats an existing one \(same method and path\)/);
    const prompt = readFileSync(path.resolve(import.meta.dirname, '../prompts/mapper.md'), 'utf8');
    assert.match(prompt, /repeats an existing one: the same method and the same path/);
  });
});
