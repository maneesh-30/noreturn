import { spawn, type ChildProcess } from 'node:child_process';

const OUTPUT_LIMIT = 20_000;
const STOP_GRACE_MS = 3000;

/** Every process this tool started and has not seen close. Nothing else is ever signalled. */
const active = new Set<ManagedProcess>();

/** Told about every process this tool starts and ends, so a restart can find leftovers. */
export interface ProcessObserver {
  started(info: { pid: number; command: string; cwd: string }): void;
  ended(pid: number): void;
}

let observer: ProcessObserver | undefined;

export function setProcessObserver(next: ProcessObserver | undefined): void {
  observer = next;
}

export interface SpawnExtras {
  /** When set, `command` is the program and these are its arguments; no shell is used. */
  args?: string[];
  /** Text written to the process's standard input, then closed. */
  input?: string;
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export class ManagedProcess {
  private readonly child: ChildProcess;
  private readonly closed: Promise<void>;
  private out = '';
  private err = '';
  private isClosed = false;
  private spawnError: Error | undefined;

  constructor(command: string, cwd: string, env: NodeJS.ProcessEnv, extras: SpawnExtras = {}) {
    const stdin = extras.input === undefined ? 'ignore' : 'pipe';
    // detached gives the command its own process group, so stop() reaches everything it spawned.
    this.child =
      extras.args === undefined
        ? spawn(command, { cwd, env, shell: true, detached: true, stdio: [stdin, 'pipe', 'pipe'] })
        : spawn(command, extras.args, { cwd, env, shell: false, detached: true, stdio: [stdin, 'pipe', 'pipe'] });
    active.add(this);
    const pid = this.child.pid;
    if (pid !== undefined) observer?.started({ pid, command, cwd });
    if (extras.input !== undefined) {
      this.child.stdin?.on('error', () => undefined);
      this.child.stdin?.end(extras.input);
    }
    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.out = (this.out + chunk.toString()).slice(-OUTPUT_LIMIT);
    });
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.err = (this.err + chunk.toString()).slice(-OUTPUT_LIMIT);
    });
    this.closed = new Promise<void>((resolve) => {
      const finish = (): void => {
        this.isClosed = true;
        active.delete(this);
        if (pid !== undefined) observer?.ended(pid);
        resolve();
      };
      this.child.once('error', (error) => {
        this.spawnError = error;
        finish();
      });
      this.child.once('close', finish);
    });
  }

  get stdout(): string {
    return this.out;
  }

  get stderr(): string {
    return this.spawnError?.message ?? this.err;
  }

  get exitCode(): number | null {
    return this.child.exitCode;
  }

  get hasExited(): boolean {
    return this.spawnError !== undefined || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  /** The end of the combined output on one line, for error messages. */
  tail(max = 300): string {
    return `${this.stderr} ${this.out}`.replace(/\s+/g, ' ').trim().slice(-max);
  }

  async waitForClose(timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([this.closed.then(() => true as const), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private signal(signal: NodeJS.Signals): void {
    if (this.isClosed || this.child.pid === undefined) return;
    try {
      process.kill(-this.child.pid, signal);
    } catch {
      this.child.kill(signal);
    }
  }

  async stop(): Promise<void> {
    if (this.isClosed) return;
    this.signal('SIGTERM');
    if (await this.waitForClose(STOP_GRACE_MS)) return;
    this.signal('SIGKILL');
    await this.waitForClose(STOP_GRACE_MS);
  }
}

export async function runCommand(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; args?: string[]; input?: string },
): Promise<CommandResult> {
  const extras: SpawnExtras = {};
  if (options.args !== undefined) extras.args = options.args;
  if (options.input !== undefined) extras.input = options.input;
  const proc = new ManagedProcess(command, options.cwd, options.env, extras);
  const finished = await proc.waitForClose(options.timeoutMs);
  if (!finished) await proc.stop();
  return { code: proc.exitCode, stdout: proc.stdout, stderr: proc.stderr, timedOut: !finished };
}

export async function stopAllProcesses(): Promise<void> {
  await Promise.all([...active].map((proc) => proc.stop()));
}
