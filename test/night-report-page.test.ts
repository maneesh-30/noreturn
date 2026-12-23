import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { runReport } from '../src/commands/report.ts';
import { runNight } from '../src/night/run.ts';
import { openCommandFor, writeReportPage } from '../src/night/report-files.ts';
import { appError, buildErrorLine } from '../src/night/report-errors.ts';
import { makeClock, versionsInName } from '../src/night/report-format.ts';
import type { PageInput } from '../src/night/report-model.ts';
import { renderReportPage } from '../src/night/report-page.ts';
import { PAGE_STYLE } from '../src/night/report-style.ts';
import { acceptReport, withoutNames } from '../src/night/reporter.ts';
import type { Fact } from '../src/night/state.ts';
import { Redactor } from '../src/result/redact.ts';
import { fact, lines, log, MIN, T0, tmp, type Row } from './helpers/report.ts';

const BREAK = {
  baseline: {
    run: {
      answer: 'will-break',
      findings: [
        { type: 'action', name: 'create', method: 'POST', path: '/api/v2/envelope/create', phase: 'after-database-update', status: 500, error: 'Null constraint violation on the fields: (`signatureLevel`)' },
      ],
      pointOfNoReturn: { step: 'database-update', kind: 'database-update', description: 'x' },
    },
  },
};

const SONAR =
  'The SonarQube quality gate is ERROR for the pull request. Failed conditions: - new_duplicated_lines_density: actual 4.0, limit 3 (fails when above) Open issues: No open issue was read.';

/** Two targets: one broke and was fixed in two releases, one showed no break. */
function finishedRun(): PageInput {
  const rows: Row[] = [
    [0, 'process-start', null, 'start', { pid: 1, targets: ['up', 'same'] }],
    [0, 'target-started', 'up', 'target', { oldRef: '2.12', newRef: '2.13' }],
    [10, 'tirion-interrupted', 'up', 'release-1', { kind: 'connection', waitMs: 30_000 }],
    [11, 'tirion-start', 'up', 'release-1'],
    [15, 'certify-failed', 'up', 'release-1', { evidence: SONAR }],
    [20, 'pull-request-opened', 'up', 'release-1', { number: 12, url: 'https://github.com/o/n/pull/12' }],
    [21, 'merged', 'up', 'release-1'],
    [22, 'report-refused', 'up', 'report'],
    [25, 'new-version-merged', 'up', 'release-2'],
    [30, 'merged', 'up', 'release-2'],
    [40, 'target-finished', 'up', 'target'],
    [40, 'target-started', 'same', 'target', { oldRef: '2.10', newRef: '2.11' }],
    [52, 'target-finished', 'same', 'target'],
    [52, 'process-end', null, 'end', { exitCode: 1 }],
  ];
  return {
    events: log(rows),
    targets: [
      {
        name: 'up',
        facts: [fact('baseline', 'will-break'), fact('plan', 'planned', 'one -> two'), fact('release-1', 'merged'), fact('release-2', 'merged'), fact('final', 'no-break-found')],
        jobs: BREAK,
      },
      { name: 'same', facts: [fact('baseline', 'no-break-found')], jobs: {} },
    ],
    notTested: ['Load and timing.'],
    timeZone: 'UTC',
    now: T0 + 60 * MIN,
  };
}

describe('the morning page of a finished run', () => {
  const html = renderReportPage(finishedRun());

  it('opens with the date, the start time and a headline built from counts', () => {
    assert.match(html, /Wednesday 23 December, 10:48 to 11:40, 52 min/);
    assert.match(html, /<h1>One of two upgrades would have broken the old version\. It is fixed and ready for you to review\.<\/h1>/);
    assert.match(html, /2 releases merged/);
  });

  it('shows each status and version as one text, and the links to the pull requests', () => {
    assert.match(html, /aria-label="READY"/);
    assert.match(html, /aria-label="NO BREAK"/);
    assert.match(html, /role="img" aria-label="2\.12 to 2\.13"/);
    assert.match(html, /<a href="https:\/\/github\.com\/o\/n\/pull\/12"[^>]*>12<\/a>/);
    assert.match(html, /Fixed in 2 small releases/);
    assert.match(html, /No break found in our tests/);
  });

  it('lists every problem in order with how it ended, and says all solved only when true', () => {
    assert.match(html, /<h2>3 problems, all solved<\/h2>/);
    assert.match(html, /The connection to Tirion dropped.*Release 1\. NoReturn waited 30 seconds and started it again\./s);
    assert.match(html, /SonarQube said no.*4\.0% of the new code was repeated, and the limit is 3%\..*Fixed in a later try\./s);
    assert.match(html, /NoReturn&#39;s own check refused the written summary/);
    assert.ok(html.indexOf('The connection to Tirion dropped') < html.indexOf('SonarQube said no'));
    assert.match(html, /datetime="2026-12-23T10:58:00\.000Z"/);
  });

  it('shows the morning you did not have, the tasks and what was not checked', () => {
    assert.match(html, /The morning you didn't have/);
    assert.match(html, /If you had gone straight from 2\.12 to 2\.13.*It broke at the database update/s);
    assert.match(html, /<pre>POST \/api\/v2\/envelope\/create\n500 {2}Null constraint violation/);
    assert.match(html, /Point of no return: the database update itself\./);
    assert.match(html, /Review the upgrade path/);
    assert.match(html, /Look twice at the last release/);
    assert.match(html, /our SonarQube gate did not judge/);
    assert.match(html, /Nothing has gone to your live app\./);
    assert.match(html, /<li>Load and timing\.<\/li>/);
  });

  it('is one offline file: no script, no web font, no outside address but the pull requests', () => {
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /@font-face|@import|<link|<img|src=/i);
    const addresses = [...html.matchAll(/https?:\/\/[^\s"')<]+/g)].map((match) => match[0]);
    assert.deepEqual(
      addresses.filter((address) => !address.startsWith('https://github.com/o/n/pull/') && !address.startsWith('http://www.w3.org/')),
      [],
    );
    assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    assert.match(html, /<table role="table"><caption class="sr">/);
    assert.match(html, /<th scope="col"/);
  });

  it('never calls a release or the app safe', () => {
    assert.doesNotMatch(html, /\bsafe\b/i);
  });
});

describe('the morning page of other runs', () => {
  it('says what a run with one blocked release needs, and escapes what the log holds', () => {
    const evil = '<script>alert(1)</script>';
    const rows: Row[] = [
      [0, 'process-start', null, 'start', { pid: 1, targets: ['up'] }],
      [0, 'target-started', 'up', 'target', { oldRef: '"><img src=x onerror=alert(1)>', newRef: '2.13' }],
      [9, 'certify-failed', 'up', 'release-2', { evidence: 'The build command failed (exit 1): Error lines: error TS2304: Cannot find name <b>X</b>' }],
      [10, 'target-finished', 'up', 'target'],
      [10, 'process-end', null, 'end'],
    ];
    const html = renderReportPage({
      events: log(rows),
      targets: [
        {
          name: 'up',
          facts: [fact('baseline', 'will-break'), fact('plan', 'planned', 'one -> two'), fact('release-1', 'merged'), fact('release-2', 'blocked', `noreturn: ${evil}: blocked by a network problem`)],
          jobs: {},
        },
      ],
      notTested: [],
      timeZone: 'UTC',
    });
    assert.match(html, /<h1>The upgrade would have broken the old version\. One upgrade needs you\.<\/h1>/);
    assert.match(html, /aria-label="NEEDS YOU"/);
    assert.match(html, /1 of 2 small releases merged/);
    assert.match(html, /release 2 is blocked/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;: blocked by a network problem/);
    assert.match(html, /<h2>1 problem, 1 not solved<\/h2>/);
    assert.match(html, /The build failed.*Not solved: the release ended without being merged\./s);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /<img src|<b>X/);
    assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  it('shows a run that stopped in the middle as not finished, and one that is still going as still running', () => {
    const rows: Row[] = [
      [0, 'process-start', null, 'start', { pid: 1, targets: ['up', 'next'] }],
      [0, 'target-started', 'up', 'target', { oldRef: '2.12', newRef: '2.13' }],
      [20, 'tirion-interrupted', 'up', 'release-1', { kind: 'usage-limit', waitMs: 600_000 }],
    ];
    const base: PageInput = {
      events: log(rows),
      targets: [
        { name: 'up', facts: [fact('baseline', 'will-break'), fact('plan', 'planned', 'one -> two')], jobs: {} },
        { name: 'next', facts: [], jobs: {} },
      ],
      notTested: [],
      timeZone: 'UTC',
    };
    const stopped = renderReportPage({ ...base, now: T0 + 5 * 60 * MIN });
    assert.match(stopped, /<h1>Stopped before the end\. The upgrade would have broken the old version\. One upgrade is not finished\. One more was not started\.<\/h1>/);
    assert.match(stopped, /aria-label="NOT FINISHED"/);
    assert.match(stopped, /aria-label="NOT STARTED"/);
    assert.doesNotMatch(stopped, /aria-label="READY"/);
    assert.match(stopped, /<h2>1 problem, 1 not decided yet<\/h2>/);
    assert.match(stopped, /Tirion&#39;s usage limit was reached/);
    assert.match(stopped, /0 of 2 small releases merged|Not finished yet/);
    assert.doesNotMatch(stopped, /Your turn<\/h2><p>[^<]*<\/p><ul>/);
    const running = renderReportPage({ ...base, now: T0 + 21 * MIN });
    assert.match(running, /<h1>Still running\./);
  });

  it('shows a target with no break and leaves out what the log does not say', () => {
    const rows: Row[] = [
      [0, 'process-start', null, 'start', { pid: 1, targets: ['same'] }],
      [0, 'target-started', 'same', 'target', { oldRef: '2.10', newRef: '2.11' }],
      [12, 'target-finished', 'same', 'target'],
      [12, 'process-end', null, 'end'],
    ];
    const html = renderReportPage({ events: log(rows), targets: [{ name: 'same', facts: [fact('baseline', 'no-break-found')], jobs: {} }], notTested: [], timeZone: 'UTC' });
    assert.match(html, /<h1>No break found in our tests\.<\/h1>/);
    assert.match(html, /12 min/);
    assert.match(html, /<h2>No problems<\/h2>/);
    assert.doesNotMatch(html, /The morning you didn't have/);
    assert.doesNotMatch(html, /Review the/);
  });

  it('says so when nothing was recorded', () => {
    const html = renderReportPage({ events: [], targets: [], notTested: [] });
    assert.match(html, /<h1>Nothing was recorded\.<\/h1>/);
    assert.match(html, /No upgrade was recorded\./);
  });

  it('shows the machine\'s own time zone unless one is given', () => {
    const own = new Date(T0).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    assert.equal(makeClock().time(T0), own);
    assert.equal(makeClock('Asia/Tokyo').time(T0), '19:48');
  });
});

describe('links', () => {
  const rows: Row[] = [
    [0, 'process-start', null, 'start', { pid: 1, targets: ['up'] }],
    [0, 'target-started', 'up', 'target', { oldRef: '1', newRef: '2' }],
    [1, 'pull-request-opened', 'up', 'release-1', { number: 13, url: 'javascript:alert(1)' }],
    [2, 'pull-request-opened', 'up', 'release-2', { number: 15, url: 'http://example.com/pull/15' }],
    [3, 'pull-request-found', 'up', 'release-3', { number: 16, url: 'https://user:pass@example.com/pull/16' }],
    [4, 'target-finished', 'up', 'target'],
  ];
  const base: PageInput = {
    events: log(rows),
    targets: [{ name: 'up', facts: [fact('baseline', 'will-break')], jobs: { 'release-4': { checkpoint: { pullRequest: 14 } } } }],
    notTested: [],
    timeZone: 'UTC',
  };

  it('writes a link only for an https address, and shows the number as text otherwise', () => {
    const html = renderReportPage(base);
    assert.doesNotMatch(html, /href="javascript|href="http:|user:pass/);
    assert.doesNotMatch(html, /<a /);
    for (const number of [13, 14, 15, 16]) assert.match(html, new RegExp(`<span>${number}</span>`));
  });

  it('builds the links of an older log from --repo, and ignores a repo that is not https', () => {
    const linked = renderReportPage({ ...base, repoUrl: 'https://github.com/owner/name.git' });
    assert.match(linked, /<a href="https:\/\/github\.com\/owner\/name\/pull\/14"/);
    assert.match(linked, /<a href="https:\/\/github\.com\/owner\/name\/pull\/13"/);
    assert.doesNotMatch(renderReportPage({ ...base, repoUrl: 'http://github.com/owner/name' }), /<a /);
    assert.doesNotMatch(renderReportPage({ ...base, repoUrl: 'javascript:alert(1)' }), /<a /);
  });
});

function writeState(dir: string, rows: Row[], facts: Fact[], jobs: Record<string, unknown> = {}): void {
  mkdirSync(path.join(dir, 'targets', 'up', 'jobs'), { recursive: true });
  writeFileSync(path.join(dir, 'events.jsonl'), `${lines(rows)}\n`);
  writeFileSync(path.join(dir, 'targets', 'up', 'facts.json'), JSON.stringify(facts));
  for (const [name, value] of Object.entries(jobs)) writeFileSync(path.join(dir, 'targets', 'up', 'jobs', `${name}.json`), JSON.stringify(value));
}

const ROWS: Row[] = [
  [0, 'process-start', null, 'start', { pid: 1, targets: ['up'] }],
  [0, 'target-started', 'up', 'target', { oldRef: '2.12', newRef: '2.13' }],
  [5, 'merged', 'up', 'release-1'],
  [9, 'target-finished', 'up', 'target'],
  [9, 'process-end', null, 'end'],
];

describe('the state folder and the report command', () => {
  it('writes report.html in one rename, with the secrets hidden, and nothing else', () => {
    const dir = tmp();
    writeState(dir, ROWS, [fact('baseline', 'will-break'), fact('plan', 'planned', 'one'), fact('release-1', 'blocked', 'token sekret-1234 leaked'), fact('final', 'not-passed')], BREAK);
    const redactor = new Redactor();
    redactor.add('sekret-1234');
    const file = writeReportPage(dir, redactor, { timeZone: 'UTC' });
    assert.equal(file, path.join(dir, 'report.html'));
    const html = readFileSync(file, 'utf8');
    assert.doesNotMatch(html, /sekret-1234/);
    assert.match(html, /release 1 is blocked/);
    assert.deepEqual(readdirSync(dir).sort(), ['events.jsonl', 'report.html', 'targets']);
  });

  it('writes the page again for an older run, prints the path, and changes nothing else', async () => {
    const dir = tmp();
    writeState(dir, ROWS, [fact('baseline', 'will-break'), fact('plan', 'planned', 'one'), fact('release-1', 'merged'), fact('final', 'no-break-found')], { ...BREAK, 'release-1': { checkpoint: { pullRequest: 7 } } });
    const before = readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
    const out: string[] = [];
    const opened: string[] = [];
    const code = await runReport({ stateDir: dir, repoUrl: 'https://github.com/o/n', log: (line) => out.push(line), openPage: (file) => Promise.resolve(opened.push(file) > 0) });
    assert.equal(code, 0);
    assert.deepEqual(out, [path.join(dir, 'report.html')]);
    assert.deepEqual(opened, []);
    assert.match(readFileSync(path.join(dir, 'report.html'), 'utf8'), /href="https:\/\/github\.com\/o\/n\/pull\/7"/);
    assert.equal(readFileSync(path.join(dir, 'events.jsonl'), 'utf8'), before);
    assert.deepEqual(readdirSync(dir).sort(), ['events.jsonl', 'report.html', 'targets']);
  });

  it('opens the page with --open, and prints where it is when it cannot', async () => {
    const dir = tmp();
    writeState(dir, ROWS, [fact('baseline', 'no-break-found')]);
    const opened: string[] = [];
    const worked = await runReport({ stateDir: dir, open: true, log: () => undefined, openPage: (file) => Promise.resolve(opened.push(file) > 0) });
    assert.equal(worked, 0);
    assert.deepEqual(opened, [path.join(dir, 'report.html')]);
    const out: string[] = [];
    const failed = await runReport({ stateDir: dir, open: true, log: (line) => out.push(line), openPage: () => Promise.resolve(false) });
    assert.equal(failed, 0);
    assert.match(out.join('\n'), /Open it yourself: .*report\.html/);
  });

  it('refuses a folder without a log and a repo that is not https', async () => {
    const out: string[] = [];
    assert.equal(await runReport({ stateDir: tmp(), log: (line) => out.push(line) }), 2);
    assert.match(out.join('\n'), /no events\.jsonl/i);
    const dir = tmp();
    writeState(dir, ROWS, []);
    assert.equal(await runReport({ stateDir: dir, repoUrl: 'http://github.com/o/n', log: (line) => out.push(line) }), 2);
    assert.match(out.join('\n'), /--repo must be an https/);
  });

  it('is reachable as `noreturn report --state`', async () => {
    const dir = tmp();
    writeState(dir, ROWS, [fact('baseline', 'no-break-found')]);
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    assert.equal(await main(['report', '--state', dir], io), 0);
    assert.deepEqual(out, [path.join(dir, 'report.html')]);
    assert.equal(await main(['report'], io), 2);
    assert.match(err.join('\n'), /--state is required/);
  });

  it('picks the program that opens a page on each system', () => {
    assert.equal(openCommandFor('/a/b.html', 'linux', {}).command, 'xdg-open');
    assert.equal(openCommandFor('/a/b.html', 'linux', { WSL_DISTRO_NAME: 'Ubuntu' }).command, 'wslview');
    assert.equal(openCommandFor('/a/b.html', 'darwin', {}).command, 'open');
    const windows = openCommandFor('C:\\a\\b.html', 'win32', {});
    assert.deepEqual([windows.command, windows.args.slice(0, 2)], ['cmd', ['/c', 'start']]);
  });
});

describe('the night command writes the page next to report.md', () => {
  it('writes report.html with report.md, opens it only with --open, and keeps the run going when it cannot', async () => {
    const dir = tmp();
    const logs: string[] = [];
    const opened: string[] = [];
    const deps = { openPage: (file: string) => Promise.resolve(opened.push(file) > 0) };
    const options = { targetPaths: [path.join(dir, 'missing.json')], stateDir: 'state', stateRoot: dir, log: (line: string) => logs.push(line) };
    assert.equal(await runNight(options, deps), 2);
    const state = path.join(dir, 'state');
    assert.deepEqual(opened, []);
    assert.ok(readdirSync(state).includes('report.md'));
    const html = readFileSync(path.join(state, 'report.html'), 'utf8');
    assert.match(html, /aria-label="NEEDS YOU"/);
    assert.match(html, /could not be used/);
    assert.doesNotMatch(html, /Still running/);
    assert.ok(logs.some((line) => line === `Report page: ${path.join(state, 'report.html')}`));
    assert.equal(await runNight({ ...options, open: true }, deps), 2);
    assert.deepEqual(opened, [path.join(state, 'report.html')]);
    assert.equal(await runNight({ ...options, open: true }, { openPage: () => Promise.reject(new Error('no browser')) }), 2);
    assert.ok(logs.some((line) => /Open it yourself/.test(line)));
  });
});

/** A run that ends: one target per name, each started with the given details. */
function pageOf(rows: Row[], targets: PageInput['targets']): string {
  const names = targets.map((target) => target.name);
  const all: Row[] = [[0, 'process-start', null, 'start', { pid: 1, targets: names }], ...rows, [60, 'process-end', null, 'end']];
  return renderReportPage({ events: log(all), targets, notTested: [], timeZone: 'UTC' });
}

const bare = (name: string): PageInput['targets'][number] => ({ name, facts: [], jobs: {} });

describe('version labels of older logs', () => {
  it('reads two versions around "to" from a file or target name', () => {
    assert.deepEqual(versionsInName('upgrade-2.12-to-2.13.json'), { from: '2.12', to: '2.13' });
    assert.deepEqual(versionsInName('/a/b/upgrade-2-12-to-2-13'), { from: '2.12', to: '2.13' });
    assert.deepEqual(versionsInName('C:\\a\\v1.2_to_v1.3.json'), { from: '1.2', to: '1.3' });
    for (const name of ['nightly', 'to-2.13', 'upgrade-2.12.json', 'upgrade-x-to-y', '']) assert.equal(versionsInName(name), undefined, name);
    assert.equal(versionsInName(undefined), undefined);
  });

  it('shows 2.12→2.13 on the board and "2.12 to 2.13" in sentences, preferring the file of target-started', () => {
    const html = pageOf(
      [
        [0, 'target-started', 'job1', 'target', { file: '/x/upgrade-2.12-to-2.13.json' }],
        [5, 'target-finished', 'job1', 'target'],
        [5, 'target-started', 'upgrade-2-10-to-2-11', 'target'],
        [9, 'target-finished', 'upgrade-2-10-to-2-11', 'target'],
        [9, 'target-started', 'upgrade-1-0-to-9-9', 'target', { file: '/x/upgrade-3.1-to-3.2.json', oldRef: '4.1', newRef: '4.2' }],
        [12, 'target-finished', 'upgrade-1-0-to-9-9', 'target'],
      ],
      [bare('job1'), bare('upgrade-2-10-to-2-11'), bare('upgrade-1-0-to-9-9')],
    );
    assert.match(html, /role="img" aria-label="2\.12 to 2\.13"><i[^>]*>2<\/i><i[^>]*>\.<\/i>/);
    assert.match(html, /aria-label="2\.10 to 2\.11"/);
    assert.match(html, /aria-label="4\.1 to 4\.2"/);
    assert.doesNotMatch(html, /3\.1|9\.9/);
    assert.match(html, /<i[^>]*>→<\/i>/);
  });

  it('keeps any other name as normal text on one line, not in split-flap letters', () => {
    const html = pageOf([[0, 'target-started', 'nightly', 'target'], [5, 'target-finished', 'nightly', 'target']], [bare('nightly')]);
    assert.match(html, /<th scope="row" role="rowheader"><span class="name" title="nightly">nightly<\/span><\/th>/);
    assert.doesNotMatch(html, /aria-label="nightly"/);
    assert.match(PAGE_STYLE, /\.name\{[^}]*white-space:nowrap/);
  });
});

const lowDisk = (minute: number, target: string, freeGb: number): Row => [minute, 'target-not-started-low-disk', target, 'target', { freeGb, minFreeGb: 10, final: true }];
const FREE_DISK = 'Free some disk space and start NoReturn again with the same state folder\\. Finished work is not repeated\\.';

describe('targets that were not started', () => {
  const waiting = ['upgrade-2.11-to-2.12', 'upgrade-2-12-to-2-14', 'upgrade-2.10-to-2.11'];
  const rows: Row[] = [
    [0, 'target-started', 'up', 'target', { oldRef: '2.12', newRef: '2.13' }],
    [30, 'target-finished', 'up', 'target'],
    lowDisk(30, waiting[0] ?? '', 3.2),
    lowDisk(30, waiting[1] ?? '', 3.1),
    lowDisk(31, waiting[2] ?? '', 3),
  ];
  const up = { name: 'up', facts: [fact('baseline', 'will-break'), fact('plan', 'planned', 'one'), fact('release-1', 'merged'), fact('final', 'no-break-found')], jobs: BREAK };
  const html = pageOf(rows, [up, ...waiting.map(bare)]);

  it('says in the headline that they were not started, not that they were not finished', () => {
    assert.match(html, /<h1>The upgrade would have broken the old version\. It is fixed and ready for you to review\. Three more were not started\.<\/h1>/);
    assert.doesNotMatch(html, /not finished/);
    const alone = pageOf([lowDisk(0, waiting[0] ?? '', 3.2)], [bare(waiting[0] ?? '')]);
    assert.match(alone, /<h1>One upgrade was not started\.<\/h1>/);
  });

  it('puts them in one row at the end of the board, with the reason and their versions, and no time or duration', () => {
    assert.equal(html.match(/aria-label="NOT STARTED"/g)?.length, 1);
    assert.match(html, /aria-label="3 upgrades"/);
    assert.match(html, /<td class="t"><\/td><th scope="row" role="rowheader"><div class="f " role="img" aria-label="3 upgrades">/);
    assert.doesNotMatch(html, /<td[^>]*\srole=/);
    assert.match(html, /Not started: too little free disk space\.<small>2\.11→2\.12, 2\.12→2\.14, 2\.10→2\.11<\/small>/);
    assert.ok(html.indexOf('aria-label="READY"') < html.indexOf('aria-label="3 upgrades"'));
    assert.doesNotMatch(html, /aria-label="2\.11 to 2\.12"/);
  });

  it('names what to do about low disk space in "Your turn"', () => {
    assert.match(html, new RegExp(`<b>Three upgrades were not started</b><span>${FREE_DISK}</span>`));
  });

  it('shows one such target as a row of its own, without a start time, with the numbers', () => {
    const alone = pageOf([lowDisk(0, waiting[0] ?? '', 3.2)], [bare(waiting[0] ?? '')]);
    assert.match(alone, /<td class="t"><\/td><th[^>]*><div class="f " role="img" aria-label="2\.11 to 2\.12">/);
    assert.match(alone, /Not started: 3\.2 GB free, 10 GB needed\./);
    assert.doesNotMatch(alone, /<small>[^<]*(min|so far)/);
    assert.match(alone, /<b>2\.11 to 2\.12 was not started<\/b><span>/);
    assert.doesNotMatch(alone, /aria-label="1 upgrades"/);
  });

  it('makes no task of a target the run did not get to, and shows no time for it', () => {
    const rest = pageOf([[0, 'target-started', 'up', 'target', { oldRef: '1', newRef: '2' }]], [bare('up'), bare('b'), bare('c')]);
    assert.match(rest, /aria-label="3 upgrades"|aria-label="2 upgrades"/);
    assert.match(rest, /Not started yet<small>b, c<\/small>/);
    assert.doesNotMatch(rest, /were not started<\/b>/);
  });
});

const longError = '{"message":"Invalid `prisma.envelope.create()` invocation:\\n\\n\\nNull constraint violation on the fields: (`signatureLevel`)\\n","code":"X"}';

describe('short error text', () => {
  it('keeps only the last non-empty line of the message of a JSON error, also when the text was cut short', () => {
    assert.equal(appError(longError), 'Null constraint violation on the fields: (`signatureLevel`)');
    assert.equal(appError('{"message":"Invalid invocation:\\n\\nNull constraint on the fie…'), 'Null constraint on the fie');
    assert.equal(appError('{"message":"One line"}'), 'One line');
  });

  it('leaves other text as it is', () => {
    assert.equal(appError('unexpected status 502'), 'unexpected status 502');
    assert.equal(appError('{"code":"X"}'), '{"code":"X"}');
    assert.equal(appError('{"message":""}'), '{"message":""}');
    assert.equal(appError('not {"message":"in json"}'), 'not {"message":"in json"}');
  });

  it('names the failed action and shows the method and path, the status and the short error', () => {
    const run = { answer: 'will-break', findings: [{ name: 'create a document', method: 'POST', path: '/api/v2/envelope/create', phase: 'after-database-update', status: 500, error: longError }] };
    const html = pageOf(
      [[0, 'target-started', 'up', 'target', { oldRef: '2.12', newRef: '2.13' }], [5, 'target-finished', 'up', 'target']],
      [{ name: 'up', facts: [fact('baseline', 'will-break')], jobs: { baseline: { run } } }],
    );
    assert.match(html, /from 2\.12 to 2\.13, the old version could not have done this: create a document\. It broke at the database update/);
    assert.match(html, /<pre>POST \/api\/v2\/envelope\/create\n500 {2}Null constraint violation on the fields: \(`signatureLevel`\)<\/pre>/);
    assert.doesNotMatch(html, /Invalid `prisma|"code"/);
  });

  const state = '/home/me/state/targets/up/release-worktree';

  it('takes the first real compiler or test error of a build, without npm lines or state folder paths', () => {
    const lines = ['The build command failed (exit 1):', 'Error lines:', 'npm error code ELIFECYCLE', `npm error path ${state}`, `${state}/src/a.ts(3,4): error TS2304: Cannot find name Foo.`, 'src/b.ts(1,1): error TS2322: Other.'];
    assert.equal(buildErrorLine(lines.join('\n')), 'src/a.ts(3,4): error TS2304: Cannot find name Foo.');
    assert.equal(buildErrorLine(lines.join(' ')), 'src/a.ts(3,4): error TS2304: Cannot find name Foo.');
    assert.equal(buildErrorLine('The build command failed (exit 1): Error lines: AssertionError [ERR_ASSERTION]: expected 1 to equal 2 npm error code ELIFECYCLE'), 'AssertionError [ERR_ASSERTION]: expected 1 to equal 2');
    assert.equal(buildErrorLine(`npm error TypeError: x is not a function\nTypeError: y is not a function at ${state}/src/c.ts`), 'TypeError: y is not a function at src/c.ts');
  });

  it('finds a real error in a text of 200,000 characters without spaces in less than 2 seconds', () => {
    const started = Date.now();
    assert.equal(buildErrorLine('a'.repeat(200_000)), undefined);
    assert.equal(buildErrorLine('(1,2):'.repeat(33_000)), undefined);
    assert.equal(buildErrorLine(`${'x'.repeat(200_000)}(3,4): error TS2322: bad`)?.startsWith('x'.repeat(100)), true);
    assert.equal(buildErrorLine(`${'w'.repeat(200_000)}Error: bad`)?.startsWith('w'.repeat(100)), true);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  });

  it('says only that the build command failed when no line holds a real error', () => {
    const flat = `The build command failed (exit 1): Error lines: npm error code ELIFECYCLE npm error path ${state} npm error command failed`;
    assert.equal(buildErrorLine(flat), undefined);
    const html = pageOf(
      [[0, 'target-started', 'up', 'target', { oldRef: '2', newRef: '3' }], [4, 'certify-failed', 'up', 'release-2', { evidence: flat }], [5, 'target-finished', 'up', 'target']],
      [bare('up')],
    );
    assert.match(html, /<b>The build failed<\/b><span>[^<]*Release 2\. The build command failed Not solved/);
    assert.doesNotMatch(html, /npm|\/home\/me/);
  });
});

describe('the top line and the pull request column', () => {
  it('shows the end and the length of a run that ended, and the day too when it ended on another day', () => {
    const rows: Row[] = [[0, 'process-start', null, 'start', { pid: 1, targets: [] }], [802, 'process-end', null, 'end']];
    const html = renderReportPage({ events: log(rows), targets: [], notTested: [], timeZone: 'UTC' });
    assert.match(html, /Wednesday 23 December, 10:48 to Thursday 24 December 00:10, 13 h 22 min/);
  });

  it('says only when a run that has not ended started', () => {
    const rows: Row[] = [[0, 'process-start', null, 'start', { pid: 1, targets: [] }], [3, 'target-started', 'up', 'target']];
    const html = renderReportPage({ events: log(rows), targets: [bare('up')], notTested: [], timeZone: 'UTC', now: T0 + 4 * MIN });
    assert.match(html, /<p class="when">Wednesday 23 December, started at 10:48<\/p>/);
  });

  it('leaves room for four pull request numbers of four digits on one line', () => {
    const column = Number(/\.row\{display:grid;grid-template-columns:\d+px \d+px 1fr (\d+)px/.exec(PAGE_STYLE)?.[1]);
    const font = Number(/\.pr\{[^}]*font-size:(\d+)px/.exec(PAGE_STYLE)?.[1]);
    const gap = Number(/\.pr\{[^}]*gap:\d+px (\d+)px/.exec(PAGE_STYLE)?.[1]);
    assert.ok(column >= 4 * 4 * 0.55 * font + 3 * gap, `${column}px for ${font}px digits`);
  });
});

describe('claims the Reporter may not make', () => {
  const facts = [fact('plan', 'planned', 'safe releases -> new'), fact('release-1', 'merged', 'safe-release-1 merged')];

  it('lets a branch name or an id hold the word', () => {
    for (const text of [
      'Merged safe/2.12-to-2.13 into the release branch.',
      'The branch noreturn/safe/2.12 holds it.',
      'Steps: safe-release-1 then safe-release-2.',
      'Fine, and safe to undo only after review.',
    ]) {
      assert.equal(acceptReport(text), text, text);
    }
  });

  it('checks a text of 200,000 characters without spaces in less than 2 seconds', () => {
    const started = Date.now();
    for (const text of ['a'.repeat(200_000), 'safe'.repeat(50_000), `${'a/'.repeat(100_000)}safe`]) {
      assert.equal(withoutNames(text, []).length <= text.length, true);
    }
    assert.equal(withoutNames(`${'a'.repeat(200_000)} safe/1`, []), `${'a'.repeat(200_000)} `);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  });

  it('lets a quoted step name copied from a fact stand', () => {
    const text = 'The step "safe releases" was recorded.';
    assert.equal(acceptReport(text, facts), text);
    assert.equal(acceptReport(text), undefined);
  });

  it('still refuses a claim that something is safe', () => {
    for (const text of [
      'The app is safe.',
      'The release is safe.',
      'This is safe to deploy.',
      'Everything is safe-to-deploy now.',
      'Merged safe/2.12 and the app is safe.',
      'The app is "safe".',
      'Safe!',
    ]) {
      assert.equal(acceptReport(text, facts), undefined, text);
    }
  });
});
