import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CouldNotTestError } from '../errors.ts';
import { setProcessObserver } from '../lab/process.ts';
import { isRecord } from './json.ts';
import { readJsonSync, writeJsonSync } from './state.ts';

export interface Identity {
  /** Clock ticks since boot when the process started: it changes when a pid is reused. */
  startTime: string;
  cmdline: string;
}

/** Reads who a pid really is from /proc. Undefined when it is gone or this system has no /proc. */
export function processIdentity(pid: number): Identity | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const startTime = fields[19];
    if (startTime === undefined || fields[0] === 'Z') return undefined;
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
    return { startTime, cmdline };
  } catch {
    return undefined;
  }
}

interface Recorded {
  startTime: string;
  command: string;
  cwd: string;
}

/**
 * Remembers every process this state folder started. On the next start it stops those that are
 * still running and still the same process, and nothing else.
 */
export class ProcessRegistry {
  private readonly file: string;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, 'processes.json');
  }

  private read(): Record<string, Recorded> {
    const value = readJsonSync(this.file);
    return isRecord(value) ? (value as Record<string, Recorded>) : {};
  }

  install(): void {
    setProcessObserver({
      started: ({ pid, command, cwd }) => {
        const identity = processIdentity(pid);
        if (identity === undefined) return;
        writeJsonSync(this.file, { ...this.read(), [String(pid)]: { startTime: identity.startTime, command, cwd } });
      },
      ended: (pid) => {
        const rest = this.read();
        delete rest[String(pid)];
        writeJsonSync(this.file, rest);
      },
    });
  }

  uninstall(): void {
    setProcessObserver(undefined);
  }

  /** Stops leftovers from an earlier run. Returns the pids it stopped. */
  reapLeftovers(): number[] {
    const stopped: number[] = [];
    for (const [key, recorded] of Object.entries(this.read())) {
      const pid = Number(key);
      const identity = Number.isInteger(pid) && pid > 1 ? processIdentity(pid) : undefined;
      const ours = identity !== undefined && identity.startTime === recorded.startTime && identity.cmdline.includes(recorded.command);
      if (!ours) continue;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          continue;
        }
      }
      stopped.push(pid);
    }
    writeJsonSync(this.file, {});
    return stopped;
  }
}

export interface Lock {
  release(): void;
}

/** One night run per state folder. A lock left by a dead process is taken over. */
export function acquireLock(stateDir: string): Lock {
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, 'lock.json');
  const mine = processIdentity(process.pid);
  const body = JSON.stringify({ pid: process.pid, startTime: mine?.startTime ?? '' });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(file, body, { flag: 'wx' });
      return { release: () => rmSync(file, { force: true }) };
    } catch {
      const held = readJsonSync(file);
      const pid = isRecord(held) && typeof held.pid === 'number' ? held.pid : 0;
      const startTime = isRecord(held) && typeof held.startTime === 'string' ? held.startTime : '';
      const identity = pid > 0 ? processIdentity(pid) : undefined;
      if (identity !== undefined && identity.startTime === startTime && pid !== process.pid) {
        throw new CouldNotTestError(`Another night run (pid ${pid}) is using this state folder.`);
      }
      rmSync(file, { force: true });
    }
  }
  throw new CouldNotTestError('Could not take the lock on the state folder.');
}
