import path from 'node:path';
import type { Redactor } from '../result/redact.ts';
import { describeError } from '../util/text.ts';
import type { EventLog } from './events.ts';
import { isRecord } from './json.ts';
import { createGhClient, type GhSettings, type GhClient } from './pull-requests.ts';
import { parsePushAddress, repositoryKey } from './remote-repo.ts';
import { loadPageInput } from './report-files.ts';
import { httpsUrl } from './report-format.ts';
import { renderReportIssue, type IssueText } from './report-markdown.ts';
import type { PageInput } from './report-model.ts';
import { readJsonSync, writeJsonSync } from './state.ts';
import type { Target } from './target.ts';

/** An issue on GitHub. */
export interface IssueRef {
  number: number;
  url: string;
}

export interface IssueOutcome extends IssueRef {
  /** False when an issue that was opened earlier was updated. */
  created: boolean;
}

/** The issues of one repository. A fake stands in for it in tests. */
export interface Issues {
  create(text: IssueText): Promise<IssueRef>;
  update(ref: IssueRef, text: IssueText): Promise<void>;
}

/** Where the numbers of the opened issues are kept, one per repository. */
const SAVED_FILE = 'report-issue.json';
const ISSUE_URL = /(https:\/\/\S+\/issues\/\d+)$/;

function readSaved(stateDir: string): Record<string, IssueRef> {
  const value = readJsonSync(path.join(stateDir, SAVED_FILE));
  const saved: Record<string, IssueRef> = {};
  if (!isRecord(value)) return saved;
  for (const [key, item] of Object.entries(value)) {
    if (isRecord(item) && typeof item.number === 'number' && typeof item.url === 'string') saved[key] = { number: item.number, url: item.url };
  }
  return saved;
}

/** The issue is told by the number in its address. The text goes in through standard input, not the command line. */
export function createGhIssues(client: GhClient): Issues {
  return {
    async create({ title, body }) {
      // One try only: a create that is repeated after a timeout could open a second issue.
      const result = await client.run(['issue', 'create', '--title', title, '--body-file', '-'], body);
      if (result.failure !== undefined) throw new Error(result.failure.message);
      const url = httpsUrl(ISSUE_URL.exec(result.stdout.trim().split('\n').at(-1) ?? '')?.[1]);
      const number = Number(url?.split('/').at(-1));
      if (url === undefined || !Number.isInteger(number)) throw new Error('gh issue create did not print the address of the issue');
      return { number, url };
    },
    async update({ number }, { title, body }) {
      await client.call(['issue', 'edit', String(number), '--title', title, '--body-file', '-'], body);
    },
  };
}

/** Opens the issue of a repository, or updates the one kept in the state folder. The number is kept as soon as it is known. */
export async function sendIssue(stateDir: string, key: string, issues: Issues, text: IssueText): Promise<IssueOutcome> {
  const saved = readSaved(stateDir);
  const known = saved[key];
  if (known !== undefined) {
    await issues.update(known, text);
    return { ...known, created: false };
  }
  const ref = await issues.create(text);
  writeJsonSync(path.join(stateDir, SAVED_FILE), { ...saved, [key]: ref });
  return { ...ref, created: true };
}

/** Only the targets that may be in this issue: the events of other targets are left out. */
function restrictTo(input: PageInput, names: string[]): PageInput {
  return {
    ...input,
    events: input.events.filter((event) => event.target === undefined || names.includes(event.target)),
    targets: input.targets.filter((target) => names.includes(target.name)),
  };
}

/** A repository without a GitHub address (a plain path) has no `--repo`. */
const repoArgsOf = (key: string): string[] => (key.startsWith('local:') ? [] : ['--repo', key]);

/** `HOST/OWNER/NAME` for `https://github.com/owner/name`. */
export function keyOfAddress(address: string): string {
  const found = parsePushAddress(address);
  if (found?.kind !== 'hosted') throw new Error(`${address} is not the address of a repository, such as https://github.com/owner/name.`);
  return found.repo;
}

export interface Destination {
  key: string;
  gh: GhSettings;
  /** The targets in this issue; undefined: every target of the state folder. */
  names?: string[];
}

export interface IssueContext {
  stateDir: string;
  redactor: Redactor;
  env: NodeJS.ProcessEnv;
  sleep: (ms: number) => Promise<void>;
  /** Replaces the real `gh`; for tests. */
  issues?: Issues;
}

/** Builds the report from the state folder, hides secrets, and opens or updates the issue of the repository. Throws when that fails. */
export async function sendReportIssue(context: IssueContext, { key, gh, names }: Destination): Promise<IssueOutcome> {
  const repoUrl = key.startsWith('local:') ? undefined : `https://${key}`;
  const input = loadPageInput(context.stateDir, repoUrl === undefined ? {} : { repoUrl });
  const { title, body } = renderReportIssue(names === undefined ? input : restrictTo(input, names));
  const text = { title: context.redactor.redact(title), body: context.redactor.redact(body) };
  const issues = context.issues ?? createGhIssues(createGhClient(gh, () => Promise.resolve(repoArgsOf(key)), context.env, context.sleep));
  return sendIssue(context.stateDir, key, issues, text);
}

export interface RunIssues extends IssueContext {
  events: EventLog;
  log: (line: string) => void;
  /** The targets of this run that asked for an issue, by name. */
  targets: Map<string, Target>;
}

function failed(run: RunIssues, subject: string, error: unknown): void {
  const reason = run.redactor.redact(describeError(error));
  run.events.append({ job: 'issue', event: 'report-issue-failed', result: { subject, reason } });
  run.log(`Could not send the report as an issue (${subject}): ${reason}`);
}

async function sendGroup(run: RunIssues, key: string, target: Target, names: string[]): Promise<void> {
  try {
    const gh = { gh: target.gh, cwd: target.repo, retry: target.retry };
    const done = await sendReportIssue(run, { key, gh, names });
    run.events.append({ job: 'issue', event: done.created ? 'report-issue-opened' : 'report-issue-updated', result: { number: done.number, url: done.url, repo: key } });
    run.log(`Report issue ${done.created ? 'opened' : 'updated'}: ${done.url}`);
  } catch (error) {
    failed(run, key, error);
  }
}

/** The targets that share a repository, in the order they were given. A target whose repository cannot be read fails alone. */
async function groupByRepository(run: RunIssues): Promise<Map<string, { target: Target; names: string[] }>> {
  const groups = new Map<string, { target: Target; names: string[] }>();
  for (const [name, target] of run.targets) {
    try {
      const key = await repositoryKey(target);
      const group = groups.get(key) ?? { target, names: [] };
      group.names.push(name);
      groups.set(key, group);
    } catch (error) {
      failed(run, name, error);
    }
  }
  return groups;
}

/** At the end of a run: one issue for each repository, whatever the targets there are. Never throws, and never changes the result of the run. */
export async function sendRunIssues(run: RunIssues): Promise<void> {
  try {
    for (const [key, { target, names }] of await groupByRepository(run)) await sendGroup(run, key, target, names);
  } catch (error) {
    failed(run, 'the report', error);
  }
}
