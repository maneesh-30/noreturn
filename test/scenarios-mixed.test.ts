import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { actions, runScenario, useScenarioPostgres } from './helpers/scenario.ts';

const LONG = { timeout: 240_000 };
const lab = useScenarioPostgres();

describe('mixed stages run only the one write', () => {
  const writeFirst = [actions.create, actions.list, actions.one, actions.finish];

  it('a write that cannot be repeated is not a false break', LONG, async () => {
    const run = await runScenario(lab.pg(), { newEnv: { FINISH_ONCE: '1' }, actions: writeFirst });
    assert.equal(run.exitCode, 0, run.lines.join('\n'));
    assert.equal(run.result.answer, 'no-break-found');
    assert.deepEqual(run.result.findings, []);
  });

  it('the new version runs its one write as a step and then only reads', LONG, async () => {
    const run = await runScenario(lab.pg(), { actions: writeFirst });
    const mixedNew = run.result.requests.filter((r) => r.stageKind === 'mixed' && r.version === 'new');
    assert.ok(mixedNew.length > 0);
    for (const request of mixedNew) {
      if (request.role === 'step') assert.equal(request.action, request.write);
      else assert.equal(request.actionKind, 'read', `${request.stage} ran write "${request.action}" as a probe`);
    }
    const steps = (stage: string) => run.result.requests.filter((r) => r.stage === stage && r.role === 'step');
    assert.equal(steps('mixed').length, 0, 'the plain mixed stage has no write step');
    assert.equal(steps('mixed:create document').length, 1);
    assert.equal(steps('mixed:finish document').length, 1);
  });

  it('the old version is probed with reads before writes', LONG, async () => {
    const run = await runScenario(lab.pg(), { actions: writeFirst });
    for (const stage of ['old-on-updated-db', 'mixed', 'mixed:create document', 'back:create document']) {
      const kinds = run.result.requests
        .filter((r) => r.stage === stage && r.version === 'old' && r.role === 'probe')
        .map((r) => r.actionKind);
      assert.ok(kinds.includes('write') && kinds.includes('read'), stage);
      assert.equal(kinds.indexOf('write'), kinds.lastIndexOf('read') + 1, `${stage}: ${kinds.join(',')}`);
    }
  });

  it('going back blames only the write that caused the failure', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      oldEnv: { LIST_STRICT: '1' },
      newEnv: { FINISH_STATUS: 'archived' },
      actions: [actions.create, actions.list, actions.finish],
    });
    assert.equal(run.exitCode, 1, run.lines.join('\n'));
    assert.ok(run.result.findings.length > 0);
    assert.ok(
      run.result.findings.every((finding) => finding.write === 'finish document'),
      JSON.stringify(run.result.findings.map((f) => [f.stage, f.name])),
    );
    assert.equal(run.result.pointOfNoReturn?.step, 'finish document');
  });

  it('the plain mixed stage starts on its own fresh database, so an old one-time write is not a false break', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      oldEnv: { CREATE_ONCE: '1' },
      actions: [actions.list, actions.createOnce],
    });
    assert.equal(run.exitCode, 0, run.lines.join('\n'));
    assert.equal(run.result.answer, 'no-break-found');
    assert.deepEqual(run.result.findings, []);
    const once = run.result.requests.filter((r) => r.action === 'create once');
    assert.deepEqual(
      once.map((r) => r.stage),
      ['old-alone', 'old-on-updated-db', 'mixed'],
    );
    assert.ok(once.every((r) => r.ok));
  });
});
