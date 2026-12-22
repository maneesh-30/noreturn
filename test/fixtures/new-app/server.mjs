// Tiny fixture app: the NEW version. Behaviour is switched by environment variables.
import http from 'node:http';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.NORETURN_DATABASE_URL });

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString());
}

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://local');
  if (pathname === '/health') return send(res, 200, { ok: true });
  if (req.headers.authorization !== `Bearer ${process.env.API_TOKEN}`) return send(res, 401, { error: 'no access' });
  if (req.method === 'GET' && pathname === '/bug' && process.env.BUG === '1') {
    throw new Error(`bug in the app, caller sent ${req.headers.authorization}`);
  }
  if (req.method === 'GET' && pathname === '/bug') return send(res, 200, { ok: true });
  if (req.method === 'GET' && pathname === '/documents') {
    const { rows } = await pool.query('select id, title, status from documents order by id');
    return send(res, 200, rows);
  }
  const one = /^\/documents\/(\d+)$/.exec(pathname);
  if (req.method === 'GET' && one) {
    const { rows } = await pool.query('select id, title, status from documents where id = $1', [one[1]]);
    return rows[0] ? send(res, 200, rows[0]) : send(res, 404, { error: 'not found' });
  }
  if (req.method === 'POST' && pathname === '/documents') {
    const body = await readBody(req);
    const { rows } =
      process.env.NEW_SCHEMA === 'owner-required'
        ? await pool.query("insert into documents (title, owner) values ($1, 'new-app') returning id", [body.title])
        : await pool.query('insert into documents (title) values ($1) returning id', [body.title]);
    return send(res, 201, rows[0]);
  }
  const finish = /^\/documents\/(\d+)\/finish$/.exec(pathname);
  if (req.method === 'POST' && finish) {
    const status = process.env.FINISH_STATUS ?? 'done';
    if (process.env.FINISH_ONCE === '1') {
      // A write that cannot be repeated, like cancelling a document twice.
      const { rows } = await pool.query('select status from documents where id = $1', [finish[1]]);
      if (rows[0]?.status === status) return send(res, 400, { error: 'already finished' });
    }
    await pool.query('update documents set status = $1 where id = $2', [status, finish[1]]);
    return send(res, 200, { status });
  }
  return send(res, 404, { error: 'not found' });
}

http
  .createServer((req, res) => {
    handle(req, res).catch((error) => send(res, 500, { error: error.message }));
  })
  .listen(Number(process.env.PORT), '127.0.0.1');
