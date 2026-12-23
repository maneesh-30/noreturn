import { parseArgs } from 'node:util';
import { runCheck } from './commands/check.ts';
import type { ExitCode } from './result/build.ts';
import { describeError } from './util/text.ts';

export const USAGE = `Usage:
  noreturn check --config <file> --out <folder>
  noreturn night --target <file> [--target <file> ...] --state <folder> [--open]
  noreturn night --target <file> [--target <file> ...] --plan-only
  noreturn report --state <folder> [--repo <https address>] [--open] [--issue]

check tests whether an old and a new version of an app can share one database.
night runs the overnight loop: map, plan, fix, certify and report. Give --target several
times to run several targets in order; each gets its own folder under --state, and one
events.jsonl and one report.md cover all of them. Run it again with the same --state folder
to continue after a stop. --plan-only prints the steps and checks tools, sign-ins and free
space, and changes nothing. Besides report.md the loop writes report.html, one page to read
the next morning; --open shows it in the default browser when the run ends.

report writes report.html again from what a state folder holds, also for an older run, and prints
its path. --repo gives the pull request links of an older run (https://github.com/owner/name).
With --issue (and --repo) it also sends the report to that repository as a GitHub issue: it opens
one the first time and updates it after. Without --issue nothing is sent anywhere. A target file
with "reportIssue": true (and "publish": true) sends the same issue when night ends.

Exit codes: 0 no break found, 1 break found or a person is needed, 2 could not test.`;

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const defaultIo: Io = { out: (line) => console.log(line), err: (line) => console.error(line) };

export async function main(argv: string[], io: Io = defaultIo): Promise<ExitCode> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    io.err(`${describeError(error)}\n${USAGE}`);
    return 2;
  }
  const { command, values } = parsed;
  if (values.help === true || command === undefined) {
    (values.help === true ? io.out : io.err)(USAGE);
    return values.help === true ? 0 : 2;
  }
  if (command === 'night') {
    const targets = values.target ?? [];
    const planOnly = values['plan-only'] === true;
    if (targets.length === 0 || (values.state === undefined && !planOnly)) {
      io.err(`Both --target and --state are required.\n${USAGE}`);
      return 2;
    }
    const { runNight } = await import('./night/run.ts');
    return runNight({ targetPaths: targets, ...(values.state === undefined ? {} : { stateDir: values.state }), planOnly, open: values.open === true, log: io.out });
  }
  if (command === 'report') {
    if (values.state === undefined) {
      io.err(`--state is required.\n${USAGE}`);
      return 2;
    }
    const { runReport } = await import('./commands/report.ts');
    return runReport({ stateDir: values.state, ...(values.repo === undefined ? {} : { repoUrl: values.repo }), open: values.open === true, issue: values.issue === true, log: io.out });
  }
  if (command !== 'check') {
    io.err(`Unknown command "${command}".\n${USAGE}`);
    return 2;
  }
  if (values.config === undefined || values.out === undefined) {
    io.err(`Both --config and --out are required.\n${USAGE}`);
    return 2;
  }
  return runCheck({ configPath: values.config, outDir: values.out, log: io.out });
}

function parseCliArgs(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      out: { type: 'string' },
      target: { type: 'string', multiple: true },
      'plan-only': { type: 'boolean' },
      open: { type: 'boolean' },
      repo: { type: 'string' },
      issue: { type: 'boolean' },
      state: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (positionals.length > 1) throw new Error(`Unexpected argument "${positionals[1] ?? ''}".`);
  return { command: positionals[0], values };
}
