import { CouldNotTestError } from '../errors.ts';
import { git } from './git.ts';
import type { Target } from './target.ts';

/** Where pull requests of a target belong: `hosted` is `HOST/OWNER/NAME`; `local` is a plain path, which has no GitHub repository. */
export type PushRepository = { kind: 'local' } | { kind: 'hosted'; repo: string };

const URL_SCHEMES = new Set(['http:', 'https:', 'ssh:', 'git:']);

function isNameChar(char: string): boolean {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '-' || char === '_' || char === '.';
}

function isPlainName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && [...name].every(isNameChar);
}

/** `owner/name` or `owner/name.git`, with slashes around it allowed. Anything else is undefined. */
function ownerAndName(pathPart: string): string | undefined {
  const parts = pathPart.split('/').filter((part) => part !== '');
  if (parts.length !== 2) return undefined;
  const [owner, rawName] = parts;
  const name = rawName?.endsWith('.git') ? rawName.slice(0, -4) : rawName;
  if (owner === undefined || name === undefined || !isPlainName(owner) || !isPlainName(name)) return undefined;
  return `${owner}/${name}`;
}

function hostedRepo(host: string, pathPart: string): PushRepository | undefined {
  const rest = ownerAndName(pathPart);
  if (host === '' || !isPlainName(host) || rest === undefined) return undefined;
  return { kind: 'hosted', repo: `${host.toLowerCase()}/${rest}` };
}

function parseUrl(address: string): PushRepository | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (url.protocol === 'file:') return { kind: 'local' };
  if (!URL_SCHEMES.has(url.protocol)) return undefined;
  return hostedRepo(url.hostname, url.pathname);
}

/** `[user@]host:owner/name.git`. The user part is dropped. */
function parseScpLike(address: string): PushRepository | undefined {
  const colon = address.indexOf(':');
  const before = address.slice(0, colon);
  const host = before.slice(before.lastIndexOf('@') + 1);
  return hostedRepo(host, address.slice(colon + 1));
}

function looksLikePath(address: string): boolean {
  const colon = address.indexOf(':');
  const slash = address.indexOf('/');
  if (address.startsWith('/') || address.startsWith('.') || colon < 0) return true;
  return slash >= 0 && slash < colon;
}

/**
 * Reads a push address. A plain path is `local`; an address that looks like a URL but is not HOST/OWNER/NAME is undefined.
 * The result never holds a user name, password or token from the address.
 */
export function parsePushAddress(address: string): PushRepository | undefined {
  const text = address.trim();
  if (text.includes('://')) return parseUrl(text);
  if (looksLikePath(text)) return { kind: 'local' };
  return parseScpLike(text);
}

/** The same text for targets whose pull requests go to the same repository: `HOST/OWNER/NAME`, or `local:` and the push address of a plain path. */
export async function repositoryKey(target: Pick<Target, 'repo' | 'remote'>): Promise<string> {
  const found = await pushRepository(target);
  if (found.kind === 'hosted') return found.repo;
  return `local:${await git(target.repo, ['remote', 'get-url', '--push', target.remote])}`;
}

/** The repository behind the push address of the target's remote. Names the remote, never the address, when it cannot be read. */
export async function pushRepository(target: Pick<Target, 'repo' | 'remote'>): Promise<PushRepository> {
  const address = await git(target.repo, ['remote', 'get-url', '--push', target.remote]);
  const parsed = parsePushAddress(address);
  if (parsed === undefined) {
    throw new CouldNotTestError(`The push address of remote "${target.remote}" cannot be read as HOST/OWNER/NAME, so pull requests cannot be sent to the right repository.`);
  }
  return parsed;
}
