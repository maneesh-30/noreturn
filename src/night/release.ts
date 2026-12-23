import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { runVerifiedTaskTree, type CertifyResult, type SolveResult } from '@future-agi/omega-core';
import { CouldNotTestError } from '../errors.ts';
import { isRateLimitStop, RATE_LIMIT_REASON } from '../judge/rate-limit.ts';
import { runCommand, type CommandResult } from '../lab/process.ts';
import { shortText } from '../util/text.ts';
import { ensureCheckout, runPrepare } from './checkouts.ts';
import { runPairCheck, type PairCheck } from './check-runner.ts';
import { scrubbedEnv, stateSub, type NightContext } from './context.ts';
import { AttemptsExhaustedError, GateUnavailableError, RetryableError, WaitingForSonarError } from './errors.ts';
import { connectionWait, growingWait } from './transient.ts';
import { buildTirionTask, earlierFailures, fixManagerInput, parseTaskText, rememberFailure, type ReleaseContext } from './fix-manager.ts';
import { branchExists, changedPaths, commitAll, git, gitSucceeds, isAncestor, putPathsBack, remoteHead } from './git.ts';
import { readTirionResult, type TirionResult } from './tirion-result.ts';
import { branchPrefixOf } from './target.ts';
import { recordWorktree } from './worktrees.ts';
import { slug } from './json.ts';
import { pathViolations } from './paths.ts';
import type { ReleaseSpec } from './planner.ts';
import { gateFailureText } from './sonar.ts';

export type ReleaseOutcome =
  | { status: 'merged'; sha: string; branch: string; attempts: number }
  | { status: 'failed'; reason: string; attempts: number }
  | { status: 'waiting-for-sonarqube'; branch: string; sha: string; attempts: number }
  /** `retryable` is set when a network or provider problem blocked it: it is tried again later. */
  | { status: 'blocked'; reason: string; attempts: number; retryable: boolean };

interface Checkpoint {
  /** The release branch when this release began: the release before it. */
  previousSha?: string;
  /** What Tirion's changes are measured against: the previous release, or for "new" the merge commit. */
  baseSha?: string;
  branch?: string;
  prepared?: boolean;
  attempts: number;
  state: 'idle' | 'solving' | 'solved' | 'failed' | 'passed';
  feedback?: string;
  /** Every failure of this release, newest last (at most 5). Missing in older checkpoints. */
  failures?: string[];
  solvedSha?: string;
  tirionOk?: boolean;
  tirionNote?: string;
  /** Tirion ended its own turn without finishing; the executed checks still decide. */
  tirionUnfinished?: boolean;
  /** The target's quick check, run once on the starting code: it passed (`ready`) or could not be used. Missing: not run yet. */
  quickCheck?: 'ready' | 'not-usable';
  pullRequest?: number;
}

const TAIL = 2500;
const MAX_PUT_BACK_LISTED = 20;

/** Added to the task of a repeated start, after Tirion's answer was cut off. */
/** A quick check slower than this the second time is not offered: a longer silence ends Tirion's session. For tests: NORETURN_QUICK_CHECK_MAX_MS. */
const QUICK_CHECK_MAX_MS = 80_000;

function quickCheckLimitMs(): number {
  const set = Number(process.env.NORETURN_QUICK_CHECK_MAX_MS);
  return Number.isFinite(set) && set > 0 ? set : QUICK_CHECK_MAX_MS;
}

const CUT_OFF_NOTE =
  'An earlier run of this same task was cut off. The working folder may already hold part of the work. Look at `git status` and `git diff` first, then continue from there.';

const TIMED_OUT: TirionResult = { status: 'failed', reason: 'Tirion timed out.' };

interface PathCheck {
  /** The commit to go on with: the corrected one when paths were put back. */
  sha: string;
  changed: string[];
  /** One line naming the files that were put back; it starts every later failure text. */
  putBackLine?: string;
  failure?: string;
}

/**
 * The text for a check that did not say no-break-found. The app's own rate limit is not something Tirion can
 * fix: that check is blocked (tried again later), never failed. Lines about 429 answers are left out of the text.
 */
export function checkFailureText(check: Pick<PairCheck, 'exitCode' | 'result' | 'lines'>): string {
  if (isRateLimitStop(check.result)) {
    throw new RetryableError(`The check could not be completed: the app's own rate limit answered (429). ${check.result.error ?? ''}`);
  }
  const lines = check.lines.filter((line) => !line.includes(RATE_LIMIT_REASON));
  return `noreturn check between the previous release and this one did not say no-break-found (exit ${check.exitCode}):\n${lines.join('\n').slice(0, TAIL)}`;
}

const MAX_ERROR_LINES = 15;
const MAX_ERROR_LINE_CHARS = 300;

/** The lines of the output that hold the word "error": at most 15, no repeats, each cut at 300 characters. */
function errorLinesOf(output: string): string[] {
  const found = new Set<string>();
  for (const line of output.split('\n')) {
    const text = line.trim();
    if (text.toLowerCase().includes('error')) found.add(text.slice(0, MAX_ERROR_LINE_CHARS));
    if (found.size >= MAX_ERROR_LINES) break;
  }
  return [...found];
}

/** The text for a failed build: the error lines first (a long message may lose its file name in the tail), then the tail. */
export function buildFailureText(build: Pick<CommandResult, 'code' | 'stdout' | 'stderr' | 'timedOut'>): string {
  const output = `${build.stderr}\n${build.stdout}`.trim();
  const errors = errorLinesOf(output);
  return [
    `The build command failed (exit ${String(build.code)}${build.timedOut ? ', timed out' : ''}):`,
    ...(errors.length === 0 ? [] : ['Error lines:', ...errors, '']),
    output.slice(-TAIL),
  ].join('\n');
}

function putBackLine(paths: string[]): string {
  const listed = paths.slice(0, MAX_PUT_BACK_LISTED).join(', ');
  const more = paths.length > MAX_PUT_BACK_LISTED ? ` and ${paths.length - MAX_PUT_BACK_LISTED} more` : '';
  return `NoReturn put these files back to their original content, because they may not be changed: ${listed}${more}.`;
}

/** Said in the pull request and in the report for every release that starts from the real new version. */
export const NEW_VERSION_NOTE =
  "The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge.";

export async function ensureReleaseBranch(ctx: NightContext, oldSha: string): Promise<void> {
  if (!(await branchExists(ctx.target.repo, ctx.target.releaseBranch))) {
    await git(ctx.target.repo, ['branch', ctx.target.releaseBranch, oldSha]);
  }
}

async function ensureReleaseWorktree(ctx: NightContext): Promise<string> {
  const dir = stateSub(ctx, 'release-worktree');
  if (!existsSync(path.join(dir, '.git'))) {
    await git(ctx.target.repo, ['worktree', 'prune']);
    rmSync(dir, { recursive: true, force: true });
    await git(ctx.target.repo, ['worktree', 'add', dir, ctx.target.releaseBranch]);
  }
  recordWorktree(ctx, dir);
  return dir;
}

/** One release: Tirion fixes it in a worktree, four executed checks certify it, then it is merged. */
export class ReleaseRun {
  private readonly ctx: NightContext;
  private readonly index: number;
  private readonly spec: ReleaseSpec;
  private readonly info: ReleaseContext;
  private readonly job: string;

  constructor(ctx: NightContext, index: number, spec: ReleaseSpec, info: ReleaseContext) {
    this.ctx = ctx;
    this.index = index;
    this.spec = spec;
    this.info = info;
    this.job = `release-${index}`;
  }

  private cp(): Checkpoint {
    return this.ctx.jobs.get<Checkpoint>(this.job, 'checkpoint') ?? { attempts: 0, state: 'idle' };
  }

  private patch(change: Partial<Checkpoint>): Checkpoint {
    const next = { ...this.cp(), ...change };
    this.ctx.jobs.set(this.job, 'checkpoint', next);
    return next;
  }

  private event(event: string, result?: unknown): void {
    this.ctx.events.append({ job: this.job, event, result });
  }

  /** Every branch this target's loop makes starts with this, so two targets on one repo never meet. */
  private get prefix(): string {
    return branchPrefixOf(this.ctx.target, this.ctx.name);
  }

  private get worktree(): string {
    return stateSub(this.ctx, 'worktrees', `r${this.index}`);
  }

  private async ensureWorktree(): Promise<void> {
    const { target } = this.ctx;
    let cp = this.cp();
    if (cp.previousSha === undefined) {
      cp = this.patch({
        previousSha: await git(target.repo, ['rev-parse', '--verify', `refs/heads/${target.releaseBranch}`]),
        branch: `${this.prefix}/r${this.index}-${slug(this.spec.id)}`,
      });
    }
    const { previousSha, branch } = cp;
    if (previousSha === undefined || branch === undefined) throw new Error('release checkpoint is incomplete');
    if (!existsSync(path.join(this.worktree, '.git'))) {
      await git(target.repo, ['worktree', 'prune']);
      rmSync(this.worktree, { recursive: true, force: true });
      if (await branchExists(target.repo, branch)) await git(target.repo, ['worktree', 'add', this.worktree, branch]);
      else await git(target.repo, ['worktree', 'add', '-b', branch, this.worktree, previousSha]);
    }
    recordWorktree(this.ctx, this.worktree);
    if (cp.baseSha === undefined) cp = this.patch({ baseSha: await this.makeBase(previousSha) });
    if (cp.prepared !== true) {
      await runPrepare(this.ctx, this.worktree);
      this.patch({ prepared: true });
    }
  }

  /**
   * The commit Tirion's changes are measured against. For "new" it is the merge of the real new
   * version into the previous release: git brings in the new version's own code, Tirion only adapts it.
   */
  private async makeBase(previousSha: string): Promise<string> {
    if (this.spec.startFrom !== 'new') return previousSha;
    const { newSha } = this.info;
    // After a crash the merge may already be there: the real state decides.
    if (!(await isAncestor(this.worktree, newSha, 'HEAD'))) {
      try {
        await git(this.worktree, ['merge', '--no-ff', '-X', 'theirs', '-m', `noreturn: merge the new version ${newSha.slice(0, 10)}`, newSha]);
      } catch (error) {
        await gitSucceeds(this.worktree, ['merge', '--abort']);
        throw error;
      }
      this.event('new-version-merged', { newSha });
    }
    return git(this.worktree, ['rev-parse', 'HEAD']);
  }

  /**
   * Runs the target's quick check once, before the first attempt, on the code Tirion starts from. Only a pass is
   * told to Tirion. A failure never blocks the release, and the answer is saved so no later attempt repeats it.
   */
  private async quickCheckFor(): Promise<string | undefined> {
    const { target } = this.ctx;
    const command = target.quickCheck;
    if (command === undefined) return undefined;
    let state = this.cp().quickCheck;
    if (state === undefined) {
      state = await this.measureQuickCheck(command);
      this.patch({ quickCheck: state });
    }
    return state === 'ready' ? command : undefined;
  }

  private async timeQuickCheck(command: string): Promise<{ run: CommandResult; ms: number }> {
    const started = Date.now();
    const run = await runCommand(command, { cwd: this.worktree, env: scrubbedEnv(this.ctx), timeoutMs: this.ctx.target.commandTimeoutMs });
    return { run, ms: Date.now() - started };
  }

  /**
   * Runs the quick check twice: a check may be slow only once (it saves its result for next time). It is offered only
   * when both runs pass and the second one is fast enough, because a command that stays silent too long ends Tirion's session.
   */
  private async measureQuickCheck(command: string): Promise<'ready' | 'not-usable'> {
    const passed = (result: { run: CommandResult }): boolean => !result.run.timedOut && result.run.code === 0;
    const notUsable = (why: string, result: { run: CommandResult; ms: number }): 'not-usable' => {
      const { run } = result;
      const last = `${run.stderr}\n${run.stdout}`.split('\n').map((line) => line.trim()).filter((line) => line !== '').slice(-5).join('\n');
      this.event('quick-check-not-usable', { command, reason: why, timedOut: run.timedOut, exitCode: run.code, ms: result.ms, lastLines: shortText(last, 600) });
      return 'not-usable';
    };
    const first = await this.timeQuickCheck(command);
    if (!passed(first)) return notUsable('it failed', first);
    const second = await this.timeQuickCheck(command);
    if (!passed(second)) return notUsable('it failed the second time', second);
    const limit = quickCheckLimitMs();
    if (second.ms > limit) return notUsable(`too slow: ${second.ms} ms the second time, the limit is ${limit} ms`, second);
    this.event('quick-check-ready', { command, ms: first.ms, secondMs: second.ms });
    return 'ready';
  }

  private async solve(feedbackFromTree: string | undefined): Promise<SolveResult> {
    const { target } = this.ctx;
    const cp = this.cp();
    if (cp.state === 'solved' || cp.state === 'passed') {
      this.event('solve-resumed', { attempt: cp.attempts, sha: cp.solvedSha });
      return { output: { attempt: cp.attempts, sha: cp.solvedSha ?? '', resumed: true } };
    }
    if (cp.attempts >= target.maxAttempts) throw new AttemptsExhaustedError(cp.feedback ?? 'no attempts left');
    const attempt = cp.attempts + 1;
    this.patch({ attempts: attempt, state: 'solving' });
    const feedback = feedbackFromTree ?? cp.feedback;
    const earlier = earlierFailures(cp.failures ?? [], feedback);
    let managerText: string;
    try {
      managerText = parseTaskText(await this.ctx.agents.run('fix-manager', this.job, fixManagerInput(this.spec, attempt, feedback, earlier)), this.spec);
    } catch (error) {
      this.event('fix-manager-unavailable', { error: shortText(String(error), 200) });
      managerText = `${this.spec.title}: ${this.spec.goal}`;
    }
    const quickCheck = await this.quickCheckFor();
    const task = buildTirionTask({
      spec: this.spec,
      managerText,
      allowedPaths: target.allowedPaths,
      feedback,
      earlierFailures: earlier,
      build: target.build,
      ...(quickCheck === undefined ? {} : { quickCheck }),
      context: this.info,
    });
    const result = await this.runTirion(attempt, task);
    const tirionOk = result.status === 'finished';
    const note = result.reason;
    this.event('tirion-end', { attempt, ok: tirionOk, note: tirionOk ? undefined : note });
    // Every attempt is one commit on top of the release's base, so the merge is one clean commit.
    if (cp.baseSha !== undefined) await git(this.worktree, ['reset', '--soft', cp.baseSha]);
    const sha = await commitAll(this.worktree, `noreturn: ${this.spec.title}`);
    this.patch({ state: 'solved', solvedSha: sha, tirionOk, tirionNote: tirionOk ? '' : note, tirionUnfinished: result.status === 'unfinished' });
    return { output: { attempt, sha } };
  }

  /**
   * Runs Tirion. A cut-off answer is an interruption, not a failed attempt: it is not counted, the run waits
   * (a usage limit long, a lost connection short) and starts again, told that earlier work may be in the folder.
   */
  private async runTirion(attempt: number, task: string): Promise<TirionResult> {
    const { target } = this.ctx;
    const seconds = target.tirion.timeoutSeconds;
    for (let waits = 0; ; waits += 1) {
      this.event('tirion-start', { attempt, wait: waits });
      const run = await runCommand(target.tirion.command, {
        args: [
          ...target.tirion.args,
          '--prompt',
          waits === 0 ? task : `${task}\n\n${CUT_OFF_NOTE}`,
          '--timeout',
          String(seconds),
          '--format',
          'result-json',
          '--prompt-permission-mode',
          'fail-on-ask',
        ],
        cwd: this.worktree,
        env: scrubbedEnv(this.ctx),
        timeoutMs: (seconds + 120) * 1000,
      });
      const result = run.timedOut ? TIMED_OUT : readTirionResult(run.code, run.stdout, run.stderr);
      if (result.status !== 'interrupted') return result;
      this.patch({ attempts: attempt - 1, state: 'idle' });
      if (waits >= target.usageLimit.maxWaits) {
        this.event('tirion-gave-up', { attempt, kind: result.kind, reason: result.reason });
        throw new RetryableError(`Tirion kept losing its connection or hitting a usage limit: ${result.reason}`);
      }
      const waitMs = result.kind === 'usage-limit' ? growingWait(target.usageLimit.waitMs, waits) : connectionWait(waits);
      this.event('tirion-interrupted', { attempt, kind: result.kind, waitMs, reason: result.reason });
      await this.ctx.sleep(waitMs);
      this.patch({ attempts: attempt, state: 'solving' });
    }
  }

  private fail(evidence: string): CertifyResult {
    const cp = this.cp();
    const known = cp.failures ?? (cp.feedback === undefined ? [] : [cp.feedback]);
    this.patch({ state: 'failed', feedback: evidence, failures: rememberFailure(known, evidence) });
    this.event('certify-failed', { evidence: shortText(evidence, 600) });
    return { verdict: 'fail', evidence, certificateKind: 'execute' };
  }

  /** Four executed checks, in order. No model takes part in any of them. */
  private async certify(): Promise<CertifyResult> {
    const { target } = this.ctx;
    const cp = this.cp();
    if (cp.state === 'passed') return { verdict: 'pass', evidence: 'already certified', certificateKind: 'execute' };
    const { previousSha, baseSha, solvedSha, branch } = cp;
    if (previousSha === undefined || baseSha === undefined || solvedSha === undefined || branch === undefined) {
      return this.fail('The release has no commit to check.');
    }
    // An unfinished run (Tirion ended its own turn) is judged by the same checks as a finished one.
    const unfinished = cp.tirionOk === false && cp.tirionUnfinished === true;
    if (cp.tirionOk === false && !unfinished) return this.fail(`Tirion did not finish. ${cp.tirionNote ?? ''}`);
    const ownReason = unfinished ? `Tirion did not finish its own work (${cp.tirionNote ?? ''}). The executed checks decide.` : undefined;

    // a. only allowed paths changed; a path that is not allowed is put back, and the corrected commit goes on
    const paths = await this.checkPaths(baseSha, solvedSha);
    const { changed, sha } = paths;
    const fail = (text: string): CertifyResult =>
      this.fail([paths.putBackLine, ownReason, text].filter((line) => line !== undefined).join('\n'));
    if (paths.failure !== undefined) return fail(paths.failure);
    // A "new" release may need no change at all: the real new version can already work with the release before it.
    // An unfinished run that changed nothing has nothing for the checks to judge.
    if (changed.length === 0 && (unfinished || this.spec.startFrom !== 'new')) return fail('No file was changed. The release needs a code change.');
    this.event('certify-paths-ok', { changed });
    if (unfinished) this.event('tirion-unfinished', { reason: cp.tirionNote, changed });

    // b. the build passes
    const build = await runCommand(target.build, { cwd: this.worktree, env: scrubbedEnv(this.ctx), timeoutMs: target.commandTimeoutMs });
    if (build.timedOut || build.code !== 0) {
      return fail(buildFailureText(build));
    }
    this.event('certify-build-ok');

    // c. no break between the previous release and this one
    const previous = await ensureCheckout(this.ctx, previousSha);
    const check = await runPairCheck(this.ctx, `r${this.index}-a${cp.attempts}`, previous, this.worktree);
    if (check.exitCode !== 0 || check.result.answer !== 'no-break-found') {
      return fail(checkFailureText(check));
    }
    this.event('certify-check-ok', { answer: check.result.answer });

    // d. the SonarQube gate for the pull request
    if (changed.length === 0) {
      // Everything in this release came in through the merge, and the merge is not ours to judge.
      this.event('gate-skipped', { reason: 'Tirion changed nothing after the merge, so there is nothing of ours for SonarQube to judge.' });
      this.patch({ state: 'passed', feedback: undefined });
      return { verdict: 'pass', evidence: 'paths, build and check passed; Tirion changed nothing', certificateKind: 'execute' };
    }
    if (!target.publish) {
      this.event('waiting-for-sonarqube', { branch, sha });
      throw new WaitingForSonarError('Waiting for SonarQube: publish is off, so nothing was pushed and nothing is merged.');
    }
    const failure = await this.gate(branch, sha, previousSha, baseSha);
    if (failure !== undefined) return fail(failure);
    this.patch({ state: 'passed', feedback: undefined });
    const evidence = 'paths, build, check and SonarQube gate all passed';
    return { verdict: 'pass', evidence: unfinished ? `${evidence}; Tirion itself did not finish its own turn` : evidence, certificateKind: 'execute' };
  }

  /** Looks at the paths of the attempt's commit. Paths that are not allowed are put back and the single commit is made again. */
  private async checkPaths(baseSha: string, solvedSha: string): Promise<PathCheck> {
    const { allowedPaths } = this.ctx.target;
    let sha = solvedSha;
    let changed = await changedPaths(this.worktree, baseSha, sha);
    let bad = pathViolations(changed, allowedPaths);
    let line: string | undefined;
    if (bad.length > 0) {
      const paths = bad.map((violation) => violation.path);
      sha = await putPathsBack(this.worktree, baseSha, paths, `noreturn: ${this.spec.title}`);
      this.patch({ solvedSha: sha });
      this.event('paths-put-back', { paths });
      line = putBackLine(paths);
      changed = await changedPaths(this.worktree, baseSha, sha);
      bad = pathViolations(changed, allowedPaths);
    }
    const failure = bad.length === 0 ? undefined : `These changed paths are not allowed. Revert them:\n${bad.map((v) => `- ${v.path} ${v.reason}`).join('\n')}`;
    return { sha, changed, ...(line === undefined ? {} : { putBackLine: line }), ...(failure === undefined ? {} : { failure }) };
  }

  /** Nothing outside the allowed paths may reach a push, whatever happened before. */
  private async assertOnlyAllowedPaths(baseSha: string, sha: string): Promise<void> {
    const bad = pathViolations(await changedPaths(this.worktree, baseSha, sha), this.ctx.target.allowedPaths);
    if (bad.length > 0) throw new CouldNotTestError(`Refusing to push: the commit still changes paths that are not allowed: ${bad.map((v) => v.path).join(', ')}`);
  }

  /** Pushes a branch of ours. It is rewritten per attempt, so it is pushed with a lease on what we saw. */
  private async pushBranch(branch: string, sha: string): Promise<void> {
    const { target } = this.ctx;
    const published = await remoteHead(target.repo, target.remote, branch);
    if (published === sha) return;
    const lease = published === undefined ? [] : [`--force-with-lease=refs/heads/${branch}:${published}`];
    await git(target.repo, ['push', ...lease, target.remote, `${sha}:refs/heads/${branch}`]);
    this.event('pushed', { branch });
  }

  /** Returns the failure text, or undefined when the gate is OK. */
  private async gate(branch: string, sha: string, previousSha: string, baseSha: string): Promise<string | undefined> {
    const { target, prs, sonar } = this.ctx;
    await this.assertOnlyAllowedPaths(baseSha, sha);
    // The pull request is opened against a branch that must exist on the remote. For a "new" release it is
    // the merge commit, pushed as `<branchPrefix>/r<N>-base`, so SonarQube judges exactly what Tirion wrote.
    const isNew = this.spec.startFrom === 'new';
    const base = isNew ? `${this.prefix}/r${this.index}-base` : target.releaseBranch;
    if (isNew) await this.pushBranch(base, baseSha);
    else if ((await remoteHead(target.repo, target.remote, base)) === undefined) await this.pushBranch(base, previousSha);
    await this.pushBranch(branch, sha);
    // The real state decides: a pull request that already exists is never opened again.
    let pr = await prs.find(branch);
    if (pr === undefined) {
      pr = await prs.create({
        branch,
        base,
        title: `noreturn: ${this.spec.title}`,
        body: `Release ${this.index} of the NoReturn plan.\n\nGoal: ${this.spec.goal}\n\nUndo: ${this.spec.undo}${isNew ? `\n\n${NEW_VERSION_NOTE}` : ''}`,
      });
      this.event('pull-request-opened', { number: pr.number, url: pr.url });
    } else if (this.cp().pullRequest !== pr.number) {
      this.event('pull-request-found', { number: pr.number, url: pr.url });
    }
    this.patch({ pullRequest: pr.number });
    const result = await sonar.gate({ pullRequest: pr.number, branch, sha });
    this.event('sonar-gate', { status: result.status, detail: result.detail, conditions: result.conditions });
    if (result.passed) return undefined;
    if (result.status !== 'ERROR' && result.status !== 'WARN') {
      throw new GateUnavailableError(`SonarQube gave no usable answer (${result.status}): ${result.detail}`);
    }
    const issues = await sonar.openIssues({ pullRequest: pr.number, branch, sha });
    return gateFailureText(result, issues);
  }

  private async merge(): Promise<string> {
    const { target } = this.ctx;
    const { solvedSha, branch } = this.cp();
    if (solvedSha === undefined || branch === undefined) throw new Error('nothing to merge');
    // The real state decides: a release branch that already holds the commit is not merged again.
    if (!(await isAncestor(target.repo, solvedSha, target.releaseBranch))) {
      const dir = await ensureReleaseWorktree(this.ctx);
      await git(dir, ['merge', '--ff-only', branch]);
      this.event('merged', { sha: solvedSha });
    }
    const head = await git(target.repo, ['rev-parse', '--verify', `refs/heads/${target.releaseBranch}`]);
    if (target.publish && (await remoteHead(target.repo, target.remote, target.releaseBranch)) !== head) {
      await git(target.repo, ['push', target.remote, `${target.releaseBranch}:refs/heads/${target.releaseBranch}`]);
    }
    return solvedSha;
  }

  async run(): Promise<ReleaseOutcome> {
    try {
      await this.ensureWorktree();
      const tree = await runVerifiedTaskTree(this.spec.goal, {
        maxDepth: 0,
        maxAttemptsPerNode: this.ctx.target.maxAttempts,
        deadRouteThreshold: this.ctx.target.maxAttempts,
        solve: (_node, context) => this.solve(context.feedback),
        certify: () => this.certify(),
        decompose: () => Promise.resolve({ subgoals: [] }),
        onEvent: (event) => this.event(`tree-${event.kind}`, { verdict: event.verdict, attempt: event.attempt }),
      });
      const cp = this.cp();
      if (!tree.verified) {
        return { status: 'failed', reason: cp.feedback ?? tree.reason ?? 'not verified', attempts: cp.attempts };
      }
      const sha = await this.merge();
      return { status: 'merged', sha, branch: cp.branch ?? '', attempts: cp.attempts };
    } catch (error) {
      const cp = this.cp();
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof WaitingForSonarError) {
        return { status: 'waiting-for-sonarqube', branch: cp.branch ?? '', sha: cp.solvedSha ?? '', attempts: cp.attempts };
      }
      if (error instanceof AttemptsExhaustedError) return { status: 'failed', reason: message, attempts: cp.attempts };
      if (error instanceof CouldNotTestError) {
        return { status: 'blocked', reason: message, attempts: cp.attempts, retryable: error instanceof RetryableError };
      }
      throw error;
    }
  }
}
