import path from 'node:path';
import type { Redactor } from '../result/redact.ts';
import type { AgentRunner } from './agent-runner.ts';
import type { EventLog } from './events.ts';
import type { PullRequests } from './pull-requests.ts';
import type { SonarGate } from './sonar.ts';
import type { Facts, JobStore } from './state.ts';
import type { Target } from './target.ts';

export interface NightContext {
  target: Target;
  /** The target's own name; its state lives in `stateDir`, under the shared `--state` folder. */
  name: string;
  stateDir: string;
  jobs: JobStore;
  facts: Facts;
  events: EventLog;
  redactor: Redactor;
  agents: AgentRunner;
  prs: PullRequests;
  sonar: SonarGate;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

export function stateSub(ctx: NightContext, ...parts: string[]): string {
  return path.join(ctx.stateDir, ...parts);
}

/** The environment for commands run in the target repo: the SonarQube and GitHub tokens stay out of it. */
export function scrubbedEnv(ctx: NightContext): NodeJS.ProcessEnv {
  const env = { ...process.env, ...ctx.target.tirion.env };
  const hidden = new Set(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN']);
  if (ctx.target.sonar.kind === 'sonarcloud') hidden.add(ctx.target.sonar.tokenEnv);
  for (const name of hidden) delete env[name];
  return env;
}
