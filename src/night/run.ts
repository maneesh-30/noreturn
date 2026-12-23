import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createWorkQueue, createWorkQueueSqliteEventStore, type ModelProvider } from '@future-agi/omega-core';
import { CouldNotTestError } from '../errors.ts';
import type { ExitCode } from '../result/build.ts';
import { Redactor } from '../result/redact.ts';
import { resolveInside } from '../util/safe-path.ts';
import { describeError, shortText, sleep as realSleep } from '../util/text.ts';
import { AgentRunner } from './agent-runner.ts';
import type { NightContext } from './context.ts';
import { EventLog } from './events.ts';
import { HEARTBEAT_MS, Heartbeat } from './heartbeat.ts';
import { hasBlockedRelease, jobWork, resumeBlockedRelease, runJob, type JobId } from './jobs.ts';
import { slug } from './json.ts';
import { planOnly } from './plan-only.ts';
import { openOrTell, writeReportPage } from './report-files.ts';
import { sendRunIssues } from './report-issue.ts';
import { acquireLock, ProcessRegistry } from './processes.ts';
import { createProvider } from './providers.ts';
import { createGhPullRequests, type PullRequests } from './pull-requests.ts';
import { createSonarGate, type SonarGate } from './sonar.ts';
import { Facts, JobStore } from './state.ts';
import { realFreeGb, spaceFolder } from './disk.ts';
import { claimBranchPrefix, loadTarget, type Target } from './target.ts';
import { cleanupWorktrees } from './worktrees.ts';

export interface NightOptions {
  /** One or more target files. They run in this order, each in its own folder under `stateDir`. */
  targetPaths: string[];
  /** Required unless `planOnly` is set. */
  stateDir?: string;
  /** The folder `--state` must stay inside. Default: the current working folder. */
  stateRoot?: string;
  /** Print the steps and check tools, sign-ins and free space. Changes nothing. */
  planOnly?: boolean;
  /** Open `report.html` in the default browser when the run ends. */
  open?: boolean;
  log: (line: string) => void;
}

/** Replacements for the real model, GitHub, SonarQube and the disk, for tests that call the loop in-process. */
export interface NightDeps {
  sleep?: (ms: number) => Promise<void>;
  provider?: ModelProvider;
  prs?: PullRequests;
  sonar?: SonarGate;
  /** Free disk space, in GB, of the folder that holds the state. */
  freeGb?: (dir: string) => number;
  /** How often a `heartbeat` event is written. Default: 5 minutes. */
  heartbeatMs?: number;
  /** Opens a file in the browser; true when it worked. Default: the system's own opener. */
  openPage?: (file: string) => Promise<boolean>;
}

const LEASE_MS = 6 * 3_600_000;
const RETRY_MS = 500;

/** A folder name for each target file, the same on every run: its file name, made unique when two files share one. */
export function targetNames(files: string[]): string[] {
  const used = new Map<string, number>();
  return files.map((file) => {
    const base = slug(path.basename(file, path.extname(file)));
    const seen = (used.get(base) ?? 0) + 1;
    used.set(base, seen);
    return seen === 1 ? base : `${base}-${seen}`;
  });
}

type TargetStatus = 'not-started' | 'finished' | 'could-not-start' | 'not-started-low-disk' | 'failed';

interface TargetOutcome {
  name: string;
  file: string;
  status: TargetStatus;
  exitCode: ExitCode;
  detail: string;
  /** Blocked by a network problem, or held back for lack of disk: tried again after the other targets. */
  retry: boolean;
}

interface Shared {
  stateDir: string;
  events: EventLog;
  redactor: Redactor;
  heartbeat: Heartbeat;
  options: NightOptions;
  deps: NightDeps;
  sleep: (ms: number) => Promise<void>;
  /** Which target holds which branch prefix on which repo. */
  claims: Map<string, string>;
  /** The targets that asked for a report issue (`reportIssue`), by name. */
  issueTargets: Map<string, Target>;
}

/**
 * The overnight loop. Every job is an item in a SQLite work queue inside the target's state folder,
 * and every finished step is recorded there, so a killed process continues from the last finished step.
 */
export async function runNight(options: NightOptions, deps: NightDeps = {}): Promise<ExitCode> {
  if (options.planOnly === true) return planOnly(options);
  let lock: ReturnType<typeof acquireLock> | undefined;
  let registry: ProcessRegistry | undefined;
  let heartbeat: Heartbeat | undefined;
  let events: EventLog | undefined;
  let page: { stateDir: string; redactor: Redactor } | undefined;
  const issueTargets = new Map<string, Target>();
  const startedAt = Date.now();
  let exitCode: ExitCode = 2;
  try {
    if (options.stateDir === undefined) throw new CouldNotTestError('--state is required.');
    if (options.targetPaths.length === 0) throw new CouldNotTestError('At least one --target is required.');
    const stateDir = resolveInside(options.stateRoot ?? process.cwd(), options.stateDir, '--state');
    mkdirSync(stateDir, { recursive: true });
    lock = acquireLock(stateDir);
    const redactor = new Redactor();
    redactor.addEntries(process.env);
    page = { stateDir, redactor };
    events = new EventLog(stateDir, redactor);
    const names = targetNames(options.targetPaths);
    // The start and the end of every process, so a restart shows in the log.
    events.append({ job: 'start', event: 'process-start', result: { pid: process.pid, targets: names } });
    registry = new ProcessRegistry(stateDir);
    events.append({ job: 'start', event: 'leftovers-stopped', result: { pids: registry.reapLeftovers() } });
    registry.install();
    heartbeat = new Heartbeat(events, deps.heartbeatMs ?? HEARTBEAT_MS);
    heartbeat.start();
    const shared: Shared = { stateDir, events, redactor, heartbeat, options, deps, sleep: deps.sleep ?? realSleep, claims: new Map(), issueTargets };

    const outcomes: TargetOutcome[] = options.targetPaths.map((file, i) => ({
      name: names[i] ?? `target-${i + 1}`,
      file,
      status: 'not-started',
      exitCode: 2,
      detail: 'Not started yet.',
      retry: false,
    }));
    // A target that fails or is blocked never stops the next one.
    for (const outcome of outcomes) {
      Object.assign(outcome, await runTarget(shared, outcome, false));
      await writeCombinedReport(shared, outcomes);
    }
    // Targets that a network problem blocked, or that lacked disk space, are tried again after the others.
    for (const outcome of outcomes) {
      if (!outcome.retry) continue;
      events.append({ job: 'start', event: 'target-tried-again', target: outcome.name, result: { reason: outcome.detail } });
      Object.assign(outcome, await runTarget(shared, outcome, true));
      await writeCombinedReport(shared, outcomes);
    }
    options.log(`Report: ${path.join(stateDir, 'report.md')}`);
    if (outcomes.every((outcome) => outcome.status === 'could-not-start')) {
      options.log(`Could not run the night loop: ${outcomes[0]?.detail ?? 'no target could be read'}`);
      exitCode = 2;
    } else {
      exitCode = combineExitCodes(outcomes.map((outcome) => outcome.exitCode));
    }
    return exitCode;
  } catch (error) {
    options.log(`Could not run the night loop: ${describeError(error)}`);
    exitCode = 2;
    return 2;
  } finally {
    heartbeat?.stop();
    events?.append({ job: 'end', event: 'process-end', result: { pid: process.pid, exitCode, ranMs: Date.now() - startedAt } });
    registry?.uninstall();
    lock?.release();
    if (page !== undefined) await finishPage(options, deps, page);
    if (page !== undefined && events !== undefined) await finishIssues(options, deps, { ...page, events, targets: issueTargets });
  }
}

/** Sends the report as a GitHub issue to the targets that asked for it. A failure is logged and never fails the run. */
async function finishIssues(options: NightOptions, deps: NightDeps, run: { stateDir: string; redactor: Redactor; events: EventLog; targets: Map<string, Target> }): Promise<void> {
  if (run.targets.size === 0) return;
  try {
    await sendRunIssues({ ...run, log: options.log, env: process.env, sleep: deps.sleep ?? realSleep });
  } catch (error) {
    options.log(`Could not send the report as an issue: ${describeError(error)}`);
  }
}

/** Writes `report.html` once more, now that the run has ended, and opens it when asked. Never throws. */
async function finishPage(options: NightOptions, deps: NightDeps, page: { stateDir: string; redactor: Redactor }): Promise<void> {
  const file = writePageSafely(page.stateDir, page.redactor, options.log);
  if (file === undefined) return;
  options.log(`Report page: ${file}`);
  if (options.open !== true) return;
  try {
    await openOrTell(file, options.log, deps.openPage);
  } catch (error) {
    options.log(`The page could not be opened (${describeError(error)}). Open it yourself: ${file}`);
  }
}

/** The page is a gift on top of report.md: when it cannot be written the run goes on and says so. */
function writePageSafely(stateDir: string, redactor: Redactor, log: (line: string) => void): string | undefined {
  try {
    return writeReportPage(stateDir, redactor);
  } catch (error) {
    log(`Could not write report.html: ${describeError(error)}`);
    return undefined;
  }
}

/** 1 when a person is needed anywhere, else 2 when something could not be tested, else 0. */
export function combineExitCodes(codes: ExitCode[]): ExitCode {
  if (codes.includes(1)) return 1;
  if (codes.includes(2)) return 2;
  return 0;
}

async function runTarget(shared: Shared, outcome: TargetOutcome, final: boolean): Promise<Partial<TargetOutcome>> {
  const { events, stateDir, deps } = shared;
  const scoped = events.scoped(outcome.name);
  let target: Target;
  try {
    target = await loadTarget(outcome.file);
  } catch (error) {
    const detail = `The target file ${outcome.file} could not be used: ${describeError(error)}`;
    scoped.append({ job: 'target', event: 'target-could-not-start', result: { detail } });
    shared.options.log(detail);
    return { status: 'could-not-start', exitCode: 2, detail, retry: false };
  }
  if (target.reportIssue) shared.issueTargets.set(outcome.name, target);
  const clash = claimBranchPrefix(shared.claims, target, outcome.name);
  if (clash !== undefined) {
    scoped.append({ job: 'target', event: 'target-could-not-start', result: { detail: clash } });
    shared.options.log(clash);
    return { status: 'could-not-start', exitCode: 2, detail: clash, retry: false };
  }
  const free = target.minFreeGb > 0 ? (deps.freeGb ?? realFreeGb)(spaceFolder(target, stateDir)) : Number.POSITIVE_INFINITY;
  if (free < target.minFreeGb) {
    const detail = `Not started: ${free.toFixed(1)} GB free is below the ${target.minFreeGb} GB this target needs (minFreeGb).`;
    scoped.append({ job: 'target', event: 'target-not-started-low-disk', result: { freeGb: free, minFreeGb: target.minFreeGb, final } });
    shared.options.log(detail);
    return { status: 'not-started-low-disk', exitCode: 2, detail, retry: !final };
  }
  scoped.append({ job: 'target', event: 'target-started', result: { file: outcome.file, repo: target.repo, oldRef: target.oldRef, newRef: target.newRef, final } });
  try {
    const result = await runTargetLoop(shared, outcome.name, target, final);
    scoped.append({ job: 'target', event: 'target-finished', result });
    return {
      status: 'finished',
      exitCode: result.exitCode,
      detail: result.blocked ? 'A release is blocked by a network problem.' : 'Finished.',
      retry: !final && result.blocked,
    };
  } catch (error) {
    const detail = `The target stopped with an error: ${describeError(error)}`;
    scoped.append({ job: 'target', event: 'target-failed', result: { detail } });
    shared.options.log(detail);
    return { status: 'failed', exitCode: 2, detail, retry: false };
  }
}

async function runTargetLoop(shared: Shared, name: string, target: Target, final: boolean): Promise<{ exitCode: ExitCode; blocked: boolean }> {
  const { events, redactor, deps, sleep } = shared;
  const targetDir = path.join(shared.stateDir, 'targets', name);
  mkdirSync(targetDir, { recursive: true });
  const scoped = events.scoped(name);
  const provider = deps.provider ?? createProvider(target.provider);
  const ctx: NightContext = {
    target,
    name,
    stateDir: targetDir,
    jobs: new JobStore(targetDir),
    facts: new Facts(targetDir),
    events: scoped,
    redactor,
    agents: new AgentRunner({ provider, events: scoped, waitMs: target.usageLimit.waitMs, maxWaits: target.usageLimit.maxWaits, sleep }),
    prs: deps.prs ?? createGhPullRequests(target, process.env, sleep),
    sonar: deps.sonar ?? createSonarGate(target.sonar),
    sleep,
    log: shared.options.log,
  };
  const queue = createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({ databasePath: path.join(targetDir, 'queue.sqlite') }),
    leaseVisibilityMs: LEASE_MS,
  });
  try {
    // The lock proves no other worker is alive, so a lease that is still open belongs to a dead one.
    const expired = queue.expireLeases({ now: Date.now() + LEASE_MS + 1000 });
    if (expired.length > 0) scoped.append({ job: 'start', event: 'leases-recovered', result: { jobs: expired.map((i) => i.idempotencyKey) } });
    queue.enqueue(jobWork('map'));
    // A restart tries again a release that a network problem blocked, once nothing else is waiting.
    if (!queue.list().some((item) => item.state === 'queued' || item.state === 'leased')) {
      const resume = resumeBlockedRelease(ctx);
      if (resume !== undefined) queue.enqueue(resume);
    }
    await drain(ctx, queue, shared.heartbeat);
    const report = ctx.jobs.get<{ exitCode: ExitCode }>('report', 'result');
    const blocked = hasBlockedRelease(ctx);
    // A target that may still be tried again keeps its worktrees until that is done.
    if (final || !blocked) await cleanupWorktrees(ctx);
    return { exitCode: report?.exitCode ?? 1, blocked };
  } finally {
    queue.close?.();
  }
}

async function drain(ctx: NightContext, queue: ReturnType<typeof createWorkQueue>, heartbeat: Heartbeat): Promise<void> {
  for (;;) {
    const leased = queue.lease('night-worker');
    if (leased === undefined) {
      const waiting = queue.list().some((item) => item.state === 'queued' || item.state === 'leased');
      if (!waiting) return;
      heartbeat.current = undefined;
      await ctx.sleep(250);
      continue;
    }
    const { item, leaseId } = leased;
    const id: JobId = {};
    if (typeof item.payload.index === 'number') id.index = item.payload.index;
    if (typeof item.payload.tag === 'string') id.tag = item.payload.tag;
    if (typeof item.payload.retries === 'number') id.retries = item.payload.retries;
    heartbeat.current = { target: ctx.name, job: item.idempotencyKey, since: Date.now() };
    ctx.events.append({ job: item.idempotencyKey, event: 'job-started', result: { attempt: item.attempts } });
    try {
      const output = await runJob(ctx, item.kind, id);
      // Next jobs are queued before this one is completed, so a crash between the two loses nothing.
      for (const next of output.next) queue.enqueue(next);
      queue.complete(leaseId, { result: output.result });
      ctx.events.append({ job: item.idempotencyKey, event: 'job-finished', result: output.result });
    } catch (error) {
      const failed = queue.fail(leaseId, describeError(error), { retryInMs: RETRY_MS });
      ctx.events.append({ job: item.idempotencyKey, event: 'job-failed', result: { error: describeError(error), state: failed.state } });
      if (failed.state === 'dead') {
        ctx.facts.add({ key: `job-${item.idempotencyKey}`, job: item.idempotencyKey, status: 'job-dead', detail: describeError(error) });
        queue.enqueue(jobWork('report'));
      }
    } finally {
      heartbeat.current = undefined;
    }
  }
}

const RESULT_WORDS: Record<ExitCode, string> = {
  0: 'no break found, or everything merged and checked',
  1: 'a person is needed',
  2: 'could not be tested',
};

/** One report.md for every target: an overview, then each target's own section. */
async function writeCombinedReport(shared: Shared, outcomes: TargetOutcome[]): Promise<void> {
  const rows = outcomes.map(
    (outcome) =>
      `| ${outcome.name} | ${outcome.status} | ${outcome.status === 'not-started' ? 'not yet' : RESULT_WORDS[outcome.exitCode]} | ${shortText(outcome.detail, 160).replaceAll('|', '/')} |`,
  );
  const sections = outcomes.map((outcome) => {
    const file = path.join(shared.stateDir, 'targets', outcome.name, 'section.md');
    if (outcome.status === 'finished' && existsSync(file)) return readFileSync(file, 'utf8');
    return `## Target ${outcome.name}\n\n${outcome.detail}\n`;
  });
  const text = [
    '# NoReturn morning report',
    '',
    `Targets: ${outcomes.length}. A target that failed or was blocked did not stop the next one.`,
    '',
    '| Target | Status | Result | Detail |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    ...sections,
  ].join('\n');
  await writeFile(path.join(shared.stateDir, 'report.md'), shared.redactor.redact(text));
  writePageSafely(shared.stateDir, shared.redactor, shared.options.log);
}
