import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CouldNotTestError } from '../src/errors.ts';
import { RetryableError } from '../src/night/errors.ts';
import { createGhPullRequests } from '../src/night/pull-requests.ts';
import { parsePushAddress } from '../src/night/remote-repo.ts';
import { parseTarget } from '../src/night/target.ts';
import { gitBinary } from '../src/util/git-binary.ts';

const LAG =
  "pull request create failed: GraphQL: Head sha can't be blank, Base sha can't be blank, No commits between main and fix, Head ref must be a branch, Base ref must be a branch (createPullRequest)";

// A stand-in for `gh` that plays the failures and empty lists written in its state file.
const FAKE_GH = `
import { readFileSync, writeFileSync } from 'node:fs';
const [file, ...rest] = process.argv.slice(2);
const state = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(state));
state.calls.push(rest);
if (rest[1] === 'create') {
  state.creates += 1;
  const failure = state.createFailures.shift();
  if (failure !== undefined) { save(); console.error(failure); process.exit(1); }
  state.prs.push({ number: 7, url: 'https://example.invalid/pull/7' });
  save();
  console.log('https://example.invalid/pull/7');
} else {
  state.lists += 1;
  const empty = state.emptyLists > 0;
  if (empty) state.emptyLists -= 1;
  save();
  console.log(JSON.stringify(empty ? [] : state.prs));
}
`;

interface State {
  createFailures: string[];
  emptyLists: number;
  prs: { number: number; url: string }[];
  creates: number;
  lists: number;
  calls: string[][];
}

const LOCAL_REMOTE = { origin: '/somewhere/remote.git' };

function initRepo(dir: string, remotes: Record<string, string>): void {
  const git = (...args: string[]): void => {
    execFileSync(gitBinary(), args, { cwd: dir });
  };
  git('init', '-q');
  for (const [name, address] of Object.entries(remotes)) git('remote', 'add', name, address);
}

function setup(
  partial: Partial<State>,
  remotes: Record<string, string> = LOCAL_REMOTE,
): { prs: ReturnType<typeof createGhPullRequests>; waits: number[]; state: () => State } {
  const dir = mkdtempSync(path.join(tmpdir(), 'noreturn-gh-'));
  const script = path.join(dir, 'gh.mjs');
  const file = path.join(dir, 'state.json');
  writeFileSync(script, FAKE_GH);
  initRepo(dir, remotes);
  const initial: State = { createFailures: [], emptyLists: 0, prs: [], creates: 0, lists: 0, calls: [], ...partial };
  writeFileSync(file, JSON.stringify(initial));
  const target = parseTarget(
    {
      repo: '.', oldRef: 'v1', newRef: 'v2', releaseBranch: 'release/x', prepare: 'true', build: 'true',
      allowedPaths: ['src/**'], check: { config: 'c.json' }, sonar: { projectKey: 'proj' },
      gh: { command: process.execPath, args: [script, file] },
    },
    dir,
  );
  const waits: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    waits.push(ms);
    return Promise.resolve();
  };
  return {
    prs: createGhPullRequests(target, process.env, sleep),
    waits,
    state: () => JSON.parse(readFileSync(file, 'utf8')) as State,
  };
}

const input = { branch: 'fix', base: 'main', title: 't', body: 'b' };

describe('GitHub needs a moment after a push', () => {
  it('tries create again while GitHub does not see the branch', async () => {
    const { prs, waits, state } = setup({ createFailures: [LAG, LAG] });
    assert.deepEqual(await prs.create(input), { number: 7, url: 'https://example.invalid/pull/7' });
    assert.equal(state().creates, 3);
    assert.equal(waits.length, 2);
  });

  it('uses the pull request when it exists after a failed create', async () => {
    const { prs, state } = setup({ createFailures: [LAG], prs: [{ number: 3, url: 'https://example.invalid/pull/3' }] });
    assert.equal((await prs.create(input)).number, 3);
    assert.equal(state().creates, 1);
  });

  it('ends an "already exists" failure in find', async () => {
    const { prs, state } = setup({
      createFailures: ['a pull request for branch "fix" already exists'],
      prs: [{ number: 3, url: 'https://example.invalid/pull/3' }],
    });
    assert.equal((await prs.create(input)).number, 3);
    assert.equal(state().creates, 1);
  });

  it('looks again when the list lags behind a created pull request', async () => {
    const { prs, waits, state } = setup({ emptyLists: 2 });
    assert.equal((await prs.create(input)).number, 7);
    assert.equal(state().lists, 3);
    assert.equal(waits.length, 2);
  });

  it('is a RetryableError when the list never shows the pull request', async () => {
    const { prs } = setup({ emptyLists: 100 });
    await assert.rejects(prs.create(input), RetryableError);
  });

  it('is a RetryableError when the lag never ends, after waiting at least two minutes', async () => {
    const { prs, waits, state } = setup({ createFailures: Array.from({ length: 50 }, () => LAG) });
    await assert.rejects(prs.create(input), RetryableError);
    assert.equal(state().creates, 6);
    assert.ok(waits.reduce((sum, ms) => sum + ms, 0) >= 120_000, `waited ${waits.join(',')}`);
  });

  it('keeps "No commits between" alone final', async () => {
    const { prs, waits, state } = setup({ createFailures: ['GraphQL: No commits between a and b (createPullRequest)'] });
    await assert.rejects(prs.create(input), (error: unknown) => error instanceof CouldNotTestError && !(error instanceof RetryableError));
    assert.equal(state().creates, 1);
    assert.deepEqual(waits, []);
  });

  it('recognises the lag text after the first 300 characters', async () => {
    const long = `${'x'.repeat(400)} Head sha can't be blank`;
    const { prs, state } = setup({ createFailures: [long] });
    assert.equal((await prs.create(input)).number, 7);
    assert.equal(state().creates, 2);
  });
});

describe('pull requests only go to the repository the remote pushes to', () => {
  it('reads HOST/OWNER/NAME from every address form', () => {
    const forms = [
      'https://github.com/owner/name',
      'https://github.com/owner/name.git',
      'https://user@github.com/owner/name.git',
      'https://user:ghp_secret@github.com/owner/name.git',
      'ssh://git@github.com/owner/name.git',
      'ssh://git@github.com:2222/owner/name.git',
      'git@github.com:owner/name.git',
      'github.com:owner/name',
    ];
    for (const form of forms) assert.deepEqual(parsePushAddress(form), { kind: 'hosted', repo: 'github.com/owner/name' }, form);
    assert.deepEqual(parsePushAddress('https://ghe.example.com/team/tool.git'), { kind: 'hosted', repo: 'ghe.example.com/team/tool' });
  });

  it('does not keep a user name, password or token', () => {
    const read = parsePushAddress('https://user:ghp_secret@github.com/owner/name.git');
    assert.doesNotMatch(JSON.stringify(read), /user|ghp_secret/);
  });

  it('treats a plain path as local and an odd URL as unreadable', () => {
    for (const local of ['/srv/git/remote.git', './remote.git', '../remote.git', 'remote.git', 'file:///srv/git/remote.git']) {
      assert.deepEqual(parsePushAddress(local), { kind: 'local' }, local);
    }
    for (const odd of ['https://github.com/owner', 'https://github.com/a/b/c', 'https://github.com/', 'ftp://github.com/o/n', 'git@github.com:owner']) {
      assert.equal(parsePushAddress(odd), undefined, odd);
    }
  });

  it('names the fork with --repo in create and list, not the parent', async () => {
    const { prs, state } = setup({}, { origin: 'https://github.com/me/fork.git', upstream: 'https://github.com/parent/proj.git' });
    await prs.create(input);
    await prs.find('fix');
    const calls = state().calls;
    assert.ok(calls.length >= 2);
    for (const call of calls) {
      assert.deepEqual(call.slice(0, 4), ['pr', call[1], '--repo', 'github.com/me/fork']);
    }
    assert.ok(calls.some((call) => call[1] === 'create'));
    assert.ok(calls.some((call) => call[1] === 'list'));
    assert.ok(!calls.flat().some((arg) => arg.includes('parent')));
  });

  it('leaves --repo out for a local path remote', async () => {
    const { prs, state } = setup({});
    await prs.create(input);
    await prs.find('fix');
    for (const call of state().calls) assert.ok(!call.includes('--repo'), call.join(' '));
  });

  it('fails without the address when the URL cannot be read', async () => {
    const address = 'https://user:ghp_secret@github.com/justowner';
    const { prs, state } = setup({}, { origin: address });
    await assert.rejects(prs.create(input), (error: unknown) => {
      assert.ok(error instanceof CouldNotTestError);
      assert.match(error.message, /remote "origin"/);
      assert.ok(!error.message.includes('ghp_secret') && !error.message.includes('justowner') && !error.message.includes('github.com'), error.message);
      return true;
    });
    assert.equal(state().calls.length, 0);
  });
});
