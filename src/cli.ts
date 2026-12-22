import { parseArgs } from 'node:util';
import { runCheck } from './commands/check.ts';
import type { ExitCode } from './result/build.ts';
import { describeError } from './util/text.ts';

export const USAGE = `Usage:
  noreturn check --config <file> --out <folder>
  noreturn night --target <file> --state <folder>

check tests whether an old and a new version of an app can share one database.
night runs the overnight loop: map, plan, fix, certify and report. Run it again with the
same --state folder to continue after a stop.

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
    if (values.target === undefined || values.state === undefined) {
      io.err(`Both --target and --state are required.\n${USAGE}`);
      return 2;
    }
    const { runNight } = await import('./night/run.ts');
    return runNight({ targetPath: values.target, stateDir: values.state, log: io.out });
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
      target: { type: 'string' },
      state: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (positionals.length > 1) throw new Error(`Unexpected argument "${positionals[1] ?? ''}".`);
  return { command: positionals[0], values };
}
