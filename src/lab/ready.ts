import net from 'node:net';
import { CouldNotTestError, VersionStartError } from '../errors.ts';
import type { VersionName } from '../types.ts';
import { withConnectionClose } from '../runs/http.ts';
import { describeError, sleep } from '../util/text.ts';
import type { ManagedProcess } from './process.ts';

/** Refuses to start on a port something else already uses, so we never talk to or stop a stranger. */
export function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (error) => {
      reject(
        new CouldNotTestError(
          `Port ${port} is not free (${describeError(error)}). Stop whatever uses it or choose another port; this tool only stops processes it started.`,
        ),
      );
    });
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve());
    });
  });
}

export async function waitForHealth(
  version: VersionName,
  url: string,
  proc: ManagedProcess,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.hasExited) {
      throw new VersionStartError(version, `The ${version} version exited before it was healthy: ${proc.tail()}`);
    }
    try {
      const response = await fetch(url, { headers: withConnectionClose({}), signal: AbortSignal.timeout(2000) });
      await response.arrayBuffer();
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  throw new VersionStartError(
    version,
    `The ${version} version was not healthy at its health path within ${Math.round(timeoutMs / 1000)}s: ${proc.tail()}`,
  );
}
