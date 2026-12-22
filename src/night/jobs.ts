import path from 'node:path';
import type { EnqueueWorkInput, JsonObject } from '@future-agi/omega-core';
import { writeFile } from 'node:fs/promises';
import { ensureCheckout } from './checkouts.ts';
import { NO_ADDITIONS, loadTemplate, runPairCheck, saveMapped, type Mapped } from './check-runner.ts';
import { stateSub, type NightContext } from './context.ts';
import { git, isAncestor, resolveCommit } from './git.ts';
import type { ReleaseContext } from './fix-manager.ts';
import { mapperInput, parseProposals, validateProposals, type Rejection } from './mapper.ts';
import { PlanError } from './errors.ts';
import { parsePlan, plannerInput, type ReleaseSpec } from './planner.ts';
import { acceptReport, fallbackReport, renderReport, reporterInput } from './reporter.ts';
import { NEW_VERSION_NOTE, ReleaseRun, ensureReleaseBranch, type ReleaseOutcome } from './release.ts';
import { describeError, shortText } from '../util/text.ts';
import { growingWait } from './transient.ts';

export type JobKind = 'map' | 'baseline' | 'plan' | 'release' | 'final' | 'report';

export interface JobOutput {
  next: EnqueueWorkInput[];
  result: JsonObject;
}

export const MAX_JOB_ATTEMPTS = 20;

/** Who a job is: its release, the restart it belongs to, and how many times it was tried again. */
export interface JobId {
  index?: number;
  /** Set by a restart that resumes blocked releases; it keeps the new jobs apart from the finished ones. */
  tag?: string;
  retries?: number;
}

export function jobWork(kind: JobKind, index?: number, id: JobId & { notBefore?: number } = {}): EnqueueWorkInput {
  const retries = id.retries ?? 0;
  const key = [kind + (index === undefined ? '' : `-${index}`), id.tag === undefined ? '' : `~${id.tag}`, retries > 0 ? `~try${retries}` : ''].join('');
  const payload: JsonObject = {};
  if (index !== undefined) payload.index = index;
  if (id.tag !== undefined) payload.tag = id.tag;
  if (retries > 0) payload.retries = retries;
  return {
    idempotencyKey: key,
    kind,
    payload,
    maxAttempts: MAX_JOB_ATTEMPTS,
    ...(id.notBefore === undefined ? {} : { notBefore: id.notBefore }),
  };
}

interface Refs {
  oldSha: string;
  newSha: string;
}

interface BaselineSummary {
  exitCode: number;
  answer: string | null;
  summary: string;
  error?: string;
  findings: unknown[];
  pointOfNoReturn?: unknown;
  ordinaryBugs: number;
}

const toReport = (result: JsonObject, tag?: string): JobOutput => ({
  next: [jobWork('report', undefined, tag === undefined ? {} : { tag })],
  result,
});

async function refsOf(ctx: NightContext): Promise<Refs> {
  return ctx.jobs.memo<Refs>('map', 'refs', async () => ({
    oldSha: await resolveCommit(ctx.target.repo, ctx.target.oldRef),
    newSha: await resolveCommit(ctx.target.repo, ctx.target.newRef),
  }));
}

/** The code and schema differences in the target's `map.paths`, cut to the size limit. */
async function mapPathsDiff(ctx: NightContext, refs: Refs): Promise<string> {
  const pathspec = ctx.target.mapPaths.map((pattern) => `:(glob)${pattern}`);
  if (pathspec.length === 0) return '';
  const diff = await git(ctx.target.repo, ['diff', refs.oldSha, refs.newSha, '--', ...pathspec]);
  return diff.slice(0, ctx.target.mapMaxChars);
}

interface MapStep {
  accepted: Mapped;
  rejected: Rejection[];
}

async function proposeAndCheck(ctx: NightContext, refs: Refs, dirs: { old: string; new: string }, seedKeys: string[]): Promise<MapStep> {
  const { target } = ctx;
  const template = await loadTemplate(ctx);
  let proposals: Mapped;
  try {
    const stat = await git(target.repo, ['diff', '--stat', refs.oldSha, refs.newSha]);
    const diff = await mapPathsDiff(ctx, refs);
    const actions = Array.isArray(template.actions) ? (template.actions as { name?: string }[]) : [];
    const checks = Array.isArray(template.mustHold) ? (template.mustHold as { name?: string }[]) : [];
    const input = mapperInput({
      actionNames: actions.map((a) => a.name ?? ''),
      checkNames: checks.map((c) => c.name ?? ''),
      seedKeys,
      stat,
      diff,
    });
    proposals = parseProposals(await ctx.agents.run('mapper', 'map', input));
  } catch (error) {
    ctx.events.append({ job: 'map', agent: 'mapper', event: 'mapper-skipped', result: { error: describeError(error) } });
    return { accepted: NO_ADDITIONS, rejected: [{ kind: 'action', name: '(all)', reason: `the Mapper gave no usable answer: ${describeError(error)}` }] };
  }
  const validation = validateProposals(template, path.dirname(target.checkConfig), seedKeys, proposals);
  const rejected = [...validation.rejected];
  let accepted = validation.accepted;
  if (accepted.actions.length + accepted.mustHold.length > 0) {
    const evaluation = await runPairCheck(ctx, 'map-eval', dirs.old, dirs.new, { additions: accepted, aloneOnly: true });
    if (evaluation.exitCode === 2) {
      rejected.push({ kind: 'action', name: '(all)', reason: `they could not be tried: ${shortText(evaluation.result.error ?? 'unknown', 200)}` });
      accepted = NO_ADDITIONS;
    } else {
      const failing = new Set(evaluation.result.ordinaryBugs.map((bug) => bug.name));
      const keep = (kind: Rejection['kind'], list: unknown[]): unknown[] =>
        list.filter((item) => {
          const name = (item as { name: string }).name;
          if (!failing.has(name)) return true;
          rejected.push({ kind, name, reason: 'it failed when a version ran alone' });
          return false;
        });
      accepted = { actions: keep('action', accepted.actions), mustHold: keep('check', accepted.mustHold) };
    }
  }
  return { accepted, rejected };
}

async function mapJob(ctx: NightContext): Promise<JobOutput> {
  const refs = await refsOf(ctx);
  await ensureReleaseBranch(ctx, refs.oldSha);
  const dirs = { old: await ensureCheckout(ctx, refs.oldSha), new: await ensureCheckout(ctx, refs.newSha) };
  const base = await ctx.jobs.memo('map', 'base', async () => {
    const run = await runPairCheck(ctx, 'map-base', dirs.old, dirs.new, { additions: NO_ADDITIONS, aloneOnly: true });
    return { exitCode: run.exitCode, seedKeys: run.result.seedKeys, error: run.result.error };
  });
  if (base.exitCode === 2) {
    ctx.facts.add({ key: 'map', job: 'map', status: 'could-not-test', detail: base.error ?? 'the alone runs could not be done' });
    return toReport({ step: 'map', status: 'could-not-test' });
  }
  const mapped = await ctx.jobs.memo('map', 'mapped', () => proposeAndCheck(ctx, refs, dirs, base.seedKeys));
  saveMapped(ctx, mapped.accepted, mapped.rejected);
  ctx.facts.add({
    key: 'map',
    job: 'map',
    status: 'mapped',
    detail: `${mapped.accepted.actions.length} extra request(s) and ${mapped.accepted.mustHold.length} extra check(s) kept; ${mapped.rejected.length} thrown away.`,
  });
  return { next: [jobWork('baseline')], result: { step: 'map', kept: mapped.accepted.actions.length + mapped.accepted.mustHold.length } };
}

async function baselineJob(ctx: NightContext): Promise<JobOutput> {
  const refs = await refsOf(ctx);
  const summary = await ctx.jobs.memo<BaselineSummary>('baseline', 'run', async () => {
    const run = await runPairCheck(
      ctx,
      'baseline',
      await ensureCheckout(ctx, refs.oldSha),
      await ensureCheckout(ctx, refs.newSha),
    );
    const found: BaselineSummary = {
      exitCode: run.exitCode,
      answer: run.result.answer,
      summary: run.result.summary,
      findings: run.result.findings.slice(0, 30),
      ordinaryBugs: run.result.ordinaryBugs.length,
    };
    if (run.result.error !== undefined) found.error = run.result.error;
    if (run.result.pointOfNoReturn !== undefined) found.pointOfNoReturn = run.result.pointOfNoReturn;
    return found;
  });
  const status = summary.answer ?? 'could-not-test';
  ctx.facts.add({ key: 'baseline', job: 'baseline', status, detail: summary.error ?? summary.summary });
  if (summary.exitCode === 1) return { next: [jobWork('plan')], result: { step: 'baseline', answer: status } };
  return toReport({ step: 'baseline', answer: status });
}

type PlanResult = { ok: true; releases: ReleaseSpec[] } | { ok: false; error: string };

async function planJob(ctx: NightContext): Promise<JobOutput> {
  const refs = await refsOf(ctx);
  const baseline = ctx.jobs.get<BaselineSummary>('baseline', 'run');
  const plan = await ctx.jobs.memo<PlanResult>('plan', 'releases', async () => {
    const stat = await git(ctx.target.repo, ['diff', '--stat', refs.oldSha, refs.newSha]);
    const diff = await mapPathsDiff(ctx, refs);
    let issues: string | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const reply = await ctx.agents.run('planner', 'plan', plannerInput({ baseline, stat, diff, ...(issues === undefined ? {} : { issues }) }));
        return { ok: true, releases: parsePlan(reply, ctx.target.maxReleases) };
      } catch (error) {
        issues = describeError(error);
        ctx.events.append({ job: 'plan', agent: 'planner', event: 'plan-refused', result: { reason: issues } });
        if (!(error instanceof PlanError)) break;
      }
    }
    return { ok: false, error: issues ?? 'no plan' };
  });
  if (!plan.ok) {
    ctx.facts.add({ key: 'plan', job: 'plan', status: 'failed', detail: plan.error });
    return toReport({ step: 'plan', status: 'failed' });
  }
  ctx.facts.add({ key: 'plan', job: 'plan', status: 'planned', detail: plan.releases.map((r) => r.id).join(' -> ') });
  return { next: [jobWork('release', 1)], result: { step: 'plan', releases: plan.releases.length } };
}

function plannedReleases(ctx: NightContext): ReleaseSpec[] {
  const plan = ctx.jobs.get<PlanResult>('plan', 'releases');
  return plan?.ok === true ? plan.releases : [];
}

const tagOf = (id: JobId): { tag: string } | Record<string, never> => (id.tag === undefined ? {} : { tag: id.tag });

async function releaseJob(ctx: NightContext, id: JobId): Promise<JobOutput> {
  const index = id.index ?? 0;
  const releases = plannedReleases(ctx);
  const spec = releases[index - 1];
  if (spec === undefined) {
    ctx.facts.add({ key: `release-${index}`, job: `release-${index}`, status: 'failed', detail: 'There is no such release in the plan.' });
    return toReport({ step: `release-${index}`, status: 'failed' }, id.tag);
  }
  const job = `release-${index}`;
  let outcome = ctx.jobs.get<ReleaseOutcome>(job, 'outcome');
  if (outcome?.status !== 'merged') {
    const refs = await refsOf(ctx);
    const before = releases[index - 2];
    const beforeOutcome = ctx.jobs.get<ReleaseOutcome>(`release-${index - 1}`, 'outcome');
    const info: ReleaseContext = {
      oldSha: refs.oldSha,
      newSha: refs.newSha,
      ...(before !== undefined && beforeOutcome?.status === 'merged'
        ? { previous: { title: before.title, goal: before.goal, sha: beforeOutcome.sha } }
        : {}),
    };
    outcome = await new ReleaseRun(ctx, index, spec, info).run();
    if (outcome.status === 'merged') ctx.jobs.set(job, 'outcome', outcome);
  }
  // Only a block by a network problem can be tried again; a restart looks at this note.
  const retryable = outcome.status === 'blocked' && outcome.retryable;
  ctx.jobs.set(job, 'retryable', retryable);
  if (retryable && outcome.status === 'blocked') {
    const retries = id.retries ?? 0;
    if (retries < ctx.target.blockedRetries) {
      const waitMs = growingWait(ctx.target.usageLimit.waitMs, retries);
      ctx.facts.add({
        key: job,
        job,
        status: 'blocked',
        detail: `${spec.title}: blocked by a network problem, to be tried again at ${new Date(Date.now() + waitMs).toISOString()}: ${outcome.reason}`,
      });
      ctx.events.append({ job, event: 'release-will-retry', result: { retries: retries + 1, waitMs, reason: outcome.reason } });
      return {
        next: [jobWork('release', index, { ...tagOf(id), retries: retries + 1, notBefore: Date.now() + waitMs })],
        result: { step: job, status: 'blocked', retryIn: waitMs },
      };
    }
  }
  const detail =
    outcome.status === 'merged'
      ? `${spec.title}: merged ${outcome.sha.slice(0, 10)} into ${ctx.target.releaseBranch} after ${outcome.attempts} attempt(s).${spec.startFrom === 'new' ? ` ${NEW_VERSION_NOTE}` : ''}`
      : outcome.status === 'waiting-for-sonarqube'
        ? `${spec.title}: waiting for SonarQube. Branch ${outcome.branch} holds ${outcome.sha.slice(0, 10)}; nothing was merged.`
        : `${spec.title}: ${outcome.reason}${retryable ? ` (still blocked after ${id.retries ?? 0} new tries; a restart tries it again)` : ''}`;
  ctx.facts.add({ key: job, job, status: outcome.status, detail });
  if (outcome.status !== 'merged') return toReport({ step: job, status: outcome.status }, id.tag);
  const following = index < releases.length ? jobWork('release', index + 1, tagOf(id)) : jobWork('final', undefined, tagOf(id));
  return { next: [following], result: { step: job, status: 'merged' } };
}

/** The index (from 0) of a release that was left blocked by a network problem, or -1. */
function blockedReleaseIndex(ctx: NightContext): number {
  return plannedReleases(ctx).findIndex(
    (_spec, i) => ctx.jobs.get<boolean>(`release-${i + 1}`, 'retryable') === true && ctx.facts.list().some((f) => f.key === `release-${i + 1}` && f.status === 'blocked'),
  );
}

/** True when a release is left blocked by a network problem and could be tried again. */
export function hasBlockedRelease(ctx: NightContext): boolean {
  return blockedReleaseIndex(ctx) >= 0;
}

/**
 * After a restart: a release that an earlier run left blocked by a network problem is tried again.
 * Its new jobs get a tag, so they are not mistaken for the finished ones.
 */
export function resumeBlockedRelease(ctx: NightContext): EnqueueWorkInput | undefined {
  const blocked = blockedReleaseIndex(ctx);
  if (blocked < 0) return undefined;
  const restarts = (ctx.jobs.get<number>('night', 'restarts') ?? 0) + 1;
  ctx.jobs.set('night', 'restarts', restarts);
  ctx.events.append({ job: `release-${blocked + 1}`, event: 'blocked-release-resumed', result: { restart: restarts } });
  return jobWork('release', blocked + 1, { tag: `s${restarts}` });
}

interface NewVersionCheck {
  included: boolean;
  differing: string[];
}

const LISTED_FILES = 20;

/** An executed check: is the real new version's commit part of the release branch, and which files still differ from it. */
async function checkNewVersionIncluded(ctx: NightContext, refs: Refs): Promise<NewVersionCheck> {
  return ctx.jobs.memo<NewVersionCheck>('final', 'new-version-included', async () => {
    const tip = `refs/heads/${ctx.target.releaseBranch}`;
    const included = await isAncestor(ctx.target.repo, refs.newSha, tip);
    const names = await git(ctx.target.repo, ['diff', '--name-only', tip, refs.newSha]);
    return { included, differing: names.split('\n').filter((line) => line !== '') };
  });
}

function describeNewVersion(refs: Refs, branch: string, check: NewVersionCheck): string {
  const short = refs.newSha.slice(0, 10);
  const listed = check.differing.slice(0, LISTED_FILES).join(', ');
  const more = check.differing.length > LISTED_FILES ? ` and ${check.differing.length - LISTED_FILES} more` : '';
  const files = check.differing.length === 0 ? 'none' : `${listed}${more}`;
  return `new version ${short} is ${check.included ? '' : 'NOT '}part of ${branch}; files that differ from it (${check.differing.length}): ${files}`;
}

async function finalJob(ctx: NightContext, id: JobId): Promise<JobOutput> {
  const refs = await refsOf(ctx);
  const releases = plannedReleases(ctx);
  const shas = [refs.oldSha];
  releases.forEach((_spec, i) => {
    const outcome = ctx.jobs.get<ReleaseOutcome>(`release-${i + 1}`, 'outcome');
    if (outcome?.status === 'merged') shas.push(outcome.sha);
  });
  const last = shas.length - 1;
  const pairs: { name: string; from: string; to: string; label: string }[] = [];
  for (let i = 0; i < last; i += 1) {
    pairs.push({ name: `final-path-${i}`, from: shas[i] ?? '', to: shas[i + 1] ?? '', label: i === 0 ? 'old -> release 1' : `release ${i} -> release ${i + 1}` });
  }
  const answers: string[] = [];
  let allPassed = true;
  const newVersion = await checkNewVersionIncluded(ctx, refs);
  answers.push(describeNewVersion(refs, ctx.target.releaseBranch, newVersion));
  if (!newVersion.included) allPassed = false;
  for (const pair of pairs) {
    const step = await ctx.jobs.memo('final', pair.name, async () => {
      const run = await runPairCheck(ctx, pair.name, await ensureCheckout(ctx, pair.from), await ensureCheckout(ctx, pair.to));
      return { answer: run.result.answer ?? 'could-not-test', exitCode: run.exitCode };
    });
    answers.push(`${pair.label}: ${step.answer}`);
    if (step.answer !== 'no-break-found') allPassed = false;
  }
  ctx.facts.add({ key: 'final', job: 'final', status: allPassed ? 'no-break-found' : 'not-passed', detail: answers.join('; ') });
  return toReport({ step: 'final', status: allPassed ? 'no-break-found' : 'not-passed' }, id.tag);
}

/** 0 everything merged and the path checks passed or nothing broke, 1 a person is needed, 2 could not test. */
export function exitCodeFromFacts(facts: { key: string; status: string }[]): 0 | 1 | 2 {
  const status = (key: string): string | undefined => facts.find((fact) => fact.key === key)?.status;
  if (status('map') === 'could-not-test' || status('baseline') === 'could-not-test') return 2;
  if (status('baseline') === 'no-break-found') return 0;
  const needsPerson = facts.some(
    (fact) => (fact.key.startsWith('release-') && fact.status !== 'merged') || fact.status === 'job-dead' || (fact.key === 'plan' && fact.status !== 'planned'),
  );
  if (needsPerson) return 1;
  return status('final') === 'no-break-found' ? 0 : 1;
}

const NOT_TESTED = [
  'Anything outside the configured requests, the Mapper\'s kept proposals and the must-hold checks.',
  'Concurrent traffic, load and timing.',
  'The real production data and the real deployment steps.',
  'Releases were tried one at a time against the lab database, not against production.',
];

async function reportJob(ctx: NightContext): Promise<JobOutput> {
  const facts = ctx.facts.list();
  let summary: string;
  try {
    const accepted = acceptReport(await ctx.agents.run('reporter', 'report', reporterInput(facts)));
    summary = accepted ?? fallbackReport(facts);
    if (accepted === undefined) ctx.events.append({ job: 'report', agent: 'reporter', event: 'report-refused' });
  } catch (error) {
    ctx.events.append({ job: 'report', agent: 'reporter', event: 'reporter-unavailable', result: { error: describeError(error) } });
    summary = fallbackReport(facts);
  }
  // One section per target; the shared report.md is put together from them after each target.
  const text = renderReport(ctx.redactor.redact(summary), facts, NOT_TESTED, `Target ${ctx.name}`, 2);
  await writeFile(stateSub(ctx, 'section.md'), ctx.redactor.redact(text));
  const exitCode = exitCodeFromFacts(facts);
  ctx.jobs.set('report', 'result', { exitCode });
  return { next: [], result: { step: 'report', exitCode } };
}

export async function runJob(ctx: NightContext, kind: string, id: JobId): Promise<JobOutput> {
  switch (kind) {
    case 'map':
      return mapJob(ctx);
    case 'baseline':
      return baselineJob(ctx);
    case 'plan':
      return planJob(ctx);
    case 'release':
      return releaseJob(ctx, id);
    case 'final':
      return finalJob(ctx, id);
    case 'report':
      return reportJob(ctx);
    default:
      throw new Error(`unknown job kind "${kind}"`);
  }
}

