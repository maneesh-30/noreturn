import { CouldNotTestError } from '../errors.ts';
import type { Redactor } from '../result/redact.ts';
import type { Config, SeedValues, VersionName } from '../types.ts';
import { describeError, shortText } from '../util/text.ts';
import { databaseUrl, dropDatabase, evaluateCheck, recreateDatabase, urlPassword } from './database.ts';
import { loadEnvFile } from './env-file.ts';
import { assertLocalDatabase } from './localhost.ts';
import { ManagedProcess, runCommand, type CommandResult } from './process.ts';
import { assertPortFree, waitForHealth } from './ready.ts';
import { parseSeedOutput } from './seed.ts';

const COMMAND_TIMEOUT_MS = 10 * 60_000;
const VERSIONS: VersionName[] = ['old', 'new'];

/**
 * Owns the clean database and the version processes. It only stops processes it
 * started, and `cleanup` always removes the database.
 */
export class Lab {
  readonly config: Config;
  private readonly redactor: Redactor;
  private readonly envs = new Map<VersionName, NodeJS.ProcessEnv>();
  private readonly running = new Map<VersionName, ManagedProcess>();
  private databaseTouched = false;

  constructor(config: Config, redactor: Redactor) {
    this.config = config;
    this.redactor = redactor;
  }

  get databaseUrl(): string {
    return databaseUrl(this.config.database.adminUrl, this.config.database.name);
  }

  baseUrl(version: VersionName): string {
    return `http://127.0.0.1:${this.config[version].port}`;
  }

  /** Checks the database target and loads both env files. Nothing is changed yet. */
  async open(): Promise<void> {
    assertLocalDatabase(this.config.database.adminUrl);
    this.redactor.add(urlPassword(this.config.database.adminUrl));
    for (const version of VERSIONS) {
      const settings = this.config[version];
      const fromFile = await loadEnvFile(settings.envFile, version);
      this.redactor.addEntries(fromFile);
      this.envs.set(version, {
        ...process.env,
        ...fromFile,
        PORT: String(settings.port),
        NORETURN_DATABASE_URL: this.databaseUrl,
      });
    }
  }

  private env(version: VersionName): NodeJS.ProcessEnv {
    const env = this.envs.get(version);
    if (env === undefined) throw new Error('Lab.open() must run before the lab is used.');
    return env;
  }

  async freshDatabase(): Promise<void> {
    this.databaseTouched = true;
    await recreateDatabase(this.config.database.adminUrl, this.config.database.name);
  }

  private async runStep(label: string, command: string, version: VersionName): Promise<CommandResult> {
    const result = await runCommand(command, {
      cwd: this.config[version].folder,
      env: this.env(version),
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    if (result.timedOut) throw new CouldNotTestError(`The ${label} did not finish within ${COMMAND_TIMEOUT_MS / 60_000} minutes.`);
    if (result.code !== 0) {
      const detail = shortText(`${result.stderr} ${result.stdout}`.slice(-400), 300);
      throw new CouldNotTestError(`The ${label} failed with exit code ${String(result.code)}: ${detail}`);
    }
    return result;
  }

  async migrate(version: VersionName): Promise<void> {
    await this.runStep(`${version} migrate command`, this.config[version].migrate, version);
  }

  /** The seed runs in the old version's folder, after the old migrations. */
  async seed(): Promise<SeedValues> {
    const result = await this.runStep('seed command', this.config.seed.command, 'old');
    const values = parseSeedOutput(result.stdout);
    this.redactor.addEntries(values);
    return values;
  }

  async start(version: VersionName): Promise<void> {
    await this.stop(version);
    const settings = this.config[version];
    await assertPortFree(settings.port);
    const proc = new ManagedProcess(settings.start, settings.folder, this.env(version));
    this.running.set(version, proc);
    try {
      await waitForHealth(version, `${this.baseUrl(version)}${settings.healthPath}`, proc, settings.startTimeoutMs);
    } catch (error) {
      await this.stop(version);
      throw error;
    }
  }

  async stop(version: VersionName): Promise<void> {
    const proc = this.running.get(version);
    this.running.delete(version);
    await proc?.stop();
  }

  async stopAll(): Promise<void> {
    for (const version of VERSIONS) await this.stop(version);
  }

  check(sql: string): Promise<{ ok: boolean; error?: string }> {
    return evaluateCheck(this.databaseUrl, sql);
  }

  /** Stops everything this lab started and deletes its database. Returns a warning when that fails. */
  async cleanup(): Promise<string | undefined> {
    await this.stopAll();
    if (!this.databaseTouched) return undefined;
    try {
      await dropDatabase(this.config.database.adminUrl, this.config.database.name);
      return undefined;
    } catch (error) {
      return `Could not delete database "${this.config.database.name}": ${describeError(error)}`;
    }
  }
}
