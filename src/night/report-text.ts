import { describeDuration, plural, type Clock } from './report-format.ts';
import type { NotStartedGroup, RunView } from './report-model.ts';
import type { Problem } from './report-problems.ts';
import type { PullRequestLink, StatusWord, TargetView } from './report-targets.ts';

/** The words and small facts that the page and the issue both show, so each is built once. */
export const LIVE_APP_NOTE = 'Nothing has gone to your live app. That is your decision.';
export const PROBLEMS_INTRO = 'Everything that went wrong, in order, and how it ended.';
export const NOT_CHECKED_INTRO = "What this report can't promise.";
export const MISSED_HEADING = "The morning you didn't have";
export const FOOTER = "Every line comes from the run's own log.";
export const NO_UPGRADE = 'No upgrade was recorded.';
export const BOARD_COLUMNS = ['Started', 'Upgrade', 'What happened', 'Pull requests', 'Status'];

/** The date, and when the run started and ended. */
export function whenLine(run: RunView, clock: Clock): string {
  if (run.startedAt === undefined) return 'Nothing was recorded';
  const date = clock.date(run.startedAt);
  if (run.endedAt === undefined) return `${date}, started at ${clock.time(run.startedAt)}`;
  const endDate = clock.date(run.endedAt);
  const end = endDate === date ? clock.time(run.endedAt) : `${endDate} ${clock.time(run.endedAt)}`;
  return `${date}, ${clock.time(run.startedAt)} to ${end}, ${describeDuration(run.endedAt - run.startedAt)}`;
}

export function problemsHeading(problems: Problem[]): string {
  if (problems.length === 0) return 'No problems';
  const unsolved = problems.filter((problem) => problem.ending === 'unsolved').length;
  const open = problems.filter((problem) => problem.ending === 'open').length;
  const state = [unsolved > 0 ? `${unsolved} not solved` : '', open > 0 ? `${open} not decided yet` : ''].filter((part) => part !== '');
  return `${problems.length} ${plural(problems.length, 'problem')}, ${state.length === 0 ? 'all solved' : state.join(', ')}`;
}

/** What a problem was and how it ended, in one text. */
export function problemText(problem: Problem, run: RunView): string {
  const view = run.targets.find((target) => target.name === problem.target);
  const where = view === undefined || run.targets.length < 2 ? '' : `Upgrade ${view.upgrade}.`;
  return [where, problem.detail, problem.endNote].filter((part) => part !== '').join(' ');
}

/** One row of the table of upgrades. */
export interface BoardRow {
  time: string;
  /** `2.12→2.13`, a target's name, or how many upgrades were not started. */
  name: string;
  /** What a screen reader says for the name. */
  spoken: string;
  /** The name is made of versions (or a count), not of a free name. */
  split: boolean;
  what: string;
  small: string;
  prs: PullRequestLink[];
  status: StatusWord;
}

function targetRow(view: TargetView, clock: Clock): BoardRow {
  const started = view.status !== 'NOT STARTED';
  const time = view.startedAt === undefined ? (started ? '–' : '') : clock.time(view.startedAt);
  return { time, name: view.label, spoken: view.upgrade, split: view.from !== undefined, what: view.what, small: view.small, prs: view.prs, status: view.status };
}

/** The targets that were not started for the same reason share one row: how many, why, and their versions. */
function groupRow(group: NotStartedGroup): BoardRow {
  const count = `${group.views.length} upgrades`;
  const small = group.views.map((view) => view.label).join(', ');
  return { time: '', name: count, spoken: count, split: true, what: group.reason, small, prs: [], status: 'NOT STARTED' };
}

export const boardOf = (run: RunView, clock: Clock): BoardRow[] => [...run.rows.map((view) => targetRow(view, clock)), ...run.groups.map(groupRow)];
