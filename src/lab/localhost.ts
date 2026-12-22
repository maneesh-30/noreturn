import { CouldNotTestError } from '../errors.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The lab drops and recreates its database, so it only ever talks to this machine.
 * Returns a problem description, or undefined when the URL is acceptable.
 * The message never repeats the URL because it can hold a password.
 */
export function localDatabaseProblem(adminUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(adminUrl);
  } catch {
    return 'is not a valid URL';
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return 'must start with postgres:// or postgresql://';
  }
  const host = url.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    return `host "${host}" is not local; the lab deletes its database, so only localhost, 127.0.0.1 and [::1] are allowed`;
  }
  if (url.searchParams.has('host') || url.searchParams.has('hostaddr')) {
    return 'must not override the host in the query string';
  }
  return undefined;
}

export function assertLocalDatabase(adminUrl: string): void {
  const problem = localDatabaseProblem(adminUrl);
  if (problem !== undefined) {
    throw new CouldNotTestError(`Refusing to use the database: database.adminUrl ${problem}`);
  }
}
