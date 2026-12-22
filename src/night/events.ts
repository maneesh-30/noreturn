import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Redactor } from '../result/redact.ts';

export interface NightEvent {
  job: string;
  agent?: string;
  event: string;
  result?: unknown;
}

/** `events.jsonl`: append only, one line per event, secrets hidden before the line is written. */
export class EventLog {
  private readonly file: string;
  private readonly redactor: Redactor;

  constructor(stateDir: string, redactor: Redactor) {
    mkdirSync(stateDir, { recursive: true });
    this.file = path.join(stateDir, 'events.jsonl');
    this.redactor = redactor;
  }

  append(event: NightEvent): void {
    const line = {
      time: new Date().toISOString(),
      job: event.job,
      agent: event.agent ?? null,
      event: event.event,
      result: this.redactor.redactDeep(event.result ?? null),
    };
    appendFileSync(this.file, `${JSON.stringify(line)}\n`);
  }
}
