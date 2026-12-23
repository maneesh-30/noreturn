import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { useScenarioPostgres } from './helpers/scenario.ts';
import { badFix, createNightFixture, newPorts, readEvents, readFacts, repairedFix, runInProcess, tirionPrompts } from './helpers/night.ts';

const LONG = { timeout: 900_000 };
const lab = useScenarioPostgres();
const ONLY_CHECK = /The only check to run on your own work is exactly this command: /;

/** A quick check that writes one line to `log` each time it runs, then ends with `tail`. */
const quickCheck = (tail: string): { command: string; log: string } => {
  const log = path.join(mkdtempSync(path.join(tmpdir(), 'noreturn-quick-')), 'runs.log');
  return { command: `echo run >> "${log}" && ${tail}`, log };
};
const runs = (log: string): number => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '').length : 0);

describe('the quick check of a target', () => {
  it('passes once before the first attempt, is told to Tirion, and is not repeated for the second attempt', LONG, async () => {
    const { command, log } = quickCheck('node --check server.mjs');
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [badFix, repairedFix], targetExtra: { quickCheck: command } });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    const prompts = tirionPrompts(fixture).map((p) => p.prompt);
    assert.match(prompts[0] ?? '', ONLY_CHECK);
    assert.match(prompts[0] ?? '', new RegExp(`exactly this command: ${command.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')}\\n`));
    assert.match(prompts[1] ?? '', ONLY_CHECK, 'the second attempt is told too');
    const events = readEvents(fixture);
    const ready = events.filter((event) => event.event === 'quick-check-ready' && event.job === 'release-1');
    assert.equal(ready.length, 1, 'once for the release, not once per attempt');
    assert.equal(typeof (ready[0]?.result as { ms: number }).ms, 'number');
    assert.equal(typeof (ready[0]?.result as { secondMs: number }).secondMs, 'number', 'both times are kept');
    assert.equal(runs(log), 4, 'twice for each of the two releases that Tirion works on, never per attempt');
    // The verdict is unchanged: the real checks still judged the first attempt and refused it.
    assert.match(prompts[1] ?? '', /did not say no-break-found/);
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
  });

  it('is slow only the first time: the second run is fast, so it is offered', LONG, async () => {
    const log = path.join(mkdtempSync(path.join(tmpdir(), 'noreturn-quick-')), 'runs.log');
    const command = `echo run >> "${log}"; [ "$(wc -l < "${log}")" -gt 1 ] || sleep 1`;
    process.env.NORETURN_QUICK_CHECK_MAX_MS = '600';
    try {
      const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [repairedFix], targetExtra: { quickCheck: command } });
      const { exitCode, lines } = await runInProcess(fixture);
      assert.equal(exitCode, 0, lines.join('\n'));
      assert.match(tirionPrompts(fixture)[0]?.prompt ?? '', ONLY_CHECK);
      const ready = readEvents(fixture).find((event) => event.event === 'quick-check-ready' && event.job === 'release-1');
      const times = ready?.result as { ms: number; secondMs: number };
      assert.ok(times.ms >= 1000 && times.secondMs < 600, JSON.stringify(times));
    } finally {
      delete process.env.NORETURN_QUICK_CHECK_MAX_MS;
    }
  });

  it('stays slow: it is not offered, and the reason is too slow', LONG, async () => {
    const { command } = quickCheck('sleep 1');
    process.env.NORETURN_QUICK_CHECK_MAX_MS = '500';
    try {
      const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [repairedFix], targetExtra: { quickCheck: command } });
      const { exitCode, lines } = await runInProcess(fixture);
      assert.equal(exitCode, 0, lines.join('\n'));
      for (const prompt of tirionPrompts(fixture).map((p) => p.prompt)) assert.doesNotMatch(prompt, /only check to run/);
      const events = readEvents(fixture);
      const slow = events.find((event) => event.event === 'quick-check-not-usable' && event.job === 'release-1');
      assert.match((slow?.result as { reason: string }).reason, /too slow/);
      assert.ok(!events.some((event) => event.event === 'quick-check-ready'));
    } finally {
      delete process.env.NORETURN_QUICK_CHECK_MAX_MS;
    }
  });

  it('fails: it is logged, left out of the task, and the release goes on', LONG, async () => {
    const { command, log } = quickCheck('echo "old error in another folder" >&2 && exit 1');
    const fixture = createNightFixture(lab.pg(), await newPorts(), { attempts: [badFix, repairedFix], targetExtra: { quickCheck: command } });
    const { exitCode, lines } = await runInProcess(fixture);
    assert.equal(exitCode, 0, lines.join('\n'));
    for (const prompt of tirionPrompts(fixture).map((p) => p.prompt)) assert.doesNotMatch(prompt, /only check to run/);
    const events = readEvents(fixture);
    const notUsable = events.find((event) => event.event === 'quick-check-not-usable' && event.job === 'release-1');
    assert.match((notUsable?.result as { lastLines: string }).lastLines, /old error in another folder/);
    assert.ok(!events.some((event) => event.event === 'quick-check-ready'));
    assert.equal(runs(log), 2, 'a failing check is run once per release, not repeated for the second attempt');
    assert.equal(readFacts(fixture).find((f) => f.key === 'release-1')?.status, 'merged');
  });
});
