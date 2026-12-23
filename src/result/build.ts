import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Finding, OrdinaryBug, PointOfNoReturn, Verdict } from '../judge/verdict.ts';
import type { Answer, CheckRecord, RequestRecord, RunData, StageInfo } from '../types.ts';
import { resolveInside } from '../util/safe-path.ts';
import type { Redactor } from './redact.ts';

export type ExitCode = 0 | 1 | 2;

export interface ResultFile {
  tool: 'noreturn';
  schemaVersion: 1;
  generatedAt: string;
  outcome: 'tested' | 'could-not-test';
  exitCode: ExitCode;
  /** Null when the lab could not test. */
  answer: Answer | null;
  summary: string;
  error?: string;
  pointOfNoReturn?: PointOfNoReturn;
  findings: Finding[];
  ordinaryBugs: OrdinaryBug[];
  tested: string[];
  notTested: string[];
  warnings: string[];
  stages: StageInfo[];
  requests: RequestRecord[];
  checks: CheckRecord[];
  seedKeys: string[];
}

export function exitCodeFor(verdict: Verdict | undefined): ExitCode {
  if (verdict === undefined || verdict.incomplete !== undefined) return 2;
  return verdict.answer === 'no-break-found' ? 0 : 1;
}

/** `verdict` is set when the runs finished; `failure` is set when the lab could not test. */
export function buildResult(input: {
  data: RunData;
  verdict?: Verdict;
  failure?: string;
  warnings: string[];
  now: Date;
}): ResultFile {
  const { data, verdict, failure } = input;
  const result: ResultFile = {
    tool: 'noreturn',
    schemaVersion: 1,
    generatedAt: input.now.toISOString(),
    outcome: verdict === undefined || verdict.incomplete !== undefined ? 'could-not-test' : 'tested',
    exitCode: exitCodeFor(verdict),
    answer: verdict === undefined || verdict.incomplete !== undefined ? null : verdict.answer,
    summary: verdict?.summary ?? 'Could not test. This is not a pass: no answer was given.',
    findings: verdict?.findings ?? [],
    ordinaryBugs: verdict?.ordinaryBugs ?? [],
    tested: verdict?.tested ?? [],
    notTested: verdict?.notTested ?? ['Everything: the lab stopped before it could give an answer.'],
    warnings: [...input.warnings, ...(verdict?.warnings ?? [])],
    stages: data.stages,
    requests: data.requests,
    checks: data.checks,
    seedKeys: data.seedKeys,
  };
  if (failure !== undefined) result.error = failure;
  else if (verdict?.incomplete !== undefined) result.error = verdict.incomplete;
  if (verdict?.pointOfNoReturn !== undefined) result.pointOfNoReturn = verdict.pointOfNoReturn;
  return result;
}

/**
 * Writes `result.json` with every known secret removed. Returns the file path.
 * `outDir` must resolve to a folder inside `root`; anything else is refused before a file is made.
 */
export async function writeResult(root: string, outDir: string, result: ResultFile, redactor: Redactor): Promise<string> {
  const safeDir = resolveInside(root, outDir, '--out');
  await mkdir(safeDir, { recursive: true });
  const file = path.join(safeDir, 'result.json');
  await writeFile(file, `${JSON.stringify(redactor.redactDeep(result), null, 2)}\n`, 'utf8');
  return file;
}
