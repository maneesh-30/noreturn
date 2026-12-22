import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { waitForHealth } from '../src/lab/ready.ts';
import type { ManagedProcess } from '../src/lab/process.ts';
import { sendAction, withConnectionClose } from '../src/runs/http.ts';
import type { ActionConfig } from '../src/types.ts';
import { freePort } from './helpers/postgres.ts';

const action = (extra: Partial<ActionConfig> = {}): ActionConfig => ({
  name: 'list',
  method: 'GET',
  path: '/x',
  headers: {},
  kind: 'read',
  versions: ['old', 'new'],
  ...extra,
});

interface Started {
  server: http.Server;
  seen: http.IncomingHttpHeaders[];
}

function startServer(port: number, handler?: http.RequestListener): Promise<Started> {
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    if (handler !== undefined) return handler(req, res);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, seen })));
}

/** Stops a server the way a dying process does: its open connections go away too. */
function stopServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

describe('every request is sent on a connection of its own', () => {
  it('replaces any connection header from the config', () => {
    assert.deepEqual(withConnectionClose({ a: '1' }), { a: '1', connection: 'close' });
    assert.deepEqual(withConnectionClose({ Connection: 'keep-alive', 'KEEP-ALIVE': 'timeout=5' }), { 'KEEP-ALIVE': 'timeout=5', connection: 'close' });
  });

  it('sends connection: close, and a config header cannot turn it off', async () => {
    const port = await freePort();
    const { server, seen } = await startServer(port);
    try {
      const base = `http://127.0.0.1:${port}`;
      assert.equal((await sendAction(base, action(), {})).ok, true);
      assert.equal((await sendAction(base, action({ headers: { Connection: 'keep-alive' } }), {})).ok, true);
      assert.equal((await sendAction(base, action({ method: 'POST', body: { a: 1 } }), {})).ok, true);
      assert.equal(seen.length, 3);
      for (const headers of seen) assert.equal(headers.connection, 'close');
    } finally {
      await stopServer(server);
    }
  });

  it('the health check sends connection: close too', async () => {
    const port = await freePort();
    const { server, seen } = await startServer(port);
    try {
      const proc = { hasExited: false, tail: () => '' } as unknown as ManagedProcess;
      await waitForHealth('old', `http://127.0.0.1:${port}/health`, proc, 5000);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.connection, 'close');
    } finally {
      await stopServer(server);
    }
  });

  it('the first request after each stop and start on the same port never fails', async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    for (let round = 0; round < 40; round += 1) {
      const { server } = await startServer(port);
      try {
        const first = await sendAction(base, action(), {});
        assert.equal(first.ok, true, `round ${round}: ${first.error ?? ''}`);
        const second = await sendAction(base, action(), {});
        assert.equal(second.ok, true, `round ${round}: ${second.error ?? ''}`);
      } finally {
        await stopServer(server);
      }
    }
  });

  it('a version that dies on a request is still a failed request, and is not tried again', async () => {
    const port = await freePort();
    let requests = 0;
    const { server } = await startServer(port, (req) => {
      requests += 1;
      req.socket.destroy();
    });
    try {
      const sent = await sendAction(`http://127.0.0.1:${port}`, action(), {});
      assert.equal(sent.ok, false);
      assert.equal(sent.status, 0);
      assert.equal(requests, 1, 'the failed request was not sent again');
    } finally {
      await stopServer(server);
    }
  });

  it('a version that answers with a server error is still a failed request', async () => {
    const port = await freePort();
    const { server } = await startServer(port, (_req, res) => {
      res.writeHead(500);
      res.end('boom');
    });
    try {
      const sent = await sendAction(`http://127.0.0.1:${port}`, action(), {});
      assert.equal(sent.ok, false);
      assert.equal(sent.status, 500);
    } finally {
      await stopServer(server);
    }
  });
});
