import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { useScenarioPostgres } from './helpers/scenario.ts';
import {
  commitsAhead,
  createNightFixture,
  goodFix,
  newPorts,
  pullRequests,
  readEvents,
  readFacts,
  tirionPrompts,
  type NightFixture,
} from './helpers/night.ts';

const LONG = { timeout: 900_000 };
const BIN = path.resolve(import.meta.dirname, '../src/bin.ts');
const lab = useScenarioPostgres();

function runChild(fixture: NightFixture): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const child = spawn(process.execPath, [BIN, 'night', '--target', fixture.targetPath, '--state', fixture.stateDir], {
    // --state must stay inside the current folder, so the child runs from the fixture's folder.
    cwd: fixture.root,
    stdio: 'ignore',
    env: process.env,
  });
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('the night loop survives kill -9', () => {
  it('continues from the last finished step, repeats no merge or pull request, and stops its own leftover process', LONG, async () => {
    // Attempt 1 kills the whole night process in the middle of the fix, then hangs like a stuck child.
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [{ killParent: true }, goodFix] });
    const hungPidFile = path.join(fixture.tirionDir, 'hung.pid');
    let hungPid = 0;
    try {
      const first = await runChild(fixture);
      assert.equal(first.signal, 'SIGKILL', 'the first run was killed');
      hungPid = Number(readFileSync(hungPidFile, 'utf8'));
      assert.ok(alive(hungPid), 'the stuck child outlived its parent');
      assert.equal(commitsAhead(fixture), 0);
      const finishedBefore = readEvents(fixture).filter((e) => e.event === 'job-finished').map((e) => e.job);
      assert.deepEqual(finishedBefore, ['map', 'baseline', 'plan'], 'three jobs were finished before the kill');

      const second = await runChild(fixture);
      assert.equal(second.code, 0, 'the restart finished the night');

      // The leftover process this state folder recorded was stopped, after being checked.
      const deadline = Date.now() + 5000;
      while (alive(hungPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(!alive(hungPid), 'the leftover process was stopped');
      const reaped = readEvents(fixture).find((e) => e.event === 'leftovers-stopped' && JSON.stringify(e.result).includes(String(hungPid)));
      assert.ok(reaped, 'the stop is in events.jsonl');

      // Finished steps were not run again.
      const events = readEvents(fixture);
      const count = (job: string, event: string) => events.filter((e) => e.job === job && e.event === event).length;
      for (const job of ['map', 'baseline', 'plan']) assert.equal(count(job, 'job-finished'), 1, `${job} ran once`);
      assert.equal(count('map', 'agent-call'), 1, 'the Mapper was not asked again');

      // The merge and the pull request happened exactly once.
      assert.equal(commitsAhead(fixture), 3);
      assert.equal(pullRequests(fixture).length, 1);
      assert.equal(count('release-1', 'merged'), 1);
      assert.equal(tirionPrompts(fixture).length, 3, 'one killed attempt, one that finished, and one for the last release');
      assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
      assert.equal(readFacts(fixture).find((f) => f.key === 'final')?.status, 'no-break-found');
      assert.ok(existsSync(path.join(fixture.stateDir, 'report.md')));

      // Running a finished night again changes nothing.
      const third = await runChild(fixture);
      assert.equal(third.code, 0);
      assert.equal(commitsAhead(fixture), 3);
      assert.equal(pullRequests(fixture).length, 1);
      assert.equal(tirionPrompts(fixture).length, 3);
    } finally {
      if (hungPid > 0 && alive(hungPid)) process.kill(hungPid, 'SIGKILL');
    }
  });
});
