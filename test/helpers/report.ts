import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseEvents, type LogEvent } from '../../src/night/report-events.ts';
import type { Fact } from '../../src/night/state.ts';

export const T0 = Date.parse('2026-12-23T10:48:00Z');
export const MIN = 60_000;

export type Row = [minute: number, event: string, target: string | null, job: string, result?: Record<string, unknown>];

/** Rows as the lines of `events.jsonl`, `minute` minutes after `T0`. */
export const lines = (rows: Row[]): string =>
  rows
    .map(([minute, event, target, job, result]) =>
      JSON.stringify({ time: new Date(T0 + minute * MIN).toISOString(), target, job, agent: null, event, result: result ?? null }),
    )
    .join('\n');

export const log = (rows: Row[]): LogEvent[] => parseEvents(lines(rows));
export const fact = (key: string, status: string, detail = ''): Fact => ({ key, job: key, status, detail, time: 't' });
export const tmp = (): string => mkdtempSync(path.join(tmpdir(), 'noreturn-page-'));
