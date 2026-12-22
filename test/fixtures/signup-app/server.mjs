// Tiny sign-up fixture, old and new in one file (APP_VERSION=old|new).
// POST /signup refuses an email it already has (409). It then writes an audit row; when that second
// insert fails the old version only logs it and still answers 201: a silent break.
import http from 'node:http';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.NORETURN_DATABASE_URL });
const isNew = process.env.APP_VERSION === 'new';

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
  if (req.method === 'GET' && pathname === '/users') {
    const { rows } = await pool.query('select id, email from users order by id');
    return send(res, 200, rows);
  }
  if (req.method === 'POST' && pathname === '/signup') {
    const body = await readBody(req);
    let id;
    try {
      const { rows } = await pool.query('insert into users (email) values ($1) returning id', [body.email]);
      id = rows[0].id;
    } catch (error) {
      if (error.code === '23505') return send(res, 409, { error: 'already exists' });
      throw error;
    }
    try {
      if (isNew) await pool.query("insert into audit (user_id, actor) values ($1, 'new-app')", [id]);
      else await pool.query('insert into audit (user_id) values ($1)', [id]);
    } catch (error) {
      console.error(`audit insert failed: ${error.message}`);
    }
    return send(res, 201, { id });
  }
  return send(res, 404, { error: 'not found' });
}

http
  .createServer((req, res) => {
    handle(req, res).catch((error) => send(res, 500, { error: error.message }));
  })
  .listen(Number(process.env.PORT), '127.0.0.1');
