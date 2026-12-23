import { shortText } from '../util/text.ts';
import { makeClock, type Clock } from './report-format.ts';
import { buildRunView, type MissView, type PageInput, type RunView, type TodoItem } from './report-model.ts';
import type { PullRequestLink } from './report-targets.ts';
import {
  BOARD_COLUMNS,
  FOOTER,
  LIVE_APP_NOTE,
  MISSED_HEADING,
  NO_UPGRADE,
  NOT_CHECKED_INTRO,
  PROBLEMS_INTRO,
  boardOf,
  problemText,
  problemsHeading,
  whenLine,
  type BoardRow,
} from './report-text.ts';

/** The title and the body of the GitHub issue that holds the morning report. */
export interface IssueText {
  title: string;
  body: string;
}

/** GitHub allows 65 536 characters in a body and 256 in a title. */
const BODY_MAX = 60_000;
const TITLE_MAX = 250;
const ZERO_WIDTH_SPACE = '\u200b';

/** Breaks what GitHub would turn into a notification or a link to an issue: `@name`, `#12`, `GH-12`. */
function defuse(text: string): string {
  return text.replace(/@(?=[\w-])/g, `@${ZERO_WIDTH_SPACE}`).replace(/(#|GH-)(?=\d)/gi, `$1${ZERO_WIDTH_SPACE}`);
}

/** Text from the log as one line of plain text: it cannot notify anyone or link to an issue. */
export const plainText = (text: string): string => defuse(text.replace(/\s+/g, ' ').trim());

/** Text from the log as one line of Markdown: no mention, issue number, image, link, HTML or formatting survives. */
export function mdText(text: string): string {
  return plainText(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]()|~!$]/g, '\\$&');
}

/** Text as a code block. The fence is longer than any run of backticks inside, so the text cannot end it. */
function fenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

const encodeHref = (href: string): string => href.replace(/[()|[\]\s]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

function prLink({ number, href }: PullRequestLink): string {
  return href === undefined ? String(number) : `[${number}](${encodeHref(href)})`;
}

function tickBox({ title, text }: TodoItem): string {
  return `- [ ] **${mdText(title)}** ${mdText(text)}`.trimEnd();
}

function yourTurn(todo: TodoItem[]): string {
  return ['## Your turn', '', LIVE_APP_NOTE, ...(todo.length === 0 ? [] : ['', ...todo.map(tickBox)])].join('\n');
}

function tableRow(row: BoardRow): string {
  const what = row.small === '' ? mdText(row.what) : `${mdText(row.what)} (${mdText(row.small)})`;
  const cells = [mdText(row.time), mdText(row.name), what, row.prs.map(prLink).join(' '), row.status];
  return `| ${cells.join(' | ')} |`;
}

function upgrades(run: RunView, rows: BoardRow[]): string {
  if (run.targets.length === 0) return `## Upgrades\n\n${NO_UPGRADE}`;
  const head = [`| ${BOARD_COLUMNS.join(' | ')} |`, `| ${BOARD_COLUMNS.map(() => '---').join(' | ')} |`];
  return ['## Upgrades', '', mdText(run.summary), '', ...head, ...rows.map(tableRow)].join('\n');
}

function problems(run: RunView, clock: Clock): string {
  const items = run.problems.map((problem) => `- ${clock.time(problem.at)} **${mdText(problem.title)}** ${mdText(problemText(problem, run))}`.trimEnd());
  return [`## ${problemsHeading(run.problems)}`, '', PROBLEMS_INTRO, ...(items.length === 0 ? [] : ['', ...items])].join('\n');
}

function missed(miss: MissView | undefined): string[] {
  if (miss === undefined) return [];
  const action = miss.action === undefined ? [] : ['', fenced(defuse(miss.action))];
  const point = miss.point === undefined ? [] : ['', mdText(miss.point)];
  return [[`## ${MISSED_HEADING}`, '', mdText(miss.intro), ...action, ...point].join('\n')];
}

function notChecked(lines: string[]): string {
  return ['## Not checked', '', NOT_CHECKED_INTRO, '', ...lines.map((line) => `- ${mdText(line)}`)].join('\n');
}

function titleOf(run: RunView, date: string | undefined): string {
  const headline = plainText(run.headline);
  return shortText(date === undefined ? headline : `${headline} (${plainText(date)})`, TITLE_MAX);
}

/**
 * The morning report as GitHub Markdown, read from the same model as the page. Everything from the log is
 * escaped: it cannot notify people, close or link issues, or add images or HTML.
 */
export function renderReportIssue(input: PageInput): IssueText {
  const run = buildRunView(input);
  const clock = makeClock(input.timeZone);
  const sections = [
    yourTurn(run.todo),
    upgrades(run, boardOf(run, clock)),
    problems(run, clock),
    ...missed(run.miss),
    notChecked(run.notTested),
  ];
  const body = [`**${mdText(whenLine(run, clock))}**`, ...sections, `_${FOOTER}_`].join('\n\n');
  const cut = body.length > BODY_MAX ? `${body.slice(0, BODY_MAX)}\n\n(The report is too long for an issue and was cut here. report.html holds all of it.)` : body;
  return { title: titleOf(run, run.startedAt === undefined ? undefined : clock.date(run.startedAt)), body: cut };
}
