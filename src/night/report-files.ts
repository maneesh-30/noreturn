import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Redactor } from '../result/redact.ts';
import { parseEvents, type LogEvent } from './report-events.ts';
import type { PageInput } from './report-model.ts';
import { renderReportPage } from './report-page.ts';
import type { TargetData } from './report-targets.ts';
import { NOT_TESTED } from './reporter.ts';
import { Facts, readJsonSync } from './state.ts';

/** What may be set from outside when the page is made. */
export type PageExtras = Pick<PageInput, 'repoUrl' | 'timeZone' | 'now'>;

const isName = (name: string): boolean => name !== '' && name !== '.' && name !== '..' && path.basename(name) === name && !name.includes('\\');

/** The targets of a run in the order they were given, then any other that has events. */
function targetNamesOf(events: LogEvent[]): string[] {
  const names: string[] = [];
  const add = (name: unknown): void => {
    if (typeof name === 'string' && isName(name) && !names.includes(name)) names.push(name);
  };
  for (const event of events) {
    if (event.event === 'process-start' && Array.isArray(event.result.targets)) (event.result.targets as unknown[]).forEach(add);
  }
  for (const event of events) add(event.target);
  return names;
}

function readJobs(dir: string): Record<string, unknown> {
  const jobs: Record<string, unknown> = {};
  if (!existsSync(dir)) return jobs;
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.json')) jobs[file.slice(0, -'.json'.length)] = readJsonSync(path.join(dir, file));
  }
  return jobs;
}

function readTarget(stateDir: string, name: string): TargetData {
  const dir = path.join(stateDir, 'targets', name);
  return { name, facts: new Facts(dir).list(), jobs: readJobs(path.join(dir, 'jobs')) };
}

/** Reads a state folder: `events.jsonl`, and for each target its `facts.json` and `jobs/*.json`. Changes nothing. */
export function loadPageInput(stateDir: string, extras: PageExtras = {}): PageInput {
  const file = path.join(stateDir, 'events.jsonl');
  const events = existsSync(file) ? parseEvents(readFileSync(file, 'utf8')) : [];
  return { events, targets: targetNamesOf(events).map((name) => readTarget(stateDir, name)), notTested: NOT_TESTED, ...extras };
}

/** Writes `report.html` in one rename, with the same redaction as `report.md`. Returns its path. */
export function writeReportPage(stateDir: string, redactor: Redactor, extras: PageExtras = {}): string {
  const html = redactor.redact(renderReportPage(loadPageInput(stateDir, extras)));
  const file = path.join(stateDir, 'report.html');
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, html);
  renameSync(temp, file);
  return file;
}

export interface OpenCommand {
  command: string;
  args: string[];
  verbatim?: boolean;
}

/** The program that opens a file in the default browser: `xdg-open`, `open`, `start`, or `wslview` inside WSL. */
export function openCommandFor(file: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): OpenCommand {
  if (platform === 'darwin') return { command: 'open', args: [file] };
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '""', `"${file}"`], verbatim: true };
  const inWsl = env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined;
  return { command: inWsl ? 'wslview' : 'xdg-open', args: [file] };
}

/** Opens the page in the default browser. False when that is not possible; it never throws. */
export function openInBrowser(file: string): Promise<boolean> {
  const { command, args, verbatim } = openCommandFor(file, process.platform, process.env);
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: verbatim === true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Opens the page, or says where it is when that is not possible. */
export async function openOrTell(file: string, log: (line: string) => void, open: (file: string) => Promise<boolean> = openInBrowser): Promise<void> {
  if (await open(file)) return;
  log(`The page could not be opened by itself. Open it yourself: ${file}`);
}
