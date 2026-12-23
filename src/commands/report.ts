import { existsSync } from 'node:fs';
import path from 'node:path';
import { CouldNotTestError } from '../errors.ts';
import { keyOfAddress, sendReportIssue } from '../night/report-issue.ts';
import { openOrTell, writeReportPage } from '../night/report-files.ts';
import { httpsUrl } from '../night/report-format.ts';
import type { ExitCode } from '../result/build.ts';
import { Redactor } from '../result/redact.ts';
import { describeError, sleep } from '../util/text.ts';

export interface ReportOptions {
  /** The state folder of a night run. */
  stateDir: string;
  /** `https://github.com/owner/name`: gives the links of pull requests that an older log holds only as a number. */
  repoUrl?: string;
  /** Open the page in the default browser. */
  open?: boolean;
  /** Opens a file in the browser; true when it worked. Default: the system's own opener. */
  openPage?: (file: string) => Promise<boolean>;
  /** Send the report as a GitHub issue to the repository of `repoUrl`: opens it once, then updates it. Nothing is sent without this. */
  issue?: boolean;
  /** The `gh` command for `issue`. Default: `gh`. */
  gh?: { command: string; args: string[] };
  log: (line: string) => void;
}

const DEFAULT_GH = { command: 'gh', args: [] };
const RETRY = { baseMs: 2000, maxTries: 6 };

/** Opens or updates the issue of `repoUrl`. 0 when it worked, 2 with the reason logged when it did not. */
async function sendIssue(stateDir: string, repoUrl: string, options: ReportOptions): Promise<ExitCode> {
  try {
    const redactor = new Redactor();
    redactor.addEntries(process.env);
    const gh = { gh: options.gh ?? DEFAULT_GH, cwd: stateDir, retry: RETRY };
    const context = { stateDir, redactor, env: process.env, sleep };
    const done = await sendReportIssue(context, { key: keyOfAddress(repoUrl), gh });
    options.log(`report-issue-${done.created ? 'opened' : 'updated'}: ${done.number} ${done.url}`);
    return 0;
  } catch (error) {
    options.log(`report-issue-failed: ${describeError(error)}`);
    return 2;
  }
}

/** Writes `report.html` again from what the state folder holds, and prints its path. Nothing else in the folder changes. */
export async function runReport(options: ReportOptions): Promise<ExitCode> {
  try {
    const stateDir = path.resolve(options.stateDir);
    if (!existsSync(path.join(stateDir, 'events.jsonl'))) throw new CouldNotTestError(`There is no events.jsonl in ${stateDir}.`);
    if (options.repoUrl !== undefined && httpsUrl(options.repoUrl) === undefined) throw new CouldNotTestError('--repo must be an https:// address, such as https://github.com/owner/name.');
    if (options.issue === true && options.repoUrl === undefined) throw new CouldNotTestError('--issue needs --repo, such as --repo https://github.com/owner/name.');
    const redactor = new Redactor();
    redactor.addEntries(process.env);
    const file = writeReportPage(stateDir, redactor, options.repoUrl === undefined ? {} : { repoUrl: options.repoUrl });
    options.log(file);
    if (options.open === true) await openOrTell(file, options.log, options.openPage);
    return options.issue === true && options.repoUrl !== undefined ? await sendIssue(stateDir, options.repoUrl, options) : 0;
  } catch (error) {
    options.log(`Could not write the report page: ${describeError(error)}`);
    return 2;
  }
}
