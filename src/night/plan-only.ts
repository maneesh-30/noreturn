import { accessSync, constants, existsSync } from 'node:fs';
import path from 'node:path';
import { runCommand } from '../lab/process.ts';
import type { ExitCode } from '../result/build.ts';
import { resolveInside } from '../util/safe-path.ts';
import { describeError } from '../util/text.ts';
import { gitBinary } from '../util/git-binary.ts';
import { resolveCommit } from './git.ts';
import { realFreeGb, spaceFolder } from './disk.ts';
import { branchPrefixOf, claimBranchPrefix, loadTarget, type Target } from './target.ts';
import { pushRepository } from './remote-repo.ts';
import { targetNames } from './run.ts';
import type { NightOptions } from './run.ts';

interface Line {
  ok: boolean;
  text: string;
}

/** Where a program is: its own path when it has a folder part, else the first folder on `PATH` that holds it. */
export function findTool(command: string): string | undefined {
  const isExecutable = (file: string): boolean => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (command.includes('/')) return isExecutable(command) ? path.resolve(command) : undefined;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const file = path.join(dir, command);
    if (isExecutable(file)) return file;
  }
  return undefined;
}

function steps(target: Target): string[] {
  return [
    `1. map: the Mapper reads the differences in ${target.mapPaths.length === 0 ? '(no map.paths)' : target.mapPaths.join(', ')} and proposes extra requests and checks; only proposals that pass the config parser and pass on one version alone are kept.`,
    '2. baseline: noreturn check between the old and the new version.',
    `3. plan: the Planner makes at most ${target.maxReleases} releases; each starts from "previous" or "new", the last one from "new".`,
    `4. each release: a worktree on its own branch (a "new" release first merges the new version with git merge --no-ff -X theirs), then Tirion (at most ${target.maxAttempts} attempts, ${target.tirion.timeoutSeconds}s each), then four executed checks: allowed paths, the build command, noreturn check against the release before, the SonarQube gate.`,
    target.publish
      ? `5. publish is ON: branches are pushed to ${target.remote}, pull requests opened with ${target.gh.command}, and merged only after the gate is OK.`
      : '5. publish is OFF: nothing is pushed or merged; each release stops at "waiting for SonarQube".',
    `6. final: the new version's commit must be part of ${target.releaseBranch}; the files that differ from it are listed; every step of the path is checked.`,
    '7. report: written from recorded facts only.',
  ];
}

async function repositoryLine(target: Target): Promise<Line> {
  try {
    const found = await pushRepository(target);
    if (found.kind === 'hosted') return { ok: true, text: `pull requests go to ${found.repo} (remote ${target.remote})` };
    return { ok: true, text: `pull requests: remote ${target.remote} is a local path, so gh gets no --repo` };
  } catch (error) {
    return { ok: false, text: `pull requests: ${describeError(error)}` };
  }
}

async function targetLines(target: Target, stateDir: string | undefined): Promise<Line[]> {
  const lines: Line[] = [];
  const tool = (label: string, command: string): void => {
    const where = findTool(command);
    lines.push({ ok: where !== undefined, text: where === undefined ? `${label}: "${command}" was not found` : `${label}: ${where}` });
  };
  try {
    const git = gitBinary();
    lines.push({ ok: true, text: `git: ${git}` });
  } catch (error) {
    lines.push({ ok: false, text: `git: ${describeError(error)}` });
  }
  for (const [label, ref] of [['old version', target.oldRef], ['new version', target.newRef]] as const) {
    try {
      lines.push({ ok: true, text: `${label}: ${ref} is ${(await resolveCommit(target.repo, ref)).slice(0, 10)}` });
    } catch (error) {
      lines.push({ ok: false, text: `${label}: ${ref} cannot be resolved (${describeError(error)})` });
    }
  }
  lines.push({
    ok: existsSync(target.checkConfig),
    text: existsSync(target.checkConfig) ? `check config: ${target.checkConfig}` : `check config: ${target.checkConfig} does not exist`,
  });
  tool('tirion', target.tirion.command);
  if (target.provider.kind === 'claude-cli') {
    tool('claude', target.provider.command);
    lines.push({ ok: true, text: 'claude sign-in: not checked (it can only be tested by asking the model)' });
  }
  if (target.publish) {
    tool('gh', target.gh.command);
    lines.push(await repositoryLine(target));
    const auth = await runCommand(target.gh.command, { args: [...target.gh.args, 'auth', 'status'], cwd: target.repo, env: process.env, timeoutMs: 30_000 });
    lines.push({ ok: !auth.timedOut && auth.code === 0, text: `gh sign-in: ${!auth.timedOut && auth.code === 0 ? 'signed in' : 'not signed in (gh auth status failed)'}` });
    if (target.sonar.kind === 'sonarcloud') {
      // The token is optional: a public project can be read without it, so a missing one is not a problem.
      const set = (process.env[target.sonar.tokenEnv] ?? '') !== '';
      lines.push({ ok: true, text: `SonarQube token: ${target.sonar.tokenEnv} is ${set ? 'set' : 'not set; fine for a public project'}` });
    }
  } else {
    lines.push({ ok: true, text: 'gh and SonarQube: not needed while publish is off' });
  }
  const free = realFreeGb(spaceFolder(target, stateDir ?? process.cwd()));
  const enough = target.minFreeGb === 0 || free >= target.minFreeGb;
  lines.push({
    ok: enough,
    text: `free disk${target.freeSpacePath === undefined ? '' : ` at ${target.freeSpacePath}`}: ${free.toFixed(1)} GB${target.minFreeGb > 0 ? ` (this target needs ${target.minFreeGb} GB)` : ' (no minimum set)'}`,
  });
  return lines;
}

/** `noreturn night --plan-only`: prints the steps and checks tools, sign-ins and free space. It changes nothing. */
export async function planOnly(options: NightOptions): Promise<ExitCode> {
  let ok = true;
  try {
    const stateDir = options.stateDir === undefined ? undefined : resolveInside(options.stateRoot ?? process.cwd(), options.stateDir, '--state');
    if (options.targetPaths.length === 0) throw new Error('At least one --target is required.');
    options.log('Plan only: nothing is changed, started or pushed.');
    const names = targetNames(options.targetPaths);
    const claims = new Map<string, string>();
    for (const [index, file] of options.targetPaths.entries()) {
      const name = names[index] ?? `target-${index + 1}`;
      options.log('');
      options.log(`Target file: ${file}`);
      let target: Target;
      try {
        target = await loadTarget(file);
      } catch (error) {
        ok = false;
        options.log(`  PROBLEM  the target file cannot be used: ${describeError(error)}`);
        continue;
      }
      options.log(`  repo ${target.repo}, ${target.oldRef} -> ${target.newRef}, release branch ${target.releaseBranch}`);
      const clash = claimBranchPrefix(claims, target, name);
      if (clash !== undefined) {
        ok = false;
        options.log(`  PROBLEM  ${clash}`);
      }
      options.log(`  branches: ${branchPrefixOf(target, name)}/r<N>-...`);
      options.log('  Steps:');
      for (const step of steps(target)) options.log(`    ${step}`);
      options.log('  Checks:');
      for (const line of await targetLines(target, stateDir)) {
        if (!line.ok) ok = false;
        options.log(`    ${line.ok ? 'ok     ' : 'PROBLEM'}  ${line.text}`);
      }
    }
  } catch (error) {
    options.log(`Could not make the plan: ${describeError(error)}`);
    return 2;
  }
  options.log('');
  options.log(ok ? 'Everything needed was found.' : 'Something is missing: see the lines marked PROBLEM.');
  return ok ? 0 : 2;
}
