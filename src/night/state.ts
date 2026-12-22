import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isRecord } from './json.ts';

export function writeJsonSync(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, file);
}

export function readJsonSync(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The recorded result of each finished step of each job. A step that has a record is never run
 * again after a restart. Every write replaces the whole file in one rename.
 */
export class JobStore {
  private readonly dir: string;

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'jobs');
  }

  private file(job: string): string {
    return path.join(this.dir, `${job.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  }

  private read(job: string): Record<string, unknown> {
    const value = readJsonSync(this.file(job));
    return isRecord(value) ? value : {};
  }

  has(job: string, key: string): boolean {
    return key in this.read(job);
  }

  get<T>(job: string, key: string): T | undefined {
    return this.read(job)[key] as T | undefined;
  }

  set(job: string, key: string, value: unknown): void {
    writeJsonSync(this.file(job), { ...this.read(job), [key]: value });
  }

  async memo<T>(job: string, key: string, work: () => Promise<T>): Promise<T> {
    if (this.has(job, key)) return this.get<T>(job, key) as T;
    const value = await work();
    this.set(job, key, value);
    return value;
  }
}

export interface Fact {
  key: string;
  job: string;
  status: string;
  detail: string;
  time: string;
}

/** What really happened, recorded by code. The Reporter writes only from these. */
export class Facts {
  private readonly file: string;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, 'facts.json');
  }

  list(): Fact[] {
    const value = readJsonSync(this.file);
    return Array.isArray(value) ? (value as Fact[]) : [];
  }

  /** A fact with the same key replaces the earlier one. */
  add(fact: Omit<Fact, 'time'>): void {
    const others = this.list().filter((item) => item.key !== fact.key);
    writeJsonSync(this.file, [...others, { ...fact, time: new Date().toISOString() }]);
  }
}
