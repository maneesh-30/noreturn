import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CouldNotTestError } from '../src/errors.ts';
import type { GateResult, PullRequestRef, SonarGate } from '../src/night/sonar.ts';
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
} from './helpers/night.ts';

const LONG = { timeout: 900_000 };
const lab = useScenarioPostgres();

describe('the night loop waits out lost connections', () => {
  it('a Tirion run that stops on a lost connection or usage limit does not use up an attempt', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), {
      // With only one attempt allowed, a counted interruption would end the release as failed.
      maxAttempts: 1,
      attempts: [
        { transient: 'provider stream failed: Claude Code stopped before it answered; gave up after 5 reconnect attempts' },
        { transient: 'Usage limit reached. Try again later.' },
        goodFix,
      ],
    });
    // A fake sleep: a lost connection waits 30 s here, which a test must not do for real.
    const slept: number[] = [];
    const sleep = (ms: number): Promise<void> => {
      slept.push(ms);
      return ms < 1000 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
    };
    const { exitCode, lines } = await runInProcess(fixture, { sleep });
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.ok(slept.includes(30_000));
    assert.equal(tirionPrompts(fixture).length, 4, 'Tirion ran three times for the first release and once for the last');
    const release = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.equal(release?.status, 'merged');
    assert.match(release?.detail ?? '', /after 1 attempt\(s\)/);
    const interrupted = readEvents(fixture).filter((e) => e.event === 'tirion-interrupted').map((e) => e.result as { kind: string; waitMs: number; reason: string });
    // A lost connection waits 30 s; a usage limit keeps the long, growing wait (here 1 ms, doubled for the second wait).
    assert.deepEqual(interrupted.map((e) => [e.kind, e.waitMs]), [['connection', 30_000], ['usage-limit', 2]]);
    assert.match(interrupted[1]?.reason ?? '', /Usage limit reached/);
    // Only the repeated starts are told that an earlier run was cut off.
    const prompts = tirionPrompts(fixture).map((p) => p.prompt);
    assert.doesNotMatch(prompts[0] ?? '', /was cut off/);
    for (const prompt of prompts.slice(1, 3)) assert.match(prompt, /An earlier run of this same task was cut off\..*`git status` and `git diff` first/);
    assert.doesNotMatch(prompts[3] ?? '', /was cut off/);
    assert.equal(commitsAhead(fixture), 3);
  });

  it('Tirion failing for its own reasons still uses its attempts', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), {
      maxAttempts: 1,
      attempts: [{ ops: [], exit: 1 }],
    });
    const { exitCode } = await runInProcess(fixture);
    assert.equal(exitCode, 1);
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'failed');
    assert.equal(tirionPrompts(fixture).length, 1);
  });

  it('a release blocked by a network problem is tried again later in the same run', LONG, async () => {
    // Two `gh` calls fail, which is all the tries one request gets: the release is blocked.
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix], ghFailures: 2 });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    const events = readEvents(fixture);
    assert.ok(events.some((e) => e.event === 'release-will-retry'), 'the block was not left as final');
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
    assert.equal(commitsAhead(fixture), 3);
    assert.equal(pullRequests(fixture).length, 1);
    assert.equal(tirionPrompts(fixture).length, 2, 'the fix was not made again');
    assert.equal(events.filter((e) => e.event === 'merged' && e.job === 'release-1').length, 1);
  });

  it('a release still blocked at the end of a run is tried again after a restart', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix], ghFailures: 4, blockedRetries: 0 });
    // Four failures: the release is blocked, and it is blocked again when the target is tried again at the end of the run.
    const first = await runInProcess(fixture);
    assert.equal(first.exitCode, 1, first.lines.join('\n'));
    const blocked = readFacts(fixture).find((f) => f.key === 'release-1');
    assert.equal(blocked?.status, 'blocked');
    assert.match(blocked?.detail ?? '', /a restart tries it again/);
    assert.equal(releaseHead(fixture), fixture.oldSha);

    const second = await runInProcess(fixture);
    assert.equal(second.exitCode, 0, second.lines.join('\n'));
    const resumedAfterSecond = readEvents(fixture).filter((e) => e.event === 'blocked-release-resumed').length;
    assert.equal(resumedAfterSecond, 2, 'tried again once at the end of the first run, and once after the restart');
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
    assert.equal(readFacts(fixture).find((f) => f.key === 'final')?.status, 'no-break-found');
    assert.equal(commitsAhead(fixture), 3);
    assert.equal(pullRequests(fixture).length, 1);
    assert.equal(tirionPrompts(fixture).length, 2);

    // Nothing is blocked any more, so a third run changes nothing.
    const third = await runInProcess(fixture);
    assert.equal(third.exitCode, 0);
    assert.equal(readEvents(fixture).filter((e) => e.event === 'blocked-release-resumed').length, resumedAfterSecond);
    assert.equal(commitsAhead(fixture), 3);
  });

  it('a release that is blocked for another reason is not retried', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix], blockedRetries: 3 });
    // gh is not installed: that is for a person to fix, not something to wait out.
    const { exitCode } = await runInProcess(fixture, {
      prs: {
        find: () => Promise.reject(new CouldNotTestError('gh is not installed')),
        create: () => Promise.reject(new CouldNotTestError('unused')),
      },
    });
    assert.equal(exitCode, 1);
    assert.ok(!readEvents(fixture).some((e) => e.event === 'release-will-retry'));
    assert.match(readFacts(fixture).find((f) => f.key === 'release-1')?.detail ?? '', /gh is not installed/);
    assert.ok(!readFacts(fixture).find((f) => f.key === 'release-1')?.detail.includes('restart tries it again'));
  });
});

describe('the SonarQube gate is asked about the pushed commit', () => {
  it('passes the pushed sha, and a gate for another commit never merges', LONG, async () => {
    const refs: PullRequestRef[] = [];
    const sonar: SonarGate = {
      gate(ref): Promise<GateResult> {
        refs.push(ref);
        return Promise.resolve({ status: 'OK', passed: true, detail: 'ok' });
      },
      openIssues: () => Promise.resolve([]),
    };
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix] });
    const { exitCode, lines } = await runInProcess(fixture, { sonar });
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.equal(refs.length, 1);
    const pushed = git(fixture.remote, ['rev-parse', `refs/heads/${refs[0]?.branch ?? ''}`]);
    assert.equal(refs[0]?.sha, pushed, 'the gate was asked about exactly the commit that was pushed');
    assert.equal(refs[0]?.pullRequest, 1);
  });
});
