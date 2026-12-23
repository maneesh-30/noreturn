import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runReport } from '../src/commands/report.ts';
import { describeDuration } from '../src/night/report-format.ts';
import { sendReportIssue, type Issues } from '../src/night/report-issue.ts';
import { mdText, renderReportIssue } from '../src/night/report-markdown.ts';
import type { PageInput } from '../src/night/report-model.ts';
import { renderReportPage } from '../src/night/report-page.ts';
import { runNight } from '../src/night/run.ts';
import { parseTarget } from '../src/night/target.ts';
import { Redactor } from '../src/result/redact.ts';
import { gitBinary } from '../src/util/git-binary.ts';
import { fact, lines, log, tmp, type Row } from './helpers/report.ts';

const FAKE_GH = path.resolve(import.meta.dirname, 'fixtures/night/fake-gh.mjs');
const SONAR = 'The SonarQube quality gate is ERROR for the pull request. Failed conditions: - new_duplicated_lines_density: actual 4.0, limit 3 (fails when above)';

const FIXED: Row[] = [
  [0, 'process-start', null, 'start', { pid: 1, targets: ['up'] }],
  [0, 'target-started', 'up', 'target', { oldRef: '2.12', newRef: '2.13' }],
  [15, 'certify-failed', 'up', 'release-1', { evidence: SONAR }],
  [20, 'pull-request-opened', 'up', 'release-1', { number: 12, url: 'https://github.com/o/n/pull/12' }],
  [21, 'merged', 'up', 'release-1'],
  [25, 'new-version-merged', 'up', 'release-2'],
  [30, 'merged', 'up', 'release-2'],
  [40, 'target-finished', 'up', 'target'],
  [40, 'process-end', null, 'end', { exitCode: 1 }],
];

const BREAK = (error: string): Record<string, unknown> => ({
  baseline: {
    run: {
      findings: [{ type: 'action', name: 'create', method: 'POST', path: '/api/create', phase: 'after-database-update', status: 500, error }],
      pointOfNoReturn: { step: 'database-update', kind: 'database-update', description: 'x' },
    },
  },
});

const fixedFacts = [fact('baseline', 'will-break'), fact('plan', 'planned', 'one -> two'), fact('release-1', 'merged'), fact('release-2', 'merged'), fact('final', 'no-break-found')];

const input = (rows: Row[], facts = fixedFacts, jobs: Record<string, unknown> = BREAK('Null constraint violation')): PageInput => ({
  events: log(rows),
  targets: [{ name: 'up', facts, jobs }],
  notTested: ['Load and timing.'],
  timeZone: 'UTC',
  now: Date.parse('2026-12-23T12:00:00Z'),
});

describe('the report as GitHub Markdown', () => {
  const { title, body } = renderReportIssue(input(FIXED));

  it('has the headline and the date as its title', () => {
    assert.equal(title, 'The upgrade would have broken the old version. It is fixed and ready for you to review. (Wednesday 23 December)');
  });

  it('holds every part of the page, with tick-boxes and pull request links', () => {
    assert.match(body, /^\*\*Wednesday 23 December, 10:48 to 11:28, 40 min\*\*/);
    assert.match(body, /## Your turn\n\nNothing has gone to your live app\. That is your decision\.\n\n- \[ \] \*\*Review the upgrade path\*\* /);
    assert.match(body, /- \[ \] \*\*Look twice at the last release\*\* .*our SonarQube gate did not judge/);
    assert.match(body, /\| Started \| Upgrade \| What happened \| Pull requests \| Status \|\n\| --- \| --- \| --- \| --- \| --- \|\n\| 10:48 \| 2\.12→2\.13 \| Fixed in 2 small releases \(40 min, 1 problem\) \| \[12\]\(https:\/\/github\.com\/o\/n\/pull\/12\) \| READY \|/);
    assert.match(body, /## 1 problem, all solved\n\n.*\n\n- 11:03 \*\*SonarQube said no\*\* Release 1\. 4\.0% of the new code was repeated, and the limit is 3%\. Fixed in a later try\./);
    assert.match(body, /## The morning you didn't have\n\nIf you had gone straight from 2\.12 to 2\.13.*\n\n```\nPOST \/api\/create\n500 {2}Null constraint violation\n```\n\nPoint of no return: the database update itself\./);
    assert.match(body, /## Not checked\n\nWhat this report can't promise\.\n\n- Load and timing\./);
    assert.doesNotMatch(body, /\bsafe\b/i);
  });

  it('reads the same model as the page: the same headline, counts and sentences', () => {
    const page = renderReportPage(input(FIXED));
    assert.ok(page.includes(`<h1>${title.replace(' (Wednesday 23 December)', '')}</h1>`));
    for (const text of ['1 problem, all solved', 'Fixed in 2 small releases', 'Review the upgrade path']) {
      assert.ok(page.includes(text) && body.includes(text), text);
    }
  });

  it('says what a run that did not end is, and leaves out what the log does not say', () => {
    const open = renderReportIssue({ ...input(FIXED.slice(0, 3), [fact('baseline', 'will-break')]), now: Date.parse('2026-12-23T10:50:00Z') });
    assert.match(open.title, /^Still running\./);
    assert.match(renderReportIssue({ events: [], targets: [], notTested: [] }).body, /Nothing was recorded[\s\S]*No upgrade was recorded\./);
    assert.doesNotMatch(renderReportIssue(input(FIXED, [fact('baseline', 'no-break-found')], {})).body, /The morning you didn't have/);
  });
});

describe('what the log holds cannot notify, close, link, show images or add HTML', () => {
  const evil =
    '@alice @org/team fixes #1 closes owner/name#2 GH-3 ![pic](https://evil.example/a.png) <img src=x onerror=1> <script>alert(1)</script> [click](https://evil.example) *bold* `code` | cell | $x$';

  const hostile = (): { title: string; body: string } => {
    const rows: Row[] = [
      [0, 'process-start', null, 'start', { pid: 1, targets: ['up'] }],
      [0, 'target-started', 'up', 'target', { oldRef: evil, newRef: '2.13' }],
      [5, 'certify-failed', 'up', 'release-1', { evidence: `The build command failed (exit 1): Error lines: error TS2304: ${evil}` }],
      [9, 'target-finished', 'up', 'target'],
      [9, 'process-end', null, 'end'],
    ];
    const facts = [fact('baseline', 'will-break'), fact('plan', 'planned', 'one -> two'), fact('release-1', 'blocked', evil)];
    const page = input(rows, facts, BREAK(`${evil} \`\`\` end`));
    return renderReportIssue({ ...page, notTested: [evil] });
  };

  it('breaks mentions and issue numbers, and turns links, images and HTML into text', () => {
    const { title, body } = hostile();
    for (const text of [title, body]) {
      assert.doesNotMatch(text, /@(?=[\w-])/, 'a mention');
      assert.doesNotMatch(text, /(#|GH-)\d/i, 'an issue number');
    }
    // What stands in a code block is shown as it is: GitHub never reads it as Markdown or HTML.
    const text = body.replace(/(`{3,})\n[\s\S]*?\n\1\n/g, '');
    assert.doesNotMatch(text, /<img|<script/i);
    assert.doesNotMatch(text, /!\[|(?<!\\)\]\(https:\/\/evil/);
    assert.doesNotMatch(text, /(?<!\\)\*bold\*|(?<!\\)`code`/);
    assert.match(text, /&lt;script&gt;alert\\\(1\\\)&lt;\/script&gt;/);
    assert.ok(text.split('\n').every((line) => !line.startsWith('|') || !/ \| cell \| /.test(line)), 'a pipe cannot split a table row');
  });

  it('puts code in a block that the text cannot end', () => {
    const { body } = hostile();
    assert.match(body, /\n````\nPOST \/api\/create\n.*``` end\n````\n/);
  });

  it('escapes one line of text, and keeps a text that is already plain', () => {
    assert.equal(mdText('Fixed in 2 small releases'), 'Fixed in 2 small releases');
    assert.equal(mdText('a\n\nb  c'), 'a b c');
    assert.equal(mdText('a|b'), 'a\\|b');
  });
});

describe('a small fix: times are rounded down', () => {
  it('shows 8:28:53 as "8 h 28 min", and never rounds up', () => {
    assert.equal(describeDuration(((8 * 60 + 28) * 60 + 53) * 1000), '8 h 28 min');
    assert.equal(describeDuration(59 * 60_000 + 59_000), '59 min');
    assert.equal(describeDuration(119 * 60_000 + 59_999), '1 h 59 min');
    assert.equal(describeDuration(59_999), 'under a minute');
    assert.equal(describeDuration(60_000), '1 min');
  });
});

describe('the target setting reportIssue', () => {
  const base = { repo: '.', oldRef: 'v1', newRef: 'v2', releaseBranch: 'release/x', prepare: 'true', build: 'true', allowedPaths: ['src/**'], check: { config: 'c.json' }, sonar: { projectKey: 'k' } };

  it('is off by default and works only with publish', () => {
    assert.equal(parseTarget(base, '/b').reportIssue, false);
    assert.equal(parseTarget({ ...base, publish: true, reportIssue: true }, '/b').reportIssue, true);
    assert.equal(parseTarget({ ...base, publish: true, reportIssue: false }, '/b').reportIssue, false);
    assert.throws(() => parseTarget({ ...base, reportIssue: true }, '/b'), /reportIssue works only with "publish": true/);
    assert.throws(() => parseTarget({ ...base, publish: false, reportIssue: true }, '/b'), /reportIssue works only with "publish": true/);
    assert.throws(() => parseTarget({ ...base, publish: true, reportIssue: 'yes' }, '/b'), /reportIssue must be true or false/);
  });
});

/** A state folder of a finished run: the log, and the facts and jobs of target `up`. */
function writeState(rows: Row[] = FIXED, facts = fixedFacts): string {
  const dir = tmp();
  mkdirSync(path.join(dir, 'targets', 'up', 'jobs'), { recursive: true });
  writeFileSync(path.join(dir, 'events.jsonl'), `${lines(rows)}\n`);
  writeFileSync(path.join(dir, 'targets', 'up', 'facts.json'), JSON.stringify(facts));
  return dir;
}

interface FakeIssue {
  number: number;
  repo: string;
  title: string;
  body: string;
  edits: number;
}

const ghIssues = (stateFile: string): FakeIssue[] => (existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as { issues?: FakeIssue[] }).issues ?? [] : []);
const savedNumbers = (dir: string): unknown => JSON.parse(readFileSync(path.join(dir, 'report-issue.json'), 'utf8'));

describe('noreturn report --issue', () => {
  const repoUrl = 'https://github.com/o/n';

  it('opens one issue the first time and updates it after, and sends nothing without --issue', async () => {
    const dir = writeState();
    const ghState = path.join(tmp(), 'gh.json');
    const gh = { command: process.execPath, args: [FAKE_GH, ghState] };
    const out: string[] = [];
    const run = (extra: { issue?: boolean }) => runReport({ stateDir: dir, repoUrl, gh, log: (line) => out.push(line), ...extra });
    assert.equal(await run({}), 0);
    assert.equal(existsSync(ghState), false);
    assert.equal(existsSync(path.join(dir, 'report-issue.json')), false);
    assert.equal(await run({ issue: true }), 0);
    assert.deepEqual(ghIssues(ghState).map((issue) => [issue.number, issue.repo, issue.edits]), [[1, 'github.com/o/n', 0]]);
    assert.match(ghIssues(ghState)[0]?.body ?? '', /\[12\]\(https:\/\/github\.com\/o\/n\/pull\/12\)/);
    assert.ok(out.includes('report-issue-opened: 1 https://example.invalid/issues/1'));
    assert.deepEqual(savedNumbers(dir), { 'github.com/o/n': { number: 1, url: 'https://example.invalid/issues/1' } });
    assert.equal(await run({ issue: true }), 0);
    assert.deepEqual(ghIssues(ghState).map((issue) => [issue.number, issue.edits]), [[1, 1]]);
    assert.ok(out.includes('report-issue-updated: 1 https://example.invalid/issues/1'));
  });

  it('needs --repo, and logs report-issue-failed with the reason when gh fails, without keeping a number', async () => {
    const dir = writeState();
    const out: string[] = [];
    assert.equal(await runReport({ stateDir: dir, issue: true, log: (line) => out.push(line) }), 2);
    assert.match(out.join('\n'), /--issue needs --repo/);
    const ghState = path.join(tmp(), 'gh.json');
    writeFileSync(ghState, JSON.stringify({ prs: [], failures: 3 }));
    const gh = { command: process.execPath, args: [FAKE_GH, ghState] };
    assert.equal(await runReport({ stateDir: dir, repoUrl: 'https://github.com/o/n', issue: true, gh, log: (line) => out.push(line) }), 2);
    assert.ok(out.some((line) => /^report-issue-failed: gh issue create failed: .*no such host/.test(line)));
    assert.equal(existsSync(path.join(dir, 'report-issue.json')), false);
    assert.equal(await runReport({ stateDir: dir, repoUrl: 'ftp://github.com/o/n', issue: true, log: (line) => out.push(line) }), 2);
  });

  it('hides secrets in the title and the body, like the page', async () => {
    const dir = writeState(FIXED, [...fixedFacts.slice(0, 2), fact('release-1', 'blocked', 'token sekret-1234 leaked')]);
    const sent: { title: string; body: string }[] = [];
    const issues: Issues = { create: (text) => Promise.resolve(sent.push(text) > 0 ? { number: 4, url: 'https://example.invalid/issues/4' } : { number: 0, url: '' }), update: () => Promise.resolve() };
    const redactor = new Redactor();
    redactor.add('sekret-1234');
    const gh = { gh: { command: 'gh', args: [] }, cwd: dir, retry: { baseMs: 1, maxTries: 1 } };
    const done = await sendReportIssue({ stateDir: dir, redactor, env: {}, sleep: () => Promise.resolve(), issues }, { key: 'github.com/o/n', gh });
    assert.deepEqual([done.number, done.created], [4, true]);
    assert.match(sent[0]?.body ?? '', /release 1 is blocked/);
    assert.doesNotMatch(JSON.stringify(sent), /sekret-1234/);
  });
});

// ---- the night command ----

function gitRepo(remote: string): string {
  const repo = tmp();
  const git = (...args: string[]): void => {
    execFileSync(gitBinary(), ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  };
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', remote);
  writeFileSync(path.join(repo, 'a.txt'), '1');
  git('add', '-A');
  git('commit', '-q', '-m', 'one');
  git('tag', 'v1');
  git('tag', 'v2');
  return repo;
}

/** A target that stops at once: too little disk, which every test below forces. */
function targetFile(dir: string, name: string, remote: string, ghState: string, extra: Record<string, unknown> = {}): string {
  writeFileSync(path.join(dir, 'check.json'), '{}');
  const file = path.join(dir, `${name}.json`);
  const gh = { command: process.execPath, args: [FAKE_GH, ghState] };
  const settings = { repo: gitRepo(remote), oldRef: 'v1', newRef: 'v2', releaseBranch: 'release/x', prepare: 'true', build: 'true', allowedPaths: ['src/**'] };
  writeFileSync(file, JSON.stringify({ ...settings, check: { config: 'check.json' }, gh, sonar: { projectKey: 'k' }, publish: true, minFreeGb: 5, retry: { baseMs: 1, maxTries: 1 }, ...extra }));
  return file;
}

const night = (dir: string, targetPaths: string[], logs: string[]): Promise<number> =>
  runNight({ targetPaths, stateDir: 'state', stateRoot: dir, log: (line) => logs.push(line) }, { freeGb: () => 0, sleep: () => Promise.resolve() });

const eventNames = (dir: string): string[] =>
  readFileSync(path.join(dir, 'state', 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => (JSON.parse(line) as { event: string }).event);

describe('the night command sends the report as an issue', () => {
  it('opens one issue for targets that share a repository, leaves out the others, and updates it on a second run', async () => {
    const dir = tmp();
    const ghState = path.join(dir, 'gh.json');
    const shared = 'git@github.com:o/n.git';
    const files = [
      targetFile(dir, 'upgrade-1-0-to-1-1', shared, ghState, { reportIssue: true }),
      targetFile(dir, 'upgrade-2-0-to-2-1', shared, ghState, { reportIssue: true }),
      targetFile(dir, 'upgrade-3-0-to-3-1', shared, ghState),
      targetFile(dir, 'upgrade-4-0-to-4-1', 'git@github.com:o/other.git', ghState, { reportIssue: true }),
    ];
    const logs: string[] = [];
    assert.equal(await night(dir, files, logs), 2);
    const issues = ghIssues(ghState);
    assert.deepEqual(issues.map((issue) => [issue.number, issue.repo, issue.edits]), [[1, 'github.com/o/n', 0], [2, 'github.com/o/other', 0]]);
    const [first, second] = issues;
    assert.match(first?.body ?? '', /1\.0→1\.1[\s\S]*2\.0→2\.1/);
    assert.doesNotMatch(first?.body ?? '', /3\.0→3\.1|4\.0→4\.1/);
    assert.match(second?.body ?? '', /4\.0→4\.1/);
    assert.doesNotMatch(second?.body ?? '', /1\.0→1\.1/);
    assert.equal(eventNames(dir).filter((name) => name === 'report-issue-opened').length, 2);
    assert.ok(logs.includes('Report issue opened: https://example.invalid/issues/1'));
    const opened = readFileSync(path.join(dir, 'state', 'events.jsonl'), 'utf8').split('\n').find((line) => line.includes('"report-issue-opened"')) ?? '';
    assert.deepEqual((JSON.parse(opened) as { result: unknown }).result, { number: 1, url: 'https://example.invalid/issues/1', repo: 'github.com/o/n' });
    // A restart goes on with the same issues.
    assert.equal(await night(dir, files, logs), 2);
    assert.deepEqual(ghIssues(ghState).map((issue) => [issue.number, issue.edits]), [[1, 1], [2, 1]]);
    assert.equal(eventNames(dir).filter((name) => name === 'report-issue-opened').length, 2);
    assert.equal(eventNames(dir).filter((name) => name === 'report-issue-updated').length, 2);
    // `noreturn report --issue` for the same repository updates the same one.
    assert.equal(await runReport({ stateDir: path.join(dir, 'state'), repoUrl: 'https://github.com/o/n', issue: true, gh: { command: process.execPath, args: [FAKE_GH, ghState] }, log: () => undefined }), 0);
    assert.deepEqual(ghIssues(ghState).map((issue) => [issue.number, issue.edits]), [[1, 2], [2, 1]]);
  });

  it('sends nothing when no target asks for it', async () => {
    const dir = tmp();
    const ghState = path.join(dir, 'gh.json');
    assert.equal(await night(dir, [targetFile(dir, 'upgrade-1-0-to-1-1', 'git@github.com:o/n.git', ghState)], []), 2);
    assert.equal(existsSync(ghState), false);
    assert.equal(existsSync(path.join(dir, 'state', 'report-issue.json')), false);
  });

  it('logs report-issue-failed and goes on when the issue cannot be sent', async () => {
    const dir = tmp();
    const ghState = path.join(dir, 'gh.json');
    writeFileSync(ghState, JSON.stringify({ prs: [], failures: 5 }));
    const logs: string[] = [];
    const files = [targetFile(dir, 'upgrade-1-0-to-1-1', 'git@github.com:o/n.git', ghState, { reportIssue: true }), targetFile(dir, 'upgrade-2-0-to-2-1', '/not/a/github/remote.git', ghState, { reportIssue: true })];
    assert.equal(await night(dir, files, logs), 2);
    const failures = readFileSync(path.join(dir, 'state', 'events.jsonl'), 'utf8').split('\n').filter((line) => line.includes('"report-issue-failed"'));
    assert.equal(failures.length, 2);
    assert.match(failures[0] ?? '', /no such host/);
    assert.ok(logs.some((line) => /^Could not send the report as an issue \(github\.com\/o\/n\): gh issue create failed/.test(line)));
    assert.equal(existsSync(path.join(dir, 'state', 'report-issue.json')), false);
    assert.ok(existsSync(path.join(dir, 'state', 'report.html')));
  });
});
