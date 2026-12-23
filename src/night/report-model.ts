import { shortText } from '../util/text.ts';
import { isRecord } from './json.ts';
import { appError } from './report-errors.ts';
import { asNumber, asText, runEndOf, runStateOf, type LogEvent, type RunState } from './report-events.ts';
import { lowerFirst, numberWord, plural } from './report-format.ts';
import { extractProblems, type Outcomes, type Problem } from './report-problems.ts';
import {
  buildTargetView,
  lifecycleOf,
  LOW_DISK_NOTE,
  type TargetData,
  type TargetPart,
  type TargetView,
} from './report-targets.ts';

export interface PageInput {
  events: LogEvent[];
  targets: TargetData[];
  /** The lines of "Not checked". */
  notTested: string[];
  /** `https://github.com/owner/name`: gives a link to a pull request the log holds only as a number. */
  repoUrl?: string;
  /** An IANA time zone; the machine's own when missing. */
  timeZone?: string;
  /** The time to judge "still running" against. */
  now?: number;
}

export interface TodoItem {
  title: string;
  text: string;
}

/** The first break the run found, as it was before any fix. */
export interface MissView {
  intro: string;
  action?: string;
  point?: string;
}

/** Targets that were not started for the same reason: they share one row of the board. */
export interface NotStartedGroup {
  key: string;
  reason: string;
  views: TargetView[];
}

export interface RunView {
  state: RunState;
  startedAt?: number;
  endedAt?: number;
  headline: string;
  summary: string;
  targets: TargetView[];
  /** The targets that have a row of their own on the board: those not started for a shared reason are left out. */
  rows: TargetView[];
  groups: NotStartedGroup[];
  problems: Problem[];
  miss?: MissView;
  todo: TodoItem[];
  notTested: string[];
}

const eventsOf = (events: LogEvent[], name: string): LogEvent[] => events.filter((event) => event.target === name);

function outcomesOf(parts: TargetPart[]): Outcomes {
  const part = (name: string | undefined): TargetPart | undefined => parts.find((item) => item.data.name === name);
  return {
    merged: (target, job) => part(target)?.data.facts.some((fact) => fact.key === job && fact.status === 'merged') ?? false,
    over: (target) => ['done', 'failed', 'refused'].includes(part(target)?.life.phase ?? ''),
  };
}

// ---- the headline ----

interface Tally {
  decided: number;
  broken: number;
  ready: number;
  needs: number;
  unfinished: number;
  notStarted: number;
}

function tallyOf(views: TargetView[]): Tally {
  const count = (test: (view: TargetView) => boolean): number => views.filter(test).length;
  return {
    decided: count((view) => view.kind !== 'unknown'),
    broken: count((view) => view.kind === 'break'),
    ready: count((view) => view.status === 'READY'),
    needs: count((view) => view.status === 'NEEDS YOU'),
    unfinished: count((view) => view.status === 'NOT FINISHED'),
    notStarted: count((view) => view.status === 'NOT STARTED'),
  };
}

function brokenSentence({ decided, broken }: Tally): string {
  if (decided === 1) return 'The upgrade would have broken the old version.';
  if (broken === decided) return `All ${lowerFirst(numberWord(broken))} upgrades would have broken the old version.`;
  return `${numberWord(broken)} of ${lowerFirst(numberWord(decided))} upgrades would have broken the old version.`;
}

function readySentence({ ready, broken }: Tally): string {
  const fixed = 'fixed and ready for you to review.';
  if (ready !== broken) return `${numberWord(ready)} ${ready === 1 ? 'is' : 'are'} ${fixed}`;
  if (ready === 1) return `It is ${fixed}`;
  return ready === 2 ? `Both are ${fixed}` : `All ${lowerFirst(numberWord(ready))} are ${fixed}`;
}

function notStartedSentence(count: number, others: boolean): string {
  return `${numberWord(count)} ${others ? 'more' : plural(count, 'upgrade')} ${plural(count, 'was', 'were')} not started.`;
}

function sentencesOf(tally: Tally): string[] {
  const sentences: string[] = [];
  if (tally.broken > 0) sentences.push(brokenSentence(tally));
  else if (tally.decided > 0 && tally.needs === 0 && tally.unfinished === 0) sentences.push('No break found in our tests.');
  if (tally.ready > 0) sentences.push(readySentence(tally));
  if (tally.needs > 0) {
    sentences.push(tally.needs === 1 ? 'One upgrade needs you.' : `${numberWord(tally.needs)} upgrades need you.`);
  }
  if (tally.unfinished > 0) {
    sentences.push(`${numberWord(tally.unfinished)} ${plural(tally.unfinished, 'upgrade is', 'upgrades are')} not finished.`);
  }
  if (tally.notStarted > 0) sentences.push(notStartedSentence(tally.notStarted, sentences.length > 0));
  return sentences;
}

const STATE_WORDS: Partial<Record<RunState, string>> = { running: 'Still running.', stopped: 'Stopped before the end.' };

function headlineOf(views: TargetView[], state: RunState): string {
  if (state === 'empty') return 'Nothing was recorded.';
  const sentences = sentencesOf(tallyOf(views));
  const lead = STATE_WORDS[state];
  const all = [...(lead === undefined ? [] : [lead]), ...sentences];
  return all.length === 0 ? 'Nothing has been checked yet.' : all.join(' ');
}

// ---- "Your turn" ----

const RELEASE_WORDS: Record<string, string> = {
  blocked: 'is blocked',
  failed: 'did not pass',
  'waiting-for-sonarqube': 'is waiting for SonarQube',
};

const TASK_TEXT_MAX = 300;

/** The facts of a target that need a person, as tasks. */
function needsItems(view: TargetView): TodoItem[] {
  const items: TodoItem[] = view.note === undefined ? [] : [{ title: `${view.upgrade} did not run`, text: shortText(view.note, TASK_TEXT_MAX) }];
  for (const fact of view.facts) {
    const release = /^release-(\d+)$/.exec(fact.key);
    const text = shortText(fact.detail, TASK_TEXT_MAX);
    if (release !== null && fact.status !== 'merged') {
      items.push({ title: `${view.upgrade}: release ${release[1] ?? ''} ${RELEASE_WORDS[fact.status] ?? `ended as ${fact.status}`}`, text });
    } else if (fact.key === 'baseline' && fact.status === 'could-not-test') {
      items.push({ title: `${view.upgrade} could not be tested`, text });
    } else if (fact.key === 'plan' && fact.status !== 'planned') {
      items.push({ title: `${view.upgrade}: there is no plan`, text });
    } else if (fact.status === 'job-dead') {
      items.push({ title: `${view.upgrade}: a step stopped`, text });
    }
  }
  return items;
}

function reviewItems(views: TargetView[]): TodoItem[] {
  const ready = views.filter((view) => view.status === 'READY');
  const first = ready[0];
  if (first === undefined) return [];
  const paths = ready.length === 1 ? 'the upgrade path' : `the ${lowerFirst(numberWord(ready.length))} upgrade paths`;
  return [{ title: `Review ${paths}`, text: `Start with ${first.upgrade}. Go through its releases in order.` }];
}

function newCodeItems(views: TargetView[]): TodoItem[] {
  const count = views.filter((view) => view.newCodeMerged).length;
  if (count === 0) return [];
  return [
    {
      title: `Look twice at the last release${count > 1 ? ' of each path' : ''}`,
      text: "It brings in the new version's own code, which our SonarQube gate did not judge.",
    },
  ];
}

const UNSEEN = 'unseen';
const FREE_DISK_TASK = 'Free some disk space and start NoReturn again with the same state folder. Finished work is not repeated.';
const GENERIC_REASONS: Record<string, string> = { 'low-disk': LOW_DISK_NOTE };

/** The reason of a group: the one text all its targets share, else a general text for the reason. */
function reasonOf(key: string, views: TargetView[]): string {
  const texts = [...new Set(views.map((view) => view.what))];
  const [first = ''] = texts;
  return texts.length === 1 ? first : (GENERIC_REASONS[key] ?? first);
}

/** The targets that were not started, grouped by reason, in the order the reasons first appear. */
function groupsOf(views: TargetView[]): NotStartedGroup[] {
  const byKey = new Map<string, TargetView[]>();
  for (const view of views.filter((item) => item.status === 'NOT STARTED')) {
    const key = view.notStarted?.key ?? UNSEEN;
    byKey.set(key, [...(byKey.get(key) ?? []), view]);
  }
  return [...byKey].map(([key, items]) => ({ key, reason: reasonOf(key, items), views: items }));
}

/** A reason the log gives is a task: for low disk space what to do, for another reason the reason itself. */
function waitingItems(groups: NotStartedGroup[]): TodoItem[] {
  return groups
    .filter((group) => group.key !== UNSEEN)
    .map((group) => {
      const [only] = group.views;
      const title = group.views.length === 1 && only !== undefined ? `${only.upgrade} was not started` : `${numberWord(group.views.length)} upgrades were not started`;
      return { title, text: group.key === 'low-disk' ? FREE_DISK_TASK : group.reason };
    });
}

function todoOf(views: TargetView[], groups: NotStartedGroup[]): TodoItem[] {
  return [...reviewItems(views), ...newCodeItems(views), ...views.filter((view) => view.status === 'NEEDS YOU').flatMap(needsItems), ...waitingItems(groups)];
}

// ---- "The morning you didn't have" ----

const PHASE_WORDS: Record<string, string> = {
  'after-database-update': 'It broke at the database update, before anyone used the new version.',
  'while-both-run': 'It broke while both versions ran side by side.',
  'going-back': 'It broke when going back to the old version.',
};

function baselineRun(part: TargetPart): Record<string, unknown> | undefined {
  const job = part.data.jobs.baseline;
  return isRecord(job) && isRecord(job.run) ? job.run : undefined;
}

function firstFinding(run: Record<string, unknown>): Record<string, unknown> | undefined {
  const findings = Array.isArray(run.findings) ? (run.findings as unknown[]).filter(isRecord) : [];
  return findings.find((finding) => finding.phase !== 'going-back') ?? findings[0];
}

function actionText(finding: Record<string, unknown>): string | undefined {
  const head = [asText(finding.method), asText(finding.path)].filter((item) => item !== undefined).join(' ') || asText(finding.name);
  const status = asNumber(finding.status);
  const error = asText(finding.error);
  const tail = [status === undefined || status === 0 ? undefined : String(status), error === undefined ? undefined : appError(error)].filter((item) => item !== undefined).join('  ');
  return [head, tail].filter((line) => line !== undefined && line !== '').join('\n') || undefined;
}

function pointText(run: Record<string, unknown>): string | undefined {
  const point = run.pointOfNoReturn;
  if (!isRecord(point)) return undefined;
  const step = asText(point.step) ?? '';
  return `Point of no return: ${point.kind === 'database-update' ? 'the database update itself' : `after the new version ran "${step}"`}.`;
}

function missOf(parts: TargetPart[], views: TargetView[]): MissView | undefined {
  const index = parts.findIndex((part) => part.data.facts.some((fact) => fact.key === 'baseline' && fact.status === 'will-break') && baselineRun(part) !== undefined);
  const part = parts[index];
  const view = views[index];
  const run = part === undefined ? undefined : baselineRun(part);
  if (part === undefined || view === undefined || run === undefined) return undefined;
  const finding = firstFinding(run);
  const where = view.from !== undefined && view.to !== undefined ? `from ${view.from} to ${view.to}` : 'to the new version';
  const phase = PHASE_WORDS[asText(finding?.phase) ?? ''];
  const action = finding === undefined ? undefined : actionText(finding);
  const name = asText(finding?.name);
  const point = pointText(run);
  const result = name === undefined ? 'would have broken' : `could not have done this: ${name}`;
  return {
    intro: `If you had gone straight ${where}, the old version ${result}.${phase === undefined ? '' : ` ${phase}`}`,
    ...(action === undefined ? {} : { action }),
    ...(point === undefined ? {} : { point }),
  };
}

export function buildRunView(input: PageInput): RunView {
  const state = runStateOf(input.events, input.now ?? Date.now());
  const parts: TargetPart[] = input.targets.map((data) => {
    const events = eventsOf(input.events, data.name);
    return { data, events, life: lifecycleOf(events) };
  });
  const problems = extractProblems(input.events, outcomesOf(parts));
  const targets = parts.map((part) => buildTargetView(part, problems.filter((problem) => problem.target === part.data.name).length, input.repoUrl));
  const first = input.events.find((event) => event.event === 'process-start') ?? input.events[0];
  const miss = missOf(parts, targets);
  const merged = targets.reduce((sum, view) => sum + view.merged, 0);
  const groups = groupsOf(targets);
  const shared = groups.filter((group) => group.views.length > 1);
  const ended = runEndOf(input.events);
  return {
    state,
    ...(first === undefined ? {} : { startedAt: first.at }),
    ...(ended === undefined ? {} : { endedAt: ended }),
    headline: headlineOf(targets, state),
    summary: targets.length === 0 ? '' : `${merged} ${plural(merged, 'release')} merged`,
    targets,
    rows: [...targets.filter((view) => view.status !== 'NOT STARTED'), ...groups.filter((group) => group.views.length === 1).flatMap((group) => group.views)],
    groups: shared,
    problems,
    ...(miss === undefined ? {} : { miss }),
    todo: todoOf(targets, groups),
    notTested: input.notTested,
  };
}
