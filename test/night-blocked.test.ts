import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { useScenarioPostgres } from './helpers/scenario.ts';
import {
  commitsAhead,
  createNightFixture,
  git,
  goodFix,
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
    assert.ok(readEvents(fixture).some((event) => event.event === 'sonar-gate'));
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

  it('a change to a CI, test or non-allowed file is refused before anything else runs', LONG, async () => {
    const forbidden: TirionAttempt = {
      ops: [
        ...(goodFix.ops ?? []),
        { write: { path: '.github/workflows/ci.yml', content: 'name: weakened\n' } },
        { write: { path: 'sonar-project.properties', content: 'sonar.exclusions=**\n' } },
        { write: { path: 'docs/notes.md', content: 'not an allowed path\n' } },
      ],
    };
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [forbidden], maxAttempts: 2 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 1, lines.join('\n'));
    const release = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.equal(release?.status, 'failed');
    assert.match(release?.detail ?? '', /\.github\/workflows\/ci\.yml/);
    assert.match(release?.detail ?? '', /sonar-project\.properties/);
    assert.match(release?.detail ?? '', /docs\/notes\.md/);
    assert.equal(releaseHead(fixture), fixture.oldSha);
    const prompts = tirionPrompts(fixture);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]?.prompt ?? '', /These changed paths are not allowed/);
    const events = readEvents(fixture).map((event) => event.event);
    assert.ok(!events.includes('certify-build-ok'), 'the build is not even run');
    assert.equal(pullRequests(fixture).length, 0);
    assert.throws(() => git(fixture.remote, ['rev-parse', '--verify', `refs/heads/${fixture.releaseBranch}`]));
  });

  it('a release in which Tirion changes nothing is refused', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ ops: [] }], maxAttempts: 1 });
    const { exitCode } = await runInProcess(fixture);
    assert.equal(exitCode, 1);
    assert.match(readFacts(fixture).find((f) => f.key === 'release-1')?.detail ?? '', /No file was changed/);
    assert.equal(releaseHead(fixture), fixture.oldSha);
  });
});
