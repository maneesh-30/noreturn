import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { useScenarioPostgres } from './helpers/scenario.ts';
import {
  commitsAhead,
  createNightFixture,
  badFix,
  git,
  goodFix,
  repairedFix,
  newPorts,
  pullRequests,
  readEvents,
  readFacts,
  releaseHead,
  runInProcess,
  tirionPrompts,
  type TirionAttempt,
} from './helpers/night.ts';

const LONG = { timeout: 900_000 };
const lab = useScenarioPostgres();

describe('the night loop blocks a release that is not certified', () => {
  it('a failed SonarQube gate blocks the merge, and Tirion gets the open issues', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), {
      attempts: [goodFix],
      maxAttempts: 2,
      sonar: {
        statuses: ['ERROR'],
        conditions: [{ status: 'ERROR', metricKey: 'new_duplicated_lines_density', comparator: 'GT', errorThreshold: '3', actualValue: '3.6' }],
        issues: [{ key: 'AX1', rule: 'js:S1481', severity: 'MAJOR', component: 'repo:server.mjs', line: 12, message: 'Remove the unused local variable' }],
      },
    });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 1, lines.join('\n'));
    const release = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.equal(release?.status, 'failed', release?.detail);
    assert.match(release?.detail ?? '', /quality gate is ERROR/);
    assert.equal(releaseHead(fixture), fixture.oldSha, 'nothing was merged');
    assert.equal(commitsAhead(fixture), 0);
    assert.equal(pullRequests(fixture).length, 1, 'one pull request, never opened twice');
    const prompts = tirionPrompts(fixture);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]?.prompt ?? '', /js:S1481/);
    assert.match(prompts[1]?.prompt ?? '', /Remove the unused local variable/);
    assert.match(prompts[1]?.prompt ?? '', /- new_duplicated_lines_density: actual 3\.6, limit 3/);
    const gateEvent = readEvents(fixture).find((event) => event.event === 'sonar-gate');
    assert.equal((gateEvent?.result as { conditions: unknown[] }).conditions.length, 1);
    // The release is not merged, so the whole-path check is not claimed.
    assert.equal(readFacts(fixture).find((f) => f.key === 'final'), undefined);
  });

  it('a gate with no answer (NONE) is never a pass', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix], maxAttempts: 1, sonar: { statuses: ['NONE'] } });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 1, lines.join('\n'));
    const release = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.notEqual(release?.status, 'merged');
    assert.match(release?.detail ?? '', /no usable answer \(NONE\)/);
    assert.equal(releaseHead(fixture), fixture.oldSha);
  });

  const NOT_ALLOWED: unknown[] = [
    { write: { path: '.github/workflows/ci.yml', content: 'name: weakened\n' } },
    { write: { path: 'sonar-project.properties', content: 'sonar.exclusions=**\n' } },
    { write: { path: 'docs/notes.md', content: 'not an allowed path\n' } },
  ];
  const PUT_BACK_LINE = /NoReturn put these files back to their original content, because they may not be changed: .*docs\/notes\.md/;

  it('a change to a CI, test or non-allowed file is put back; the allowed work goes on and only it is pushed', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ ops: [...(goodFix.ops ?? []), ...NOT_ALLOWED] }], maxAttempts: 1 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
    const putBack = readEvents(fixture).find((event) => event.event === 'paths-put-back');
    assert.deepEqual((putBack?.result as { paths: string[] }).paths, ['.github/workflows/ci.yml', 'docs/notes.md', 'sonar-project.properties']);
    // What was pushed and what was merged hold only the allowed change.
    const branch = pullRequests(fixture)[0]?.head ?? '';
    assert.deepEqual(git(fixture.remote, ['diff', '--name-only', fixture.oldSha, `refs/heads/${branch}`]).split('\n'), ['server.mjs']);
    // The release branch also holds the later release that merges the new version, so look only for the forbidden files.
    const merged = git(fixture.repo, ['diff', '--name-only', fixture.oldSha, fixture.releaseBranch]).split('\n');
    assert.ok(!merged.some((name) => name.startsWith('.github') || name.startsWith('docs/') || name === 'sonar-project.properties'), merged.join(','));
    assert.equal(git(fixture.repo, ['rev-list', '--count', `${fixture.oldSha}..${branch}`]), '1');
    assert.ok(readEvents(fixture).some((event) => event.event === 'certify-build-ok'));
  });

  it('when nothing is left after putting files back, the release fails and nothing is pushed', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ ops: NOT_ALLOWED }], maxAttempts: 1 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 1, lines.join('\n'));
    const release = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.equal(release?.status, 'failed');
    assert.match(release?.detail ?? '', PUT_BACK_LINE);
    assert.match(release?.detail ?? '', /No file was changed/);
    assert.equal(releaseHead(fixture), fixture.oldSha);
    assert.equal(pullRequests(fixture).length, 0);
    assert.equal(git(fixture.remote, ['for-each-ref', '--format=%(refname)', 'refs/heads']), 'refs/heads/main', 'nothing of ours reached the remote');
    assert.ok(!readEvents(fixture).some((event) => event.event === 'certify-build-ok'), 'the build is not even run');
  });

  it('a later failure starts with the line that names the files put back', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ ops: [...(badFix.ops ?? []), ...NOT_ALLOWED] }], maxAttempts: 2 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 1, lines.join('\n'));
    const prompt = tirionPrompts(fixture)[1]?.prompt ?? '';
    const failure = prompt.slice(prompt.indexOf('The exact failure was:'));
    assert.match(failure, /^The exact failure was:\nNoReturn put these files back/);
    assert.match(failure, PUT_BACK_LINE);
    assert.match(failure, /noreturn check between the previous release and this one did not say no-break-found/);
    assert.equal(releaseHead(fixture), fixture.oldSha);
    assert.equal(pullRequests(fixture).length, 0);
  });

  it('unfinished Tirion with changes and passing checks is merged, and the task names the build and the pre-existing errors', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ ...goodFix, unfinished: true }], maxAttempts: 1 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
    const events = readEvents(fixture);
    const unfinished = events.find((event) => event.event === 'tirion-unfinished');
    assert.match((unfinished?.result as { reason: string }).reason, /recovery_exhausted/);
    assert.ok(events.some((event) => event.event === 'certify-build-ok'), 'the real build ran');
    const prompt = tirionPrompts(fixture)[0]?.prompt ?? '';
    assert.match(prompt, /The build command that will judge your work is: node --check server\.mjs/);
    assert.match(prompt, /Other type checks or linters in this repository may already fail before your change\..*compare with the base commit\)\. Errors that were already there are not your job\./);
    assert.equal(commitsAhead(fixture), 3);
  });

  it('unfinished Tirion with changes and a failing build is a failed attempt holding both reasons', LONG, async () => {
    const broken: TirionAttempt = { ops: [{ write: { path: 'migrate.mjs', content: 'this is not ( valid javascript\n' } }], unfinished: true };
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [broken], maxAttempts: 1 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 1, lines.join('\n'));
    const release = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.equal(release?.status, 'failed');
    assert.match(release?.detail ?? '', /Tirion did not finish its own work \(.*recovery_exhausted.*\)\. The executed checks decide\.\nThe build command failed/);
    assert.equal(releaseHead(fixture), fixture.oldSha);
  });

  it('unfinished Tirion without changes fails', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ ops: [], unfinished: true }], maxAttempts: 1 });
    const { exitCode } = await runInProcess(fixture);
    assert.equal(exitCode, 1);
    const release = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.equal(release?.status, 'failed');
    assert.match(release?.detail ?? '', /No file was changed/);
    assert.ok(!readEvents(fixture).some((event) => event.event === 'certify-build-ok'));
  });

  it('the failures of earlier attempts reach the third attempt', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [brokenBuild, { ops: [], exit: 1 }, repairedFix], maxAttempts: 3 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    const prompts = tirionPrompts(fixture).map((p) => p.prompt);
    const title = 'failures of earlier attempts; the new work must not bring them back';
    assert.doesNotMatch(prompts[1] ?? '', /earlier attempts/);
    const third = prompts[2] ?? '';
    assert.match(third.slice(0, third.indexOf(title)), /The exact failure was:\nTirion did not finish/);
    assert.match(third.slice(third.indexOf(title)), /The build command failed/);
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
  });

  const brokenBuild: TirionAttempt = { ops: [{ write: { path: 'migrate.mjs', content: 'this is not ( valid javascript\n' } }] };

  it('a release that fails four times and passes on the fifth attempt is merged', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [brokenBuild, brokenBuild, brokenBuild, brokenBuild, repairedFix], maxAttempts: 5 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    const release = tirionPrompts(fixture).filter((p) => p.attempt >= 1).slice(0, 5);
    assert.equal(release.length, 5);
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
    assert.match(readFacts(fixture).find((f) => f.key === 'release-1')?.detail ?? '', /after 5 attempt/);
  });

  it('a target with 5 attempts stops after the fifth failed attempt', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [brokenBuild], maxAttempts: 5 });
    const { exitCode } = await runInProcess(fixture);
    assert.equal(exitCode, 1);
    assert.equal(tirionPrompts(fixture).length, 5, 'exactly five attempts, not six');
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'failed');
    assert.equal(releaseHead(fixture), fixture.oldSha);
  });

  it('a release in which Tirion changes nothing is refused', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ ops: [] }], maxAttempts: 1 });
    const { exitCode } = await runInProcess(fixture);
    assert.equal(exitCode, 1);
    assert.match(readFacts(fixture).find((f) => f.key === 'release-1')?.detail ?? '', /No file was changed/);
    assert.equal(releaseHead(fixture), fixture.oldSha);
  });
});
