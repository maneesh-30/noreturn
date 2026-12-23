import { escapeHtml as e, makeClock, type Clock } from './report-format.ts';
import { buildRunView, type MissView, type PageInput, type RunView, type TodoItem } from './report-model.ts';
import type { Problem } from './report-problems.ts';
import { PAGE_STYLE } from './report-style.ts';
import type { PullRequestLink, StatusWord } from './report-targets.ts';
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

const TONES: Record<StatusWord, string> = {
  READY: 'ok',
  'NO BREAK': 'ok',
  'NEEDS YOU': 'bad',
  'NOT FINISHED': 'late',
  'NOT STARTED': 'wait',
};

const SKY =
  '<svg viewBox="0 0 1440 210" preserveAspectRatio="none" aria-hidden="true"><path fill="#d98a5b" d="M0 92h150l22 24h120l18-46h230l20 30h170l28-62h210l22 44h170l24 26h256v102H0z"/><path fill="#bb5c33" d="M0 132h260l26 22h190l24-34h250l22 26h220l26-40h196l24 30h202v74H0z"/><path fill="#f0cf9f" d="M0 184c260-26 500 12 760-6s460-8 680 4v28H0z"/></svg>';

const each = <T>(items: T[], render: (item: T) => string): string => items.map(render).join('');

/** Split-flap letters. A screen reader gets the whole text from `role="img"`, not letter by letter. */
type Flap = (text: string, tone: string, spoken?: string) => string;

function makeFlap(): Flap {
  let count = 0;
  const letter = (char: string): string => (char === ' ' ? '<i class="s" aria-hidden="true"></i>' : `<i aria-hidden="true" style="--k:${count++}">${e(char)}</i>`);
  return (text, tone, spoken = text) => `<div class="f ${tone}" role="img" aria-label="${e(spoken)}">${each([...text], letter)}</div>`;
}

function link({ number, href }: PullRequestLink): string {
  if (href === undefined) return `<span>${number}</span>`;
  return `<a href="${e(href)}" rel="noopener noreferrer" aria-label="Pull request ${number}">${number}</a>`;
}

function boardRow(row: BoardRow, flap: Flap): string {
  const note = row.small === '' ? '' : `<small>${e(row.small)}</small>`;
  const name = row.split ? flap(row.name, '', row.spoken) : `<span class="name" title="${e(row.name)}">${e(row.name)}</span>`;
  const status = flap(row.status, TONES[row.status]);
  return `<tr class="row" role="row"><td class="t" role="cell">${e(row.time)}</td><th scope="row" role="rowheader">${name}</th><td class="what" role="cell">${e(row.what)}${note}</td><td class="pr" role="cell">${each(row.prs, link)}</td><td class="st" role="cell">${status}</td></tr>`;
}

function board(run: RunView, clock: Clock): string {
  const flap = makeFlap();
  const head = each(BOARD_COLUMNS, (name) => `<th scope="col" role="columnheader">${name}</th>`);
  const rows = each(boardOf(run, clock), (row) => boardRow(row, flap));
  const table =
    run.targets.length === 0
      ? `<p>${NO_UPGRADE}</p>`
      : `<table role="table"><caption class="sr">Upgrades and what happened to each</caption><thead role="rowgroup"><tr class="row hd" role="row">${head}</tr></thead><tbody role="rowgroup">${rows}</tbody></table>`;
  return `<section class="board" aria-label="Upgrades"><div class="bt"><h2>Upgrades</h2><span>${e(run.summary)}</span></div>${table}</section>`;
}

function problemItem(problem: Problem, run: RunView, clock: Clock): string {
  const text = problemText(problem, run);
  return `<li class="${problem.ending}"><time datetime="${new Date(problem.at).toISOString()}">${e(clock.time(problem.at))}</time><div><b>${e(problem.title)}</b><span>${e(text)}</span></div></li>`;
}

function problems(run: RunView, clock: Clock): string {
  return `<section><h2>${e(problemsHeading(run.problems))}</h2><p>${PROBLEMS_INTRO}</p><ol class="d">${each(run.problems, (problem) => problemItem(problem, run, clock))}</ol></section>`;
}

function missed(miss: MissView | undefined): string {
  if (miss === undefined) return '';
  const action = miss.action === undefined ? '' : `<pre>${e(miss.action)}</pre>`;
  const point = miss.point === undefined ? '' : `<p>${e(miss.point)}</p>`;
  return `<section class="miss"><h2>${MISSED_HEADING}</h2><p>${e(miss.intro)}</p>${action}${point}</section>`;
}

const task = (item: TodoItem): string => `<li><b>${e(item.title)}</b><span>${e(item.text)}</span></li>`;

function yourTurn(todo: TodoItem[]): string {
  const items = todo.length === 0 ? '' : `<ul>${each(todo, task)}</ul>`;
  return `<section class="todo"><h2>Your turn</h2><p>${LIVE_APP_NOTE}</p>${items}</section>`;
}

function notChecked(lines: string[]): string {
  return `<section><h2>Not checked</h2><p>${NOT_CHECKED_INTRO}</p><ul class="not">${each(lines, (line) => `<li>${e(line)}</li>`)}</ul></section>`;
}

/**
 * The whole morning page as one HTML text: all CSS inside, no script, no outside address except the
 * pull request links. Every value from the log is escaped; a link is written only when it is `https://`.
 */
export function renderReportPage(input: PageInput): string {
  const run = buildRunView(input);
  const clock = makeClock(input.timeZone);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Morning report</title><style>${PAGE_STYLE}</style></head><body>
<header>${SKY}<div class="in"><p class="when">${e(whenLine(run, clock))}</p><h1>${e(run.headline)}</h1></div></header>
<main>${board(run, clock)}
<div class="two">${problems(run, clock)}<div>${missed(run.miss)}${yourTurn(run.todo)}${notChecked(run.notTested)}</div></div><footer>${FOOTER}</footer></main>
</body></html>
`;
}
