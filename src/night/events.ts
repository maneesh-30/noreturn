import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Redactor } from '../result/redact.ts';

export interface NightEvent {
  job: string;
  agent?: string;
  event: string;
  result?: unknown;
  /** Which target the event belongs to. A scoped log fills it in. */
  target?: string;
}

/** `events.jsonl`: append only, one line per event, secrets hidden before the line is written. One file for every target. */
export class EventLog {
  private readonly file: string;
  private readonly stateDir: string;
  private readonly redactor: Redactor;
  private readonly target: string | undefined;

  constructor(stateDir: string, redactor: Redactor, target?: string) {
    mkdirSync(stateDir, { recursive: true });
    this.stateDir = stateDir;
    this.file = path.join(stateDir, 'events.jsonl');
    this.redactor = redactor;
    this.target = target;
  }

  /** The same file, with every event marked as belonging to one target. */
  scoped(target: string): EventLog {
    return new EventLog(this.stateDir, this.redactor, target);
  }

  append(event: NightEvent): void {
    const line = {
      time: new Date().toISOString(),
      target: event.target ?? this.target ?? null,
      job: event.job,
      agent: event.agent ?? null,
      event: event.event,
      result: this.redactor.redactDeep(event.result ?? null),
    };
    appendFileSync(this.file, `${JSON.stringify(line)}\n`);
  }
}
