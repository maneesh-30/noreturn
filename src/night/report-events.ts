import { isRecord } from './json.ts';

/** One line of `events.jsonl`, read back. */
export interface LogEvent {
  /** Milliseconds since 1970. */
  at: number;
  /** The target the event belongs to; undefined for events of the whole process. */
  target: string | undefined;
  job: string;
  event: string;
  result: Record<string, unknown>;
}

export const asText = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
export const asNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

function parseLine(line: string): LogEvent | undefined {
  if (line.trim() === '') return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const { event, time, target, job, result } = value;
  const at = typeof time === 'string' ? Date.parse(time) : Number.NaN;
  if (typeof event !== 'string' || Number.isNaN(at)) return undefined;
  return {
    at,
    target: typeof target === 'string' && target !== 'none' ? target : undefined,
    job: asText(job) ?? '',
    event,
    result: isRecord(result) ? result : {},
  };
}

/** Every readable line of the log, in order. A line that is not an event is skipped. */
export function parseEvents(text: string): LogEvent[] {
  const events: LogEvent[] = [];
  for (const line of text.split('\n')) {
    const event = parseLine(line);
    if (event !== undefined) events.push(event);
  }
  return events;
}

export type RunState = 'empty' | 'ended' | 'running' | 'stopped';

/** A run that wrote nothing for this long (three heartbeats) is taken as stopped. */
export const STILL_RUNNING_MS = 15 * 60_000;

/** When the run ended: the first process end after the last process start; undefined when there is none. */
export function runEndOf(events: LogEvent[]): number | undefined {
  const lastStart = events.map((event) => event.event).lastIndexOf('process-start');
  return events.slice(Math.max(lastStart, 0)).find((event) => event.event === 'process-end')?.at;
}

/** The run has ended when the last process start is followed by a process end. */
export function runStateOf(events: LogEvent[], now: number): RunState {
  const last = events.at(-1);
  if (last === undefined) return 'empty';
  if (runEndOf(events) !== undefined) return 'ended';
  return now - last.at < STILL_RUNNING_MS ? 'running' : 'stopped';
}
