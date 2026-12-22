import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { runVerifiedTaskTree, type CertifyResult, type SolveResult } from '@future-agi/omega-core';
import { CouldNotTestError } from '../errors.ts';
import { runCommand, type CommandResult } from '../lab/process.ts';
import { shortText } from '../util/text.ts';
import { ensureCheckout, runPrepare } from './checkouts.ts';
import { runPairCheck } from './check-runner.ts';
import { scrubbedEnv, stateSub, type NightContext } from './context.ts';
import { AttemptsExhaustedError, GateUnavailableError, RetryableError, WaitingForSonarError } from './errors.ts';
import { growingWait, isTransientText } from './transient.ts';
import { buildTirionTask, fixManagerInput, parseTaskText, type ReleaseContext } from './fix-manager.ts';
import { branchExists, changedPaths, commitAll, git, gitSucceeds, isAncestor, remoteHead } from './git.ts';
import { branchPrefixOf } from './target.ts';
import { recordWorktree } from './worktrees.ts';
import { slug } from './json.ts';
import { pathViolations } from './paths.ts';
import type { ReleaseSpec } from './planner.ts';
import type { SonarIssue } from './sonar.ts';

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
  solvedSha?: string;
  tirionOk?: boolean;
  tirionNote?: string;
  pullRequest?: number;
}

const TAIL = 2500;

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

function issueLines(issues: SonarIssue[]): string {
  if (issues.length === 0) return 'No open issues could be read.';
  return issues
    .map((issue) => `- [${issue.severity}] ${issue.rule} ${issue.component}${issue.line === undefined ? '' : `:${issue.line}`}: ${issue.message}`)
    .join('\n');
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
    let managerText: string;
    try {
      managerText = parseTaskText(await this.ctx.agents.run('fix-manager', this.job, fixManagerInput(this.spec, attempt, feedback)), this.spec);
    } catch (error) {
      this.event('fix-manager-unavailable', { error: shortText(String(error), 200) });
      managerText = `${this.spec.title}: ${this.spec.goal}`;
    }
    const task = buildTirionTask({ spec: this.spec, managerText, allowedPaths: target.allowedPaths, feedback, context: this.info });
    const seconds = target.tirion.timeoutSeconds;
    let run: CommandResult;
    for (let waits = 0; ; waits += 1) {
      this.event('tirion-start', { attempt, wait: waits });
      run = await runCommand(target.tirion.command, {
        args: [...target.tirion.args, '--prompt', task, '--timeout', String(seconds), '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask'],
        cwd: this.worktree,
        env: scrubbedEnv(this.ctx),
        timeoutMs: (seconds + 120) * 1000,
      });
      const output = `${run.stderr} ${run.stdout}`.slice(-2000);
      // A usage limit or a lost connection is not the work's failure: the attempt is not counted.
      if (run.timedOut || run.code === 0 || !isTransientText(output)) break;
      const reason = shortText(output.slice(-300), 200);
      this.patch({ attempts: attempt - 1, state: 'idle' });
      if (waits >= target.usageLimit.maxWaits) {
        this.event('tirion-gave-up', { attempt, reason });
        throw new RetryableError(`Tirion kept losing its connection or hitting a usage limit: ${reason}`);
      }
      const waitMs = growingWait(target.usageLimit.waitMs, waits);
      this.event('tirion-interrupted', { attempt, waitMs, reason });
      await this.ctx.sleep(waitMs);
      this.patch({ attempts: attempt, state: 'solving' });
    }
    const tirionOk = !run.timedOut && run.code === 0;
    const note = run.timedOut ? 'Tirion timed out.' : `Tirion exited with code ${String(run.code)}: ${shortText(`${run.stderr} ${run.stdout}`.slice(-400), 300)}`;
    this.event('tirion-end', { attempt, ok: tirionOk, note: tirionOk ? undefined : note });
    // Every attempt is one commit on top of the release's base, so the merge is one clean commit.
    if (cp.baseSha !== undefined) await git(this.worktree, ['reset', '--soft', cp.baseSha]);
    const sha = await commitAll(this.worktree, `noreturn: ${this.spec.title}`);
    this.patch({ state: 'solved', solvedSha: sha, tirionOk, tirionNote: tirionOk ? '' : note });
    return { output: { attempt, sha } };
  }

  private fail(evidence: string): CertifyResult {
    this.patch({ state: 'failed', feedback: evidence });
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
    if (cp.tirionOk === false) return this.fail(`Tirion did not finish. ${cp.tirionNote ?? ''}`);

    // a. only allowed paths changed
    const changed = await changedPaths(this.worktree, baseSha, solvedSha);
    // A "new" release may need no change at all: the real new version can already work with the release before it.
    if (changed.length === 0 && this.spec.startFrom !== 'new') return this.fail('No file was changed. The release needs a code change.');
    const bad = pathViolations(changed, target.allowedPaths);
    if (bad.length > 0) {
      return this.fail(`These changed paths are not allowed. Revert them:\n${bad.map((v) => `- ${v.path} ${v.reason}`).join('\n')}`);
    }
    this.event('certify-paths-ok', { changed });

    // b. the build passes
    const build = await runCommand(target.build, { cwd: this.worktree, env: scrubbedEnv(this.ctx), timeoutMs: target.commandTimeoutMs });
    if (build.timedOut || build.code !== 0) {
      const tail = `${build.stderr}\n${build.stdout}`.trim().slice(-TAIL);
      return this.fail(`The build command failed (exit ${String(build.code)}${build.timedOut ? ', timed out' : ''}):\n${tail}`);
    }
    this.event('certify-build-ok');

    // c. no break between the previous release and this one
    const previous = await ensureCheckout(this.ctx, previousSha);
    const check = await runPairCheck(this.ctx, `r${this.index}-a${cp.attempts}`, previous, this.worktree);
    if (check.exitCode !== 0 || check.result.answer !== 'no-break-found') {
      return this.fail(`noreturn check between the previous release and this one did not say no-break-found (exit ${check.exitCode}):\n${check.lines.join('\n').slice(0, TAIL)}`);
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
      this.event('waiting-for-sonarqube', { branch, sha: solvedSha });
      throw new WaitingForSonarError('Waiting for SonarQube: publish is off, so nothing was pushed and nothing is merged.');
    }
    const failure = await this.gate(branch, solvedSha, previousSha, baseSha);
    if (failure !== undefined) return this.fail(failure);
    this.patch({ state: 'passed', feedback: undefined });
    return { verdict: 'pass', evidence: 'paths, build, check and SonarQube gate all passed', certificateKind: 'execute' };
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
      this.event('pull-request-opened', { number: pr.number });
    }
    this.patch({ pullRequest: pr.number });
    const result = await sonar.gate({ pullRequest: pr.number, branch, sha });
    this.event('sonar-gate', { status: result.status, detail: result.detail });
    if (result.passed) return undefined;
    if (result.status !== 'ERROR' && result.status !== 'WARN') {
      throw new GateUnavailableError(`SonarQube gave no usable answer (${result.status}): ${result.detail}`);
    }
    const issues = await sonar.openIssues({ pullRequest: pr.number, branch, sha });
    return `The SonarQube quality gate is ${result.status} for the pull request. Open issues:\n${issueLines(issues)}`;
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
