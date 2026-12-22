import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it } from 'node:test';
import { freePort } from './helpers/postgres.ts';
import { actions, runScenario, useScenarioPostgres } from './helpers/scenario.ts';

const LONG = { timeout: 240_000 };
const lab = useScenarioPostgres();

describe('could not test (exit 2)', () => {
  it('a version that does not start is never a pass', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      new: { start: 'node -e "process.exit(3)"', startTimeoutMs: 5000 },
      actions: [actions.list],
    });
    assert.equal(run.exitCode, 2);
    assert.equal(run.result.outcome, 'could-not-test');
    assert.equal(run.result.answer, null);
    assert.match(run.result.error ?? '', /new version exited/);
    assert.equal(await lab.databaseExists(), false);
  });

  it('a failed seed is never a pass', LONG, async () => {
    const run = await runScenario(lab.pg(), { seed: { command: 'node -e "process.exit(1)"' }, actions: [actions.list] });
    assert.equal(run.exitCode, 2);
    assert.equal(run.result.answer, null);
    assert.match(run.result.error ?? '', /seed command failed/);
  });

  it('a seed that prints no JSON is never a pass', LONG, async () => {
    const run = await runScenario(lab.pg(), { seed: { command: 'node -e "console.log(1)"' }, actions: [actions.list] });
    assert.equal(run.exitCode, 2);
    assert.match(run.result.error ?? '', /did not print a JSON line/);
  });

  it('a failed migrate command is never a pass', LONG, async () => {
    const run = await runScenario(lab.pg(), { old: { migrate: 'node -e "process.exit(4)"' }, actions: [actions.list] });
    assert.equal(run.exitCode, 2);
    assert.match(run.result.error ?? '', /old migrate command failed/);
  });

  it('a database host that is not local is refused before anything runs', LONG, async () => {
    const password = 'remote-pass-4471';
    const run = await runScenario(lab.pg(), {
      database: { adminUrl: `postgres://lab:${password}@db.example.com:5432/postgres` },
      actions: [actions.list],
    });
    assert.equal(run.exitCode, 2);
    assert.match(run.result.error ?? '', /not local/);
    assert.equal(run.result.stages.length, 0);
    assert.ok(!JSON.stringify(run.result).includes(password));
  });

  it('a port used by a stranger is refused, and the stranger is left running', LONG, async () => {
    const port = await freePort();
    const stranger = net.createServer((socket) => socket.end('hello'));
    await new Promise<void>((resolve) => stranger.listen(port, '127.0.0.1', resolve));
    try {
      const run = await runScenario(lab.pg(), { old: { port }, actions: [actions.list] });
      assert.equal(run.exitCode, 2);
      assert.match(run.result.error ?? '', /is not free/);
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        let text = '';
        socket.on('data', (chunk) => (text += chunk.toString()));
        socket.on('close', () => resolve(text));
        socket.on('error', reject);
      });
      assert.equal(reply, 'hello');
    } finally {
      await new Promise((resolve) => stranger.close(resolve));
    }
  });

  it('an env file that cannot be read is a could-not-test', LONG, async () => {
    const run = await runScenario(lab.pg(), { old: { envFile: 'missing.env' }, actions: [actions.list] });
    assert.equal(run.exitCode, 2);
    assert.match(run.result.error ?? '', /Cannot read the old env file/);
  });

  it('a {{value}} the seed did not give is a could-not-test', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      actions: [{ ...actions.list, path: '/documents/{{nothing}}' }],
    });
    assert.equal(run.exitCode, 2);
    assert.match(run.result.error ?? '', /\{\{nothing\}\}/);
  });
});
