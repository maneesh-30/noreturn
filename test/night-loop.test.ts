import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { useScenarioPostgres } from './helpers/scenario.ts';
import {
  badFix,
  commitsAhead,
  createNightFixture,
  git,
  goodFix,
  newPorts,
  pullRequests,
  readEvents,
  readFacts,
  releaseHead,
  repairedFix,
  runInProcess,
  TOKEN,
  tirionPrompts,
} from './helpers/night.ts';

const LONG = { timeout: 900_000 };
const lab = useScenarioPostgres();

describe('the night loop, on the fixture apps', () => {
  it('maps, plans, fixes, certifies and merges one release, then checks the whole path', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), {
      attempts: [goodFix],
      // The Planner first hits a usage limit: the loop waits and asks again.
      planner: [{ error: 'You have reached your usage limit' }, JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/night/plan.json'), 'utf8'))],
    });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));

    const facts = readFacts(fixture);
    const status = (key: string) => facts.find((fact) => fact.key === key)?.status;
    assert.equal(status('map'), 'mapped');
    assert.match(facts.find((f) => f.key === 'map')?.detail ?? '', /1 extra request\(s\) and 1 extra check\(s\) kept; 2 thrown away/);
    assert.equal(status('baseline'), 'will-break', 'the real old to new release breaks');
    assert.equal(status('plan'), 'planned');
    assert.equal(status('release-1'), 'merged');
    assert.equal(status('final'), 'no-break-found');

    // The judge is plain code: the baseline verdict came from a check run, never from a model.
    const baseline = JSON.parse(readFileSync(path.join(fixture.stateDir, 'checks/baseline/result.json'), 'utf8')) as { answer: string };
    assert.equal(baseline.answer, 'will-break');

    assert.equal(commitsAhead(fixture), 1, 'exactly one release was merged');
    assert.notEqual(releaseHead(fixture), fixture.oldSha);
    assert.equal(git(fixture.remote, ['rev-parse', `refs/heads/${fixture.releaseBranch}`]), releaseHead(fixture), 'the release branch was pushed');
    assert.equal(pullRequests(fixture).length, 1);

    const prompts = tirionPrompts(fixture);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]?.prompt ?? '', /Never change tests, CI settings, Sonar settings/);
    const tirionArgs = readFileSync(path.join(fixture.tirionDir, 'prompts.jsonl'), 'utf8');
    for (const flag of ['--timeout', '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask']) assert.ok(tirionArgs.includes(flag), flag);

    const events = readEvents(fixture);
    assert.ok(events.some((event) => event.event === 'usage-limit' && event.agent === 'planner'));
    for (const agent of ['mapper', 'planner', 'fix-manager', 'reporter']) {
      assert.ok(events.some((event) => event.agent === agent && event.event === 'agent-reply'), agent);
    }
    assert.ok(events.every((event) => typeof event.job === 'string' && !Number.isNaN(Date.parse((event as unknown as { time: string }).time))));
    assert.ok(!readFileSync(path.join(fixture.stateDir, 'events.jsonl'), 'utf8').includes(TOKEN), 'no token in events.jsonl');

    const report = readFileSync(path.join(fixture.stateDir, 'report.md'), 'utf8');
    assert.match(report, /Release one was handled/);
    assert.match(report, /## Not tested/);
    assert.doesNotMatch(report, /\bsafe\b/i);
    assert.ok(!report.includes(TOKEN));
    assert.ok(!existsSync(path.join(fixture.stateDir, 'lock.json')), 'the lock is released');
  });

  it('a fix that fails the retest is given the exact failure, then a second attempt passes', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [badFix, repairedFix] });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    const prompts = tirionPrompts(fixture);
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[0]?.prompt ?? '', /did not say no-break-found/);
    assert.match(prompts[1]?.prompt ?? '', /The last attempt failed\. The exact failure was:/);
    assert.match(prompts[1]?.prompt ?? '', /noreturn check between the previous release and this one did not say no-break-found/);
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
    assert.equal(commitsAhead(fixture), 1, 'only the passing state is merged, as one release');
    // The bad migration never reached the release branch.
    assert.ok(!git(fixture.repo, ['show', `${fixture.releaseBranch}:migrate.mjs`]).includes('owner'));
  });

  it('with publishing off it stops at waiting for SonarQube and merges nothing', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix], publish: false });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 1, lines.join('\n'));
    const release = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.equal(release?.status, 'waiting-for-sonarqube');
    assert.match(release?.detail ?? '', /waiting for SonarQube/i);
    assert.equal(releaseHead(fixture), fixture.oldSha, 'nothing was merged');
    assert.equal(pullRequests(fixture).length, 0, 'no pull request was opened');
    assert.throws(() => git(fixture.remote, ['rev-parse', '--verify', `refs/heads/${fixture.releaseBranch}`]), 'nothing was pushed');
  });
});
