import { loadConfig } from '../config/load.ts';
import { CouldNotTestError } from '../errors.ts';
import { judge } from '../judge/judge.ts';
import type { Verdict } from '../judge/verdict.ts';
import { Lab } from '../lab/lab.ts';
import { stopAllProcesses } from '../lab/process.ts';
import { buildResult, writeResult, type ExitCode } from '../result/build.ts';
import { Redactor } from '../result/redact.ts';
import { formatReport } from '../result/report.ts';
import { executeRuns } from '../runs/runner.ts';
import { emptyRunData } from '../types.ts';
import { resolveInside } from '../util/safe-path.ts';
import { describeError } from '../util/text.ts';

export interface CheckOptions {
  configPath: string;
  outDir: string;
  log: (line: string) => void;
  /** The folder `--out` must stay inside. Default: the current working folder. */
  outRoot?: string;
  /** Run only the old-alone and new-alone stages. */
  aloneOnly?: boolean;
}

/** On Ctrl-C or a stop signal: remove the database, stop what we started, and exit with 2. */
function cleanupOnSignal(getLab: () => Lab | undefined): () => void {
  const handler = (): void => {
    const lab = getLab();
    void (lab === undefined ? stopAllProcesses() : lab.cleanup()).finally(() => process.exit(2));
  };
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
  return () => {
    process.off('SIGINT', handler);
    process.off('SIGTERM', handler);
  };
}

/** Runs the whole check and returns the exit code: 0 no break, 1 break, 2 could not test. */
export async function runCheck(options: CheckOptions): Promise<ExitCode> {
  const redactor = new Redactor();
  const data = emptyRunData();
  const warnings: string[] = [];
  let lab: Lab | undefined;
  let verdict: Verdict | undefined;
  let failure: string | undefined;
  const outRoot = options.outRoot ?? process.cwd();
  try {
    // Refused before the lab touches anything: a bad --out must not cost a whole run.
    resolveInside(outRoot, options.outDir, '--out');
  } catch (error) {
    options.log(describeError(error));
    return 2;
  }
  const removeHandlers = cleanupOnSignal(() => lab);
  try {
    const config = await loadConfig(options.configPath);
    lab = new Lab(config, redactor);
    await lab.open();
    await executeRuns(lab, data, { aloneOnly: options.aloneOnly === true });
    verdict = judge(data);
  } catch (error) {
    failure = error instanceof CouldNotTestError ? error.message : `Unexpected error: ${describeError(error)}`;
  } finally {
    const warning = await lab?.cleanup();
    if (warning !== undefined) warnings.push(warning);
    removeHandlers();
  }
  const result = buildResult({
    data,
    ...(verdict === undefined ? {} : { verdict }),
    ...(failure === undefined ? {} : { failure }),
    warnings,
    now: new Date(),
  });
  let file: string | undefined;
  try {
    file = await writeResult(outRoot, options.outDir, result, redactor);
  } catch (error) {
    result.exitCode = 2;
    result.warnings.push(`Could not write result.json: ${describeError(error)}`);
  }
  for (const line of formatReport(redactor.redactDeep(result), file)) options.log(line);
  return result.exitCode;
}
