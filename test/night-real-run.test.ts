import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { useScenarioPostgres } from './helpers/scenario.ts';
import {
  adaptNewMigration,
  commitsAhead,
  createNightFixture,
  git,
  goodFix,
  isAncestor,
  newPorts,
  noChange,
  pullRequests,
  readEvents,
  readFacts,
  releaseHead,
  runInProcess,
  runManyInProcess,
  safeFixWithColumn,
  tirionPrompts,
} from './helpers/night.ts';

const LONG = { timeout: 900_000 };
const lab = useScenarioPostgres();

const factsOf = (stateDir: string, name: string): { key: string; status: string; detail: string }[] =>
  JSON.parse(readFileSync(path.join(stateDir, 'targets', name, 'facts.json'), 'utf8')) as { key: string; status: string; detail: string }[];

describe('a path that ends in the real new version', () => {
  it('fails the untouched new version, gives Tirion that failure, and merges once the new migration copes', LONG, async () => {
    // Release 1 already adds the `note` column. The new version's own migration adds it again, so it fails untouched.
    const fixture = createNightFixture(lab.pg(), await newPorts(), {
      attempts: [goodFix],
      byRelease: {
        'tolerate-archived': [safeFixWithColumn],
        'adopt-new-version': [noChange, adaptNewMigration],
      },
    });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));

    const facts = readFacts(fixture);
    assert.equal(facts.find((f) => f.key === 'release-1')?.status, 'merged');
    assert.equal(facts.find((f) => f.key === 'release-2')?.status, 'merged');
    assert.equal(facts.find((f) => f.key === 'final')?.status, 'no-break-found');

    // Two attempts for the last release: the untouched new version failed, the adapted one passed.
    const last = tirionPrompts(fixture).filter((p) => p.prompt.includes('(adopt-new-version)'));
    assert.equal(last.length, 2);
    assert.match(last[0]?.prompt ?? '', /already holds the real new version/);
    assert.match(last[0]?.prompt ?? '', new RegExp(`git show ${fixture.newSha}:<path>`));
    assert.match(last[0]?.prompt ?? '', /release before this one is "Tolerate the archived status"/);
    assert.doesNotMatch(last[0]?.prompt ?? '', /The last attempt failed/);
    assert.match(last[1]?.prompt ?? '', /The last attempt failed\. The exact failure was:/);
    assert.match(last[1]?.prompt ?? '', /did not say no-break-found|did not say/);

    // The new version's commit is part of the release branch, and so is the adapted migration.
    assert.ok(isAncestor(fixture, fixture.newSha, releaseHead(fixture)));
    assert.match(git(fixture.repo, ['show', `${fixture.releaseBranch}:migrate.mjs`]), /add column if not exists note/);
    assert.equal(commitsAhead(fixture), 4, 'the safe fix, the new version, its merge commit and the adapted migration');

    // The pull request for the "new" release is opened against the merge commit, not the release branch.
    const prs = pullRequests(fixture);
    const second = prs.find((pr) => pr.head.endsWith('-adopt-new-version'));
    assert.equal(second?.base, 'noreturn/target/r2-base');
    assert.match(second?.body ?? '', /came in through a git merge/);
    assert.match(second?.body ?? '', /not judged by our SonarQube gate/);
    assert.equal(prs.find((pr) => pr.head.endsWith('-tolerate-archived'))?.base, fixture.releaseBranch);
    const baseOnRemote = git(fixture.remote, ['rev-parse', 'refs/heads/noreturn/target/r2-base']);
    assert.ok(isAncestor(fixture, fixture.newSha, baseOnRemote), 'the base holds the new version');
    assert.notEqual(baseOnRemote, releaseHead(fixture));

    const detail = facts.find((f) => f.key === 'release-2')?.detail ?? '';
    assert.match(detail, /not judged by our SonarQube gate/);
    assert.match(facts.find((f) => f.key === 'final')?.detail ?? '', /is part of release\/night/);
    assert.ok(readEvents(fixture).some((e) => e.event === 'new-version-merged'));
  });

  it('accepts a "new" release that changes nothing when every check passes', LONG, async () => {
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix] });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-2')?.status, 'merged');
    assert.equal(tirionPrompts(fixture).filter((p) => p.prompt.includes('(adopt-new-version)')).length, 1);
    assert.ok(readEvents(fixture).some((e) => e.event === 'gate-skipped'));
    assert.equal(pullRequests(fixture).length, 1, 'nothing of ours to judge, so no pull request for the last release');
  });
});

describe('several targets in one night', () => {
  it('goes on with the second target after the first one fails, with one log and one report', LONG, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'noreturn-two-targets-'));
    const stateDir = path.join(root, 'state');
    const failing = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ ops: [], exit: 1 }], maxAttempts: 1 });
    const working = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix] });
    const { exitCode, lines } = await runManyInProcess([failing, working], { stateDir, stateRoot: root }, { heartbeatMs: 100 });
    assert.equal(exitCode, 1, lines.join('\n'));

    // Each target has its own folder.
    assert.equal(factsOf(stateDir, 'target').find((f) => f.key === 'release-1')?.status, 'failed');
    assert.equal(factsOf(stateDir, 'target-2').find((f) => f.key === 'release-1')?.status, 'merged');
    assert.equal(factsOf(stateDir, 'target-2').find((f) => f.key === 'final')?.status, 'no-break-found');
    assert.equal(commitsAhead(failing), 0, 'the failing target merged nothing');
    assert.ok(commitsAhead(working) > 0);

    // One shared events.jsonl: both targets in it, a start and an end for the process, and heartbeats.
    const events = readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { target: string | null; event: string; job: string });
    assert.deepEqual(new Set(events.filter((e) => e.event === 'job-started').map((e) => e.target)), new Set(['target', 'target-2']));
    assert.equal(events.filter((e) => e.event === 'process-start').length, 1);
    assert.equal(events.filter((e) => e.event === 'process-end').length, 1);
    assert.equal(events.at(-1)?.event, 'process-end');
    assert.ok(events.some((e) => e.event === 'heartbeat'), 'a heartbeat was written');
    assert.ok(events.some((e) => e.event === 'target-finished' && e.target === 'target-2'));

    // One report for both.
    const report = readFileSync(path.join(stateDir, 'report.md'), 'utf8');
    assert.match(report, /## Target target\b/);
    assert.match(report, /## Target target-2\b/);
    assert.match(report, /\| target \| finished \| a person is needed/);
    assert.match(report, /\| target-2 \| finished \| no break found/);
    assert.ok(!existsSync(path.join(stateDir, 'lock.json')));
  });

  it('goes on after a target file that cannot be used', LONG, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'noreturn-bad-target-'));
    const stateDir = path.join(root, 'state');
    const working = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix] });
    const broken = path.join(root, 'broken.json');
    writeFileSync(broken, '{ not json');
    const lines: string[] = [];
    const { runNight } = await import('../src/night/run.ts');
    const exitCode = await runNight({ targetPaths: [broken, working.targetPath], stateDir, stateRoot: root, log: (l) => lines.push(l) });
    assert.equal(exitCode, 2, lines.join('\n'));
    assert.equal(factsOf(stateDir, 'target').find((f) => f.key === 'release-1')?.status, 'merged');
    const report = readFileSync(path.join(stateDir, 'report.md'), 'utf8');
    assert.match(report, /\| broken \| could-not-start/);
  });

  it('does not start a target when the disk is too full, says so, and tries it again at the end', LONG, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'noreturn-low-disk-'));
    const stateDir = path.join(root, 'state');
    const full = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix] });
    const targetJson = JSON.parse(readFileSync(full.targetPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(full.targetPath, JSON.stringify({ ...targetJson, minFreeGb: 50 }));
    const working = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix] });
    let asked = 0;
    const lines: string[] = [];
    const { runNight } = await import('../src/night/run.ts');
    const exitCode = await runNight(
      { targetPaths: [full.targetPath, working.targetPath], stateDir, stateRoot: root, log: (l) => lines.push(l) },
      { freeGb: () => (asked++ < 1 ? 1 : 100) },
    );
    // The second target ran while the disk was full for the first; the first ran at the end, once space was free.
    assert.equal(exitCode, 0, lines.join('\n'));
    const events = readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8');
    assert.match(events, /target-not-started-low-disk/);
    assert.match(events, /target-tried-again/);
    assert.equal(factsOf(stateDir, 'target').find((f) => f.key === 'release-1')?.status, 'merged');
    assert.equal(factsOf(stateDir, 'target-2').find((f) => f.key === 'release-1')?.status, 'merged');
    assert.ok(lines.some((l) => /Not started: 1\.0 GB free is below the 50 GB/.test(l)));
  });
});

describe('two targets on one repo', () => {
  const lastReleaseChanges = {
    attempts: [goodFix],
    byRelease: { 'tolerate-archived': [safeFixWithColumn], 'adopt-new-version': [noChange, adaptNewMigration] },
  };
  const remoteBranches = (fixture: { remote: string }): string[] =>
    git(fixture.remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter((line) => line !== '');

  it('both end in a "new" release and never touch each other\'s branches or pull requests', LONG, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'noreturn-one-repo-'));
    const stateDir = path.join(root, 'state');
    const first = createNightFixture(lab.pg(), await newPorts(), lastReleaseChanges);
    const second = createNightFixture(lab.pg(), await newPorts(), { ...lastReleaseChanges, sameRepoAs: first, releaseBranch: 'release/night-2' });
    const { exitCode, lines } = await runManyInProcess([first, second], { stateDir, stateRoot: root });
    assert.equal(exitCode, 0, lines.join('\n'));

    for (const name of ['target', 'target-2']) {
      const facts = factsOf(stateDir, name);
      assert.equal(facts.find((f) => f.key === 'release-2')?.status, 'merged', name);
      assert.equal(facts.find((f) => f.key === 'final')?.status, 'no-break-found', name);
    }
    assert.ok(isAncestor(first, first.newSha, git(first.repo, ['rev-parse', 'refs/heads/release/night'])));
    assert.ok(isAncestor(first, first.newSha, git(first.repo, ['rev-parse', 'refs/heads/release/night-2'])));

    // Every branch the loop made lives under its own target's prefix: none is the old shared `noreturn/r<N>-...`.
    const made = remoteBranches(first).filter((name) => name.startsWith('noreturn/'));
    assert.deepEqual(made.sort(), [
      'noreturn/target-2/r1-tolerate-archived',
      'noreturn/target-2/r2-adopt-new-version',
      'noreturn/target-2/r2-base',
      'noreturn/target/r1-tolerate-archived',
      'noreturn/target/r2-adopt-new-version',
      'noreturn/target/r2-base',
    ]);

    // Four pull requests, each opened for its own target's branch against its own target's base.
    const prs = pullRequests(first);
    assert.equal(prs.length, 4);
    for (const [name, release] of [['target', 'release/night'], ['target-2', 'release/night-2']] as const) {
      const mine = prs.filter((pr) => pr.head.startsWith(`noreturn/${name}/`));
      assert.equal(mine.length, 2, name);
      assert.equal(mine.find((pr) => pr.head.endsWith('-tolerate-archived'))?.base, release);
      assert.equal(mine.find((pr) => pr.head.endsWith('-adopt-new-version'))?.base, `noreturn/${name}/r2-base`);
    }
  });

  it('a second target with the same prefix on the same repo is a config error and never runs', LONG, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'noreturn-same-prefix-'));
    const stateDir = path.join(root, 'state');
    const extra = { branchPrefix: 'noreturn/shared' };
    const first = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix], targetExtra: extra });
    const second = createNightFixture(lab.pg(), await newPorts(), { attempts: [goodFix], sameRepoAs: first, releaseBranch: 'release/night-2', targetExtra: extra });
    const { exitCode, lines } = await runManyInProcess([first, second], { stateDir, stateRoot: root });
    assert.equal(exitCode, 2, lines.join('\n'));
    assert.equal(factsOf(stateDir, 'target').find((f) => f.key === 'release-1')?.status, 'merged');
    assert.ok(lines.some((line) => /Target "target-2" uses the branch prefix "noreturn\/shared"/.test(line)));
    assert.throws(() => git(first.repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/release/night-2']), 'the second target made no release branch');
    assert.match(readFileSync(path.join(stateDir, 'report.md'), 'utf8'), /\| target-2 \| could-not-start/);
  });
});
