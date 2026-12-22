import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../errors.ts';
import type { Config, VersionName } from '../types.ts';
import { describeError } from '../util/text.ts';
import { parseConfig } from './parse.ts';

async function isDirectory(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Every file a form uploads must exist when the config is loaded, not halfway through a run. */
async function missingFormFiles(config: Config): Promise<string[]> {
  const issues: string[] = [];
  for (const action of config.actions) {
    for (const part of action.form ?? []) {
      if ('file' in part && !(await isFile(part.file))) {
        issues.push(`actions "${action.name}": form file "${part.configured}" (${part.file}) is not a file that exists`);
      }
    }
  }
  return issues;
}

/** Reads `noreturn.config.json`. Relative paths in it are relative to the file. */
export async function loadConfig(file: string): Promise<Config> {
  const full = path.resolve(file);
  let text: string;
  try {
    text = await readFile(full, 'utf8');
  } catch (error) {
    throw new ConfigError([`cannot read ${full}: ${describeError(error)}`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError([`${full} is not valid JSON: ${describeError(error)}`]);
  }
  const config = parseConfig(raw, path.dirname(full));
  const issues: string[] = [];
  for (const version of ['old', 'new'] as VersionName[]) {
    if (!(await isDirectory(config[version].folder))) {
      issues.push(`${version}.folder "${config[version].folder}" is not a folder`);
    }
  }
  issues.push(...(await missingFormFiles(config)));
  if (issues.length > 0) throw new ConfigError(issues);
  return config;
}
