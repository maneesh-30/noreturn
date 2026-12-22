import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createWorkQueue, createWorkQueueSqliteEventStore, type ModelProvider } from '@future-agi/omega-core';
import type { ExitCode } from '../result/build.ts';
import { Redactor } from '../result/redact.ts';
import { resolveInside } from '../util/safe-path.ts';
import { describeError, sleep as realSleep } from '../util/text.ts';
import { AgentRunner } from './agent-runner.ts';
import type { NightContext } from './context.ts';
import { EventLog } from './events.ts';
import { jobWork, resumeBlockedRelease, runJob, type JobId } from './jobs.ts';
import { acquireLock, ProcessRegistry } from './processes.ts';
import { createProvider } from './providers.ts';
import { createGhPullRequests, type PullRequests } from './pull-requests.ts';
import { createSonarGate, type SonarGate } from './sonar.ts';
import { Facts, JobStore } from './state.ts';
import { loadTarget } from './target.ts';

export interface NightOptions {
  targetPath: string;
  stateDir: string;
  /** The folder `--state` must stay inside. Default: the current working folder. */
  stateRoot?: string;
  log: (line: string) => void;
}

/** Replacements for the real model, GitHub and SonarQube, for tests that call the loop in-process. */
export interface NightDeps {
  sleep?: (ms: number) => Promise<void>;
  provider?: ModelProvider;
  prs?: PullRequests;
  sonar?: SonarGate;
}

const LEASE_MS = 6 * 3_600_000;
const RETRY_MS = 500;

/**
 * The overnight loop. Every job is an item in a SQLite work queue inside the state folder, and every
 * finished step is recorded there, so a killed process continues from the last finished step.
 */
export async function runNight(options: NightOptions, deps: NightDeps = {}): Promise<ExitCode> {
  let lock: ReturnType<typeof acquireLock> | undefined;
  let registry: ProcessRegistry | undefined;
  let queue: ReturnType<typeof createWorkQueue> | undefined;
  try {
    const stateDir = resolveInside(options.stateRoot ?? process.cwd(), options.stateDir, '--state');
    const target = await loadTarget(options.targetPath);
    mkdirSync(stateDir, { recursive: true });
    lock = acquireLock(stateDir);
    const redactor = new Redactor();
    redactor.addEntries(process.env);
    const events = new EventLog(stateDir, redactor);
    registry = new ProcessRegistry(stateDir);
    events.append({ job: 'start', event: 'leftovers-stopped', result: { pids: registry.reapLeftovers() } });
    registry.install();
    const sleep = deps.sleep ?? realSleep;
    const provider = deps.provider ?? createProvider(target.provider);
    const ctx: NightContext = {
      target,
      stateDir,
      jobs: new JobStore(stateDir),
      facts: new Facts(stateDir),
      events,
      redactor,
      agents: new AgentRunner({ provider, events, waitMs: target.usageLimit.waitMs, maxWaits: target.usageLimit.maxWaits, sleep }),
      prs: deps.prs ?? createGhPullRequests(target, process.env, sleep),
      sonar: deps.sonar ?? createSonarGate(target.sonar),
      sleep,
      log: options.log,
    };
    queue = createWorkQueue({
      eventStore: createWorkQueueSqliteEventStore({ databasePath: path.join(stateDir, 'queue.sqlite') }),
      leaseVisibilityMs: LEASE_MS,
    });
    // The lock proves no other worker is alive, so a lease that is still open belongs to a dead one.
    const expired = queue.expireLeases({ now: Date.now() + LEASE_MS + 1000 });
    if (expired.length > 0) events.append({ job: 'start', event: 'leases-recovered', result: { jobs: expired.map((i) => i.idempotencyKey) } });
    queue.enqueue(jobWork('map'));
    // A restart tries again a release that a network problem blocked, once nothing else is waiting.
    if (!queue.list().some((item) => item.state === 'queued' || item.state === 'leased')) {
      const resume = resumeBlockedRelease(ctx);
      if (resume !== undefined) queue.enqueue(resume);
    }
    await drain(ctx, queue);
    const report = ctx.jobs.get<{ exitCode: ExitCode }>('report', 'result');
    options.log(`Report: ${path.join(stateDir, 'report.md')}`);
    return report?.exitCode ?? 1;
  } catch (error) {
    options.log(`Could not run the night loop: ${describeError(error)}`);
    return 2;
  } finally {
    registry?.uninstall();
    queue?.close?.();
    lock?.release();
  }
}

async function drain(ctx: NightContext, queue: ReturnType<typeof createWorkQueue>): Promise<void> {
  for (;;) {
    const leased = queue.lease('night-worker');
    if (leased === undefined) {
      const waiting = queue.list().some((item) => item.state === 'queued' || item.state === 'leased');
      if (!waiting) return;
      await ctx.sleep(250);
      continue;
    }
    const { item, leaseId } = leased;
    const id: JobId = {};
    if (typeof item.payload.index === 'number') id.index = item.payload.index;
    if (typeof item.payload.tag === 'string') id.tag = item.payload.tag;
    if (typeof item.payload.retries === 'number') id.retries = item.payload.retries;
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
    }
  }
}
