import type { EventLog } from './events.ts';

export interface CurrentJob {
  target: string;
  job: string;
  since: number;
}

/**
 * Writes a `heartbeat` event at a fixed interval (5 minutes by default): the current target, the
 * current job and how long it has run. A long silence in events.jsonl then means the process is gone.
 */
export class Heartbeat {
  current: CurrentJob | undefined;
  private readonly events: EventLog;
  private readonly intervalMs: number;
  private readonly startedAt: number;
  private timer: NodeJS.Timeout | undefined;

  constructor(events: EventLog, intervalMs: number, now: number = Date.now()) {
    this.events = events;
    this.intervalMs = intervalMs;
    this.startedAt = now;
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.beat(), this.intervalMs);
    this.timer.unref();
  }

  beat(now: number = Date.now()): void {
    const current = this.current;
    this.events.append({
      job: current?.job ?? 'idle',
      event: 'heartbeat',
      target: current?.target ?? 'none',
      result: {
        target: current?.target ?? null,
        job: current?.job ?? null,
        jobRunningMs: current === undefined ? 0 : now - current.since,
        processRunningMs: now - this.startedAt,
      },
    });
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

export const HEARTBEAT_MS = 5 * 60_000;
