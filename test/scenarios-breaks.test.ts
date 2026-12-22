import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { actions, runScenario, TOKEN, useScenarioPostgres } from './helpers/scenario.ts';

const LONG = { timeout: 240_000 };
const lab = useScenarioPostgres();

describe('fixture apps through the whole check', () => {
  it('a clean update gives no-break-found and exit 0', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      actions: [actions.list, actions.one, actions.create, actions.finish],
      mustHold: [{ name: 'seeded document exists', sql: 'select count(*) = 1 from documents where id = {{docId}}' }],
    });
    assert.equal(run.exitCode, 0, run.lines.join('\n'));
    assert.equal(run.result.answer, 'no-break-found');
    assert.deepEqual(run.result.findings, []);
    assert.deepEqual(run.result.ordinaryBugs, []);
    assert.equal(run.result.pointOfNoReturn, undefined);
    const stages = run.result.stages.map((stage) => stage.id);
    assert.deepEqual(stages.slice(0, 4), ['old-alone', 'new-alone', 'old-on-updated-db', 'mixed']);
    assert.ok(stages.includes('mixed:create document'));
    assert.ok(stages.includes('back:finish document'));
    assert.ok(run.result.requests.every((request) => request.ok));
    assert.ok(run.result.checks.length > 0 && run.result.checks.every((check) => check.ok));
    assert.ok(run.result.notTested.length > 0);
    assert.doesNotMatch(JSON.stringify(run.result), /\bsafe\b/i);
    assert.equal(await lab.databaseExists(), false, 'the lab database must be deleted');
  });

  it('a new status value breaks the old version and is the point of no return', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      oldEnv: { LIST_STRICT: '1' },
      newEnv: { FINISH_STATUS: 'archived' },
      actions: [actions.list, actions.one, actions.finish],
    });
    assert.equal(run.exitCode, 1, run.lines.join('\n'));
    assert.equal(run.result.answer, 'will-break');
    const mixed = run.result.findings.find((finding) => finding.phase === 'while-both-run');
    assert.equal(mixed?.name, 'list documents');
    assert.equal(mixed?.version, 'old');
    assert.equal(mixed?.write, 'finish document');
    assert.equal(run.result.pointOfNoReturn?.step, 'finish document');
    assert.equal(run.result.pointOfNoReturn?.kind, 'write');
    // Before the write, the old version still worked on the updated database.
    assert.ok(run.result.findings.every((finding) => finding.phase !== 'after-database-update'));
  });

  it('a required column with no default breaks at the database update itself', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      newEnv: { NEW_SCHEMA: 'owner-required' },
      actions: [actions.list, actions.create],
    });
    assert.equal(run.exitCode, 1, run.lines.join('\n'));
    assert.equal(run.result.answer, 'will-break');
    assert.equal(run.result.pointOfNoReturn?.step, 'database-update');
    assert.equal(run.result.pointOfNoReturn?.kind, 'database-update');
    const first = run.result.findings.find((finding) => finding.phase === 'after-database-update');
    assert.equal(first?.name, 'create document');
    assert.equal(first?.version, 'old');
    assert.equal(first?.write, undefined);
    assert.ok(run.result.requests.some((r) => r.stage === 'new-alone' && r.action === 'create document' && r.ok));
  });

  it('a break that appears only after going back is works-but-no-going-back', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      oldEnv: { BOOT_CHECK: '1' },
      newEnv: { FINISH_STATUS: 'archived' },
      actions: [actions.list, actions.finish],
    });
    assert.equal(run.exitCode, 1, run.lines.join('\n'));
    assert.equal(run.result.answer, 'works-but-no-going-back');
    assert.ok(run.result.findings.every((finding) => finding.phase === 'going-back'));
    assert.equal(run.result.findings[0]?.type, 'start');
    assert.equal(run.result.pointOfNoReturn?.step, 'finish document');
    assert.ok(
      run.result.requests.filter((r) => r.stageKind === 'mixed').every((r) => r.ok),
      'everything worked while both versions ran',
    );
  });

  it('an ordinary bug is reported separately and does not count as a break', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      oldEnv: { BUG: '1' },
      newEnv: { BUG: '1' },
      actions: [actions.list, actions.bug],
    });
    assert.equal(run.exitCode, 0, run.lines.join('\n'));
    assert.equal(run.result.answer, 'no-break-found');
    assert.deepEqual(run.result.findings, []);
    assert.deepEqual(
      run.result.ordinaryBugs.map((bug) => `${bug.version}:${bug.name}`).sort(),
      ['new:load report', 'old:load report'],
    );
    const saved = JSON.stringify(run.result) + run.lines.join('\n');
    assert.ok(!saved.includes(TOKEN), 'the token must not appear in saved results or output');
    assert.ok(saved.includes('[hidden]'));
  });

  it('a must-hold check that fails only after the update is a finding', LONG, async () => {
    // Alone, each version adds one document (2 rows). After the new version's create and the
    // old version's own probes, going back has 4 rows, so the check holds alone and fails there.
    // Only the old version writes in the mixed stages now, so it is not a failure while both run.
    const run = await runScenario(lab.pg(), {
      actions: [actions.list, actions.create],
      mustHold: [
        { name: 'at most three documents', sql: 'select count(*) <= 3 from documents' },
        { name: 'sql that fails', sql: 'select * from table_that_does_not_exist' },
        { name: 'returns no rows', sql: 'select true where false' },
      ],
    });
    assert.equal(run.exitCode, 1, run.lines.join('\n'));
    assert.equal(run.result.answer, 'works-but-no-going-back');
    const names = run.result.findings.filter((f) => f.type === 'check').map((f) => f.name);
    assert.deepEqual([...new Set(names)], ['at most three documents']);
    assert.ok(run.result.findings.every((finding) => finding.type === 'check' && finding.write === 'create document'));
    assert.equal(run.result.pointOfNoReturn?.step, 'create document');
    assert.deepEqual(
      run.result.ordinaryBugs.filter((bug) => bug.type === 'check').map((bug) => bug.name).sort(),
      ['returns no rows', 'sql that fails'],
    );
  });
});
