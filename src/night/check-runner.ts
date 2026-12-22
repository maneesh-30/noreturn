import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runCheck } from '../commands/check.ts';
import { CouldNotTestError } from '../errors.ts';
import type { ResultFile } from '../result/build.ts';
import { describeError } from '../util/text.ts';
import { stateSub, type NightContext } from './context.ts';
import { isRecord } from './json.ts';
import { readJsonSync, writeJsonSync } from './state.ts';

export interface Mapped {
  actions: unknown[];
  mustHold: unknown[];
}

export const NO_ADDITIONS: Mapped = { actions: [], mustHold: [] };

export function readMapped(ctx: NightContext): Mapped {
  const value = readJsonSync(stateSub(ctx, 'mapped.json'));
  if (isRecord(value) && Array.isArray(value.actions) && Array.isArray(value.mustHold)) {
    return { actions: value.actions as unknown[], mustHold: value.mustHold as unknown[] };
  }
  return NO_ADDITIONS;
}

export function saveMapped(ctx: NightContext, mapped: Mapped, rejected: unknown[]): void {
  writeJsonSync(stateSub(ctx, 'mapped.json'), { ...mapped, rejected });
}

/** The target's own check config, as raw JSON. */
export async function loadTemplate(ctx: NightContext): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(ctx.target.checkConfig, 'utf8'));
  } catch (error) {
    throw new CouldNotTestError(`Cannot read the check config ${ctx.target.checkConfig}: ${describeError(error)}`);
  }
  if (!isRecord(parsed)) throw new CouldNotTestError('The check config must be a JSON object.');
  return parsed;
}

function absolutize(version: unknown, folder: string, baseDir: string): unknown {
  if (!isRecord(version)) return version;
  const envFile = typeof version.envFile === 'string' ? path.resolve(baseDir, version.envFile) : version.envFile;
  return { ...version, folder, envFile };
}

function absolutizeAction(action: unknown, baseDir: string): unknown {
  if (!isRecord(action) || !Array.isArray(action.form)) return action;
  const form = action.form.map((part: unknown) =>
    isRecord(part) && typeof part.file === 'string' ? { ...part, file: path.resolve(baseDir, part.file) } : part,
  );
  return { ...action, form };
}

/** The template with both folders set to the given checkouts, every other path made absolute. */
export async function writeDerivedConfig(
  ctx: NightContext,
  name: string,
  oldFolder: string,
  newFolder: string,
  additions: Mapped,
): Promise<string> {
  const template = await loadTemplate(ctx);
  const baseDir = path.dirname(ctx.target.checkConfig);
  const actions = Array.isArray(template.actions) ? (template.actions as unknown[]) : [];
  const mustHold = Array.isArray(template.mustHold) ? (template.mustHold as unknown[]) : [];
  const derived = {
    ...template,
    old: absolutize(template.old, oldFolder, baseDir),
    new: absolutize(template.new, newFolder, baseDir),
    actions: [...actions, ...additions.actions].map((action) => absolutizeAction(action, baseDir)),
    mustHold: [...mustHold, ...additions.mustHold],
  };
  const file = stateSub(ctx, 'configs', `${name}.json`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(derived, null, 2)}\n`);
  return file;
}

export interface PairCheck {
  exitCode: number;
  result: ResultFile;
  lines: string[];
  outDir: string;
}

/** Runs `noreturn check` between two checkouts, in this process, and reads back result.json. */
export async function runPairCheck(
  ctx: NightContext,
  name: string,
  oldFolder: string,
  newFolder: string,
  options: { additions?: Mapped; aloneOnly?: boolean } = {},
): Promise<PairCheck> {
  const configPath = await writeDerivedConfig(ctx, name, oldFolder, newFolder, options.additions ?? readMapped(ctx));
  const outDir = stateSub(ctx, 'checks', name);
  const lines: string[] = [];
  const exitCode = await runCheck({
    configPath,
    outDir,
    outRoot: ctx.stateDir,
    log: (line) => lines.push(line),
    aloneOnly: options.aloneOnly === true,
  });
  let result: ResultFile;
  try {
    result = JSON.parse(await readFile(path.join(outDir, 'result.json'), 'utf8')) as ResultFile;
  } catch (error) {
    throw new CouldNotTestError(`The check wrote no result.json: ${describeError(error)}`);
  }
  return { exitCode, result, lines, outDir };
}
