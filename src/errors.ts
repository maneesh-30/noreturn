import type { VersionName } from './types.ts';

/** Anything that stops the lab from giving an answer. The command exits with 2. */
export class CouldNotTestError extends Error {
  override name = 'CouldNotTestError';
}

export class ConfigError extends CouldNotTestError {
  override name = 'ConfigError';
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid config:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.issues = issues;
  }
}

/** A version did not become healthy. Whether that is a finding or a lab failure depends on the stage. */
export class VersionStartError extends CouldNotTestError {
  override name = 'VersionStartError';
  readonly version: VersionName;

  constructor(version: VersionName, message: string) {
    super(message);
    this.version = version;
  }
}
