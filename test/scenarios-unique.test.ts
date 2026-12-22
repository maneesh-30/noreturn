import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { actions, runScenario, useScenarioPostgres } from './helpers/scenario.ts';

const LONG = { timeout: 240_000 };
const lab = useScenarioPostgres();

const SIGNUP_APP = path.resolve(import.meta.dirname, 'fixtures/signup-app');
const app = { old: { folder: SIGNUP_APP }, new: { folder: SIGNUP_APP } };
const oldEnv = { APP_VERSION: 'old' };
const newEnv = (mode: string) => ({ APP_VERSION: 'new', MIGRATE_MODE: mode });

const list = { name: 'list users', method: 'GET', path: '/users', kind: 'read' };
const signUp = (email: string) => ({
  name: 'sign up',
  method: 'POST',
  path: '/signup',
  headers: { 'content-type': 'application/json' },
  body: { email },
  kind: 'write',
  expectStatus: 201,
});
const everyUserAudited = { name: 'every user has an audit row', sql: 'select (select count(*) from users) = (select count(*) from audit)' };

describe('a write that needs a new value every time', () => {
  it('without {{unique}} the repeated sign-up is reported', LONG, async () => {
    const run = await runScenario(lab.pg(), { ...app, oldEnv, newEnv: newEnv('safe'), actions: [list, signUp('same@example.test')] });
    assert.equal(run.exitCode, 1, run.lines.join('\n'));
    assert.equal(run.result.answer, 'will-break');
    assert.match(JSON.stringify(run.result), /already exists/);
  });

  it('with {{unique}} a safe update gives no-break-found', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      ...app,
      oldEnv,
      newEnv: newEnv('safe'),
      actions: [list, signUp('person-{{unique}}@example.test')],
      mustHold: [everyUserAudited],
    });
    assert.equal(run.exitCode, 0, run.lines.join('\n'));
    assert.equal(run.result.answer, 'no-break-found');
    assert.deepEqual(run.result.findings, []);
    const sent = run.result.requests.filter((r) => r.action === 'sign up');
    assert.ok(sent.length >= 4, 'the sign-up was sent in several stages');
    const paths = sent.map((r) => r.path);
    assert.ok(paths.every((p) => p === '/signup'), 'the value is in the body, not the path');
    assert.ok(sent.every((r) => r.ok));
  });

  it('a silent break, found only by a must-hold check, is will-break and names the check', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      ...app,
      oldEnv,
      newEnv: newEnv('audit-break'),
      actions: [list, signUp('person-{{unique}}@example.test')],
      mustHold: [everyUserAudited],
    });
    assert.equal(run.exitCode, 1, run.lines.join('\n'));
    assert.equal(run.result.answer, 'will-break');
    // Every sign-up answered 201: the requests alone show nothing.
    assert.ok(run.result.requests.filter((r) => r.action === 'sign up').every((r) => r.ok));
    assert.ok(run.result.findings.length > 0);
    assert.match(JSON.stringify(run.result.findings), /every user has an audit row/);
  });

  it('the same {{unique}} is used everywhere inside one request, a new one in the next', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      ...app,
      oldEnv,
      newEnv: newEnv('safe'),
      actions: [
        list,
        { ...signUp('a-{{unique}}@example.test'), path: '/signup?tag={{unique}}', headers: { 'content-type': 'application/json', 'x-tag': '{{unique}}' } },
      ],
    });
    assert.equal(run.exitCode, 0, run.lines.join('\n'));
    const tags = run.result.requests.filter((r) => r.action === 'sign up').map((r) => /tag=([a-z0-9]+)$/.exec(r.path)?.[1]);
    assert.ok(tags.every((tag) => tag !== undefined && tag.length >= 8), JSON.stringify(tags));
    assert.equal(new Set(tags).size, tags.length, 'every request got a new value');
  });
});

describe('{{unique}} is reserved', () => {
  it('a seed that prints a "unique" value is a config error (exit 2)', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      seed: { command: 'node -e "console.log(JSON.stringify({ unique: 1 }))"' },
      actions: [actions.list],
    });
    assert.equal(run.exitCode, 2);
    assert.equal(run.result.answer, null);
    assert.match(run.result.error ?? '', /"unique".*reserved/);
  });

  it('{{unique}} in a must-hold check is a config error (exit 2) with a clear message', LONG, async () => {
    const run = await runScenario(lab.pg(), {
      actions: [actions.list],
      mustHold: [{ name: 'has a user', sql: "select count(*) >= 0 from documents where title = {{unique}}" }],
    });
    assert.equal(run.exitCode, 2);
    assert.equal(run.result.answer, null);
    assert.match(run.result.error ?? '', /mustHold\[0\]\.sql uses \{\{unique\}\}.*no request/);
    assert.equal(run.result.stages.length, 0, 'nothing ran');
  });
});
