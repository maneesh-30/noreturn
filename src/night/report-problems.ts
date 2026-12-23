import { shortText } from '../util/text.ts';
import { buildErrorLine } from './report-errors.ts';
import { asNumber, asText, type LogEvent } from './report-events.ts';

export type Ending = 'solved' | 'unsolved' | 'open';

/** One thing that went wrong, and how it ended. */
export interface Problem {
  at: number;
  target: string | undefined;
  title: string;
  detail: string;
  ending: Ending;
  endNote: string;
}

/** What the recorded facts say, so a problem can be marked solved only when it was. */
export interface Outcomes {
  /** The release has a recorded fact `merged`. */
  merged(target: string | undefined, job: string): boolean;
  /** The target's part of the run is over. */
  over(target: string | undefined): boolean;
}

type Settled = Pick<Problem, 'ending' | 'endNote'>;
type Described = Pick<Problem, 'title' | 'detail'>;

const MAX_DETAIL = 220;

function releaseLabel(job: string): string {
  const match = /^release-(\d+)$/.exec(job);
  return match === null ? '' : `Release ${match[1] ?? ''}.`;
}

function describeWait(ms: number | undefined): string {
  if (ms === undefined) return 'a while';
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return `${Math.round(seconds / 60)} minutes`;
}

/** The first of these events that follows `events[index]` for the same target and job. */
function laterEvent(events: LogEvent[], index: number, names: string[]): LogEvent | undefined {
  const event = events[index];
  if (event === undefined) return undefined;
  return events.slice(index + 1).find((other) => other.target === event.target && other.job === event.job && names.includes(other.event));
}

/** What a problem without a later sign of being solved is: not solved when the target is over, else not decided. */
function unsettled(known: Outcomes, target: string | undefined, whenOver: string): Settled {
  return known.over(target) ? { ending: 'unsolved', endNote: whenOver } : { ending: 'open', endNote: 'Not decided yet.' };
}

function interruptionProblem(events: LogEvent[], index: number, event: LogEvent, known: Outcomes): Problem {
  const usageLimit = asText(event.result.kind) === 'usage-limit';
  const waited = `NoReturn waited ${describeWait(asNumber(event.result.waitMs))}`;
  const restarted = laterEvent(events, index, ['tirion-start']) !== undefined;
  const settled: Settled = restarted
    ? { ending: 'solved', endNote: `${waited} and started it again.` }
    : unsettled(known, event.target, `Not solved: ${waited}, but Tirion was not started again.`);
  return {
    at: event.at,
    target: event.target,
    title: usageLimit ? "Tirion's usage limit was reached" : 'The connection to Tirion dropped',
    detail: releaseLabel(event.job),
    ...settled,
  };
}

const AFTER_COLON = '): ';

function afterColon(text: string): string {
  const at = text.indexOf(AFTER_COLON);
  return shortText(at < 0 ? text : text.slice(at + AFTER_COLON.length), MAX_DETAIL);
}

function sonarDetail(text: string): string {
  const lines = [...text.matchAll(/- ([\w.]+): actual ([^,]+), limit ([^\s(]+)/g)].map((match) => {
    const [, metric = '', actual = '', limit = ''] = match;
    if (metric.includes('duplicated_lines_density')) return `${actual}% of the new code was repeated, and the limit is ${limit}%.`;
    return `${metric.replaceAll('_', ' ')}: ${actual} measured, the limit is ${limit}.`;
  });
  return lines.join(' ');
}

function pathsDetail(text: string): string {
  const paths = [...text.matchAll(/- (\S+) is (?:a test|outside|not in)/g)].map((match) => match[1] ?? '');
  return paths.length === 0 ? '' : `Files: ${paths.join(', ')}.`;
}

const FAILURES: { test: RegExp; title: string; detail: (text: string) => string }[] = [
  { test: /SonarQube quality gate/, title: 'SonarQube said no', detail: sonarDetail },
  { test: /changed paths are not allowed/, title: 'Tirion changed a file it may not change', detail: pathsDetail },
  { test: /The build command failed/, title: 'The build failed', detail: (text) => buildErrorLine(text) ?? 'The build command failed' },
  { test: /did not say no-break-found/, title: 'Our own check found a break', detail: afterColon },
  { test: /did not finish/, title: 'Tirion stopped before it was finished', detail: () => 'NoReturn sent it back to finish the job.' },
  { test: /No file was changed/, title: 'Tirion changed no file', detail: () => 'The release needs a code change.' },
];

function describeFailure(evidence: string): Described {
  const rule = FAILURES.find((item) => item.test.test(evidence));
  if (rule === undefined) return { title: 'A check failed', detail: shortText(evidence, MAX_DETAIL) };
  return { title: rule.title, detail: rule.detail(evidence) };
}

function certifyProblem(events: LogEvent[], index: number, event: LogEvent, known: Outcomes): Problem {
  const { title, detail } = describeFailure(asText(event.result.evidence) ?? '');
  const fixed = known.merged(event.target, event.job) || laterEvent(events, index, ['merged']) !== undefined;
  const settled: Settled = fixed
    ? { ending: 'solved', endNote: 'Fixed in a later try.' }
    : unsettled(known, event.target, 'Not solved: the release ended without being merged.');
  return { at: event.at, target: event.target, title, detail: `${releaseLabel(event.job)} ${detail}`.trim(), ...settled };
}

function refusedProblem(event: LogEvent): Problem {
  return {
    at: event.at,
    target: event.target,
    title: "NoReturn's own check refused the written summary",
    detail: '',
    ending: 'solved',
    endNote: 'The plain list of recorded facts was used instead.',
  };
}

function restartProblem(events: LogEvent[], index: number, target: string | undefined): Problem {
  const event = events[index];
  const went = events.slice(index + 1).some((other) => other.event === 'process-end');
  return {
    at: event?.at ?? 0,
    target,
    title: 'NoReturn was stopped and started again',
    detail: 'The earlier process wrote no end.',
    ...(went
      ? ({ ending: 'solved', endNote: 'It went on from the last finished step.' } as const)
      : ({ ending: 'open', endNote: 'Not decided yet.' } as const)),
  };
}

/** A process start while an earlier process has no end: a restart. */
function restartProblems(events: LogEvent[]): Problem[] {
  const problems: Problem[] = [];
  let running = false;
  let lastTarget: string | undefined;
  events.forEach((event, index) => {
    if (event.event === 'process-start') {
      if (running) problems.push(restartProblem(events, index, lastTarget));
      running = true;
    } else if (event.event === 'process-end') {
      running = false;
    }
    lastTarget = event.target ?? lastTarget;
  });
  return problems;
}

function problemOf(events: LogEvent[], index: number, known: Outcomes): Problem | undefined {
  const event = events[index];
  if (event === undefined) return undefined;
  if (event.event === 'tirion-interrupted') return interruptionProblem(events, index, event, known);
  if (event.event === 'certify-failed') return certifyProblem(events, index, event, known);
  return event.event === 'report-refused' ? refusedProblem(event) : undefined;
}

/** Every problem of the run, in the order it happened. */
export function extractProblems(events: LogEvent[], known: Outcomes): Problem[] {
  const found = restartProblems(events);
  events.forEach((_event, index) => {
    const problem = problemOf(events, index, known);
    if (problem !== undefined) found.push(problem);
  });
  return found.sort((a, b) => a.at - b.at);
}
