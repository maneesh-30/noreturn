import { shortText } from '../util/text.ts';
import { exitCodeFromFacts } from './jobs.ts';
import { isRecord } from './json.ts';
import { describeDuration, plural, pullRequestUrl, httpsUrl, versionsInName } from './report-format.ts';
import { asNumber, asText, type LogEvent } from './report-events.ts';
import type { Fact } from './state.ts';

export type StatusWord = 'READY' | 'NO BREAK' | 'NEEDS YOU' | 'NOT FINISHED' | 'NOT STARTED';
export type Kind = 'break' | 'clean' | 'unknown';
type Phase = 'unseen' | 'running' | 'done' | 'failed' | 'refused' | 'not-started';

/** What one target's folder holds: its facts and its job files by name (`baseline`, `release-1`, ...). */
export interface TargetData {
  name: string;
  facts: Fact[];
  jobs: Record<string, unknown>;
}

/** Where a target is in its own life, read from its events. */
export interface Lifecycle {
  phase: Phase;
  startedAt?: number;
  endedAt?: number;
  lastAt?: number;
  note?: string;
  /** Why the target was not started: the end of the event name, such as `low-disk`. */
  reason?: string;
  from?: string;
  to?: string;
  /** The target file named by `target-started`. */
  file?: string;
}

/** Why a target was not started: the same `key` means the same reason. */
export interface NotStarted {
  key: string;
  text: string;
}

export interface PullRequestLink {
  number: number;
  href?: string;
}

export interface TargetView {
  name: string;
  /** `2.12→2.13`, or the target's name when no versions are known. */
  label: string;
  /** `2.12 to 2.13` for a sentence. */
  upgrade: string;
  from?: string;
  to?: string;
  startedAt?: number;
  status: StatusWord;
  kind: Kind;
  what: string;
  small: string;
  prs: PullRequestLink[];
  merged: number;
  /** The new version's own code was merged in a release. */
  newCodeMerged: boolean;
  note?: string;
  notStarted?: NotStarted;
  facts: Fact[];
}

const PHASES: Record<string, Phase> = {
  'target-started': 'running',
  'target-tried-again': 'running',
  'target-finished': 'done',
  'target-failed': 'failed',
  'target-could-not-start': 'refused',
};

const NOT_STARTED_EVENT = 'target-not-started-';
const phaseOf = (name: string): Phase | undefined => (name.startsWith(NOT_STARTED_EVENT) ? 'not-started' : PHASES[name]);

const RELEASE_KEY = /^release-\d+$/;
const PR_EVENTS = new Set(['pull-request-opened', 'pull-request-found']);

export const LOW_DISK_NOTE = 'Not started: too little free disk space.';

function notStartedNote(event: LogEvent): string {
  if (!event.event.endsWith('low-disk')) return asText(event.result.detail) ?? 'Not started.';
  const free = asNumber(event.result.freeGb);
  const need = asNumber(event.result.minFreeGb);
  return free === undefined || need === undefined ? LOW_DISK_NOTE : `Not started: ${free.toFixed(1)} GB free, ${need} GB needed.`;
}

function noteOf(event: LogEvent, phase: Phase): string | undefined {
  if (phase === 'not-started') return notStartedNote(event);
  return phase === 'failed' || phase === 'refused' ? asText(event.result.detail) : undefined;
}

function stepOf(life: Lifecycle, event: LogEvent, phase: Phase): Lifecycle {
  const next: Lifecycle = { ...life, phase };
  delete next.note;
  delete next.reason;
  const note = noteOf(event, phase);
  if (note !== undefined) next.note = note;
  if (phase === 'not-started') next.reason = event.event.slice(NOT_STARTED_EVENT.length);
  if (phase === 'running') {
    next.startedAt ??= event.at;
    delete next.endedAt;
    next.file = asText(event.result.file) ?? next.file;
    next.from = asText(event.result.oldRef) ?? next.from;
    next.to = asText(event.result.newRef) ?? next.to;
  } else if (phase === 'done' || phase === 'failed') {
    next.endedAt = event.at;
  }
  return next;
}

export function lifecycleOf(events: LogEvent[]): Lifecycle {
  let life: Lifecycle = { phase: 'unseen' };
  for (const event of events) {
    const phase = phaseOf(event.event);
    life = phase === undefined ? life : stepOf(life, event, phase);
    life.lastAt = event.at;
  }
  return life;
}

export function baselineStatus(facts: Fact[]): string | undefined {
  return facts.find((fact) => fact.key === 'baseline')?.status;
}

export function kindOf(facts: Fact[]): Kind {
  const status = baselineStatus(facts);
  if (status === 'will-break' || status === 'works-but-no-going-back') return 'break';
  return status === 'no-break-found' ? 'clean' : 'unknown';
}

function statusOf(life: Lifecycle, facts: Fact[], kind: Kind): StatusWord {
  switch (life.phase) {
    case 'unseen':
    case 'not-started':
      return 'NOT STARTED';
    case 'running':
      return 'NOT FINISHED';
    case 'failed':
    case 'refused':
      return 'NEEDS YOU';
    default:
      if (exitCodeFromFacts(facts) !== 0) return 'NEEDS YOU';
      return kind === 'clean' ? 'NO BREAK' : 'READY';
  }
}

const mergedCount = (facts: Fact[]): number => facts.filter((fact) => RELEASE_KEY.test(fact.key) && fact.status === 'merged').length;

function plannedCount(facts: Fact[]): number {
  const plan = facts.find((fact) => fact.key === 'plan' && fact.status === 'planned');
  return plan === undefined ? 0 : plan.detail.split(' -> ').length;
}

function needsText(facts: Fact[], merged: number): string {
  const planned = plannedCount(facts);
  if (planned > 0) return `${merged} of ${planned} small ${plural(planned, 'release')} merged`;
  return baselineStatus(facts) === 'could-not-test' ? 'Could not be tested' : 'A person is needed';
}

function whatOf(status: StatusWord, life: Lifecycle, facts: Fact[]): string {
  if (life.note !== undefined) return shortText(life.note, 160);
  const merged = mergedCount(facts);
  const releases = `${merged} small ${plural(merged, 'release')}`;
  switch (status) {
    case 'NO BREAK':
      return 'No break found in our tests';
    case 'READY':
      return `Fixed in ${releases}`;
    case 'NEEDS YOU':
      return needsText(facts, merged);
    case 'NOT FINISHED':
      return merged > 0 ? `${releases} merged so far` : 'Not finished yet';
    default:
      return 'Not started yet';
  }
}

function smallOf(life: Lifecycle, problems: number): string {
  const { startedAt } = life;
  const end = life.endedAt ?? life.lastAt;
  const duration = startedAt === undefined || end === undefined ? [] : [`${describeDuration(end - startedAt)}${life.endedAt === undefined ? ' so far' : ''}`];
  return [...duration, ...(problems > 0 ? [`${problems} ${plural(problems, 'problem')}`] : [])].join(', ');
}

function addLink(found: Map<number, string | undefined>, number: number | undefined, href: string | undefined): void {
  if (number === undefined) return;
  if (!found.has(number) || (href !== undefined && found.get(number) === undefined)) found.set(number, href);
}

function checkpointNumber(job: unknown): number | undefined {
  return isRecord(job) && isRecord(job.checkpoint) ? asNumber(job.checkpoint.pullRequest) : undefined;
}

/** The pull requests of a target: the log's own addresses first, then the numbers kept in its job files. */
function linksOf(events: LogEvent[], jobs: Record<string, unknown>, repoUrl: string | undefined): PullRequestLink[] {
  const found = new Map<number, string | undefined>();
  for (const event of events) {
    if (PR_EVENTS.has(event.event)) addLink(found, asNumber(event.result.number), httpsUrl(asText(event.result.url)));
  }
  for (const [name, job] of Object.entries(jobs)) {
    if (RELEASE_KEY.test(name)) addLink(found, checkpointNumber(job), undefined);
  }
  return [...found.keys()]
    .sort((a, b) => a - b)
    .map((number) => {
      const href = found.get(number) ?? pullRequestUrl(repoUrl, number);
      return href === undefined ? { number } : { number, href };
    });
}

const newCodeOf = (events: LogEvent[], facts: Fact[]): boolean =>
  events.some((event) => event.event === 'new-version-merged' && facts.some((fact) => fact.key === event.job && fact.status === 'merged'));

/** The versions of a target: from the log's refs, else from the file named by `target-started`, else from the target's name. */
function versionsOf(life: Lifecycle, name: string): { from: string; to: string } | undefined {
  if (life.from !== undefined && life.to !== undefined) return { from: life.from, to: life.to };
  return versionsInName(life.file) ?? versionsInName(name);
}

export interface TargetPart {
  data: TargetData;
  events: LogEvent[];
  life: Lifecycle;
}

export function buildTargetView(part: TargetPart, problems: number, repoUrl: string | undefined): TargetView {
  const { data, events, life } = part;
  const kind = kindOf(data.facts);
  const status = statusOf(life, data.facts, kind);
  const versions = versionsOf(life, data.name);
  const view: TargetView = {
    name: data.name,
    label: versions === undefined ? data.name : `${versions.from}→${versions.to}`,
    upgrade: versions === undefined ? data.name : `${versions.from} to ${versions.to}`,
    ...(life.startedAt === undefined ? {} : { startedAt: life.startedAt }),
    ...(versions ?? {}),
    status,
    kind,
    what: whatOf(status, life, data.facts),
    small: smallOf(life, problems),
    prs: linksOf(events, data.jobs, repoUrl),
    merged: mergedCount(data.facts),
    newCodeMerged: newCodeOf(events, data.facts),
    facts: data.facts,
  };
  if (life.note !== undefined && status === 'NEEDS YOU') view.note = life.note;
  if (life.phase === 'not-started' && life.reason !== undefined && life.note !== undefined) view.notStarted = { key: life.reason, text: life.note };
  return view;
}
