import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config/load.ts';
import { parseConfig } from '../src/config/parse.ts';
import { ConfigError, CouldNotTestError } from '../src/errors.ts';
import { sendAction } from '../src/runs/http.ts';
import type { ActionConfig } from '../src/types.ts';

function rawConfig(actions: unknown[]): Record<string, unknown> {
  const version = (port: number) => ({
    folder: '.',
    start: 'node server.mjs',
    migrate: 'node migrate.mjs',
    port,
    healthPath: '/health',
    envFile: 'x.env',
  });
  return {
    old: version(4101),
    new: version(4102),
    database: { adminUrl: 'postgres://lab:pw@127.0.0.1:5432/postgres', name: 'lab_form_test' },
    seed: { command: 'node seed.mjs' },
    actions,
  };
}

const upload = {
  name: 'upload',
  method: 'POST',
  path: '/up',
  kind: 'write',
  form: [
    { name: 'payload', value: { title: 'Doc' } },
    { name: 'note', value: 'hello' },
    { name: 'files', file: 'assets/doc.pdf', contentType: 'application/pdf' },
  ],
};

async function configDir(actions: unknown[], files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'noreturn-form-'));
  for (const [name, text] of Object.entries(files)) {
    await writeFile(path.join(dir, name), text);
  }
  const file = path.join(dir, 'noreturn.config.json');
  await writeFile(file, JSON.stringify(rawConfig(actions)));
  return file;
}

function configIssues(actions: unknown[]): string[] {
  try {
    parseConfig(rawConfig(actions), '/base');
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.issues;
  }
  return [];
}

describe('form in the config', () => {
  it('is read, with the file path made relative to the config file', () => {
    const config = parseConfig(rawConfig([upload]), '/base');
    const form = config.actions[0]?.form;
    assert.deepEqual(form, [
      { name: 'payload', value: { title: 'Doc' } },
      { name: 'note', value: 'hello' },
      { name: 'files', file: path.resolve('/base', 'assets/doc.pdf'), configured: 'assets/doc.pdf', contentType: 'application/pdf' },
    ]);
    assert.equal(config.actions[0]?.body, undefined);
  });

  it('together with body is a config error', () => {
    const issues = configIssues([{ ...upload, body: { a: 1 } }]);
    assert.ok(issues.some((issue) => /form/.test(issue) && /body/.test(issue)), issues.join('\n'));
  });

  it('needs parts that each have a name and exactly one of value or file', () => {
    assert.ok(configIssues([{ ...upload, form: [] }]).some((i) => /form/.test(i)));
    assert.ok(configIssues([{ ...upload, form: 'x' }]).some((i) => /form/.test(i)));
    assert.ok(configIssues([{ ...upload, form: [{ value: 'a' }] }]).some((i) => /form\[0\]\.name/.test(i)));
    assert.ok(configIssues([{ ...upload, form: [{ name: 'a' }] }]).some((i) => /value.*file|file.*value/.test(i)));
    assert.ok(configIssues([{ ...upload, form: [{ name: 'a', value: 'x', file: 'y' }] }]).some((i) => /value.*file|file.*value/.test(i)));
    assert.ok(configIssues([{ ...upload, form: [{ name: 'a', value: 5 }] }]).some((i) => /form\[0\]\.value/.test(i)));
    assert.ok(configIssues([{ ...upload, form: [{ name: 'a', file: 'y', bad: 1 }] }]).some((i) => /bad/.test(i)));
    assert.ok(configIssues([{ ...upload, form: [{ name: 'a', file: 'y', contentType: 3 }] }]).some((i) => /contentType/.test(i)));
  });

  it('does not allow its own content-type header, because the boundary is set for it', () => {
    const issues = configIssues([{ ...upload, headers: { 'Content-Type': 'text/plain' } }]);
    assert.ok(issues.some((issue) => /content-type/i.test(issue)));
  });

  it('a missing file is a config error that names the file', async () => {
    const file = await configDir([upload]);
    await assert.rejects(
      () => loadConfig(file),
      (error: unknown) => error instanceof ConfigError && error.message.includes('assets/doc.pdf'),
    );
  });

  it('a folder in place of the file is a config error too', async () => {
    const file = await configDir([{ ...upload, form: [{ name: 'files', file: '.' }] }]);
    await assert.rejects(() => loadConfig(file), ConfigError);
  });

  it('loads when the file exists', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noreturn-form-'));
    await import('node:fs/promises').then((fs) => fs.mkdir(path.join(dir, 'assets')));
    await writeFile(path.join(dir, 'assets', 'doc.pdf'), 'pdf');
    await writeFile(path.join(dir, 'noreturn.config.json'), JSON.stringify(rawConfig([upload])));
    const config = await loadConfig(path.join(dir, 'noreturn.config.json'));
    assert.equal(config.actions[0]?.form?.length, 3);
  });
});

interface Captured {
  contentType: string | undefined;
  authorization: string | undefined;
  form: FormData;
}

async function withServer<T>(work: (baseUrl: string, captured: () => Captured) => Promise<T>): Promise<T> {
  let captured: Captured | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const headers = new Headers();
      if (req.headers['content-type'] !== undefined) headers.set('content-type', req.headers['content-type']);
      new Request('http://local/', { method: 'POST', headers, body: Buffer.concat(chunks) })
        .formData()
        .then((form) => {
          captured = { contentType: req.headers['content-type'], authorization: req.headers.authorization, form };
          res.end('ok');
        })
        .catch(() => {
          res.statusCode = 400;
          res.end('not a form');
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    return await work(`http://127.0.0.1:${port}`, () => {
      assert.ok(captured, 'the server received a form');
      return captured;
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('sending a form', () => {
  it('sends multipart/form-data with text, JSON and file parts, filling placeholders', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noreturn-form-'));
    const pdf = path.join(dir, 'example.pdf');
    await writeFile(pdf, '%PDF-1.4 fake');
    const action: ActionConfig = {
      name: 'upload',
      method: 'POST',
      path: '/up/{{id}}',
      headers: { authorization: 'Bearer {{token}}' },
      kind: 'write',
      versions: ['new'],
      form: [
        { name: 'payload', value: { title: 'Doc {{id}}', count: 2 } },
        { name: 'note', value: 'hello {{id}}' },
        { name: 'files', file: pdf, configured: 'example.pdf', contentType: 'application/pdf' },
        { name: 'raw', file: pdf, configured: 'example.pdf' },
      ],
    };
    await withServer(async (baseUrl, captured) => {
      const sent = await sendAction(baseUrl, action, { id: 7, token: 'tok-1234' });
      assert.equal(sent.ok, true, sent.error);
      assert.equal(sent.path, '/up/7');
      const got = captured();
      assert.match(got.contentType ?? '', /^multipart\/form-data; boundary=/);
      assert.equal(got.authorization, 'Bearer tok-1234');
      assert.deepEqual(JSON.parse(got.form.get('payload') as string), { title: 'Doc 7', count: 2 });
      assert.equal(got.form.get('note'), 'hello 7');
      const file = got.form.get('files') as File;
      assert.equal(file.name, 'example.pdf');
      assert.equal(file.type, 'application/pdf');
      assert.equal(await file.text(), '%PDF-1.4 fake');
      assert.equal((got.form.get('raw') as File).name, 'example.pdf');
    });
  });

  it('a file that cannot be read when sending is a could-not-test, not a failed request', async () => {
    const action: ActionConfig = {
      name: 'upload',
      method: 'POST',
      path: '/up',
      headers: {},
      kind: 'write',
      versions: ['new'],
      form: [{ name: 'files', file: '/definitely/not/here.pdf', configured: 'here.pdf' }],
    };
    await assert.rejects(
      () => sendAction('http://127.0.0.1:9', action, {}),
      (error: unknown) => error instanceof CouldNotTestError && error.message.includes('here.pdf'),
    );
  });
});
